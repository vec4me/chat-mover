import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { OrcaWorkerApi } from "orca/worker"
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
   type BatchMoveExecutionResult,
   type BatchMovePlan,
   type MoveExecutionResult,
   type MovePlan,
   type MoveRequest,
   type OrcaScanResult
} from "./sqlite.mjs"
import {
   exportChatBundle,
   importChatBundle,
   inspectChatBundle,
   inspectRemoteOrca,
   listLocalBundleFiles,
   listTailscalePeers,
   pushChatOverSsh,
   type ChatBundleManifest,
   type ExportBundleResult,
   type ImportBundleResult,
   type LocalBundleFile,
   type RemoteScanResult,
   type SshPushResult,
   type TailscalePeer
} from "./transfer.mjs"

export type LastJobStatus = {
   jobId: string
   action: "move" | "batch-move" | "restore" | "import-bundle" | "remove-source"
   status: "running" | "completed" | "error"
   step: string
   startedAt: number
   updatedAt?: number
   finishedAt?: number
   restartedOrca?: boolean
   result?:
      | MoveExecutionResult
      | BatchMoveExecutionResult
      | ImportBundleResult
      | { ok: true; backupId: string; restoredAt: number }
   error?: string
}

export type MoveTriggerResult = {
   mode: "inline" | "detached"
   jobId: string
   status: "completed" | "stopping-orca"
   message: string
   result?:
      | MoveExecutionResult
      | BatchMoveExecutionResult
      | ImportBundleResult
      | { ok: true; backupId: string; restoredAt: number }
}

declare module "orca" {
   interface PluginRequests {
      "state.scan": {
         output: {
            state: OrcaScanResult
            lastJob: LastJobStatus | null
         }
      }
      "move.preview": {
         input: { request: MoveRequest }
         output: { plan: MovePlan }
      }
      "move.execute": {
         input: { request: MoveRequest }
         output: MoveTriggerResult
      }
      "move.previewBatch": {
         input: { requests: MoveRequest[] }
         output: { batch: BatchMovePlan }
      }
      "move.executeBatch": {
         input: { requests: MoveRequest[] }
         output: MoveTriggerResult
      }
      "backup.restore": {
         input: { backupId: string }
         output: MoveTriggerResult
      }
      "backup.delete": {
         input: { backupId: string }
         output: { ok: true; deletedId: string }
      }
      "backup.prune": {
         input: { keepCount?: number }
         output: { ok: true; deletedIds: string[]; deletedCount: number; remainingCount: number }
      }
      "job.dismiss": {
         output: { ok: true }
      }
      "bundle.export": {
         input: { sourceWorktreeId: string; sessionIds?: string[]; outputPath?: string }
         output: ExportBundleResult
      }
      "bundle.listLocal": {
         output: { files: LocalBundleFile[] }
      }
      "bundle.inspect": {
         input: { bundlePath: string }
         output: { ok: true; bundlePath: string; manifest: ChatBundleManifest }
      }
      "bundle.import": {
         input: {
            bundlePath: string
            targetRepoId: string
            targetWorktreeId?: string
            newDisplayName?: string
            importAsCopy?: boolean
         }
         output: MoveTriggerResult
      }
      "remote.peers": {
         output: { peers: TailscalePeer[] }
      }
      "remote.inspect": {
         input: { sshTarget: string }
         output: RemoteScanResult
      }
      "remote.push": {
         input: {
            sshTarget: string
            sourceWorktreeId: string
            sessionIds?: string[]
            targetRepoId: string
            targetWorktreeId?: string
            newDisplayName?: string
            importAsCopy?: boolean
            keepSource?: boolean
         }
         output: SshPushResult
      }
   }

   interface PluginEvents {
      "state.updated": {
         state: OrcaScanResult
         lastJob: LastJobStatus | null
      }
   }
}

export type HandlerOptions = {
   dataDir?: string
   dryRunSpawns?: string[]
}

const DISMISSED_JOB_KEY = "dismissedJobId"

function readJsonFile<T>(filePath: string): T | null {
   if (!existsSync(filePath)) return null
   try {
      return JSON.parse(readFileSync(filePath, "utf8")) as T
   } catch {
      return null
   }
}

function getRunnerEntryPath(): string {
   return fileURLToPath(new URL("./_runner.mjs", import.meta.url))
}

function launchDetachedRunner(jobPath: string, dryRunSpawns?: string[]): void {
   if (dryRunSpawns) {
      dryRunSpawns.push(jobPath)
      return
   }
   const runnerPath = getRunnerEntryPath()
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

function getConfiguredDataDir(options: HandlerOptions): string | undefined {
   return options.dataDir ?? process.env.ORCA_CHAT_MOVER_DATA_DIR
}

function getStatusFilePath(options: HandlerOptions): string {
   const paths = resolveOrcaPaths(getConfiguredDataDir(options))
   return join(paths.backupsDir, "last-job.json")
}

async function readVisibleLastJob(
   orca: OrcaWorkerApi,
   options: HandlerOptions
): Promise<LastJobStatus | null> {
   const last = readJsonFile<LastJobStatus>(getStatusFilePath(options))
   if (!last) return null
   const dismissed = await orca.storage.get(DISMISSED_JOB_KEY)
   if (dismissed === last.jobId) return null
   return last
}

async function enqueueDetachedJob(
   orca: OrcaWorkerApi,
   options: HandlerOptions,
   action: LastJobStatus["action"],
   summary: string,
   payload: Record<string, unknown>,
   orcaRole?: string | null
): Promise<string> {
   if (orcaRole === "serve") {
      throw Object.assign(
         new Error(
            "Orca is running in supervised \"serve\" mode. Stop the Orca serve supervisor before running DB migrations so it does not auto-respawn mid-write."
         ),
         { code: "conflict" }
      )
   }
   const paths = resolveOrcaPaths(getConfiguredDataDir(options))
   mkdirSync(paths.backupsDir, { recursive: true })
   const jobId = randomUUID()
   const jobPath = join(paths.backupsDir, `pending-job-${jobId.slice(0, 8)}.json`)
   const statusPath = getStatusFilePath(options)
   const jobRecord: LastJobStatus = {
      jobId,
      action,
      status: "running",
      step: "stopping-orca",
      startedAt: Date.now()
   }
   writeFileSync(statusPath, JSON.stringify(jobRecord, null, 3))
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
         3
      )
   )
   await orca.storage.set(DISMISSED_JOB_KEY, "")
   orca.log(`Launching portable detached Chat Mover job ${jobId}: ${summary}`)
   launchDetachedRunner(jobPath, options.dryRunSpawns)
   return jobId
}

export function registerHandlers(orca: OrcaWorkerApi, options: HandlerOptions = {}): void {
   orca.panels.handle("state.scan", async () => {
      const state = scanOrcaState(getConfiguredDataDir(options))
      const lastJob = await readVisibleLastJob(orca, options)
      return { state, lastJob }
   })

   orca.panels.handle("move.preview", async ({ request }) => {
      const plan = previewMove(getConfiguredDataDir(options), request as MoveRequest)
      return { plan }
   })

   orca.panels.handle("move.execute", async ({ request }) => {
      const dataDir = getConfiguredDataDir(options)
      const state = scanOrcaState(dataDir)
      const plan = previewMove(dataDir, request as MoveRequest)
      const paths = resolveOrcaPaths(dataDir)
      const statusPath = getStatusFilePath(options)

      if (!state.orcaRunning) {
         const jobId = randomUUID()
         const result = applyMovePlan(dataDir, request as MoveRequest)
         const nextState = scanOrcaState(dataDir)
         const jobRecord: LastJobStatus = {
            jobId,
            action: "move",
            status: "completed",
            step: "done",
            startedAt: Date.now(),
            finishedAt: Date.now(),
            result
         }
         mkdirSync(paths.backupsDir, { recursive: true })
         writeFileSync(statusPath, JSON.stringify(jobRecord, null, 3))
         orca.panels.post("state.updated", { state: nextState, lastJob: jobRecord })
         return {
            mode: "inline",
            jobId,
            status: "completed",
            message: `${plan.summary} completed cleanly (backup ${result.backupId}).`,
            result
         }
      }

      const jobId = await enqueueDetachedJob(
         orca,
         options,
         "move",
         plan.summary,
         { request },
         state.orcaRole
      )
      return {
         mode: "detached",
         jobId,
         status: "stopping-orca",
         message: `Restarting Orca cleanly to apply: ${plan.summary}.`
      }
   })

   orca.panels.handle("move.previewBatch", async ({ requests }) => {
      const batch = previewBatchMove(getConfiguredDataDir(options), requests as MoveRequest[])
      return { batch }
   })

   orca.panels.handle("move.executeBatch", async ({ requests }) => {
      const dataDir = getConfiguredDataDir(options)
      const state = scanOrcaState(dataDir)
      const batch = previewBatchMove(dataDir, requests as MoveRequest[])
      const paths = resolveOrcaPaths(dataDir)
      const statusPath = getStatusFilePath(options)

      if (!state.orcaRunning) {
         const jobId = randomUUID()
         const result = applyBatchMovePlan(dataDir, requests as MoveRequest[])
         const nextState = scanOrcaState(dataDir)
         const jobRecord: LastJobStatus = {
            jobId,
            action: "batch-move",
            status: "completed",
            step: "done",
            startedAt: Date.now(),
            finishedAt: Date.now(),
            result
         }
         mkdirSync(paths.backupsDir, { recursive: true })
         writeFileSync(statusPath, JSON.stringify(jobRecord, null, 3))
         orca.panels.post("state.updated", { state: nextState, lastJob: jobRecord })
         return {
            mode: "inline",
            jobId,
            status: "completed",
            message: `${batch.summary} completed cleanly (backup ${result.backupId}).`,
            result
         }
      }

      const jobId = await enqueueDetachedJob(
         orca,
         options,
         "batch-move",
         batch.summary,
         { requests },
         state.orcaRole
      )
      return {
         mode: "detached",
         jobId,
         status: "stopping-orca",
         message: `Restarting Orca cleanly to apply: ${batch.summary}.`
      }
   })

   orca.panels.handle("backup.restore", async ({ backupId }) => {
      const dataDir = getConfiguredDataDir(options)
      const state = scanOrcaState(dataDir)
      const paths = resolveOrcaPaths(dataDir)
      const statusPath = getStatusFilePath(options)

      if (!state.backups.some((b) => b.id === backupId)) {
         throw Object.assign(new Error(`Backup not found: ${backupId}`), { code: "invalid_params" })
      }

      if (!state.orcaRunning) {
         const jobId = randomUUID()
         const result = restoreBackup(dataDir, backupId)
         const nextState = scanOrcaState(dataDir)
         const jobRecord: LastJobStatus = {
            jobId,
            action: "restore",
            status: "completed",
            step: "done",
            startedAt: Date.now(),
            finishedAt: Date.now(),
            result
         }
         mkdirSync(paths.backupsDir, { recursive: true })
         writeFileSync(statusPath, JSON.stringify(jobRecord, null, 3))
         orca.panels.post("state.updated", { state: nextState, lastJob: jobRecord })
         return {
            mode: "inline",
            jobId,
            status: "completed",
            message: `Restored backup ${backupId}.`,
            result
         }
      }

      const jobId = await enqueueDetachedJob(
         orca,
         options,
         "restore",
         `Restore backup ${backupId}`,
         { backupId },
         state.orcaRole
      )
      return {
         mode: "detached",
         jobId,
         status: "stopping-orca",
         message: `Restarting Orca cleanly to restore backup ${backupId}.`
      }
   })

   orca.panels.handle("backup.delete", async ({ backupId }) => {
      return deleteBackup(getConfiguredDataDir(options), backupId)
   })

   orca.panels.handle("backup.prune", async ({ keepCount }) => {
      return pruneBackups(getConfiguredDataDir(options), keepCount)
   })

   orca.panels.handle("job.dismiss", async () => {
      const statusPath = getStatusFilePath(options)
      const last = readJsonFile<LastJobStatus>(statusPath)
      if (last?.jobId) {
         await orca.storage.set(DISMISSED_JOB_KEY, last.jobId)
      } else if (existsSync(statusPath)) {
         rmSync(statusPath, { force: true })
      }
      return { ok: true }
   })

   orca.panels.handle("bundle.export", async (input) => {
      return exportChatBundle(getConfiguredDataDir(options), input)
   })

   orca.panels.handle("bundle.listLocal", async () => {
      return { files: listLocalBundleFiles() }
   })

   orca.panels.handle("bundle.inspect", async ({ bundlePath }) => {
      return inspectChatBundle(bundlePath)
   })

   orca.panels.handle("bundle.import", async (input) => {
      const dataDir = getConfiguredDataDir(options)
      const state = scanOrcaState(dataDir)
      const inspected = inspectChatBundle(input.bundlePath)
      const paths = resolveOrcaPaths(dataDir)
      const statusPath = getStatusFilePath(options)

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
            action: "import-bundle",
            status: "completed",
            step: "done",
            startedAt: Date.now(),
            finishedAt: Date.now(),
            result
         }
         mkdirSync(paths.backupsDir, { recursive: true })
         writeFileSync(statusPath, JSON.stringify(jobRecord, null, 3))
         orca.panels.post("state.updated", { state: nextState, lastJob: jobRecord })
         return {
            mode: "inline",
            jobId,
            status: "completed",
            message: `Imported "${result.displayName}" into "${result.targetRepoName}" (backup ${result.backupId}).`,
            result
         }
      }

      const summary = `Import "${inspected.manifest.workspace.displayName}"`
      const jobId = await enqueueDetachedJob(
         orca,
         options,
         "import-bundle",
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
         mode: "detached",
         jobId,
         status: "stopping-orca",
         message: `Restarting Orca cleanly to import "${inspected.manifest.workspace.displayName}".`
      }
   })

   orca.panels.handle("remote.peers", async () => {
      return { peers: listTailscalePeers() }
   })

   orca.panels.handle("remote.inspect", async ({ sshTarget }) => {
      return await inspectRemoteOrca(sshTarget)
   })

   orca.panels.handle("remote.push", async (input) => {
      const dataDir = getConfiguredDataDir(options)
      orca.log(`Moving chat ${input.sourceWorktreeId} over SSH to ${input.sshTarget}`)
      const pushed = await pushChatOverSsh(dataDir, {
         ...input,
         removeLocalInline: false
      })
      if (input.keepSource === true) {
         return {
            ...pushed,
            localRemoved: false,
            queuedLocalRemoval: false
         }
      }

      const state = scanOrcaState(dataDir)
      const removeSpec = {
         sourceWorktreeId: input.sourceWorktreeId,
         sessionIds: input.sessionIds,
         summary: `Move "${pushed.displayName || input.sourceWorktreeId}" -> ${input.sshTarget}`,
         remoteTargetWorktreeId: pushed.remoteResult.targetWorktreeId
      }

      if (!state.orcaRunning) {
         const removed = removeLocalSource(dataDir, removeSpec)
         const nextState = scanOrcaState(dataDir)
         const jobId = randomUUID()
         const jobRecord: LastJobStatus = {
            jobId,
            action: "remove-source",
            status: "completed",
            step: "done",
            startedAt: Date.now(),
            finishedAt: Date.now(),
            result: pushed.remoteResult
         }
         const paths = resolveOrcaPaths(dataDir)
         mkdirSync(paths.backupsDir, { recursive: true })
         writeFileSync(getStatusFilePath(options), JSON.stringify(jobRecord, null, 3))
         orca.panels.post("state.updated", { state: nextState, lastJob: jobRecord })
         return {
            ...pushed,
            localRemoved: true,
            localBackupId: removed.backupId,
            queuedLocalRemoval: false
         }
      }

      const jobId = await enqueueDetachedJob(
         orca,
         options,
         "remove-source",
         removeSpec.summary,
         { removeSpec },
         state.orcaRole
      )
      return {
         ...pushed,
         localRemoved: false,
         queuedLocalRemoval: true,
         localJobId: jobId
      }
   })
}
