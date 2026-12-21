import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { importChatBundle } from './bundle.mjs'
import {
  applyBatchMovePlan,
  applyMovePlan,
  detectRunningOrca,
  resolveOrcaPaths,
  restoreBackup
} from './migrator.mjs'

function writeStatus(statusPath, payload) {
  mkdirSync(dirname(statusPath), { recursive: true })
  writeFileSync(statusPath, JSON.stringify({ ...payload, updatedAt: Date.now() }, null, 2))
}

/**
 * Pure, platform-independent job runner: applies a staged move, batch-move,
 * bundle import, or backup restore once Orca is stopped.
 */
export async function runJob(jobPath) {
  const job = JSON.parse(readFileSync(jobPath, 'utf8'))
  const paths = resolveOrcaPaths(job.orcaDataDir)
  const statusPath = job.statusPath || join(paths.backupsDir, 'last-job.json')
  const startedAt = Date.now()

  try {
    const running = detectRunningOrca(paths)
    if (running.running && job.allowWhileRunning !== true) {
      throw new Error(
        `Orca is currently running (PID ${running.pids.join(', ')}). Quit Orca first, then re-run this command.`
      )
    }

    writeStatus(statusPath, {
      jobId: job.jobId,
      action: job.action,
      status: 'running',
      step: 'migrating-databases',
      startedAt
    })

    let result
    if (job.action === 'restore') {
      result = restoreBackup(job.orcaDataDir, job.backupId, {
        allowWhileRunning: job.allowWhileRunning === true
      })
    } else if (job.action === 'import-bundle') {
      result = importChatBundle(job.orcaDataDir, {
        bundlePath: job.bundlePath,
        ...job.importOptions,
        allowWhileRunning: job.allowWhileRunning === true
      })
    } else if (job.action === 'batch-move') {
      result = applyBatchMovePlan(job.orcaDataDir, job.requests, {
        allowWhileRunning: job.allowWhileRunning === true
      })
    } else {
      result = applyMovePlan(job.orcaDataDir, job.request, {
        allowWhileRunning: job.allowWhileRunning === true
      })
    }

    writeStatus(statusPath, {
      jobId: job.jobId,
      action: job.action,
      status: 'completed',
      step: 'done',
      startedAt,
      finishedAt: Date.now(),
      result
    })
    return result
  } catch (err) {
    writeStatus(statusPath, {
      jobId: job.jobId,
      action: job.action,
      status: 'error',
      step: 'failed',
      startedAt,
      finishedAt: Date.now(),
      error: err instanceof Error ? err.message : String(err)
    })
    throw err
  }
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'))
if (isMain || process.argv[1]?.endsWith('detached-runner.mjs')) {
  const jobPath = process.argv[2]
  if (!jobPath) {
    console.error('Usage: node detached-runner.mjs <job.json>')
    process.exit(1)
  }
  runJob(jobPath)
    .then((result) => {
      console.log('Chat Mover completed cleanly:', JSON.stringify(result.backupId ?? result))
    })
    .catch((err) => {
      console.error('Chat Mover failed:', err instanceof Error ? err.message : String(err))
      process.exit(1)
    })
}
