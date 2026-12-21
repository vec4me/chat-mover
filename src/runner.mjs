import { spawn, spawnSync } from "node:child_process"
import {
   existsSync,
   mkdirSync,
   readFileSync,
   readlinkSync,
   rmSync,
   writeFileSync
} from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import {
   applyBatchMovePlan,
   applyMovePlan,
   detectRunningOrca,
   isProcessAlive,
   removeLocalSource,
   resolveOrcaPaths,
   restoreBackup
} from "./sqlite.mjs"
import { importChatBundle } from "./transfer.mjs"

function sleep(ms) {
   return new Promise((resolve) => setTimeout(resolve, ms))
}

function writeStatus(statusPath, payload) {
   mkdirSync(dirname(statusPath), { recursive: true })
   writeFileSync(statusPath, JSON.stringify({ ...payload, updatedAt: Date.now() }, null, 3))
}

function captureLinuxGuiEnv(pids) {
   const env = {}
   if (process.platform !== "linux") return env
   const want = new Set([
      "DISPLAY",
      "WAYLAND_DISPLAY",
      "XDG_RUNTIME_DIR",
      "DBUS_SESSION_BUS_ADDRESS",
      "XAUTHORITY"
   ])
   for (const pid of pids) {
      try {
         const raw = readFileSync(`/proc/${pid}/environ`, "utf8")
         for (const entry of raw.split("\0")) {
            const eq = entry.indexOf("=")
            if (eq <= 0) continue
            const key = entry.slice(0, eq)
            if (want.has(key)&&!env[key]) {
               env[key] = entry.slice(eq + 1)
            }
         }
         if (env.DISPLAY||env.WAYLAND_DISPLAY) break
      } catch {
         // ignore unreadable /proc entry
      }
   }
   return env
}

function captureOrcaExecPath(pids) {
   for (const pid of pids) {
      if (process.platform === "linux") {
         try {
            const target = readlinkSync(`/proc/${pid}/exe`)
            if (target&&existsSync(target)) return target
         } catch {
            // try ps fallback
         }
      }
      try {
         if (process.platform !== "win32") {
            const res = spawnSync("ps", ["-p", String(pid), "-o", "comm="], {
               encoding: "utf8",
               stdio: ["ignore", "pipe", "ignore"]
            })
            const p = res.stdout?.trim()
            if (p&&existsSync(p)) return p
         }
      } catch {
         // ignore unreadable process metadata
      }
   }
   return null
}

function resolveOrcaCli(preferredCli) {
   const home = homedir()
   const candidates = [
      preferredCli,
      process.env.ORCA_CLI_COMMAND,
      join(home, ".local", "bin", process.platform === "win32" ? "orca.exe" : "orca"),
      join(home, ".config", "orca", "linux-orca-cli-shim", "orca"),
      "/Applications/Orca.app/Contents/Resources/bin/orca",
      process.env.LOCALAPPDATA
         ? join(process.env.LOCALAPPDATA, "Programs", "Orca", "resources", "bin", "orca.exe")
         : null
   ].filter(Boolean)

   for (const cand of candidates) {
      if (existsSync(cand)) return cand
   }

   try {
      const lookup = process.platform === "win32" ? "where" : "which"
      const res = spawnSync(lookup, ["orca"], {
         encoding: "utf8",
         stdio: ["ignore", "pipe", "ignore"]
      })
      const first = res.stdout?.trim().split(/\r?\n/)[0]?.trim()
      if (first&&existsSync(first)) return first
   } catch {
      // ignore missing lookup binary
   }
   return null
}

function sendTerminateToPids(pids) {
   for (const pid of pids) {
      if (isProcessAlive(pid)) {
         try {
            process.kill(pid, "SIGTERM")
         } catch {
            // ignore already-exited pid
         }
      }
   }
}

async function stopOrcaPortably(paths, skipProcessControl = false) {
   let running = detectRunningOrca(paths)
   if (skipProcessControl||!running.running) {
      return { wasRunning: false, guiEnv: {}, orcaExecPath: null }
   }
   if (running.role === "serve") {
      throw new Error(
         "Orca is running in supervised \"serve\" mode (orcad.lock role=\"serve\"). Stop the Orca serve supervisor before migrating databases so it does not auto-respawn mid-write."
      )
   }

   const guiEnv = captureLinuxGuiEnv(running.pids)
   const orcaExecPath = captureOrcaExecPath(running.pids)

   sendTerminateToPids(running.pids)
   const deadline = Date.now() + 15000
   while (Date.now() < deadline) {
      running = detectRunningOrca(paths)
      if (!running.running) {
         await sleep(350)
         return { wasRunning: true, guiEnv, orcaExecPath }
      }
      await sleep(250)
   }

   sendTerminateToPids(running.pids)
   const graceDeadline = Date.now() + 5000
   while (Date.now() < graceDeadline) {
      running = detectRunningOrca(paths)
      if (!running.running) {
         await sleep(350)
         return { wasRunning: true, guiEnv, orcaExecPath }
      }
      await sleep(250)
   }

   throw new Error(
      `Timed out waiting for Orca (PID ${running.pids.join(", ")}) to exit before DB migration.`
   )
}

function relaunchOrcaPortably(orcaCliCommand, orcaExecPath, guiEnv) {
   const env = { ...process.env, ...guiEnv }
   delete env.ELECTRON_RUN_AS_NODE

   const cli = resolveOrcaCli(orcaCliCommand)
   if (cli) {
      const child = spawn(cli, ["open"], {
         detached: true,
         stdio: "ignore",
         windowsHide: true,
         shell: process.platform === "win32"&&/\.(cmd|bat)$/i.test(cli),
         env
      })
      child.unref()
      return true
   }

   if (orcaExecPath&&existsSync(orcaExecPath)) {
      const child = spawn(orcaExecPath, [], {
         detached: true,
         stdio: "ignore",
         windowsHide: true,
         env
      })
      child.unref()
      return true
   }

   return false
}

// Cross-boundary protocol: worker writes jobPath with jobId/action/orcaDataDir/statusPath; runner acquires offline state, applies DB transaction, and writes completion status before relaunching Orca.
export async function runJob(jobPath) {
   const job = JSON.parse(readFileSync(jobPath, "utf8"))
   const paths = resolveOrcaPaths(job.orcaDataDir)
   const statusPath = job.statusPath || join(paths.backupsDir, "last-job.json")
   const startedAt = Date.now()
   let stopMeta = { wasRunning: false, guiEnv: {}, orcaExecPath: null }

   try {
      writeStatus(statusPath, {
         jobId: job.jobId,
         action: job.action,
         status: "running",
         step: "stopping-orca",
         startedAt
      })

      await sleep(350)

      stopMeta = await stopOrcaPortably(paths, job.skipProcessControl === true)

      writeStatus(statusPath, {
         jobId: job.jobId,
         action: job.action,
         status: "running",
         step: "migrating-databases",
         startedAt
      })

      let result
      if (job.action === "restore") {
         result = restoreBackup(job.orcaDataDir, job.backupId, {
            allowWhileRunning: job.skipProcessControl === true
         })
      } else if (job.action === "import-bundle") {
         result = importChatBundle(job.orcaDataDir, {
            bundlePath: job.bundlePath,
            ...job.importOptions,
            allowWhileRunning: job.skipProcessControl === true
         })
      } else if (job.action === "batch-move") {
         result = applyBatchMovePlan(job.orcaDataDir, job.requests, {
            allowWhileRunning: job.skipProcessControl === true
         })
      } else if (job.action === "remove-source") {
         result = removeLocalSource(job.orcaDataDir, job.removeSpec, {
            allowWhileRunning: job.skipProcessControl === true
         })
      } else {
         result = applyMovePlan(job.orcaDataDir, job.request, {
            allowWhileRunning: job.skipProcessControl === true
         })
      }

      let restartedOrca = false
      if (job.restartOrca !== false&&stopMeta.wasRunning) {
         writeStatus(statusPath, {
            jobId: job.jobId,
            action: job.action,
            status: "running",
            step: "restarting-orca",
            startedAt,
            result
         })
         restartedOrca = relaunchOrcaPortably(
            job.orcaCliCommand,
            stopMeta.orcaExecPath,
            stopMeta.guiEnv
         )
      }

      writeStatus(statusPath, {
         jobId: job.jobId,
         action: job.action,
         status: "completed",
         step: "done",
         startedAt,
         finishedAt: Date.now(),
         restartedOrca,
         result
      })
      return { ...result, restartedOrca }
   } catch (err) {
      if (job.restartOrca !== false&&stopMeta.wasRunning&&!detectRunningOrca(paths).running) {
         try {
            relaunchOrcaPortably(job.orcaCliCommand, stopMeta.orcaExecPath, stopMeta.guiEnv)
         } catch {
            // ignore relaunch error after migration failure
         }
      }
      writeStatus(statusPath, {
         jobId: job.jobId,
         action: job.action,
         status: "error",
         step: "failed",
         startedAt,
         finishedAt: Date.now(),
         error: err instanceof Error ? err.message : String(err)
      })
      throw err
   } finally {
      if (job.cleanupJobFile === true||basename(jobPath).startsWith("pending-job-")) {
         try {
            rmSync(jobPath, { force: true })
         } catch {
            // ignore temporary job file cleanup errors
         }
      }
   }
}
