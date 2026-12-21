import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { hostname } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
   applyBatchMovePlan,
   applyMovePlan,
   deleteBackup,
   previewBatchMove,
   previewMove,
   pruneBackups,
   removeLocalSource,
   resolveOrcaPaths,
   restoreBackup,
   scanOrcaState,
   splitWorktreeId
} from "./sqlite.mjs"
import {
   discoverRemoteTargets,
   exportChatBundle,
   importChatBundle,
   inspectChatBundle,
   inspectRemoteOrca,
   listTailscalePeers,
   pushChatOverSsh
} from "./transfer.mjs"

const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]
const DEFAULT_PROTOCOL = "2025-03-26"

function readPluginVersion() {
   try {
      const manifestPath = fileURLToPath(new URL("../orca-plugin.json", import.meta.url))
      const raw = JSON.parse(readFileSync(manifestPath, "utf8"))
      return typeof raw?.version === "string" && raw.version ? raw.version : "0.0.0"
   } catch {
      return "0.0.0"
   }
}

export function getMcpTools() {
   return [
      {
         name: "list_chats_and_projects",
         description:
            "Inspect Orca projects, folder/git workspaces, chats (sessions), backups, and known SSH/Tailscale remote computers. Searches project names, paths, chat titles, and session titles. Set includeRemote=true when looking for a project or chat on another machine (also auto-checks known remote hosts when projectQuery finds no local match).",
         inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
               includeSessions: {
                  type: "boolean",
                  description: "Include individual session details under each workspace (default: true)."
               },
               projectQuery: {
                  type: "string",
                  description: "Optional case-insensitive filter matching project name, path, chat title, or session name."
               },
               includeRemote: {
                  type: "boolean",
                  description: "Also query configured SSH and online Tailscale machines via inspect_remote_orca (default: false; automatic if projectQuery matches nothing locally)."
               }
            }
         }
      },
      {
         name: "preview_move_chat",
         description:
            "Dry-run preview for moving a chat workspace, selected sessions, or a batch of chats into another project or into another existing chat/workspace (targetWorktreeId) on THIS machine.",
         inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
               mode: {
                  type: "string",
                  enum: ["workspace", "sessions"],
                  description: "Move the whole workspace or specific sessions (defaults to sessions if targetWorktreeId is given, else workspace)."
               },
               sourceWorktreeId: {
                  type: "string",
                  description: "Source workspace worktreeId (from list_chats_and_projects)."
               },
               targetRepoId: {
                  type: "string",
                  description: "Target project id (optional if targetWorktreeId is given)."
               },
               sessionIds: {
                  type: "array",
                  items: { type: "string" },
                  description: "Specific sessionIds when moving selected sessions."
               },
               targetWorktreeId: {
                  type: "string",
                  description: "Optional existing target chat/workspace worktreeId to merge sessions into another chat or Git worktree."
               },
               newDisplayName: {
                  type: "string",
                  description: "Optional new workspace display name."
               },
               cleanupEmptySource: {
                  type: "boolean",
                  description: "Clean up empty source folder workspace after moving all sessions (default: false)."
               },
               moves: {
                  type: "array",
                  description: "Optional array of move request objects for batch preview instead of single fields.",
                  items: {
                     type: "object",
                     additionalProperties: false,
                     required: ["sourceWorktreeId", "targetRepoId"],
                     properties: {
                        mode: { type: "string", enum: ["workspace", "sessions"] },
                        sourceWorktreeId: { type: "string" },
                        targetRepoId: { type: "string" },
                        sessionIds: { type: "array", items: { type: "string" } },
                        targetWorktreeId: { type: "string" },
                        newDisplayName: { type: "string" },
                        cleanupEmptySource: { type: "boolean" }
                     }
                  }
               }
            }
         }
      },
      {
         name: "move_chat",
         description:
            "Move a chat workspace, selected sessions, or a batch of chats into another project with automatic backup. Always preview with preview_move_chat first. If Orca is running locally, queues a detached job that briefly stops and relaunches Orca to commit SQLite safely.",
         inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
               mode: {
                  type: "string",
                  enum: ["workspace", "sessions"],
                  description: "Move the whole workspace or specific sessions (default: workspace)."
               },
               sourceWorktreeId: {
                  type: "string",
                  description: "Source workspace worktreeId (from list_chats_and_projects)."
               },
               targetRepoId: {
                  type: "string",
                  description: "Target project id (from list_chats_and_projects)."
               },
               sessionIds: {
                  type: "array",
                  items: { type: "string" },
                  description: "Specific sessionIds when moving selected sessions."
               },
               targetWorktreeId: {
                  type: "string",
                  description: "Optional existing target workspace worktreeId."
               },
               newDisplayName: {
                  type: "string",
                  description: "Optional new workspace display name."
               },
               cleanupEmptySource: {
                  type: "boolean",
                  description: "Clean up empty source folder workspace after moving all sessions (default: false)."
               },
               moves: {
                  type: "array",
                  description: "Optional array of move request objects for batch move instead of single fields.",
                  items: {
                     type: "object",
                     additionalProperties: false,
                     required: ["sourceWorktreeId", "targetRepoId"],
                     properties: {
                        mode: { type: "string", enum: ["workspace", "sessions"] },
                        sourceWorktreeId: { type: "string" },
                        targetRepoId: { type: "string" },
                        sessionIds: { type: "array", items: { type: "string" } },
                        targetWorktreeId: { type: "string" },
                        newDisplayName: { type: "string" },
                        cleanupEmptySource: { type: "boolean" }
                     }
                  }
               }
            }
         }
      },
      {
         name: "manage_backups",
         description:
            "List, prune, delete, or restore Chat Mover SQLite backup snapshots. Restoring while Orca is running locally queues a detached restart job.",
         inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["action"],
            properties: {
               action: {
                  type: "string",
                  enum: ["list", "prune", "delete", "restore"],
                  description: "Backup operation to run."
               },
               backupId: {
                  type: "string",
                  description: "Backup id required for delete and restore."
               },
               keepCount: {
                  type: "number",
                  description: "How many newest backups to keep when pruning (default: 5)."
               }
            }
         }
      },
      {
         name: "export_chat_bundle",
         description:
            "Export a chat workspace or selected sessions into a portable .orca-chat.tar.gz bundle with SHA-256 verification metadata.",
         inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["sourceWorktreeId"],
            properties: {
               sourceWorktreeId: { type: "string" },
               sessionIds: { type: "array", items: { type: "string" } },
               outputPath: { type: "string" }
            }
         }
      },
      {
         name: "inspect_chat_bundle",
         description:
            "Inspect a .orca-chat.tar.gz bundle and verify all SHA-256 integrity checksums without modifying Orca.",
         inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["bundlePath"],
            properties: {
               bundlePath: { type: "string" }
            }
         }
      },
      {
         name: "import_chat_bundle",
         description:
            "Import a .orca-chat.tar.gz bundle into a target project. If Orca is running locally, queues a detached job that stops and relaunches Orca cleanly.",
         inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["bundlePath", "targetRepoId"],
            properties: {
               bundlePath: { type: "string" },
               targetRepoId: { type: "string" },
               targetWorktreeId: { type: "string" },
               newDisplayName: { type: "string" },
               importAsCopy: { type: "boolean" }
            }
         }
      },
      {
         name: "list_tailscale_peers",
         description: "List Tailscale computers reachable on this tailnet.",
         inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {}
         }
      },
      {
         name: "inspect_remote_orca",
         description: "Inspect Orca projects and workspaces on another computer over SSH.",
         inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["sshTarget"],
            properties: {
               sshTarget: {
                  type: "string",
                  description: "SSH destination such as user@host or Tailscale hostname."
               }
            }
         }
      },
      {
         name: "push_chat_ssh",
         description:
            "Move a local chat workspace or sessions over SSH to another computer. Verifies the remote SQLite import (workspace, sessions, and journal items) before removing the local source chat cleanly (creates a local backup first). Set keepSource=true to keep a duplicate locally.",
         inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["sshTarget", "sourceWorktreeId", "targetRepoId"],
            properties: {
               sshTarget: { type: "string" },
               sourceWorktreeId: { type: "string" },
               targetRepoId: { type: "string" },
               sessionIds: { type: "array", items: { type: "string" } },
               targetWorktreeId: { type: "string" },
               newDisplayName: { type: "string" },
               importAsCopy: { type: "boolean" },
               keepSource: {
                  type: "boolean",
                  description: "Keep the local source chat after remote verification (default: false, moves the chat)."
               }
            }
         }
      }
   ]
}

function getConfiguredDataDir(options) {
   if (options && typeof options.dataDir === "string" && options.dataDir) {
      return options.dataDir
   }
   if (process.env.ORCA_CHAT_MOVER_DATA_DIR) {
      return process.env.ORCA_CHAT_MOVER_DATA_DIR
   }
   return undefined
}

function buildSingleMoveRequest(item) {
   const targetWorktreeId = item.targetWorktreeId || undefined
   const inferredRepoId = targetWorktreeId ? splitWorktreeId(targetWorktreeId)?.repoId : undefined
   const targetRepoId = item.targetRepoId || inferredRepoId
   if (!item.sourceWorktreeId || !targetRepoId) {
      throw new Error("Provide sourceWorktreeId and targetRepoId (or targetWorktreeId), or a non-empty moves array.")
   }
   const defaultMode = targetWorktreeId && targetWorktreeId !== "__new__" ? "sessions" : "workspace"
   return {
      mode: item.mode || defaultMode,
      sourceWorktreeId: item.sourceWorktreeId,
      targetRepoId,
      sessionIds: Array.isArray(item.sessionIds) ? item.sessionIds : undefined,
      targetWorktreeId,
      newDisplayName: item.newDisplayName || undefined,
      cleanupEmptySource: item.cleanupEmptySource !== false
   }
}

function buildMoveRequests(args) {
   if (Array.isArray(args.moves) && args.moves.length > 0) {
      const normalized = []
      for (const item of args.moves) {
         normalized.push(buildSingleMoveRequest(item))
      }
      return normalized
   }
   return [buildSingleMoveRequest(args)]
}

function enqueueDetachedRunnerJob(dataDir, action, payload, options) {
   const paths = resolveOrcaPaths(dataDir)
   mkdirSync(paths.backupsDir, { recursive: true })
   const jobId = randomUUID()
   const jobPath = join(paths.backupsDir, `pending-job-${jobId.slice(0, 8)}.json`)
   const statusPath = join(paths.backupsDir, "last-job.json")
   const jobRecord = {
      jobId,
      action,
      status: "running",
      step: "stopping-orca",
      startedAt: Date.now()
   }
   writeFileSync(statusPath, JSON.stringify(jobRecord, null, 3))
   const jobData = {
      jobId,
      action,
      orcaDataDir: paths.dataDir,
      statusPath,
      orcaCliCommand: process.env.ORCA_CLI_COMMAND || undefined,
      restartOrca: options?.restartOrca !== false,
      ...payload
   }
   writeFileSync(jobPath, JSON.stringify(jobData, null, 3))
   if (options && Array.isArray(options.dryRunSpawns)) {
      options.dryRunSpawns.push(jobPath)
   } else {
      const runnerPath = fileURLToPath(new URL("./_runner.mjs", import.meta.url))
      const child = spawn(process.execPath, [runnerPath, jobPath], {
         detached: true,
         stdio: "ignore",
         windowsHide: true,
         env: {
            ...process.env,
            ELECTRON_RUN_AS_NODE: "1"
         }
      })
      child.unref()
   }
   return { jobId, jobPath, statusPath }
}

function assertMutableWhenRunning(scan) {
   if (scan.orcaRole === "serve") {
      throw new Error(
         "Orca is running in supervised \"serve\" mode. Stop the Orca serve supervisor manually before modifying SQLite databases."
      )
   }
}

function matchesWorkspaceQuery(w, query) {
   if (!query) return true
   if (String(w.displayName || "").toLowerCase().includes(query)) return true
   if (String(w.repoName || "").toLowerCase().includes(query)) return true
   if (String(w.path || "").toLowerCase().includes(query)) return true
   if (Array.isArray(w.sessions)) {
      for (const s of w.sessions) {
         if (String(s.conversationName || "").toLowerCase().includes(query)) return true
      }
   }
   return false
}

function filterScanResult(scan, args, remoteTargets, remoteMachines) {
   const includeSessions = args.includeSessions !== false
   const query = typeof args.projectQuery === "string" ? args.projectQuery.trim().toLowerCase() : ""
   const matchingRepoIds = new Set()
   for (const w of scan.workspaces) {
      if (matchesWorkspaceQuery(w, query)) {
         matchingRepoIds.add(w.repoId)
      }
   }
   const projects = []
   for (const p of scan.projects) {
      if (
         !query ||
         matchingRepoIds.has(p.id) ||
         String(p.displayName || "").toLowerCase().includes(query) ||
         String(p.path || "").toLowerCase().includes(query)
      ) {
         matchingRepoIds.add(p.id)
         projects.push(p)
      }
   }
   const workspaces = []
   for (const w of scan.workspaces) {
      if (query && !matchesWorkspaceQuery(w, query) && !matchingRepoIds.has(w.repoId)) continue
      if (includeSessions) {
         workspaces.push(w)
      } else {
         workspaces.push({
            ...w,
            sessionCount: w.sessions.length
         })
      }
   }
   const base = {
      localHostname: hostname(),
      dataDir: scan.dataDir,
      profileId: scan.profileId,
      orcaRunning: scan.orcaRunning,
      orcaPids: scan.orcaPids,
      orcaRole: scan.orcaRole ?? null,
      projects,
      workspaces,
      backups: scan.backups,
      knownRemoteTargets: remoteTargets,
      hint:
         remoteTargets.length > 0
            ? "To inspect projects or chats on another machine, pass includeRemote=true or call inspect_remote_orca with one of knownRemoteTargets."
            : "This scan shows local projects/chats. Use inspect_remote_orca(sshTarget) to check another computer."
   }
   if (Array.isArray(remoteMachines)) {
      base.remoteMachines = remoteMachines
   }
   return base
}

async function scanRemoteMachinesForMcp(targets, query, includeSessions) {
   const jobs = []
   for (const target of targets) {
      jobs.push(inspectRemoteOrca(target))
   }
   const settled = await Promise.allSettled(jobs)
   const results = []
   for (let i = 0; i < targets.length; i++) {
      const target = targets[i]
      const outcome = settled[i]
      if (outcome.status !== "fulfilled") {
         results.push({
            sshTarget: target,
            ok: false,
            error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
         })
         continue
      }
      const remote = outcome.value
      const matchRepoIds = new Set()
      const remoteWorkspaces = []
      for (const w of remote.workspaces || []) {
         if (matchesWorkspaceQuery(w, query)) {
            matchRepoIds.add(w.repoId)
         }
      }
      const remoteProjects = []
      for (const p of remote.projects || []) {
         if (
            !query ||
            matchRepoIds.has(p.id) ||
            String(p.displayName || "").toLowerCase().includes(query) ||
            String(p.path || "").toLowerCase().includes(query)
         ) {
            matchRepoIds.add(p.id)
            remoteProjects.push(p)
         }
      }
      for (const w of remote.workspaces || []) {
         if (query && !matchesWorkspaceQuery(w, query) && !matchRepoIds.has(w.repoId)) continue
         if (includeSessions) {
            remoteWorkspaces.push(w)
         } else {
            remoteWorkspaces.push({
               ...w,
               sessionCount: Array.isArray(w.sessions) ? w.sessions.length : 0
            })
         }
      }
      results.push({
         sshTarget: remote.sshTarget,
         ok: true,
         hostname: remote.hostname,
         platform: remote.platform,
         orcaRunning: remote.orcaRunning,
         projects: remoteProjects,
         workspaces: remoteWorkspaces
      })
   }
   return results
}

function handleMoveTool(dataDir, args, options) {
   const requests = buildMoveRequests(args)
   const scan = scanOrcaState(dataDir)
   const isBatch = Array.isArray(args.moves) && args.moves.length > 0
   const preview = isBatch ? previewBatchMove(dataDir, requests) : previewMove(dataDir, requests[0])

   if (scan.orcaRunning) {
      assertMutableWhenRunning(scan)
      const action = isBatch ? "batch-move" : "move"
      const payload = isBatch ? { requests } : { request: requests[0] }
      const queued = enqueueDetachedRunnerJob(dataDir, action, payload, options)
      return {
         ok: true,
         queued: true,
         willRestartOrca: options?.restartOrca !== false,
         jobId: queued.jobId,
         jobPath: queued.jobPath,
         preview,
         message:
            "Queued detached Chat Mover job. Orca will stop, update SQLite safely with a backup, and relaunch."
      }
   }

   if (isBatch) {
      const result = applyBatchMovePlan(dataDir, requests)
      return { ok: true, queued: false, ...result }
   }
   const result = applyMovePlan(dataDir, requests[0])
   return { ok: true, queued: false, ...result }
}

function handleBackupTool(dataDir, args, options) {
   const action = args.action
   if (action === "list") {
      return { ok: true, backups: scanOrcaState(dataDir).backups }
   }
   if (action === "prune") {
      const keepCount = typeof args.keepCount === "number" ? args.keepCount : 5
      return pruneBackups(dataDir, keepCount)
   }
   if (!args.backupId) {
      throw new Error(`backupId is required for action "${action}".`)
   }
   if (action === "delete") {
      return deleteBackup(dataDir, args.backupId)
   }
   if (action === "restore") {
      const scan = scanOrcaState(dataDir)
      if (scan.orcaRunning) {
         assertMutableWhenRunning(scan)
         const queued = enqueueDetachedRunnerJob(
            dataDir,
            "restore",
            { backupId: args.backupId },
            options
         )
         return {
            ok: true,
            queued: true,
            willRestartOrca: options?.restartOrca !== false,
            jobId: queued.jobId,
            jobPath: queued.jobPath,
            backupId: args.backupId,
            message: "Queued detached backup restore job. Orca will stop, restore SQLite, and relaunch."
         }
      }
      return { ok: true, queued: false, ...restoreBackup(dataDir, args.backupId) }
   }
   throw new Error(`Unknown backup action: ${String(action)}`)
}

function handleImportTool(dataDir, args, options) {
   if (!args.bundlePath || !args.targetRepoId) {
      throw new Error("bundlePath and targetRepoId are required.")
   }
   inspectChatBundle(args.bundlePath)
   const scan = scanOrcaState(dataDir)
   const importOptions = {
      bundlePath: args.bundlePath,
      targetRepoId: args.targetRepoId,
      targetWorktreeId: args.targetWorktreeId || undefined,
      newDisplayName: args.newDisplayName || undefined,
      importAsCopy: Boolean(args.importAsCopy)
   }
   if (scan.orcaRunning) {
      assertMutableWhenRunning(scan)
      const queued = enqueueDetachedRunnerJob(
         dataDir,
         "import-bundle",
         {
            bundlePath: args.bundlePath,
            importOptions: {
               targetRepoId: importOptions.targetRepoId,
               targetWorktreeId: importOptions.targetWorktreeId,
               newDisplayName: importOptions.newDisplayName,
               importAsCopy: importOptions.importAsCopy
            }
         },
         options
      )
      return {
         ok: true,
         queued: true,
         willRestartOrca: options?.restartOrca !== false,
         jobId: queued.jobId,
         jobPath: queued.jobPath,
         message: "Queued detached bundle import job. Orca will stop, import into SQLite, and relaunch."
      }
   }
   return { ok: true, queued: false, ...importChatBundle(dataDir, importOptions) }
}

export async function executeMcpToolCall(name, rawArgs, options = {}) {
   const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {}
   const dataDir = getConfiguredDataDir(options)

   if (name === "list_chats_and_projects") {
      const scan = scanOrcaState(dataDir)
      const remoteTargets = options.skipRemoteDiscovery ? [] : discoverRemoteTargets()
      const preliminary = filterScanResult(scan, args, remoteTargets, null)
      const query = typeof args.projectQuery === "string" ? args.projectQuery.trim().toLowerCase() : ""
      let hasDirectLocalProjectOrWorkspace = false
      if (query) {
         for (const p of scan.projects) {
            if (
               String(p.displayName || "").toLowerCase().includes(query) ||
               String(p.path || "").toLowerCase().includes(query)
            ) {
               hasDirectLocalProjectOrWorkspace = true
               break
            }
         }
         if (!hasDirectLocalProjectOrWorkspace) {
            for (const w of scan.workspaces) {
               if (String(w.displayName || "").toLowerCase().includes(query)) {
                  hasDirectLocalProjectOrWorkspace = true
                  break
               }
            }
         }
      }
      const shouldFetchRemote =
         args.includeRemote === true ||
         (Boolean(query)&&!hasDirectLocalProjectOrWorkspace&&remoteTargets.length > 0)
      if (!shouldFetchRemote) {
         return preliminary
      }
      const remoteMachines = await scanRemoteMachinesForMcp(
         remoteTargets,
         query,
         args.includeSessions !== false
      )
      return filterScanResult(scan, args, remoteTargets, remoteMachines)
   }
   if (name === "preview_move_chat") {
      const requests = buildMoveRequests(args)
      if (Array.isArray(args.moves) && args.moves.length > 0) {
         return previewBatchMove(dataDir, requests)
      }
      return previewMove(dataDir, requests[0])
   }
   if (name === "move_chat") {
      return handleMoveTool(dataDir, args, options)
   }
   if (name === "manage_backups") {
      return handleBackupTool(dataDir, args, options)
   }
   if (name === "export_chat_bundle") {
      if (!args.sourceWorktreeId) {
         throw new Error("sourceWorktreeId is required.")
      }
      return exportChatBundle(dataDir, {
         sourceWorktreeId: args.sourceWorktreeId,
         sessionIds: Array.isArray(args.sessionIds) ? args.sessionIds : undefined,
         outputPath: args.outputPath || undefined
      })
   }
   if (name === "inspect_chat_bundle") {
      if (!args.bundlePath) {
         throw new Error("bundlePath is required.")
      }
      return inspectChatBundle(args.bundlePath)
   }
   if (name === "import_chat_bundle") {
      return handleImportTool(dataDir, args, options)
   }
   if (name === "list_tailscale_peers") {
      return { ok: true, peers: listTailscalePeers() }
   }
   if (name === "inspect_remote_orca") {
      if (!args.sshTarget) {
         throw new Error("sshTarget is required.")
      }
      return await inspectRemoteOrca(args.sshTarget)
   }
   if (name === "push_chat_ssh") {
      if (!args.sshTarget || !args.sourceWorktreeId || !args.targetRepoId) {
         throw new Error("sshTarget, sourceWorktreeId, and targetRepoId are required.")
      }
      const pushed = await pushChatOverSsh(dataDir, {
         sshTarget: args.sshTarget,
         sourceWorktreeId: args.sourceWorktreeId,
         targetRepoId: args.targetRepoId,
         sessionIds: Array.isArray(args.sessionIds) ? args.sessionIds : undefined,
         targetWorktreeId: args.targetWorktreeId || undefined,
         newDisplayName: args.newDisplayName || undefined,
         importAsCopy: Boolean(args.importAsCopy),
         removeLocalInline: false
      })
      if (args.keepSource === true) {
         return {
            ...pushed,
            localRemoved: false,
            queuedLocalRemoval: false
         }
      }
      const scan = scanOrcaState(dataDir)
      const removeSpec = {
         sourceWorktreeId: args.sourceWorktreeId,
         sessionIds: Array.isArray(args.sessionIds) ? args.sessionIds : undefined,
         summary: `Move "${pushed.displayName || args.sourceWorktreeId}" -> ${args.sshTarget}`,
         remoteTargetWorktreeId: pushed.remoteResult.targetWorktreeId
      }
      if (!scan.orcaRunning) {
         const removed = removeLocalSource(dataDir, removeSpec)
         return {
            ...pushed,
            localRemoved: true,
            localBackupId: removed.backupId,
            queuedLocalRemoval: false
         }
      }
      assertMutableWhenRunning(scan)
      const queued = enqueueDetachedRunnerJob(dataDir, "remove-source", { removeSpec }, options)
      return {
         ...pushed,
         localRemoved: false,
         queuedLocalRemoval: true,
         willRestartOrca: options?.restartOrca !== false,
         localJobId: queued.jobId,
         jobPath: queued.jobPath,
         message:
            "Verified remote import in SQLite; queued detached job to back up, remove local source, and restart Orca."
      }
   }
   throw Object.assign(new Error(`Unknown tool: ${String(name)}`), { rpcCode: -32602 })
}

function chooseProtocolVersion(requested) {
   if (typeof requested === "string") {
      for (const candidate of SUPPORTED_PROTOCOLS) {
         if (candidate === requested) return candidate
      }
   }
   return DEFAULT_PROTOCOL
}

export async function handleMcpMessage(msg, options = {}) {
   if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return {
         jsonrpc: "2.0",
         id: msg && msg.id !== undefined ? msg.id : null,
         error: { code: -32600, message: "Invalid Request" }
      }
   }

   if (msg.id === undefined || msg.id === null) {
      return null
   }

   const id = msg.id
   const params = msg.params && typeof msg.params === "object" ? msg.params : {}

   if (msg.method === "initialize") {
      return {
         jsonrpc: "2.0",
         id,
         result: {
            protocolVersion: chooseProtocolVersion(params.protocolVersion),
            capabilities: {
               tools: { listChanged: false }
            },
            serverInfo: {
               name: "chat-mover",
               version: readPluginVersion()
            },
            instructions:
               "Chat Mover tools inspect Orca projects/chats across this machine AND other SSH/Tailscale computers. If a destination project or chat is not found locally, call list_chats_and_projects(includeRemote: true) or inspect_remote_orca(sshTarget) using knownRemoteTargets before concluding it does not exist. You can move a chat into a project OR into another existing chat/workspace (pass targetWorktreeId). Use preview_move_chat + move_chat locally, or push_chat_ssh for cross-computer moves (verifies remote SQLite before removing source)."
         }
      }
   }

   if (msg.method === "ping") {
      return { jsonrpc: "2.0", id, result: {} }
   }

   if (msg.method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: getMcpTools() } }
   }

   if (msg.method === "tools/call") {
      if (typeof params.name !== "string" || !params.name) {
         return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Tool name is required." }
         }
      }
      try {
         const data = await executeMcpToolCall(params.name, params.arguments, options)
         return {
            jsonrpc: "2.0",
            id,
            result: {
               content: [{ type: "text", text: JSON.stringify(data, null, 3) }]
            }
         }
      } catch (err) {
         if (err && typeof err === "object" && err.rpcCode === -32602) {
            return {
               jsonrpc: "2.0",
               id,
               error: { code: -32602, message: err.message }
            }
         }
         const msgText = err instanceof Error ? err.message : String(err)
         return {
            jsonrpc: "2.0",
            id,
            result: {
               isError: true,
               content: [{ type: "text", text: msgText }]
            }
         }
      }
   }

   return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${msg.method}` }
   }
}

export async function handleMcpLine(line, options = {}) {
   const trimmed = String(line || "").trim()
   if (!trimmed) return null
   let parsed
   try {
      parsed = JSON.parse(trimmed)
   } catch {
      return {
         jsonrpc: "2.0",
         id: null,
         error: { code: -32700, message: "Parse error" }
      }
   }
   return handleMcpMessage(parsed, options)
}
