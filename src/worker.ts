import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  exportChatBundle,
  importChatBundle,
  inspectChatBundle,
  listLocalBundleFiles
} from './bundle.mjs'
import {
  applyBatchMovePlan,
  applyMovePlan,
  previewBatchMove,
  previewMove,
  resolveOrcaPaths,
  restoreBackup,
  scanOrcaState,
  type MoveRequest
} from './migrator.mjs'
import type { LastJobStatus } from './protocol'
import { inspectRemoteOrca, listTailscalePeers, pushChatOverSsh } from './remote-ssh.mjs'

const DISMISSED_JOB_KEY = 'dismissedJobId'

function readLastJobStatus(statusPath: string): LastJobStatus | null {
  if (!existsSync(statusPath)) return null
  try {
    return JSON.parse(readFileSync(statusPath, 'utf8')) as LastJobStatus
  } catch {
    return null
  }
}

function getRunnerScriptPath(): string {
  return fileURLToPath(new URL('./detached-runner.mjs', import.meta.url))
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function launchRunnerProcess(runnerPath: string, jobPath: string): void {
  if (process.platform === 'darwin' && typeof process.getuid === 'function') {
    try {
      const uid = process.getuid()
      const label = `local.chat-mover.runner.${randomUUID().slice(0, 8)}`
      const plistPath = join(tmpdir(), `${label}.plist`)
      const jobObj = JSON.parse(readFileSync(jobPath, 'utf8'))
      jobObj.launchdSelfLabel = label
      jobObj.launchdSelfPlist = plistPath
      writeFileSync(jobPath, JSON.stringify(jobObj, null, 2))

      const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(process.execPath)}</string>
    <string>${escapeXml(runnerPath)}</string>
    <string>${escapeXml(jobPath)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>ELECTRON_RUN_AS_NODE</key><string>1</string>
  </dict>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
`
      writeFileSync(plistPath, plist)
      execFileSync('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { stdio: 'ignore' })
      return
    } catch {
      // Fallback to standard detached spawn below
    }
  }

  const child = spawn(process.execPath, [runnerPath, jobPath], {
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1'
    }
  })
  child.unref()
}

export function registerHandlers(
  orca: OrcaWorkerApi,
  options: {
    dataDir?: string
    spawnDetached?: (jobPath: string) => void
  } = {}
): void {
  const getDataDir = () => options.dataDir ?? process.env.ORCA_CHAT_MOVER_DATA_DIR
  const getStatusPath = () => {
    const paths = resolveOrcaPaths(getDataDir())
    return join(paths.backupsDir, 'last-job.json')
  }

  const readVisibleLastJob = async (): Promise<LastJobStatus | null> => {
    const last = readLastJobStatus(getStatusPath())
    if (!last) return null
    const dismissed = await orca.storage.get(DISMISSED_JOB_KEY)
    if (dismissed === last.jobId && last.status !== 'running') {
      return null
    }
    return last
  }

  const spawnDetachedRunner = (jobPath: string) => {
    if (options.spawnDetached) {
      options.spawnDetached(jobPath)
      return
    }
    launchRunnerProcess(getRunnerScriptPath(), jobPath)
  }

  orca.panels.handle('state.scan', async () => {
    const state = scanOrcaState(getDataDir())
    const lastJob = await readVisibleLastJob()
    return { state, lastJob }
  })

  orca.panels.handle('move.preview', async ({ request }) => {
    const plan = previewMove(getDataDir(), request as MoveRequest)
    return { plan }
  })

  orca.panels.handle('move.execute', async ({ request, restartOrca = true }) => {
    const dataDir = getDataDir()
    const state = scanOrcaState(dataDir)
    const plan = previewMove(dataDir, request as MoveRequest)
    const jobId = randomUUID()
    const paths = resolveOrcaPaths(dataDir)
    const statusPath = getStatusPath()

    if (!state.orcaRunning) {
      const result = applyMovePlan(dataDir, request as MoveRequest)
      const nextState = scanOrcaState(dataDir)
      const jobRecord: LastJobStatus = {
        jobId,
        action: 'move',
        status: 'completed',
        step: 'done',
        startedAt: Date.now(),
        finishedAt: Date.now(),
        result
      }
      mkdirSync(paths.backupsDir, { recursive: true })
      writeFileSync(statusPath, JSON.stringify(jobRecord, null, 2))
      orca.panels.post('state.updated', { state: nextState, lastJob: jobRecord })
      return {
        mode: 'inline',
        jobId,
        status: 'completed',
        message: `${plan.summary} completed cleanly (backup ${result.backupId}).`,
        result
      }
    }

    mkdirSync(paths.backupsDir, { recursive: true })
    const jobPath = join(paths.backupsDir, `pending-job-${jobId}.json`)
    writeFileSync(
      jobPath,
      JSON.stringify(
        {
          jobId,
          action: 'move',
          orcaDataDir: paths.dataDir,
          statusPath,
          request,
          restartOrca,
          appPath: '/Applications/Orca.app'
        },
        null,
        2
      )
    )
    orca.log(`Launching detached Chat Mover job ${jobId}: ${plan.summary}`)
    spawnDetachedRunner(jobPath)

    return {
      mode: 'detached',
      jobId,
      status: 'stopping-orca',
      message: `Restarting Orca to safely apply: ${plan.summary}. A full backup will be saved first.`
    }
  })

  orca.panels.handle('move.previewBatch', async ({ requests }) => {
    const batch = previewBatchMove(getDataDir(), requests as MoveRequest[])
    return { batch }
  })

  orca.panels.handle('move.executeBatch', async ({ requests, restartOrca = true }) => {
    const dataDir = getDataDir()
    const state = scanOrcaState(dataDir)
    const batch = previewBatchMove(dataDir, requests as MoveRequest[])
    const jobId = randomUUID()
    const paths = resolveOrcaPaths(dataDir)
    const statusPath = getStatusPath()

    if (!state.orcaRunning) {
      const result = applyBatchMovePlan(dataDir, requests as MoveRequest[])
      const nextState = scanOrcaState(dataDir)
      const jobRecord: LastJobStatus = {
        jobId,
        action: 'batch-move',
        status: 'completed',
        step: 'done',
        startedAt: Date.now(),
        finishedAt: Date.now(),
        result
      }
      mkdirSync(paths.backupsDir, { recursive: true })
      writeFileSync(statusPath, JSON.stringify(jobRecord, null, 2))
      orca.panels.post('state.updated', { state: nextState, lastJob: jobRecord })
      return {
        mode: 'inline',
        jobId,
        status: 'completed',
        message: `${batch.summary} completed cleanly (backup ${result.backupId}).`,
        result
      }
    }

    mkdirSync(paths.backupsDir, { recursive: true })
    const jobPath = join(paths.backupsDir, `pending-batch-${jobId}.json`)
    writeFileSync(
      jobPath,
      JSON.stringify(
        {
          jobId,
          action: 'batch-move',
          orcaDataDir: paths.dataDir,
          statusPath,
          requests,
          restartOrca,
          appPath: '/Applications/Orca.app'
        },
        null,
        2
      )
    )
    orca.log(`Launching detached Chat Mover batch job ${jobId}: ${batch.summary}`)
    spawnDetachedRunner(jobPath)

    return {
      mode: 'detached',
      jobId,
      status: 'stopping-orca',
      message: `Restarting Orca to safely apply: ${batch.summary}. A single backup will be saved first.`
    }
  })

  orca.panels.handle('backup.restore', async ({ backupId, restartOrca = true }) => {
    const dataDir = getDataDir()
    const state = scanOrcaState(dataDir)
    const jobId = randomUUID()
    const paths = resolveOrcaPaths(dataDir)
    const statusPath = getStatusPath()

    if (!state.backups.some((b) => b.id === backupId)) {
      throw Object.assign(new Error(`Backup not found: ${backupId}`), { code: 'invalid_params' })
    }

    if (!state.orcaRunning) {
      const result = restoreBackup(dataDir, backupId)
      const nextState = scanOrcaState(dataDir)
      const jobRecord: LastJobStatus = {
        jobId,
        action: 'restore',
        status: 'completed',
        step: 'done',
        startedAt: Date.now(),
        finishedAt: Date.now(),
        result
      }
      mkdirSync(paths.backupsDir, { recursive: true })
      writeFileSync(statusPath, JSON.stringify(jobRecord, null, 2))
      orca.panels.post('state.updated', { state: nextState, lastJob: jobRecord })
      return {
        mode: 'inline',
        jobId,
        status: 'completed',
        message: `Restored backup ${backupId}.`,
        result
      }
    }

    mkdirSync(paths.backupsDir, { recursive: true })
    const jobPath = join(paths.backupsDir, `pending-restore-${jobId}.json`)
    writeFileSync(
      jobPath,
      JSON.stringify(
        {
          jobId,
          action: 'restore',
          orcaDataDir: paths.dataDir,
          statusPath,
          backupId,
          restartOrca,
          appPath: '/Applications/Orca.app'
        },
        null,
        2
      )
    )
    orca.log(`Launching detached backup restore job ${jobId} for ${backupId}`)
    spawnDetachedRunner(jobPath)

    return {
      mode: 'detached',
      jobId,
      status: 'stopping-orca',
      message: `Restarting Orca to restore backup ${backupId}.`
    }
  })

  orca.panels.handle('job.dismiss', async () => {
    const last = readLastJobStatus(getStatusPath())
    if (last?.jobId) {
      await orca.storage.set(DISMISSED_JOB_KEY, last.jobId)
    } else if (existsSync(getStatusPath())) {
      rmSync(getStatusPath(), { force: true })
    }
    return { ok: true }
  })

  // Cross-computer bundle & SSH handlers
  orca.panels.handle('bundle.export', async (input) => {
    return exportChatBundle(getDataDir(), input)
  })

  orca.panels.handle('bundle.listLocal', async () => {
    return { files: listLocalBundleFiles() }
  })

  orca.panels.handle('bundle.inspect', async ({ bundlePath }) => {
    return inspectChatBundle(bundlePath)
  })

  orca.panels.handle('bundle.import', async (input) => {
    const dataDir = getDataDir()
    const state = scanOrcaState(dataDir)
    const inspected = inspectChatBundle(input.bundlePath)
    const jobId = randomUUID()
    const paths = resolveOrcaPaths(dataDir)
    const statusPath = getStatusPath()
    const restartOrca = input.restartOrca ?? true

    if (!state.orcaRunning) {
      const result = importChatBundle(dataDir, {
        bundlePath: input.bundlePath,
        targetRepoId: input.targetRepoId,
        targetWorktreeId: input.targetWorktreeId,
        newDisplayName: input.newDisplayName,
        importAsCopy: input.importAsCopy
      })
      const nextState = scanOrcaState(dataDir)
      const jobRecord: LastJobStatus = {
        jobId,
        action: 'import-bundle',
        status: 'completed',
        step: 'done',
        startedAt: Date.now(),
        finishedAt: Date.now(),
        result
      }
      mkdirSync(paths.backupsDir, { recursive: true })
      writeFileSync(statusPath, JSON.stringify(jobRecord, null, 2))
      orca.panels.post('state.updated', { state: nextState, lastJob: jobRecord })
      return {
        mode: 'inline',
        jobId,
        status: 'completed',
        message: `Imported "${result.displayName}" into "${result.targetRepoName}" (backup ${result.backupId}).`,
        result
      }
    }

    mkdirSync(paths.backupsDir, { recursive: true })
    const jobPath = join(paths.backupsDir, `pending-import-${jobId}.json`)
    writeFileSync(
      jobPath,
      JSON.stringify(
        {
          jobId,
          action: 'import-bundle',
          orcaDataDir: paths.dataDir,
          statusPath,
          bundlePath: input.bundlePath,
          importOptions: {
            targetRepoId: input.targetRepoId,
            targetWorktreeId: input.targetWorktreeId,
            newDisplayName: input.newDisplayName,
            importAsCopy: input.importAsCopy
          },
          restartOrca,
          appPath: '/Applications/Orca.app'
        },
        null,
        2
      )
    )
    orca.log(
      `Launching detached bundle import ${jobId}: "${inspected.manifest.workspace.displayName}"`
    )
    spawnDetachedRunner(jobPath)

    return {
      mode: 'detached',
      jobId,
      status: 'stopping-orca',
      message: `Restarting Orca to safely import "${inspected.manifest.workspace.displayName}". A full backup will be saved first.`
    }
  })

  orca.panels.handle('remote.peers', async () => {
    return { peers: listTailscalePeers() }
  })

  orca.panels.handle('remote.inspect', async ({ sshTarget }) => {
    return inspectRemoteOrca(sshTarget)
  })

  orca.panels.handle('remote.push', async (input) => {
    orca.log(`Pushing chat ${input.sourceWorktreeId} over SSH to ${input.sshTarget}`)
    return pushChatOverSsh(getDataDir(), input)
  })
}

export default function activate(orca: OrcaWorkerApi): void {
  registerHandlers(orca)
}
