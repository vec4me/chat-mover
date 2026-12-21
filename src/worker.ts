import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  applyMovePlan,
  previewMove,
  resolveOrcaPaths,
  restoreBackup,
  scanOrcaState,
  type MoveRequest
} from './migrator.mjs'
import type { LastJobStatus } from './protocol'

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

export function createWorkerOptions(overrides?: {
  dataDir?: string
  spawnDetached?: (jobPath: string) => void
}) {
  return overrides ?? {}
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
    const runnerPath = getRunnerScriptPath()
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
    // Validate plan before launching anything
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
}

export default function activate(orca: OrcaWorkerApi): void {
  registerHandlers(orca)
}
