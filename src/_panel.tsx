/*
 * Lifetime Ownership Tree (_panel.tsx Orca declarative panel entry)
 * - Orca desktop declarative host
 *   -> _panel.tsx: setup(ctx), Panel()
 *      -> atoms (state persisted in UI/plugin storage, cleared on unmount except persisted keys)
 *      -> plugin.request(...) / plugin.on("state.updated") -> handlers.ts in worker process
 */
import {
   atom,
   Badge,
   Box,
   Button,
   Callout,
   Card,
   Checkbox,
   Collapsible,
   derived,
   EmptyState,
   Field,
   Heading,
   IconButton,
   Input,
   KeyValue,
   List,
   ListItem,
   plugin,
   read,
   RelativeTime,
   Row,
   Select,
   Separator,
   set,
   Spinner,
   Stack,
   Switch,
   Tab,
   Tabs,
   Text,
   type PanelContext
} from "orca"
import type { LastJobStatus } from "./handlers"
import type {
   BatchMovePlan,
   MovePlan,
   MoveRequest,
   OrcaScanResult,
   ProjectSummary,
   WorkspaceSummary
} from "./sqlite.mjs"
import type {
   ChatBundleManifest,
   LocalBundleFile,
   RemoteScanResult,
   TailscalePeer
} from "./transfer.mjs"

const scanAtom = atom<OrcaScanResult | null>(null)
const lastJobAtom = atom<LastJobStatus | null>(null)
const loadingAtom = atom<boolean>(true)
const errorAtom = atom<string | null>(null)
const busyActionAtom = atom<string | null>(null)

const activeTabAtom = atom<"move" | "transfer" | "backups">("tab", "move", { persist: "plugin" })
const searchAtom = atom<string>("search", "", { persist: "plugin" })
const showHiddenProjectsAtom = atom<boolean>("showHiddenProjects", false, { persist: "plugin" })

const multiSelectAtom = atom<boolean>("multiSelect", false, { persist: "plugin" })
const selectedWorktreeIdsAtom = atom<string[]>([])
const selectedWorktreeIdAtom = atom<string | null>(null)
const selectedSessionModeAtom = atom<string>("__workspace__")
const targetRepoIdAtom = atom<string>("")
const targetWorktreeIdAtom = atom<string>("__new__")
const customNameAtom = atom<string>("")
const confirmMoveAtom = atom<boolean>(false)
const confirmRestoreIdAtom = atom<string | null>(null)

const previewPlanAtom = atom<MovePlan | null>(null)
const previewBatchAtom = atom<BatchMovePlan | null>(null)
const previewErrorAtom = atom<string | null>(null)
const previewLoadingAtom = atom<boolean>(false)
const noticeMessageAtom = atom<string | null>(null)

const exportPathAtom = atom<string>("")
const localBundlesAtom = atom<LocalBundleFile[]>([])
const importPathAtom = atom<string>("")
const inspectedBundleAtom = atom<{ bundlePath: string; manifest: ChatBundleManifest } | null>(null)
const importTargetRepoIdAtom = atom<string>("")
const importAsCopyAtom = atom<boolean>(false)
const confirmImportAtom = atom<boolean>(false)

const tailscalePeersAtom = atom<TailscalePeer[]>([])
const sshTargetAtom = atom<string>("sshTarget", "", { persist: "plugin" })
const sshUserAtom = atom<string>("sshUser", "", { persist: "plugin" })
const remoteScanAtom = atom<RemoteScanResult | null>(null)
const remoteTargetRepoIdAtom = atom<string>("")
const sshImportAsCopyAtom = atom<boolean>(false)
const sshKeepSourceAtom = atom<boolean>(false)
const confirmSshPushAtom = atom<boolean>(false)

function formatSshTarget(target: string, user: string): string {
   const host = target.trim()
   const u = user.trim()
   if (!host||!u||host.includes("@")) return host
   return `${u}@${host}`
}

const visibleProjects = derived<ProjectSummary[]>(() => {
   const scan = read(scanAtom)
   if (!scan) return []
   const showHidden = read(showHiddenProjectsAtom)
   return scan.projects.filter((p) => showHidden || !p.hidden)
})

const filteredWorkspaces = derived<WorkspaceSummary[]>(() => {
   const scan = read(scanAtom)
   if (!scan) return []
   const showHidden = read(showHiddenProjectsAtom)
   const query = read(searchAtom).trim().toLowerCase()
   return scan.workspaces.filter((ws) => {
      if (!showHidden&&ws.repoHidden) return false
      if (!query) return true
      const haystack = [
         ws.displayName,
         ws.repoName,
         ...ws.sessions.map((s) => `${s.conversationName} ${s.provider} ${s.lastPrompt}`)
      ]
         .join(" ")
         .toLowerCase()
      return haystack.includes(query)
   })
})

const selectedWorkspace = derived<WorkspaceSummary | null>(() => {
   const scan = read(scanAtom)
   const wid = read(selectedWorktreeIdAtom)
   if (!scan||!wid) return null
   return scan.workspaces.find((w) => w.worktreeId === wid) ?? null
})

function formatBytes(bytes: number): string {
   if (bytes < 1024) return `${bytes} B`
   if (bytes < 1024*1024) return `${(bytes/1024).toFixed(1)} KB`
   return `${(bytes/(1024*1024)).toFixed(1)} MB`
}

function syncDefaultsAfterScan(scan: OrcaScanResult): void {
   const showHidden = read(showHiddenProjectsAtom)
   const workspaces = scan.workspaces.filter((w) => showHidden || !w.repoHidden)
   const currentWid = read(selectedWorktreeIdAtom)
   const stillExists = currentWid&&scan.workspaces.some((w) => w.worktreeId === currentWid)
   const chosenWs = stillExists
      ? scan.workspaces.find((w) => w.worktreeId === currentWid)!
      : (workspaces.find((w) => w.sessions.length > 0) ?? workspaces[0] ?? null)

   set(selectedWorktreeIdAtom, chosenWs ? chosenWs.worktreeId : null)
   const validIds = new Set(scan.workspaces.map((w) => w.worktreeId))
   set(
      selectedWorktreeIdsAtom,
      read(selectedWorktreeIdsAtom).filter((id) => validIds.has(id))
   )
   set(selectedSessionModeAtom, "__workspace__")
   set(customNameAtom, chosenWs ? chosenWs.displayName : "")

   const visibleProj = scan.projects.filter((p) => showHidden || !p.hidden)
   const currentTarget = read(targetRepoIdAtom)
   const validTarget = visibleProj.some((p) => p.id === currentTarget)
   if (!validTarget||(chosenWs&&currentTarget === chosenWs.repoId&&!chosenWs.isMainWorktree)) {
      const other =
         visibleProj.find((p) => !chosenWs || p.id !== chosenWs.repoId) ?? visibleProj[0] ?? null
      set(targetRepoIdAtom, other ? other.id : "")
   }
   if (
      !read(importTargetRepoIdAtom) ||
      !visibleProj.some((p) => p.id === read(importTargetRepoIdAtom))
   ) {
      set(importTargetRepoIdAtom, visibleProj[0]?.id ?? "")
   }
   set(targetWorktreeIdAtom, "__new__")
   set(confirmMoveAtom, false)
}

function buildMoveRequest() {
   const ws = read(selectedWorkspace)
   const targetRepoId = read(targetRepoIdAtom)
   if (!ws||!targetRepoId) return null
   const sessionMode = read(selectedSessionModeAtom)
   const targetWt = read(targetWorktreeIdAtom)
   const customName = read(customNameAtom).trim()

   if (sessionMode === "__workspace__"&&targetWt === "__new__") {
      return {
         mode: "workspace" as const,
         sourceWorktreeId: ws.worktreeId,
         targetRepoId,
         ...(customName ? { newDisplayName: customName } : {})
      }
   }

   const sessionIds =
      sessionMode === "__workspace__" ? ws.sessions.map((s) => s.sessionId) : [sessionMode]

   return {
      mode: "sessions" as const,
      sourceWorktreeId: ws.worktreeId,
      sessionIds,
      targetRepoId,
      ...(targetWt&&targetWt !== "__new__" ? { targetWorktreeId: targetWt } : {}),
      ...(customName ? { newDisplayName: customName } : {})
   }
}

function buildBatchMoveRequests(): MoveRequest[] {
   const targetRepoId = read(targetRepoIdAtom)
   const targetWt = read(targetWorktreeIdAtom)
   const selectedIds = read(selectedWorktreeIdsAtom)
   if (!targetRepoId||selectedIds.length === 0) return []
   return selectedIds.map((wid) =>
      targetWt&&targetWt !== "__new__"
         ? { mode: "sessions" as const, sourceWorktreeId: wid, targetRepoId, targetWorktreeId: targetWt }
         : { mode: "workspace" as const, sourceWorktreeId: wid, targetRepoId }
   )
}

async function refreshPreview(): Promise<void> {
   if (read(multiSelectAtom)) {
      set(previewPlanAtom, null)
      const reqs = buildBatchMoveRequests()
      if (reqs.length === 0) {
         set(previewBatchAtom, null)
         set(previewErrorAtom, "Select one or more chats above to move.")
         return
      }
      set(previewLoadingAtom, true)
      set(previewErrorAtom, null)
      try {
         const res = await plugin.request("move.previewBatch", { requests: reqs })
         set(previewBatchAtom, res.batch)
      } catch (err) {
         set(previewBatchAtom, null)
         set(previewErrorAtom, err instanceof Error ? err.message : String(err))
      } finally {
         set(previewLoadingAtom, false)
      }
      return
   }

   set(previewBatchAtom, null)
   const req = buildMoveRequest()
   if (!req) {
      set(previewPlanAtom, null)
      set(previewErrorAtom, null)
      return
   }
   set(previewLoadingAtom, true)
   set(previewErrorAtom, null)
   try {
      const res = await plugin.request("move.preview", { request: req })
      set(previewPlanAtom, res.plan)
   } catch (err) {
      set(previewPlanAtom, null)
      set(previewErrorAtom, err instanceof Error ? err.message : String(err))
   } finally {
      set(previewLoadingAtom, false)
   }
}

async function refreshTransferLists(): Promise<void> {
   try {
      const [bundlesRes, peersRes] = await Promise.all([
         plugin.request("bundle.listLocal").catch(() => ({ files: [] })),
         plugin.request("remote.peers").catch(() => ({ peers: [] }))
      ])
      set(localBundlesAtom, bundlesRes.files)
      set(tailscalePeersAtom, peersRes.peers)
      if (!read(importPathAtom)&&bundlesRes.files.length > 0) {
         set(importPathAtom, bundlesRes.files[0].path)
      }
      if (!read(sshTargetAtom)&&peersRes.peers.length > 0) {
         const online = peersRes.peers.find((p) => p.online) ?? peersRes.peers[0]
         set(sshTargetAtom, online.dnsName || online.hostName)
      }
   } catch {
      // ignore non-fatal transfer discovery failure
   }
}

async function refreshState(): Promise<void> {
   set(loadingAtom, true)
   set(errorAtom, null)
   try {
      const res = await plugin.request("state.scan")
      set(scanAtom, res.state)
      set(lastJobAtom, res.lastJob)
      syncDefaultsAfterScan(res.state)
      await Promise.all([refreshPreview(), refreshTransferLists()])
   } catch (err) {
      set(errorAtom, err instanceof Error ? err.message : String(err))
   } finally {
      set(loadingAtom, false)
   }
}

function selectWorkspace(ws: WorkspaceSummary): void {
   set(selectedWorktreeIdAtom, ws.worktreeId)
   set(selectedSessionModeAtom, "__workspace__")
   set(customNameAtom, ws.displayName)
   set(confirmMoveAtom, false)
   set(noticeMessageAtom, null)

   const scan = read(scanAtom)
   if (scan&&read(targetRepoIdAtom) === ws.repoId&&!ws.isMainWorktree) {
      const projects = read(visibleProjects)
      const other = projects.find((p) => p.id !== ws.repoId)
      if (other) {
         set(targetRepoIdAtom, other.id)
         set(targetWorktreeIdAtom, other.kind === "git" ? `${other.id}::${other.path}` : "__new__")
      }
   }
   void refreshPreview()
}

function selectTargetProject(repoId: string): void {
   set(targetRepoIdAtom, repoId)
   set(confirmMoveAtom, false)
   set(noticeMessageAtom, null)
   const scan = read(scanAtom)
   const proj = scan?.projects.find((p) => p.id === repoId)
   if (proj?.kind === "git") {
      const ws =
         scan?.workspaces.find((w) => w.repoId === repoId&&w.isMainWorktree) ??
         scan?.workspaces.find((w) => w.repoId === repoId)
      set(targetWorktreeIdAtom, ws?.worktreeId ?? `${proj.id}::${proj.path}`)
   } else {
      set(targetWorktreeIdAtom, "__new__")
   }
   void refreshPreview()
}

function toggleWorktreeChecked(worktreeId: string, checked: boolean): void {
   const prev = read(selectedWorktreeIdsAtom)
   const next = checked
      ? prev.includes(worktreeId)
         ? prev
         : [...prev, worktreeId]
      : prev.filter((id) => id !== worktreeId)
   set(selectedWorktreeIdsAtom, next)
   set(confirmMoveAtom, false)
   set(noticeMessageAtom, null)
   void refreshPreview()
}

async function executeMove(): Promise<void> {
   if (read(multiSelectAtom)) {
      const reqs = buildBatchMoveRequests()
      if (reqs.length === 0) return
      set(busyActionAtom, `Moving ${reqs.length} chats...`)
      set(errorAtom, null)
      set(noticeMessageAtom, null)
      try {
         const res = await plugin.request("move.executeBatch", { requests: reqs })
         set(confirmMoveAtom, false)
         set(noticeMessageAtom, res.message)
         if (res.mode === "inline") await refreshState()
      } catch (err) {
         set(errorAtom, err instanceof Error ? err.message : String(err))
      } finally {
         set(busyActionAtom, null)
      }
      return
   }

   const req = buildMoveRequest()
   if (!req) return
   set(busyActionAtom, "Moving chat...")
   set(errorAtom, null)
   set(noticeMessageAtom, null)
   try {
      const res = await plugin.request("move.execute", { request: req })
      set(confirmMoveAtom, false)
      set(noticeMessageAtom, res.message)
      if (res.mode === "inline") await refreshState()
   } catch (err) {
      set(errorAtom, err instanceof Error ? err.message : String(err))
   } finally {
      set(busyActionAtom, null)
   }
}

async function executeRestore(backupId: string): Promise<void> {
   set(busyActionAtom, "Restoring backup...")
   set(errorAtom, null)
   set(noticeMessageAtom, null)
   try {
      const res = await plugin.request("backup.restore", { backupId })
      set(confirmRestoreIdAtom, null)
      set(noticeMessageAtom, res.message)
      if (res.mode === "inline") await refreshState()
   } catch (err) {
      set(errorAtom, err instanceof Error ? err.message : String(err))
   } finally {
      set(busyActionAtom, null)
   }
}

async function exportBundle(): Promise<void> {
   const ws = read(selectedWorkspace)
   if (!ws) return
   set(busyActionAtom, "Exporting chat bundle...")
   set(errorAtom, null)
   set(noticeMessageAtom, null)
   try {
      const out = read(exportPathAtom).trim()
      const res = await plugin.request("bundle.export", {
         sourceWorktreeId: ws.worktreeId,
         ...(out ? { outputPath: out } : {})
      })
      set(importPathAtom, res.bundlePath)
      set(
         noticeMessageAtom,
         `Exported "${ws.displayName}" (${formatBytes(res.sizeBytes)}) to ${res.bundlePath}`
      )
      await refreshTransferLists()
   } catch (err) {
      set(errorAtom, err instanceof Error ? err.message : String(err))
   } finally {
      set(busyActionAtom, null)
   }
}

async function inspectImportFile(): Promise<void> {
   const path = read(importPathAtom).trim()
   if (!path) return
   set(busyActionAtom, "Inspecting bundle...")
   set(errorAtom, null)
   try {
      const res = await plugin.request("bundle.inspect", { bundlePath: path })
      set(inspectedBundleAtom, { bundlePath: res.bundlePath, manifest: res.manifest })
      set(confirmImportAtom, false)
   } catch (err) {
      set(inspectedBundleAtom, null)
      set(errorAtom, err instanceof Error ? err.message : String(err))
   } finally {
      set(busyActionAtom, null)
   }
}

async function executeImportBundle(): Promise<void> {
   const bundlePath = read(importPathAtom).trim()
   const targetRepoId = read(importTargetRepoIdAtom)
   if (!bundlePath||!targetRepoId) return
   set(busyActionAtom, "Importing chat bundle...")
   set(errorAtom, null)
   set(noticeMessageAtom, null)
   try {
      const res = await plugin.request("bundle.import", {
         bundlePath,
         targetRepoId,
         importAsCopy: read(importAsCopyAtom)
      })
      set(confirmImportAtom, false)
      set(noticeMessageAtom, res.message)
      if (res.mode === "inline") await refreshState()
   } catch (err) {
      set(errorAtom, err instanceof Error ? err.message : String(err))
   } finally {
      set(busyActionAtom, null)
   }
}

async function deleteSingleBackup(backupId: string): Promise<void> {
   set(busyActionAtom, "Deleting backup...")
   set(errorAtom, null)
   set(noticeMessageAtom, null)
   try {
      await plugin.request("backup.delete", { backupId })
      set(confirmRestoreIdAtom, null)
      set(noticeMessageAtom, `Deleted backup ${backupId}.`)
      await refreshState()
   } catch (err) {
      set(errorAtom, err instanceof Error ? err.message : String(err))
   } finally {
      set(busyActionAtom, null)
   }
}

async function pruneOldBackups(): Promise<void> {
   set(busyActionAtom, "Pruning old backups...")
   set(errorAtom, null)
   set(noticeMessageAtom, null)
   try {
      const res = await plugin.request("backup.prune", { keepCount: 10 })
      set(
         noticeMessageAtom,
         res.deletedCount > 0
            ? `Pruned ${res.deletedCount} old backup(s); kept latest ${res.remainingCount}.`
            : `Nothing to prune (${res.remainingCount} backup(s) total).`
      )
      await refreshState()
   } catch (err) {
      set(errorAtom, err instanceof Error ? err.message : String(err))
   } finally {
      set(busyActionAtom, null)
   }
}

async function connectRemoteSsh(): Promise<void> {
   const target = formatSshTarget(read(sshTargetAtom), read(sshUserAtom))
   if (!target) return
   set(busyActionAtom, `Connecting to ${target}...`)
   set(errorAtom, null)
   set(noticeMessageAtom, null)
   try {
      const remote = await plugin.request("remote.inspect", { sshTarget: target })
      set(remoteScanAtom, remote)
      const firstProj = remote.projects.find((p) => !p.hidden) ?? remote.projects[0]
      set(remoteTargetRepoIdAtom, firstProj?.id ?? "")
      set(confirmSshPushAtom, false)
      set(
         noticeMessageAtom,
         `Connected to ${remote.hostname} (${remote.platform}) - ${remote.projects.length} project(s) found.`
      )
   } catch (err) {
      set(remoteScanAtom, null)
      set(errorAtom, err instanceof Error ? err.message : String(err))
   } finally {
      set(busyActionAtom, null)
   }
}

async function executeSshPush(): Promise<void> {
   const ws = read(selectedWorkspace)
   const remote = read(remoteScanAtom)
   const targetRepoId = read(remoteTargetRepoIdAtom)
   if (!ws||!remote||!targetRepoId) return
   const keepSource = read(sshKeepSourceAtom)
   set(
      busyActionAtom,
      `${keepSource ? "Copying" : "Moving"} "${ws.displayName}" to ${remote.hostname}...`
   )
   set(errorAtom, null)
   set(noticeMessageAtom, null)
   try {
      const res = await plugin.request("remote.push", {
         sshTarget: remote.sshTarget,
         sourceWorktreeId: ws.worktreeId,
         targetRepoId,
         importAsCopy: read(sshImportAsCopyAtom),
         keepSource
      })
      set(confirmSshPushAtom, false)
      const restartedNote = res.restartedOrca ? " (remote Orca restarted cleanly)" : ""
      const verifiedNote = res.verifiedRemote ? " Remote SQLite verified." : ""
      const localNote = res.queuedLocalRemoval
         ? " Restarting local Orca cleanly to remove source chat."
         : res.localRemoved
            ? ` Removed local source (backup ${res.localBackupId}).`
            : ""
      set(
         noticeMessageAtom,
         `${keepSource ? "Copied" : "Moved"} "${res.remoteResult.displayName}" (${formatBytes(res.bundleSizeBytes)}) to ${remote.hostname} -> "${res.remoteResult.targetRepoName}"${restartedNote}.${verifiedNote}${localNote}`
      )
      await refreshState()
   } catch (err) {
      set(errorAtom, err instanceof Error ? err.message : String(err))
   } finally {
      set(busyActionAtom, null)
   }
}

async function dismissLastJob(): Promise<void> {
   set(lastJobAtom, null)
   await plugin.request("job.dismiss")
}

export function setup(ctx: PanelContext): void {
   ctx.subscriptions.push(
      plugin.on("state.updated", (payload) => {
         set(scanAtom, payload.state)
         set(lastJobAtom, payload.lastJob)
         syncDefaultsAfterScan(payload.state)
         void refreshPreview()
      })
   )
   void refreshState()
}

function formatLastJobText(lastJob: LastJobStatus): string {
   if (lastJob.error) return lastJob.error
   if (lastJob.result&&"plan" in lastJob.result) {
      return `${lastJob.result.plan.summary} (backup: ${lastJob.result.backupId})`
   }
   if (lastJob.result&&"batch" in lastJob.result) {
      return `${lastJob.result.batch.summary} (backup: ${lastJob.result.backupId})`
   }
   if (lastJob.result&&"importedSessionIds" in lastJob.result) {
      return `Imported "${lastJob.result.displayName}" -> "${lastJob.result.targetRepoName}" (backup: ${lastJob.result.backupId})`
   }
   return "Operation finished."
}

export default function Panel() {
   const loading = read(loadingAtom)
   const scan = read(scanAtom)
   const lastJob = read(lastJobAtom)
   const error = read(errorAtom)
   const busy = read(busyActionAtom)
   const notice = read(noticeMessageAtom)
   const activeTab = read(activeTabAtom)
   const showHidden = read(showHiddenProjectsAtom)
   const search = read(searchAtom)

   const workspaces = read(filteredWorkspaces)
   const projects = read(visibleProjects)
   const multiSelect = read(multiSelectAtom)
   const selectedIds = read(selectedWorktreeIdsAtom)
   const currentWs = read(selectedWorkspace)
   const targetRepoId = read(targetRepoIdAtom)
   const targetRepo = projects.find((p) => p.id === targetRepoId) ?? null
   const sessionMode = read(selectedSessionModeAtom)
   const targetWt = read(targetWorktreeIdAtom)
   const plan = read(previewPlanAtom)
   const batchPlan = read(previewBatchAtom)
   const previewErr = read(previewErrorAtom)
   const previewLoading = read(previewLoadingAtom)
   const confirmMove = read(confirmMoveAtom)
   const confirmRestoreId = read(confirmRestoreIdAtom)

   const localBundles = read(localBundlesAtom)
   const importPath = read(importPathAtom)
   const inspectedBundle = read(inspectedBundleAtom)
   const importTargetRepoId = read(importTargetRepoIdAtom)
   const importAsCopy = read(importAsCopyAtom)
   const confirmImport = read(confirmImportAtom)

   const tailscalePeers = read(tailscalePeersAtom)
   const sshTarget = read(sshTargetAtom)
   const sshUser = read(sshUserAtom)
   const resolvedSshTarget = formatSshTarget(sshTarget, sshUser)
   const remoteScan = read(remoteScanAtom)
   const remoteTargetRepoId = read(remoteTargetRepoIdAtom)
   const sshImportAsCopy = read(sshImportAsCopyAtom)
   const sshKeepSource = read(sshKeepSourceAtom)
   const confirmSshPush = read(confirmSshPushAtom)

   const targetWorkspaces = scan ? scan.workspaces.filter((w) => w.repoId === targetRepoId) : []

   return (
      <Stack gap="md">
         <Row justify="between" align="center">
            <Row gap="xs" align="center">
               <Heading level={2}>Chat Mover</Heading>
               {scan ? (
                  <Badge tone={scan.orcaRunning ? "accent" : "neutral"}>
                     {scan.orcaRunning ? "Orca Live" : "Offline"}
                  </Badge>
               ) : null}
            </Row>
            <IconButton
               icon="refresh"
               label="Refresh state"
               variant="ghost"
               size="sm"
               disabled={loading || Boolean(busy)}
               onPress={refreshState}
            />
         </Row>

         {lastJob ? (
            <Callout
               tone={
                  lastJob.status === "error"
                     ? "danger"
                     : lastJob.status === "completed"
                        ? "success"
                        : "accent"
               }
               title={
                  lastJob.status === "error"
                     ? "Last migration failed"
                     : lastJob.status === "completed"
                        ? "Chat moved successfully"
                        : "Migration in progress"
               }
               icon={lastJob.status === "error" ? "error" : "check"}
            >
               <Stack gap="xs">
                  <Text size="xs">{formatLastJobText(lastJob)}</Text>
                  <Row justify="end">
                     <Button size="xs" variant="ghost" onPress={dismissLastJob}>
                        Dismiss
                     </Button>
                  </Row>
               </Stack>
            </Callout>
         ) : null}

         {notice ? (
            <Callout tone="accent" title="Status" icon="info">
               <Text size="xs">{notice}</Text>
            </Callout>
         ) : null}

         {error ? (
            <Callout tone="danger" title="Error" icon="error">
               <Text size="xs">{error}</Text>
            </Callout>
         ) : null}

         {loading&&!scan ? (
            <Row gap="sm" align="center">
               <Spinner label="Scanning Orca databases" />
               <Text muted size="sm">
                  Scanning Orca databases...
               </Text>
            </Row>
         ) : null}

         {scan ? (
            <Tabs
               label="Chat Mover Views"
               value={activeTab}
               onChange={(v) =>
                  set(
                     activeTabAtom,
                     v === "backups" ? "backups" : v === "transfer" ? "transfer" : "move"
                  )
               }
            >
               <Tab value="move" label="Move" icon="next">
                  <Stack gap="md">
                     <Stack gap="xs">
                        <Input
                           label="Search chats or projects"
                           labelHidden
                           type="search"
                           placeholder="Filter chats or projects..."
                           value={search}
                           onChange={(v) => set(searchAtom, v)}
                        />
                        <Row justify="between" align="center" wrap>
                           <Switch
                              label="Show hidden projects"
                              checked={showHidden}
                              onChange={(v) => {
                                 set(showHiddenProjectsAtom, v)
                                 if (scan) syncDefaultsAfterScan(scan)
                                 void refreshPreview()
                              }}
                           />
                           <Switch
                              label="Select multiple"
                              checked={multiSelect}
                              onChange={(v) => {
                                 set(multiSelectAtom, v)
                                 if (v&&selectedIds.length === 0&&currentWs) {
                                    set(selectedWorktreeIdsAtom, [currentWs.worktreeId])
                                 }
                                 set(confirmMoveAtom, false)
                                 void refreshPreview()
                              }}
                           />
                        </Row>
                     </Stack>

                     {workspaces.length === 0 ? (
                        <EmptyState
                           icon="folder"
                           title="No matching chats"
                           description="Try clearing the search filter or showing hidden projects."
                        />
                     ) : (
                        <Card
                           title={
                              multiSelect
                                 ? `1. Source Chats (${selectedIds.length} selected)`
                                 : "1. Source Chat"
                           }
                           description={`${workspaces.length} workspace(s) across ${projects.length} project(s)`}
                        >
                           <Stack gap="xs">
                              {multiSelect ? (
                                 <Row gap="xs" justify="between" align="center">
                                    <Row gap="xs">
                                       <Button
                                          size="xs"
                                          variant="outline"
                                          onPress={() => {
                                             set(
                                                selectedWorktreeIdsAtom,
                                                workspaces.map((w) => w.worktreeId)
                                             )
                                             set(confirmMoveAtom, false)
                                             void refreshPreview()
                                          }}
                                       >
                                          Select all ({workspaces.length})
                                       </Button>
                                       <Button
                                          size="xs"
                                          variant="ghost"
                                          disabled={selectedIds.length === 0}
                                          onPress={() => {
                                             set(selectedWorktreeIdsAtom, [])
                                             set(confirmMoveAtom, false)
                                             void refreshPreview()
                                          }}
                                       >
                                          Clear
                                       </Button>
                                    </Row>
                                    <Badge tone={selectedIds.length > 0 ? "accent" : "neutral"}>
                                       {selectedIds.length} selected
                                    </Badge>
                                 </Row>
                              ) : null}

                              <Box maxHeight={220} scroll="y">
                                 {multiSelect ? (
                                    <Stack gap="xs">
                                       {workspaces.map((ws) => {
                                          const count = ws.sessions.length
                                          const desc = `${ws.repoName} - ${count} chat${
                                             count === 1 ? "" : "s"
                                          }${ws.isMainWorktree ? " - main workspace" : ""}${
                                             ws.isLive ? " - live" : ""
                                          }`
                                          return (
                                             <Checkbox
                                                key={ws.worktreeId}
                                                label={ws.displayName}
                                                description={desc}
                                                checked={selectedIds.includes(ws.worktreeId)}
                                                onChange={(checked) =>
                                                   toggleWorktreeChecked(ws.worktreeId, checked)
                                                }
                                             />
                                          )
                                       })}
                                    </Stack>
                                 ) : (
                                    <List label="Chats and workspaces">
                                       {workspaces.map((ws) => {
                                          const count = ws.sessions.length
                                          const desc = `${ws.repoName} - ${count} chat${
                                             count === 1 ? "" : "s"
                                          }${ws.isMainWorktree ? " - main workspace" : ""}${
                                             ws.isLive ? " - live" : ""
                                          }`
                                          return (
                                             <ListItem
                                                key={ws.worktreeId}
                                                title={ws.displayName}
                                                description={desc}
                                                icon={ws.repoKind === "git" ? "branch" : "agent"}
                                                current={currentWs?.worktreeId === ws.worktreeId}
                                                onPress={() => selectWorkspace(ws)}
                                             >
                                                {ws.lastActivityAt > 0 ? (
                                                   <RelativeTime at={ws.lastActivityAt} muted />
                                                ) : null}
                                             </ListItem>
                                          )
                                       })}
                                    </List>
                                 )}
                              </Box>
                           </Stack>
                        </Card>
                     )}

                     {multiSelect || currentWs ? (
                        <Card
                           title="2. Target Project"
                           description={
                              multiSelect
                                 ? `Moving ${selectedIds.length} selected chat(s)`
                                 : `From: ${currentWs?.repoName ?? ""}`
                           }
                        >
                           <Stack gap="sm">
                              {!multiSelect&&currentWs&&currentWs.sessions.length > 1 ? (
                                 <Field label="What to move">
                                    <Select
                                       label="What to move"
                                       labelHidden
                                       value={sessionMode}
                                       options={[
                                          {
                                             value: "__workspace__",
                                             label: `Entire workspace (${currentWs.sessions.length} chats)`
                                          },
                                          ...currentWs.sessions.map((s) => ({
                                             value: s.sessionId,
                                             label: `${s.conversationName || s.sessionId.slice(0, 8)} (${s.provider}, ${s.itemCount} items)`
                                          }))
                                       ]}
                                       onChange={(val) => {
                                          set(selectedSessionModeAtom, val)
                                          if (val !== "__workspace__") {
                                             const found = currentWs.sessions.find(
                                                (s) => s.sessionId === val
                                             )
                                             if (found?.conversationName)
                                                set(customNameAtom, found.conversationName)
                                          } else {
                                             set(customNameAtom, currentWs.displayName)
                                          }
                                          set(confirmMoveAtom, false)
                                          void refreshPreview()
                                       }}
                                    />
                                 </Field>
                              ) : null}

                              <Field label="Destination project">
                                 <Select
                                    label="Destination project"
                                    labelHidden
                                    value={targetRepoId}
                                    options={projects.map((p) => ({
                                       value: p.id,
                                       label: `${p.displayName} (${p.kind}${p.hidden ? ", hidden" : ""})`,
                                       disabled:
                                          !multiSelect &&
                                          Boolean(currentWs) &&
                                          p.id === currentWs!.repoId &&
                                          !currentWs!.isMainWorktree &&
                                          sessionMode === "__workspace__"
                                    }))}
                                    onChange={selectTargetProject}
                                 />
                              </Field>

                              {targetRepo &&
                              (targetRepo.kind === "git" ||
                                 (!multiSelect&&sessionMode !== "__workspace__")) ? (
                                 <Field label="Target workspace in project">
                                    <Select
                                       label="Target workspace"
                                       labelHidden
                                       value={targetWt}
                                       options={[
                                          ...(targetRepo.kind === "folder"
                                             ? [
                                                  {
                                                     value: "__new__",
                                                     label: "Create new chat workspace"
                                                  }
                                               ]
                                             : []),
                                          ...targetWorkspaces.map((tw) => ({
                                             value: tw.worktreeId,
                                             label: `${tw.displayName}${tw.isMainWorktree ? " (main)" : ""}`
                                          }))
                                       ]}
                                       onChange={(v) => {
                                          set(targetWorktreeIdAtom, v)
                                          set(confirmMoveAtom, false)
                                          void refreshPreview()
                                       }}
                                    />
                                 </Field>
                              ) : null}

                              {!multiSelect &&
                              (!targetRepo || targetRepo.kind === "folder") &&
                              targetWt === "__new__" ? (
                                 <Field label="Chat display name">
                                    <Input
                                       label="Chat display name"
                                       labelHidden
                                       placeholder="Keep current name"
                                       value={read(customNameAtom)}
                                       onChange={(v) => {
                                          set(customNameAtom, v)
                                          set(confirmMoveAtom, false)
                                          void refreshPreview()
                                       }}
                                    />
                                 </Field>
                              ) : null}
                           </Stack>
                        </Card>
                     ) : null}

                     {previewLoading ? (
                        <Row gap="xs" align="center">
                           <Spinner label="Computing migration plan" />
                           <Text muted size="xs">
                              Validating migration plan...
                           </Text>
                        </Row>
                     ) : null}

                     {previewErr ? (
                        <Callout
                           tone="warning"
                           title="Cannot move with current selection"
                           icon="warning"
                        >
                           <Text size="xs">
                              {projects.length <= 1
                                 ? `${previewErr} Add another project in Orca (or toggle "Show hidden projects" above) to move chats there.`
                                 : previewErr}
                           </Text>
                        </Callout>
                     ) : null}

                     {(plan || batchPlan)&&!previewErr ? (
                        <Card
                           title="3. Review & Apply"
                           description={batchPlan ? batchPlan.summary : plan!.summary}
                        >
                           <Stack gap="sm">
                              {batchPlan ? (
                                 <KeyValue
                                    items={[
                                       {
                                          label: "Mode",
                                          value: `Batch move (${batchPlan.totalChats} chats)`
                                       },
                                       {
                                          label: "Total sessions",
                                          value: String(batchPlan.totalSessions)
                                       },
                                       {
                                          label: "Execution",
                                          value: scan.orcaRunning ? "Auto-restart Orca" : "Immediate"
                                       }
                                    ]}
                                 />
                              ) : (
                                 <KeyValue
                                    items={[
                                       {
                                          label: "Mode",
                                          value:
                                             plan!.effectiveMode === "workspace"
                                                ? "Folder workspace move"
                                                : "Session tab move"
                                       },
                                       { label: "Target project", value: plan!.targetRepoName },
                                       { label: "Sessions", value: String(plan!.sessionIds.length) }
                                    ]}
                                 />
                              )}

                              {(batchPlan ? batchPlan.warnings : plan!.warnings).length > 0 ? (
                                 <Callout tone="warning" title="Notes" icon="warning">
                                    <Stack gap="xs">
                                       {(batchPlan ? batchPlan.warnings : plan!.warnings).map(
                                          (w, idx) => (
                                             <Text key={idx} size="xs">
                                                - {w}
                                             </Text>
                                          )
                                       )}
                                    </Stack>
                                 </Callout>
                              ) : null}

                              <Collapsible
                                 title={`Database operations (${(batchPlan ? batchPlan.dbOperations : plan!.dbOperations).length})`}
                              >
                                 <Stack gap="xs">
                                    {(batchPlan ? batchPlan.dbOperations : plan!.dbOperations).map(
                                       (op, i) => (
                                          <Text key={i} size="xs" muted>
                                             {i + 1}. {op}
                                          </Text>
                                       )
                                    )}
                                 </Stack>
                              </Collapsible>

                              <Separator />

                              {!confirmMove ? (
                                 <Button
                                    tone="accent"
                                    icon="next"
                                    disabled={Boolean(busy)}
                                    onPress={() => set(confirmMoveAtom, true)}
                                 >
                                    {batchPlan
                                       ? scan.orcaRunning
                                          ? `Move ${batchPlan.totalChats} Chats & Restart Orca`
                                          : `Move ${batchPlan.totalChats} Chats Now`
                                       : scan.orcaRunning
                                          ? "Move Chat & Restart Orca"
                                          : "Move Chat Now"}
                                 </Button>
                              ) : (
                                 <Callout
                                    tone="warning"
                                    title={
                                       scan.orcaRunning
                                          ? "Orca will restart cleanly"
                                          : "Confirm migration"
                                    }
                                    icon="warning"
                                 >
                                    <Stack gap="xs">
                                       <Text size="xs">
                                          {scan.orcaRunning
                                             ? "Chat Mover will stop Orca cleanly, save a backup, update SQLite atomically, and reopen Orca."
                                             : "A full SQLite backup will be saved and both databases will be updated atomically."}
                                       </Text>
                                       <Row gap="xs">
                                          <Button
                                             tone="accent"
                                             icon="check"
                                             disabled={Boolean(busy)}
                                             onPress={executeMove}
                                          >
                                             {busy ? busy : "Confirm Move"}
                                          </Button>
                                          <Button
                                             variant="ghost"
                                             disabled={Boolean(busy)}
                                             onPress={() => set(confirmMoveAtom, false)}
                                          >
                                             Cancel
                                          </Button>
                                       </Row>
                                    </Stack>
                                 </Callout>
                              )}
                           </Stack>
                        </Card>
                     ) : null}
                  </Stack>
               </Tab>

               <Tab value="transfer" label="Transfer" icon="cloud">
                  <Stack gap="md">
                     <Card
                        title="Direct Transfer via SSH / Tailscale"
                        description={
                           currentWs
                              ? `Selected chat: "${currentWs.displayName}"`
                              : "Select a source chat on the Move tab first"
                        }
                     >
                        <Stack gap="sm">
                           {tailscalePeers.length > 0 ? (
                              <Field label="Tailscale peers">
                                 <Select
                                    label="Tailscale peers"
                                    labelHidden
                                    value={sshTarget}
                                    options={tailscalePeers.map((p) => ({
                                       value: p.dnsName || p.hostName,
                                       label: `${p.hostName} (${p.os}${p.online ? ", online" : ", offline"})`
                                    }))}
                                    onChange={(v) => {
                                       set(sshTargetAtom, v)
                                       set(sshUserAtom, "")
                                       set(remoteScanAtom, null)
                                       set(confirmSshPushAtom, false)
                                    }}
                                 />
                              </Field>
                           ) : null}

                           <Field label="SSH target (host or user@host)">
                              <Input
                                 label="SSH target"
                                 labelHidden
                                 placeholder="e.g. my-linux-box or user@100.64.0.10"
                                 value={sshTarget}
                                 onChange={(v) => {
                                    set(sshTargetAtom, v)
                                    set(remoteScanAtom, null)
                                    set(confirmSshPushAtom, false)
                                 }}
                              />
                           </Field>

                           {!sshTarget.includes("@") ? (
                              <Field
                                 label="SSH username (optional)"
                                 description="Leave blank if configured in ~/.ssh/config or included as user@host above"
                              >
                                 <Input
                                    label="SSH username"
                                    labelHidden
                                    placeholder="e.g. alice"
                                    value={sshUser}
                                    onChange={(v) => {
                                       set(sshUserAtom, v)
                                       set(remoteScanAtom, null)
                                       set(confirmSshPushAtom, false)
                                    }}
                                 />
                              </Field>
                           ) : null}

                           <Button
                              variant="outline"
                              icon="link"
                              disabled={Boolean(busy) || !resolvedSshTarget}
                              onPress={connectRemoteSsh}
                           >
                              {busy&&busy.startsWith("Connecting")
                                 ? busy
                                 : "Connect & List Remote Projects"}
                           </Button>

                           {remoteScan ? (
                              <Stack gap="sm">
                                 <KeyValue
                                    items={[
                                       {
                                          label: "Host",
                                          value: `${remoteScan.hostname} (${remoteScan.platform})`
                                       },
                                       {
                                          label: "Remote Orca",
                                          value: remoteScan.orcaRunning ? "Running" : "Stopped"
                                       },
                                       {
                                          label: "Projects",
                                          value: String(remoteScan.projects.length)
                                       }
                                    ]}
                                 />

                                 {remoteScan.projects.length === 0 ? (
                                    <Callout
                                       tone="warning"
                                       title="No projects on remote Orca"
                                       icon="warning"
                                    >
                                       <Text size="xs">
                                          Add a project on {remoteScan.hostname} first.
                                       </Text>
                                    </Callout>
                                 ) : (
                                    <Stack gap="xs">
                                       <Field label="Remote destination project">
                                          <Select
                                             label="Remote destination project"
                                             labelHidden
                                             value={remoteTargetRepoId}
                                             options={remoteScan.projects.map((p) => ({
                                                value: p.id,
                                                label: `${p.displayName} (${p.kind}${p.hidden ? ", hidden" : ""})`
                                             }))}
                                             onChange={(v) => {
                                                set(remoteTargetRepoIdAtom, v)
                                                set(confirmSshPushAtom, false)
                                             }}
                                          />
                                       </Field>
                                       <Switch
                                          label="Keep copy on this computer (do not remove local source)"
                                          checked={sshKeepSource}
                                          onChange={(v) => set(sshKeepSourceAtom, v)}
                                       />
                                       <Switch
                                          label="Import as new copy (assign fresh session ID)"
                                          checked={sshImportAsCopy}
                                          onChange={(v) => set(sshImportAsCopyAtom, v)}
                                       />

                                       {!confirmSshPush ? (
                                          <Button
                                             tone="accent"
                                             icon="upload"
                                             disabled={
                                                Boolean(busy) || !currentWs || !remoteTargetRepoId
                                             }
                                             onPress={() => set(confirmSshPushAtom, true)}
                                          >
                                             {sshKeepSource
                                                ? `Copy Chat to ${remoteScan.hostname}`
                                                : `Move Chat to ${remoteScan.hostname}`}
                                          </Button>
                                       ) : (
                                          <Callout
                                             tone="warning"
                                             title={sshKeepSource ? "Confirm SSH copy" : "Confirm SSH move"}
                                             icon="warning"
                                          >
                                             <Stack gap="xs">
                                                <Text size="xs">
                                                   {remoteScan.orcaRunning
                                                      ? `Remote Orca on ${remoteScan.hostname} is running: this will stop remote Orca cleanly, back up its databases, import and verify the chat, then ${sshKeepSource ? "leave the local source intact." : "back up and remove the local source (restarting local Orca if running)."}`
                                                      : `This will upload the bundle to ${remoteScan.hostname}, import and verify it in remote SQLite, then ${sshKeepSource ? "leave the local source intact." : "back up and remove the local source."}`}
                                                </Text>
                                                <Row gap="xs">
                                                   <Button
                                                      tone="accent"
                                                      icon="check"
                                                      disabled={Boolean(busy)}
                                                      onPress={executeSshPush}
                                                   >
                                                      {busy
                                                         ? busy
                                                         : sshKeepSource
                                                            ? "Confirm Copy"
                                                            : "Confirm Move"}
                                                   </Button>
                                                   <Button
                                                      variant="ghost"
                                                      disabled={Boolean(busy)}
                                                      onPress={() => set(confirmSshPushAtom, false)}
                                                   >
                                                      Cancel
                                                   </Button>
                                                </Row>
                                             </Stack>
                                          </Callout>
                                       )}
                                    </Stack>
                                 )}
                              </Stack>
                           ) : null}
                        </Stack>
                     </Card>

                     <Card
                        title="Export Portable Bundle"
                        description="Save a .orca-chat.tar.gz file to move manually (AirDrop, Taildrop, Drive, USB)"
                     >
                        <Stack gap="sm">
                           {currentWs ? (
                              <Text size="xs">
                                 Source: {currentWs.displayName} ({currentWs.sessions.length} session(s))
                              </Text>
                           ) : (
                              <Text size="xs" muted>
                                 Select a chat on the Move tab first.
                              </Text>
                           )}
                           <Field label="Output path (optional)">
                              <Input
                                 label="Output path"
                                 labelHidden
                                 placeholder="Defaults to ~/Downloads/<chat>-<date>.orca-chat.tar.gz"
                                 value={read(exportPathAtom)}
                                 onChange={(v) => set(exportPathAtom, v)}
                              />
                           </Field>
                           <Button
                              variant="outline"
                              icon="download"
                              disabled={Boolean(busy) || !currentWs || currentWs.sessions.length === 0}
                              onPress={exportBundle}
                           >
                              {busy&&busy.startsWith("Exporting")
                                 ? busy
                                 : "Export .orca-chat.tar.gz"}
                           </Button>
                        </Stack>
                     </Card>

                     <Card
                        title="Import Bundle Into This Computer"
                        description="Load a .orca-chat.tar.gz exported from another Mac, Linux, or Windows Orca"
                     >
                        <Stack gap="sm">
                           {localBundles.length > 0 ? (
                              <Field label="Bundles found in Downloads / Desktop">
                                 <Select
                                    label="Found bundles"
                                    labelHidden
                                    value={importPath}
                                    options={localBundles.map((b) => ({
                                       value: b.path,
                                       label: `${b.name} (${formatBytes(b.sizeBytes)})`
                                    }))}
                                    onChange={(v) => {
                                       set(importPathAtom, v)
                                       set(inspectedBundleAtom, null)
                                       set(confirmImportAtom, false)
                                    }}
                                 />
                              </Field>
                           ) : null}

                           <Field label="Bundle file path">
                              <Input
                                 label="Bundle file path"
                                 labelHidden
                                 placeholder="/path/to/chat.orca-chat.tar.gz"
                                 value={importPath}
                                 onChange={(v) => {
                                    set(importPathAtom, v)
                                    set(inspectedBundleAtom, null)
                                    set(confirmImportAtom, false)
                                 }}
                              />
                           </Field>

                           <Button
                              variant="outline"
                              icon="search"
                              disabled={Boolean(busy) || !importPath.trim()}
                              onPress={inspectImportFile}
                           >
                              Inspect Bundle
                           </Button>

                           {inspectedBundle ? (
                              <Stack gap="sm">
                                 <KeyValue
                                    items={[
                                       {
                                          label: "Chat",
                                          value: inspectedBundle.manifest.workspace.displayName
                                       },
                                       {
                                          label: "From",
                                          value: `${inspectedBundle.manifest.sourceMachine.hostname} (${inspectedBundle.manifest.sourceMachine.platform})`
                                       },
                                       {
                                          label: "Sessions",
                                          value: String(inspectedBundle.manifest.sessions.length)
                                       }
                                    ]}
                                 />

                                 <Field label="Destination project on this computer">
                                    <Select
                                       label="Destination project"
                                       labelHidden
                                       value={importTargetRepoId}
                                       options={projects.map((p) => ({
                                          value: p.id,
                                          label: `${p.displayName} (${p.kind}${p.hidden ? ", hidden" : ""})`
                                       }))}
                                       onChange={(v) => {
                                          set(importTargetRepoIdAtom, v)
                                          set(confirmImportAtom, false)
                                       }}
                                    />
                                 </Field>

                                 <Switch
                                    label="Import as new copy (assign fresh session ID)"
                                    checked={importAsCopy}
                                    onChange={(v) => set(importAsCopyAtom, v)}
                                 />

                                 {!confirmImport ? (
                                    <Button
                                       tone="accent"
                                       icon="upload"
                                       disabled={Boolean(busy) || !importTargetRepoId}
                                       onPress={() => set(confirmImportAtom, true)}
                                    >
                                       {scan.orcaRunning
                                          ? "Import & Restart Orca"
                                          : "Import Chat Now"}
                                    </Button>
                                 ) : (
                                    <Callout
                                       tone="warning"
                                       title="Confirm bundle import"
                                       icon="warning"
                                    >
                                       <Stack gap="xs">
                                          <Text size="xs">
                                             {scan.orcaRunning
                                                ? "Orca will stop briefly while the bundle is imported, then reopen automatically."
                                                : "A backup will be saved before importing the chat into this computer."}
                                          </Text>
                                          <Row gap="xs">
                                             <Button
                                                tone="accent"
                                                icon="check"
                                                disabled={Boolean(busy)}
                                                onPress={executeImportBundle}
                                             >
                                                {busy ? busy : "Confirm Import"}
                                             </Button>
                                             <Button
                                                variant="ghost"
                                                disabled={Boolean(busy)}
                                                onPress={() => set(confirmImportAtom, false)}
                                             >
                                                Cancel
                                             </Button>
                                          </Row>
                                       </Stack>
                                    </Callout>
                                 )}
                              </Stack>
                           ) : null}
                        </Stack>
                     </Card>
                  </Stack>
               </Tab>

               <Tab value="backups" label={`Backups (${scan.backups.length})`} icon="database">
                  <Stack gap="sm">
                     {scan.backups.length > 10 ? (
                        <Row justify="between" align="center">
                           <Text size="xs" muted>
                              Showing {scan.backups.length} saved pre-migration backups
                           </Text>
                           <Button
                              size="xs"
                              variant="ghost"
                              icon="delete"
                              disabled={Boolean(busy)}
                              onPress={pruneOldBackups}
                           >
                              Prune (Keep 10)
                           </Button>
                        </Row>
                     ) : null}
                     {scan.backups.length === 0 ? (
                        <EmptyState
                           icon="database"
                           title="No backups yet"
                           description="Every move or import automatically saves a pre-migration copy of profile-state.db and agent-session-domain.db."
                        />
                     ) : (
                        scan.backups.map((b) => (
                           <Card key={b.id} title={b.summary} description={b.id}>
                              <Stack gap="xs">
                                 <Row justify="between" align="center">
                                    <RelativeTime at={b.createdAt} muted />
                                    {confirmRestoreId === b.id ? (
                                       <Row gap="xs">
                                          <Button
                                             size="xs"
                                             tone="danger"
                                             disabled={Boolean(busy)}
                                             onPress={() => executeRestore(b.id)}
                                          >
                                             {scan.orcaRunning
                                                ? "Restore & Restart"
                                                : "Confirm Restore"}
                                          </Button>
                                          <Button
                                             size="xs"
                                             variant="ghost"
                                             disabled={Boolean(busy)}
                                             onPress={() => set(confirmRestoreIdAtom, null)}
                                          >
                                             Cancel
                                          </Button>
                                       </Row>
                                    ) : (
                                       <Row gap="xs">
                                          <Button
                                             size="xs"
                                             variant="outline"
                                             icon="upload"
                                             disabled={Boolean(busy)}
                                             onPress={() => set(confirmRestoreIdAtom, b.id)}
                                          >
                                             {scan.orcaRunning ? "Restore & Restart" : "Restore"}
                                          </Button>
                                          <Button
                                             size="xs"
                                             variant="ghost"
                                             icon="delete"
                                             disabled={Boolean(busy)}
                                             onPress={() => deleteSingleBackup(b.id)}
                                          >
                                             Delete
                                          </Button>
                                       </Row>
                                    )}
                                 </Row>
                              </Stack>
                           </Card>
                        ))
                     )}
                  </Stack>
               </Tab>
            </Tabs>
         ) : null}
      </Stack>
   )
}
