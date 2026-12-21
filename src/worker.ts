import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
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
import type { LastJobStatus, StagedJobInfo } from './protocol'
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

function hasSystemNodeWithSqlite(): boolean {
  try {
    const res = spawnSync('node', ['-e', "require('node:sqlite')"], {
      stdio: 'ignore',
      timeout: 2000
    })
    return res.status === 0
  } catch {
    return false
  }
}

function quoteShellArg(value: string): string {
  if (process.platform === 'win32') {
    return `"${value.replace(/"/g, '\\"')}"`
  }
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function buildPortableApplyCommand(runnerPath: string, jobPath: string): string {
  const execBase = basename(process.execPath).toLowerCase()
  if (execBase === 'node' || execBase === 'node.exe' || hasSystemNodeWithSqlite()) {
    return `node ${quoteShellArg(runnerPath)} ${quoteShellArg(jobPath)}`
  }
  if (process.platform === 'win32') {
    return `$env:ELECTRON_RUN_AS_NODE="1"; & ${quoteShellArg(process.execPath)} ${quoteShellArg(runnerPath)} ${quoteShellArg(jobPath)}`
  }
  return `ELECTRON_RUN_AS_NODE=1 ${quoteShellArg(process.execPath)} ${quoteShellArg(runnerPath)} ${quoteShellArg(jobPath)}`
}

export function registerHandlers(
  orca: OrcaWorkerApi,
  options: {
    dataDir?: string
  } = {}
): void {
  const getDataDir = () => options.dataDir ?? process.env.ORCA_CHAT_MOVER_DATA_DIR
  const getStatusPath = () => {
    const paths = resolveOrcaPaths(getDataDir())
    return join(paths.backupsDir, 'last-job.json')
  }
  const getStagedMetaPath = () => {
    const paths = resolveOrcaPaths(getDataDir())
    return join(paths.backupsDir, 'staged-job-meta.json')
  }
  const getStagedJobPath = () => {
    const paths = resolveOrcaPaths(getDataDir())
    return join(paths.backupsDir, 'staged-job.json')
  }

  const readVisibleLastJob = async (): Promise<LastJobStatus | null> => {
    const last = readJsonFile<LastJobStatus>(getStatusPath())
    if (!last) return null
    const dismissed = await orca.storage.get(DISMISSED_JOB_KEY)
    if (dismissed === last.jobId && last.status !== 'running') {
      return null
    }
    return last
  }

  const readStagedJob = (lastJob: LastJobStatus | null): StagedJobInfo | null => {
    const meta = readJsonFile<StagedJobInfo>(getStagedMetaPath())
    if (!meta) return null
    if (lastJob && lastJob.jobId === meta.jobId && lastJob.status === 'completed') {
      rmSync(getStagedMetaPath(), { force: true })
      rmSync(getStagedJobPath(), { force: true })
      return null
    }
    if (!existsSync(meta.jobPath)) return null
    return meta
  }

  const stageJob = (
    action: StagedJobInfo['action'],
    summary: string,
    payload: Record<string, unknown>
  ): StagedJobInfo => {
    const paths = resolveOrcaPaths(getDataDir())
    mkdirSync(paths.backupsDir, { recursive: true })
    const jobId = randomUUID()
    const jobPath = getStagedJobPath()
    const statusPath = getStatusPath()
    writeFileSync(
      jobPath,
      JSON.stringify(
        {
          jobId,
          action,
          orcaDataDir: paths.dataDir,
          statusPath,
          ...payload
        },
        null,
        2
      )
    )
    const staged: StagedJobInfo = {
      jobId,
      action,
      summary,
      jobPath,
      command: buildPortableApplyCommand(getRunnerScriptPath(), jobPath),
      createdAt: Date.now()
    }
    writeFileSync(getStagedMetaPath(), JSON.stringify(staged, null, 2))
    orca.log(`Staged Chat Mover ${action} job ${jobId}: ${summary}`)
    return staged
  }

  orca.panels.handle('state.scan', async () => {
    const state = scanOrcaState(getDataDir())
    const lastJob = await readVisibleLastJob()
    const stagedJob = readStagedJob(lastJob)
    return { state, lastJob, stagedJob }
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
      orca.panels.post('state.updated', { state: nextState, lastJob: jobRecord, stagedJob: null })
      return {
        mode: 'inline',
        jobId,
        status: 'completed',
        message: `${plan.summary} completed cleanly (backup ${result.backupId}).`,
        result
      }
    }

    const stagedJob = stageJob('move', plan.summary, { request })
    return {
      mode: 'staged',
      jobId: stagedJob.jobId,
      status: 'staged',
      stagedJob,
      message: `Staged: ${plan.summary}. Quit Orca, run the command shown, then reopen Orca.`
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
      orca.panels.post('state.updated', { state: nextState, lastJob: jobRecord, stagedJob: null })
      return {
        mode: 'inline',
        jobId,
        status: 'completed',
        message: `${batch.summary} completed cleanly (backup ${result.backupId}).`,
        result
      }
    }

    const stagedJob = stageJob('batch-move', batch.summary, { requests })
    return {
      mode: 'staged',
      jobId: stagedJob.jobId,
      status: 'staged',
      stagedJob,
      message: `Staged: ${batch.summary}. Quit Orca, run the command shown, then reopen Orca.`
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
      orca.panels.post('state.updated', { state: nextState, lastJob: jobRecord, stagedJob: null })
      return {
        mode: 'inline',
        jobId,
        status: 'completed',
        message: `Restored backup ${backupId}.`,
        result
      }
    }

    const stagedJob = stageJob('restore', `Restore backup ${backupId}`, { backupId })
    return {
      mode: 'staged',
      jobId: stagedJob.jobId,
      status: 'staged',
      stagedJob,
      message: `Staged restore of ${backupId}. Quit Orca, run the command shown, then reopen Orca.`
    }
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

  orca.panels.handle('job.clearStaged', async () => {
    rmSync(getStagedMetaPath(), { force: true })
    rmSync(getStagedJobPath(), { force: true })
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
      orca.panels.post('state.updated', { state: nextState, lastJob: jobRecord, stagedJob: null })
      return {
        mode: 'inline',
        jobId,
        status: 'completed',
        message: `Imported "${result.displayName}" into "${result.targetRepoName}" (backup ${result.backupId}).`,
        result
      }
    }

    const summary = `Import "${inspected.manifest.workspace.displayName}"`
    const stagedJob = stageJob('import-bundle', summary, {
      bundlePath: input.bundlePath,
      importOptions: {
        targetRepoId: input.targetRepoId,
        targetWorktreeId: input.targetWorktreeId,
        newDisplayName: input.newDisplayName,
        importAsCopy: input.importAsCopy
      }
    })
    return {
      mode: 'staged',
      jobId: stagedJob.jobId,
      status: 'staged',
      stagedJob,
      message: `Staged import of "${inspected.manifest.workspace.displayName}". Quit Orca, run the command shown, then reopen Orca.`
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
