import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { importChatBundle } from './bundle.mjs'
import {
  applyBatchMovePlan,
  applyMovePlan,
  defaultOrcaDataDir,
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

function isLaunchAgentLoaded(label) {
  if (process.platform !== 'darwin') return false
  try {
    execFileSync('launchctl', ['list', label], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function bootoutLaunchAgent(label, plistPath) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  if (uid !== null) {
    const res = spawnSync('launchctl', ['bootout', `gui/${uid}/${label}`], { stdio: 'ignore' })
    if (res.status === 0) return true
  }
  if (existsSync(plistPath)) {
    const res = spawnSync('launchctl', ['unload', plistPath], { stdio: 'ignore' })
    if (res.status === 0) return true
  }
  return false
}

function bootstrapLaunchAgent(plistPath) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  if (uid !== null && existsSync(plistPath)) {
    const res = spawnSync('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { stdio: 'ignore' })
    if (res.status === 0) return true
  }
  if (existsSync(plistPath)) {
    const res = spawnSync('launchctl', ['load', plistPath], { stdio: 'ignore' })
    if (res.status === 0) return true
  }
  return false
}

function isLiveDefaultDataDir(dataDir) {
  const a = resolve(dataDir)
  const b = resolve(defaultOrcaDataDir())
  if (process.platform === 'darwin' || process.platform === 'win32') {
    return a.toLowerCase() === b.toLowerCase()
  }
  return a === b
}

function detectLinuxUserOrcaService() {
  if (process.platform !== 'linux') return null
  try {
    const out = execFileSync(
      'systemctl',
      ['--user', 'list-units', '--type=service', '--state=running', '--no-legend', '--plain'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    )
    for (const line of out.split('\n')) {
      const unit = line.trim().split(/\s+/)[0]
      if (unit && unit.toLowerCase().includes('orca')) return unit
    }
  } catch {
    // ignore
  }
  return null
}

async function stopOrcaCleanly(paths, options = {}) {
  const label = 'com.stablyai.orca.serve'
  const plistPath = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`)
  if (options.skipProcessControl || !isLiveDefaultDataDir(paths.dataDir)) {
    return { hadLaunchAgent: false, plistPath, linuxService: null }
  }

  const hadLaunchAgent = isLaunchAgentLoaded(label)
  const linuxService = detectLinuxUserOrcaService()

  if (hadLaunchAgent) {
    bootoutLaunchAgent(label, plistPath)
  }
  if (linuxService) {
    spawnSync('systemctl', ['--user', 'stop', linuxService], { stdio: 'ignore' })
  }

  let running = detectRunningOrca(paths)
  if (running.running && process.platform === 'darwin') {
    spawnSync('osascript', ['-e', 'tell application "Orca" to quit'], { stdio: 'ignore' })
  } else if (running.running && process.platform === 'linux') {
    for (const pid of running.pids) {
      if (isProcessAlive(pid)) {
        try {
          process.kill(pid, 'SIGTERM')
        } catch {
          // ignore
        }
      }
    }
  }

  const gracefulDeadline = Date.now() + 12_000
  while (Date.now() < gracefulDeadline) {
    running = detectRunningOrca(paths)
    if (!running.running) {
      await sleep(400)
      return { hadLaunchAgent, plistPath, linuxService }
    }
    await sleep(300)
  }

  // Send SIGTERM to remaining Orca PIDs
  for (const pid of running.pids) {
    if (isProcessAlive(pid)) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        // ignore
      }
    }
  }

  const termDeadline = Date.now() + 10_000
  while (Date.now() < termDeadline) {
    running = detectRunningOrca(paths)
    if (!running.running) {
      await sleep(400)
      return { hadLaunchAgent, plistPath, linuxService }
    }
    await sleep(300)
  }

  throw new Error(
    `Timed out waiting for Orca (PID ${running.pids.join(', ')}) to exit before DB migration.`
  )
}

async function relaunchOrca({ hadLaunchAgent, plistPath, linuxService, appPath, paths }) {
  if (hadLaunchAgent) {
    bootstrapLaunchAgent(plistPath)
    // Give the supervised service up to 5s to acquire the profile lock before activating the window
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      if (paths && detectRunningOrca(paths).running) break
      await sleep(250)
    }
  }
  if (linuxService) {
    spawnSync('systemctl', ['--user', 'start', linuxService], { stdio: 'ignore' })
    return
  }
  if (process.platform === 'darwin') {
    const targetApp = appPath && existsSync(appPath) ? appPath : '/Applications/Orca.app'
    if (existsSync(targetApp)) {
      spawnSync('open', ['-a', targetApp], { stdio: 'ignore' })
      return
    }
  }
  const child = spawn('orca', ['open'], { detached: true, stdio: 'ignore' })
  child.unref()
}

export async function runJob(jobPath) {
  const job = JSON.parse(readFileSync(jobPath, 'utf8'))
  const paths = resolveOrcaPaths(job.orcaDataDir)
  const statusPath = job.statusPath || join(paths.backupsDir, 'last-job.json')
  const startedAt = Date.now()

  let stopMeta = {
    hadLaunchAgent: false,
    plistPath: join(homedir(), 'Library', 'LaunchAgents', 'com.stablyai.orca.serve.plist'),
    linuxService: null
  }
  let wasRunning = false

  try {
    writeStatus(statusPath, {
      jobId: job.jobId,
      action: job.action,
      status: 'running',
      step: 'stopping-orca',
      startedAt
    })

    // Small pause so any in-flight IPC reply to the plugin panel finishes before Orca exits
    await sleep(500)

    wasRunning = detectRunningOrca(paths).running
    stopMeta = await stopOrcaCleanly(paths, { skipProcessControl: job.skipProcessControl === true })

    writeStatus(statusPath, {
      jobId: job.jobId,
      action: job.action,
      status: 'running',
      step: 'migrating-databases',
      startedAt
    })

    let result
    if (job.action === 'restore') {
      result = restoreBackup(job.orcaDataDir, job.backupId)
    } else if (job.action === 'import-bundle') {
      result = importChatBundle(job.orcaDataDir, {
        bundlePath: job.bundlePath,
        ...job.importOptions
      })
    } else if (job.action === 'batch-move') {
      result = applyBatchMovePlan(job.orcaDataDir, job.requests)
    } else {
      result = applyMovePlan(job.orcaDataDir, job.request)
    }

    if (job.restartOrca !== false && (wasRunning || job.action !== 'import-bundle')) {
      writeStatus(statusPath, {
        jobId: job.jobId,
        action: job.action,
        status: 'running',
        step: 'restarting-orca',
        startedAt,
        result
      })
      await relaunchOrca({ ...stopMeta, appPath: job.appPath, paths })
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
  } catch (err) {
    // Attempt to relaunch Orca if we stopped it and failed
    if (job.restartOrca !== false && !detectRunningOrca(paths).running) {
      try {
        await relaunchOrca({ ...stopMeta, appPath: job.appPath, paths })
      } catch {
        // ignore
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
  }
}

// Execute directly when invoked as CLI script
const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'))
if (isMain || process.argv[1]?.endsWith('detached-runner.mjs')) {
  const jobPath = process.argv[2]
  if (!jobPath) {
    console.error('Usage: detached-runner.mjs <job.json>')
    process.exit(1)
  }
  runJob(jobPath).catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
