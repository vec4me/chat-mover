import { spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { importChatBundle } from './bundle.mjs'
import {
  applyBatchMovePlan,
  applyMovePlan,
  detectRunningOrca,
  isProcessAlive,
  resolveOrcaPaths,
  restoreBackup
} from './migrator.mjs'

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function writeStatus(statusPath, payload) {
  mkdirSync(dirname(statusPath), { recursive: true })
  writeFileSync(statusPath, JSON.stringify({ ...payload, updatedAt: Date.now() }, null, 2))
}

function captureLinuxGuiEnv(pids) {
  const env = {}
  if (process.platform !== 'linux') return env
  const want = new Set([
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
    'XAUTHORITY'
  ])
  for (const pid of pids) {
    try {
      const raw = readFileSync(`/proc/${pid}/environ`, 'utf8')
      for (const entry of raw.split('\0')) {
        const eq = entry.indexOf('=')
        if (eq <= 0) continue
        const key = entry.slice(0, eq)
        if (want.has(key) && !env[key]) {
          env[key] = entry.slice(eq + 1)
        }
      }
      if (env.DISPLAY || env.WAYLAND_DISPLAY) break
    } catch {
      // ignore unreadable /proc entry
    }
  }
  return env
}

function captureOrcaExecPath(pids) {
  for (const pid of pids) {
    if (process.platform === 'linux') {
      try {
        const target = readlinkSync(`/proc/${pid}/exe`)
        if (target && existsSync(target)) return target
      } catch {
        // ignore
      }
    }
    try {
      const cmd = process.platform === 'win32' ? 'where' : 'ps'
      if (cmd === 'ps') {
        const res = spawnSync('ps', ['-p', String(pid), '-o', 'comm='], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore']
        })
        const p = res.stdout?.trim()
        if (p && existsSync(p)) return p
      }
    } catch {
      // ignore
    }
  }
  return null
}

function resolveOrcaCli(preferredCli) {
  const home = homedir()
  const candidates = [
    preferredCli,
    process.env.ORCA_CLI_COMMAND,
    join(home, '.local', 'bin', process.platform === 'win32' ? 'orca.exe' : 'orca'),
    join(home, '.config', 'orca', 'linux-orca-cli-shim', 'orca'),
    '/Applications/Orca.app/Contents/Resources/bin/orca',
    process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe')
      : null
  ].filter(Boolean)

  for (const cand of candidates) {
    if (existsSync(cand)) return cand
  }

  try {
    const lookup = process.platform === 'win32' ? 'where' : 'which'
    const res = spawnSync(lookup, ['orca'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    })
    const first = res.stdout?.trim().split(/\r?\n/)[0]?.trim()
    if (first && existsSync(first)) return first
  } catch {
    // ignore
  }
  return null
}

async function stopOrcaPortably(paths, { skipProcessControl = false } = {}) {
  let running = detectRunningOrca(paths)
  if (skipProcessControl || !running.running) {
    return { wasRunning: false, guiEnv: {}, orcaExecPath: null }
  }
  if (running.role === 'serve') {
    throw new Error(
      'Orca is running in supervised "serve" mode (orcad.lock role="serve"). Stop the Orca serve supervisor before migrating databases so it does not auto-respawn mid-write.'
    )
  }

  const guiEnv = captureLinuxGuiEnv(running.pids)
  const orcaExecPath = captureOrcaExecPath(running.pids)

  const sendTerminate = (pids) => {
    for (const pid of pids) {
      if (isProcessAlive(pid)) {
        try {
          process.kill(pid, 'SIGTERM')
        } catch {
          // ignore
        }
      }
    }
  }

  sendTerminate(running.pids)
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    running = detectRunningOrca(paths)
    if (!running.running) {
      await sleep(350)
      return { wasRunning: true, guiEnv, orcaExecPath }
    }
    await sleep(250)
  }

  // Second SIGTERM wave in case shutdown was still flushing
  sendTerminate(running.pids)
  const graceDeadline = Date.now() + 5_000
  while (Date.now() < graceDeadline) {
    running = detectRunningOrca(paths)
    if (!running.running) {
      await sleep(350)
      return { wasRunning: true, guiEnv, orcaExecPath }
    }
    await sleep(250)
  }

  throw new Error(
    `Timed out waiting for Orca (PID ${running.pids.join(', ')}) to exit before DB migration.`
  )
}

function relaunchOrcaPortably({ orcaCliCommand, orcaExecPath, guiEnv }) {
  const env = { ...process.env, ...guiEnv }
  delete env.ELECTRON_RUN_AS_NODE

  const cli = resolveOrcaCli(orcaCliCommand)
  if (cli) {
    const child = spawn(cli, ['open'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(cli),
      env
    })
    child.unref()
    return true
  }

  if (orcaExecPath && existsSync(orcaExecPath)) {
    const child = spawn(orcaExecPath, [], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env
    })
    child.unref()
    return true
  }

  return false
}

/**
 * Platform-independent runner:
 * - If Orca is stopped, runs immediately without restarting Orca.
 * - If Orca is running, stops it portably via SIGTERM, runs the SQLite migration/import,
 *   and reopens it portably via `orca open`.
 */
export async function runJob(jobPath) {
  const job = JSON.parse(readFileSync(jobPath, 'utf8'))
  const paths = resolveOrcaPaths(job.orcaDataDir)
  const statusPath = job.statusPath || join(paths.backupsDir, 'last-job.json')
  const startedAt = Date.now()
  let stopMeta = { wasRunning: false, guiEnv: {}, orcaExecPath: null }

  try {
    writeStatus(statusPath, {
      jobId: job.jobId,
      action: job.action,
      status: 'running',
      step: 'stopping-orca',
      startedAt
    })

    // Small pause so any in-flight IPC reply to the plugin panel finishes cleanly before exit
    await sleep(350)

    stopMeta = await stopOrcaPortably(paths, {
      skipProcessControl: job.skipProcessControl === true
    })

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
        allowWhileRunning: job.skipProcessControl === true
      })
    } else if (job.action === 'import-bundle') {
      result = importChatBundle(job.orcaDataDir, {
        bundlePath: job.bundlePath,
        ...job.importOptions,
        allowWhileRunning: job.skipProcessControl === true
      })
    } else if (job.action === 'batch-move') {
      result = applyBatchMovePlan(job.orcaDataDir, job.requests, {
        allowWhileRunning: job.skipProcessControl === true
      })
    } else {
      result = applyMovePlan(job.orcaDataDir, job.request, {
        allowWhileRunning: job.skipProcessControl === true
      })
    }

    let restartedOrca = false
    if (job.restartOrca !== false && stopMeta.wasRunning) {
      writeStatus(statusPath, {
        jobId: job.jobId,
        action: job.action,
        status: 'running',
        step: 'restarting-orca',
        startedAt,
        result
      })
      restartedOrca = relaunchOrcaPortably({
        orcaCliCommand: job.orcaCliCommand,
        orcaExecPath: stopMeta.orcaExecPath,
        guiEnv: stopMeta.guiEnv
      })
    }

    writeStatus(statusPath, {
      jobId: job.jobId,
      action: job.action,
      status: 'completed',
      step: 'done',
      startedAt,
      finishedAt: Date.now(),
      restartedOrca,
      result
    })
    return { ...result, restartedOrca }
  } catch (err) {
    if (job.restartOrca !== false && stopMeta.wasRunning && !detectRunningOrca(paths).running) {
      try {
        relaunchOrcaPortably({
          orcaCliCommand: job.orcaCliCommand,
          orcaExecPath: stopMeta.orcaExecPath,
          guiEnv: stopMeta.guiEnv
        })
      } catch {
        // ignore relaunch error during failure cleanup
      }
    }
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
  } finally {
    if (job.cleanupJobFile === true || basename(jobPath).startsWith('pending-job-')) {
      try {
        rmSync(jobPath, { force: true })
      } catch {
        // ignore cleanup error
      }
    }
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
