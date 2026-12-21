import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  deleteBackup,
  previewBatchMove,
  previewMove,
  pruneBackups,
  resolveOrcaPaths,
  restoreBackup,
  scanOrcaState,
  type MoveRequest
} from './migrator.mjs'
import type { LastJobStatus } from './protocol'
import { inspectRemoteOrca, listTailscalePeers, pushChatOverSsh } from './remote-ssh.mjs'

const DISMISSED_JOB_KEY = 'dismissedJobId'

function readJsonFile<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T
  } catch {
    return null
  }
}

function getRunnerScriptPath(): string {
  return fileURLToPath(new URL('./detached-runner.mjs', import.meta.url))
}

function defaultSpawnDetached(jobPath: string): void {
  const runnerPath = getRunnerScriptPath()
  const child = spawn(process.execPath, [runnerPath, jobPath], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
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
  const spawnDetached = options.spawnDetached ?? defaultSpawnDetached

  const getStatusPath = () => {
    const paths = resolveOrcaPaths(getDataDir())
    return join(paths.backupsDir, 'last-job.json')
  }

  const readVisibleLastJob = async (): Promise<LastJobStatus | null> => {
    const last = readJsonFile<LastJobStatus>(getStatusPath())
    if (!last) return null
    const dismissed = await orca.storage.get(DISMISSED_JOB_KEY)
    if (dismissed === last.jobId) {
      return null
    }
    return last
  }

  const enqueueDetachedJob = async (
    action: LastJobStatus['action'],
    summary: string,
    payload: Record<string, unknown>,
    orcaRole?: string | null
  ): Promise<string> => {
    if (orcaRole === 'serve') {
      throw Object.assign(
        new Error(
          'Orca is running in supervised "serve" mode. Stop the Orca serve supervisor before running DB migrations so it does not auto-respawn mid-write.'
        ),
        { code: 'conflict' }
      )
    }
    const paths = resolveOrcaPaths(getDataDir())
    mkdirSync(paths.backupsDir, { recursive: true })
    const jobId = randomUUID()
    const jobPath = join(paths.backupsDir, `pending-job-${jobId.slice(0, 8)}.json`)
    const statusPath = getStatusPath()
    const jobRecord: LastJobStatus = {
      jobId,
      action,
      status: 'running',
      step: 'stopping-orca',
      startedAt: Date.now()
    }
    writeFileSync(statusPath, JSON.stringify(jobRecord, null, 2))
    writeFileSync(
      jobPath,
      JSON.stringify(
        {
          jobId,
          action,
          orcaDataDir: paths.dataDir,
          statusPath,
          orcaCliCommand: process.env.ORCA_CLI_COMMAND || undefined,
          restartOrca: true,
          ...payload
        },
        null,
        2
      )
    )
    await orca.storage.set(DISMISSED_JOB_KEY, '')
    orca.log(`Launching portable detached Chat Mover job ${jobId}: ${summary}`)
    spawnDetached(jobPath)
    return jobId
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

  orca.panels.handle('move.execute', async ({ request }) => {
    const dataDir = getDataDir()
    const state = scanOrcaState(dataDir)
    const plan = previewMove(dataDir, request as MoveRequest)
    const paths = resolveOrcaPaths(dataDir)
    const statusPath = getStatusPath()

    if (!state.orcaRunning) {
      const jobId = randomUUID()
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

    const jobId = await enqueueDetachedJob('move', plan.summary, { request }, state.orcaRole)
    return {
      mode: 'detached',
      jobId,
      status: 'stopping-orca',
      message: `Restarting Orca cleanly to apply: ${plan.summary}.`
    }
  })

  orca.panels.handle('move.previewBatch', async ({ requests }) => {
    const batch = previewBatchMove(getDataDir(), requests as MoveRequest[])
    return { batch }
  })

  orca.panels.handle('move.executeBatch', async ({ requests }) => {
    const dataDir = getDataDir()
    const state = scanOrcaState(dataDir)
    const batch = previewBatchMove(dataDir, requests as MoveRequest[])
    const paths = resolveOrcaPaths(dataDir)
    const statusPath = getStatusPath()

    if (!state.orcaRunning) {
      const jobId = randomUUID()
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

    const jobId = await enqueueDetachedJob('batch-move', batch.summary, { requests }, state.orcaRole)
    return {
      mode: 'detached',
      jobId,
      status: 'stopping-orca',
      message: `Restarting Orca cleanly to apply: ${batch.summary}.`
    }
  })

  orca.panels.handle('backup.restore', async ({ backupId }) => {
    const dataDir = getDataDir()
    const state = scanOrcaState(dataDir)
    const paths = resolveOrcaPaths(dataDir)
    const statusPath = getStatusPath()

    if (!state.backups.some((b) => b.id === backupId)) {
      throw Object.assign(new Error(`Backup not found: ${backupId}`), { code: 'invalid_params' })
    }

    if (!state.orcaRunning) {
      const jobId = randomUUID()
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

    const jobId = await enqueueDetachedJob(
      'restore',
      `Restore backup ${backupId}`,
      { backupId },
      state.orcaRole
    )
    return {
      mode: 'detached',
      jobId,
      status: 'stopping-orca',
      message: `Restarting Orca cleanly to restore backup ${backupId}.`
    }
  })

  orca.panels.handle('backup.delete', async ({ backupId }) => {
    return deleteBackup(getDataDir(), backupId)
  })

  orca.panels.handle('backup.prune', async ({ keepCount }) => {
    return pruneBackups(getDataDir(), keepCount)
  })

  orca.panels.handle('job.dismiss', async () => {
    const last = readJsonFile<LastJobStatus>(getStatusPath())
    if (last?.jobId) {
      await orca.storage.set(DISMISSED_JOB_KEY, last.jobId)
    } else if (existsSync(getStatusPath())) {
      rmSync(getStatusPath(), { force: true })
    }
    return { ok: true }
  })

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
    const paths = resolveOrcaPaths(dataDir)
    const statusPath = getStatusPath()

    if (!state.orcaRunning) {
      const jobId = randomUUID()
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

    const summary = `Import "${inspected.manifest.workspace.displayName}"`
    const jobId = await enqueueDetachedJob(
      'import-bundle',
      summary,
      {
        bundlePath: input.bundlePath,
        importOptions: {
          targetRepoId: input.targetRepoId,
          targetWorktreeId: input.targetWorktreeId,
          newDisplayName: input.newDisplayName,
          importAsCopy: input.importAsCopy
        }
      },
      state.orcaRole
    )
    return {
      mode: 'detached',
      jobId,
      status: 'stopping-orca',
      message: `Restarting Orca cleanly to import "${inspected.manifest.workspace.displayName}".`
    }
  })

  orca.panels.handle('remote.peers', async () => {
    return { peers: listTailscalePeers() }
  })

  orca.panels.handle('remote.inspect', async ({ sshTarget }) => {
    return await inspectRemoteOrca(sshTarget)
  })

  orca.panels.handle('remote.push', async (input) => {
    orca.log(`Pushing chat ${input.sourceWorktreeId} over SSH to ${input.sshTarget}`)
    return await pushChatOverSsh(getDataDir(), input)
  })
}

export default function activate(orca: OrcaWorkerApi): void {
  registerHandlers(orca)
}
