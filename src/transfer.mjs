import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import {
   cpSync,
   createReadStream,
   existsSync,
   lstatSync,
   mkdirSync,
   mkdtempSync,
   readdirSync,
   readFileSync,
   rmSync,
   writeFileSync
} from "node:fs"
import { homedir, hostname, tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import {
   copySqliteWithSidecars,
   detectRunningOrca,
   FOLDER_WORKSPACE_SEP,
   getProfileRevision,
   readDomain,
   removeLocalSource,
   resolveOrcaPaths,
   restoreSqliteWithSidecars,
   scanOrcaState,
   setProfileRevision,
   splitWorktreeId,
   verifyProfileStateDb,
   writeDomain
} from "./sqlite.mjs"

const BUNDLE_FORMAT = "orca-chat-bundle-v1"

const SKIP_IMPORT_TABLES = new Set([
   "journal_ended_turn_counts",
   "journal_ended_turn_rows",
   "journal_retire_pending",
   "journal_text_tail",
   "journal_prompt_backfill"
])

const TABLE_INSERT_ORDER = [
   "agent_session_records",
   "agent_session_tabs",
   "agent_session_background",
   "agent_session_command_receipts",
   "agent_session_attachment_claims",
   "journal_chat_state",
   "journal_items",
   "journal_events",
   "journal_submission_attempts",
   "journal_delivered_prompts",
   "journal_input_end_observations",
   "journal_item_aliases",
   "journal_item_subagent_names",
   "journal_item_tombstones",
   "journal_provider_activity",
   "journal_queue_cards",
   "journal_queue_clear_members",
   "journal_removed_turns",
   "journal_rewind_checkpoints",
   "journal_send_receipts",
   "journal_settlements",
   "journal_outline_cache",
   "journal_edit_leases",
   "journal_connector_replies"
]

const SSH_OPTS = [
   "-o",
   "BatchMode=yes",
   "-o",
   "ConnectTimeout=8",
   "-o",
   "StrictHostKeyChecking=accept-new"
]

// Cross-boundary protocol: remote host probes Node >=22 or unpacked Orca Electron runtime and runs a self-contained .mjs file.
const REMOTE_RUN_NODE_SH = `
run_node_file() {
  for cand in "$(command -v node 2>/dev/null || true)" "$HOME/.local/bin/node" "/opt/homebrew/bin/node" "/usr/local/bin/node" "$HOME/.openclaw/tools/node/bin/node"; do
    if [ -n "$cand" ] && [ -x "$cand" ] && "$cand" -e "require('node:sqlite')" >/dev/null 2>&1; then
      "$cand" "$1"
      return $?
    fi
  done
  for app in "/Applications/Orca.app/Contents/MacOS/Orca" "/opt/Orca/orca-ide" "$HOME/.cache/orca/appimage"/*/*/orca-ide; do
    if [ -x "$app" ] && ELECTRON_RUN_AS_NODE=1 "$app" -e "require('node:sqlite')" >/dev/null 2>&1; then
      ELECTRON_RUN_AS_NODE=1 "$app" "$1"
      return $?
    fi
  done
  echo "No Node >=22 with node:sqlite or Orca binary found on remote host." >&2
  return 1
}
`

export function agySessionDirHash(sessionId) {
   return createHash("sha256").update(sessionId, "utf8").digest("hex").slice(0, 32)
}

function slugify(text) {
   const s = String(text || "chat")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
   return s.slice(0, 48) || "chat"
}

function encodeRowValues(row) {
   const out = {}
   for (const [k, v] of Object.entries(row)) {
      if (v instanceof Uint8Array) {
         out[k] = { __orcaBinB64: Buffer.from(v).toString("base64") }
      } else {
         out[k] = v
      }
   }
   return out
}

function decodeRowValues(row) {
   const out = {}
   for (const [k, v] of Object.entries(row)) {
      if (v&&typeof v === "object"&&!Array.isArray(v)&&typeof v.__orcaBinB64 === "string") {
         out[k] = new Uint8Array(Buffer.from(v.__orcaBinB64, "base64"))
      } else {
         out[k] = v
      }
   }
   return out
}

function copyAgySessionData(srcDir, destDir) {
   if (!existsSync(srcDir)) return false
   mkdirSync(destDir, { recursive: true })
   const SKIP_ENTRIES = new Set([
      "bin",
      "builtin",
      "cache",
      "crashes",
      "daemon",
      "log",
      "installation_id",
      "mcp_oauth_tokens.json",
      "plugin_bin"
   ])
   let copiedAny = false
   for (const entry of readdirSync(srcDir)) {
      if (SKIP_ENTRIES.has(entry)) continue
      const src = join(srcDir, entry)
      const dst = join(destDir, entry)
      const st = lstatSync(src)
      if (st.isSymbolicLink()) continue
      cpSync(src, dst, { recursive: true, force: true })
      copiedAny = true
   }
   return copiedAny
}

function encodeClaudeProjectDir(fsPath) {
   return String(fsPath || "").replace(/[^a-zA-Z0-9]/g, "-")
}

function sha256Buffer(buf) {
   return createHash("sha256").update(buf).digest("hex")
}

function collectRelativeFileHashes(rootDir, prefix = "", out = {}) {
   if (!existsSync(rootDir)) return out
   const entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
   )
   for (const entry of entries) {
      const full = join(rootDir, entry.name)
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
         collectRelativeFileHashes(full, rel, out)
      } else if (entry.isFile()) {
         out[rel] = sha256Buffer(readFileSync(full))
      }
   }
   return out
}

function transformClaudeTranscriptJsonl(rawText, oldNativeId, newNativeId, targetCwd) {
   return rawText
      .split("\n")
      .map((line) => {
         if (!line.trim()) return line
         try {
            const obj = JSON.parse(line)
            if (obj&&typeof obj === "object") {
               if (oldNativeId&&newNativeId&&obj.sessionId === oldNativeId) {
                  obj.sessionId = newNativeId
               }
               if (targetCwd&&typeof obj.cwd === "string") {
                  obj.cwd = targetCwd
               }
               return JSON.stringify(obj)
            }
         } catch {
            // preserve non-JSON lines as-is
         }
         return line
      })
      .join("\n")
}

function findCodexRolloutFile(sessionsRoot, threadId) {
   if (!existsSync(sessionsRoot)||!threadId) return null
   const stack = [sessionsRoot]
   while (stack.length > 0) {
      const cur = stack.pop()
      for (const entry of readdirSync(cur, { withFileTypes: true })) {
         const full = join(cur, entry.name)
         if (entry.isDirectory()) {
            stack.push(full)
         } else if (entry.isFile()&&entry.name.includes(threadId)&&entry.name.endsWith(".jsonl")) {
            return full
         }
      }
   }
   return null
}

function listSessionTables(sessionDb) {
   const tables = sessionDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((r) => r.name)
   const result = []
   for (const name of tables) {
      if (SKIP_IMPORT_TABLES.has(name)) continue
      const cols = sessionDb.prepare(`PRAGMA table_info("${name}")`).all()
      if (cols.some((c) => c.name === "session_id")) {
         result.push({ name, cols: cols.map((c) => c.name) })
      }
   }
   result.sort((a, b) => {
      const ia = TABLE_INSERT_ORDER.indexOf(a.name)
      const ib = TABLE_INSERT_ORDER.indexOf(b.name)
      if (ia === -1&&ib === -1) return a.name.localeCompare(b.name)
      if (ia === -1) return 1
      if (ib === -1) return -1
      return ia - ib
   })
   return result
}

export function defaultBundleOutputPath(displayName) {
   const downloads = join(homedir(), "Downloads")
   const baseDir = existsSync(downloads) ? downloads : homedir()
   const stamp = new Date().toISOString().slice(0, 10)
   return join(baseDir, `${slugify(displayName)}-${stamp}.orca-chat.tar.gz`)
}

export function listLocalBundleFiles() {
   const dirs = [join(homedir(), "Downloads"), join(homedir(), "Desktop")]
   const seen = new Set()
   const files = []
   for (const d of dirs) {
      if (!existsSync(d)) continue
      try {
         for (const entry of readdirSync(d)) {
            if (!entry.endsWith(".orca-chat.tar.gz")) continue
            const full = join(d, entry)
            if (seen.has(full)) continue
            seen.add(full)
            try {
               const st = lstatSync(full)
               if (st.isFile()) {
                  files.push({ path: full, name: entry, sizeBytes: st.size, mtimeMs: st.mtimeMs })
               }
            } catch {
               // ignore unreadable file metadata
            }
         }
      } catch {
         // ignore unreadable folder
      }
   }
   files.sort((a, b) => b.mtimeMs - a.mtimeMs)
   return files
}

export function exportChatBundle(orcaDataDir, options) {
   const sourceWorktreeId = options.sourceWorktreeId
   const sessionIds = options.sessionIds
   const outputPath = options.outputPath
   const paths = resolveOrcaPaths(orcaDataDir)
   const scan = scanOrcaState(orcaDataDir)
   const ws = scan.workspaces.find((w) => w.worktreeId === sourceWorktreeId)
   if (!ws) {
      throw new Error(`Workspace not found: ${sourceWorktreeId}`)
   }

   const chosenIds =
      Array.isArray(sessionIds)&&sessionIds.length > 0
         ? sessionIds
         : ws.sessions.map((s) => s.sessionId)
   const chosenSet = new Set(chosenIds)

   const profileDb = new DatabaseSync(paths.profileStateDbPath, { readOnly: true })
   const sessionDb = new DatabaseSync(paths.agentSessionDbPath, { readOnly: true })

   const stageDir = mkdtempSync(join(dirname(paths.profileStateDbPath), "bundle-export-"))
   try {
      const worktreeMeta = readDomain(profileDb, "worktreeMeta")?.value ?? {}
      const workspaceSession = readDomain(profileDb, "workspaceSession")?.value ?? {}
      const repos = readDomain(profileDb, "repos")?.value ?? []
      const parsedWs = splitWorktreeId(sourceWorktreeId)
      const sourceRepo = repos.find((r) => r.id === (parsedWs?.repoId ?? ws.repoId)) ?? null

      const srcTabs = Array.isArray(workspaceSession?.unifiedTabs?.[sourceWorktreeId])
         ? workspaceSession.unifiedTabs[sourceWorktreeId].filter((t) => chosenSet.has(t?.entityId))
         : []
      const srcGroups = Array.isArray(workspaceSession?.tabGroups?.[sourceWorktreeId])
         ? workspaceSession.tabGroups[sourceWorktreeId]
         : []
      const srcLayout = workspaceSession?.tabGroupLayouts?.[sourceWorktreeId] ?? null

      const tableRows = {}
      if (chosenIds.length > 0) {
         const tables = listSessionTables(sessionDb)
         const placeholders = chosenIds.map(() => "?").join(",")
         for (const t of tables) {
            const rows = sessionDb
               .prepare(`SELECT * FROM "${t.name}" WHERE session_id IN (${placeholders})`)
               .all(...chosenIds)
            if (rows.length > 0) {
               tableRows[t.name] = rows.map(encodeRowValues)
            }
         }
      }

      const sessionMetaList = []
      const filesDir = join(stageDir, "files")
      mkdirSync(filesDir, { recursive: true })

      for (const row of tableRows.agent_session_records ?? []) {
         const rec = JSON.parse(row.record_json)
         const sid = rec.sessionId
         const hash = agySessionDirHash(sid)
         const lastHandle = rec?.providerHandleChain?.at(-1)?.handle
         const nativeId =
            lastHandle?.nativeId ?? lastHandle?.sessionId ?? lastHandle?.threadId ?? null

         let hasAgyFiles = false
         let hasScratchFiles = false
         let hasProviderTranscript = false

         if (rec.provider === "antigravity") {
            hasAgyFiles = copyAgySessionData(
               join(paths.dataDir, "agy-sessions", hash),
               join(filesDir, "agy-sessions", hash)
            )
         }

         const scratchSrc = join(paths.dataDir, "chat-scratch", hash)
         if (existsSync(scratchSrc)) {
            cpSync(scratchSrc, join(filesDir, "chat-scratch", hash), { recursive: true, force: true })
            hasScratchFiles = true
         }

         if (rec.provider === "claude"&&nativeId&&sourceRepo?.path) {
            const claudeBase = join(
               homedir(),
               ".claude",
               "projects",
               encodeClaudeProjectDir(sourceRepo.path)
            )
            const jsonlSrc = join(claudeBase, `${nativeId}.jsonl`)
            if (existsSync(jsonlSrc)) {
               const outClaude = join(filesDir, "claude-transcripts", sid)
               mkdirSync(outClaude, { recursive: true })
               cpSync(jsonlSrc, join(outClaude, `${nativeId}.jsonl`))
               const subDir = join(claudeBase, nativeId)
               if (existsSync(subDir)) {
                  cpSync(subDir, join(outClaude, nativeId), { recursive: true, force: true })
               }
               hasProviderTranscript = true
            }
         } else if (rec.provider === "codex"&&nativeId) {
            const codexSrc = findCodexRolloutFile(join(homedir(), ".codex", "sessions"), nativeId)
            if (codexSrc) {
               const outCodex = join(filesDir, "codex-transcripts", sid)
               mkdirSync(outCodex, { recursive: true })
               cpSync(codexSrc, join(outCodex, basename(codexSrc)))
               hasProviderTranscript = true
            }
         }

         sessionMetaList.push({
            sessionId: sid,
            agyHash: hash,
            provider: rec.provider ?? "unknown",
            nativeId,
            conversationName: rec.conversationName || rec?.providerConversationTitle?.title || "",
            itemCount: (tableRows.journal_items ?? []).filter((r) => r.session_id === sid).length,
            hasAgyFiles,
            hasScratchFiles,
            hasProviderTranscript
         })
      }

      for (const claim of tableRows.agent_session_attachment_claims ?? []) {
         const srcAtt = join(paths.dataDir, "agent-session-attachments", claim.upload_id)
         if (existsSync(srcAtt)) {
            cpSync(srcAtt, join(filesDir, "attachments", claim.upload_id), {
               recursive: true,
               force: true
            })
         }
      }

      const sessionDbBytes = Buffer.from(JSON.stringify({ tables: tableRows }), "utf8")
      writeFileSync(join(stageDir, "session-db.json"), sessionDbBytes)

      const manifest = {
         format: BUNDLE_FORMAT,
         exportedAt: Date.now(),
         sourceMachine: {
            hostname: hostname(),
            platform: process.platform,
            homeDir: homedir(),
            dataDir: paths.dataDir,
            profileId: paths.profileId
         },
         workspace: {
            sourceWorktreeId,
            displayName: ws.displayName,
            comment: worktreeMeta[sourceWorktreeId]?.comment ?? "",
            workspaceStatus: worktreeMeta[sourceWorktreeId]?.workspaceStatus ?? "in-progress",
            repoName: ws.repoName,
            repoKind: ws.repoKind,
            repoPath: sourceRepo?.path ?? ws.path
         },
         tabs: {
            unifiedTabs: srcTabs,
            tabGroups: srcGroups,
            tabGroupLayouts: srcLayout
         },
         sessions: sessionMetaList,
         integrity: {
            algorithm: "sha256",
            sessionDbSha256: sha256Buffer(sessionDbBytes),
            files: collectRelativeFileHashes(filesDir)
         }
      }

      writeFileSync(join(stageDir, "manifest.json"), JSON.stringify(manifest, null, 2))

      const finalOut = outputPath || defaultBundleOutputPath(ws.displayName)
      mkdirSync(dirname(finalOut), { recursive: true })
      execFileSync("tar", ["-czf", finalOut, "-C", stageDir, "."])

      const st = lstatSync(finalOut)
      return {
         ok: true,
         bundlePath: finalOut,
         sizeBytes: st.size,
         manifest
      }
   } finally {
      profileDb.close()
      sessionDb.close()
      rmSync(stageDir, { recursive: true, force: true })
   }
}

function readBundleArchive(bundlePath) {
   if (!existsSync(bundlePath)) {
      throw new Error(`Bundle file not found: ${bundlePath}`)
   }
   const extractDir = mkdtempSync(join(dirname(bundlePath), ".orca-bundle-read-"))
   try {
      execFileSync("tar", ["-xzf", bundlePath, "-C", extractDir])
      const manifestPath = join(extractDir, "manifest.json")
      const dbPath = join(extractDir, "session-db.json")
      if (!existsSync(manifestPath)||!existsSync(dbPath)) {
         throw new Error("Invalid bundle archive: missing manifest.json or session-db.json")
      }
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
      if (manifest.format !== BUNDLE_FORMAT) {
         throw new Error(`Unsupported bundle format: ${manifest.format}`)
      }
      const dbBuf = readFileSync(dbPath)
      if (manifest.integrity?.algorithm === "sha256") {
         if (sha256Buffer(dbBuf) !== manifest.integrity.sessionDbSha256) {
            throw new Error("Bundle integrity check failed: session-db.json SHA-256 mismatch.")
         }
         const filesDir = join(extractDir, "files")
         const expectedFiles = manifest.integrity.files ?? {}
         for (const [relPath, expectedHash] of Object.entries(expectedFiles)) {
            const target = join(filesDir, relPath)
            if (!existsSync(target)) {
               throw new Error(`Bundle integrity check failed: missing file ${relPath}.`)
            }
            if (sha256Buffer(readFileSync(target)) !== expectedHash) {
               throw new Error(`Bundle integrity check failed: SHA-256 mismatch for ${relPath}.`)
            }
         }
      }
      const sessionDbData = JSON.parse(dbBuf.toString("utf8"))
      return { extractDir, manifest, sessionDbData }
   } catch (err) {
      rmSync(extractDir, { recursive: true, force: true })
      throw err
   }
}

export function inspectChatBundle(bundlePath) {
   const { extractDir, manifest } = readBundleArchive(bundlePath)
   try {
      return { ok: true, bundlePath, manifest }
   } finally {
      rmSync(extractDir, { recursive: true, force: true })
   }
}

function rewriteAccountHomeForTarget(rec, targetHomeDir) {
   if (!rec?.accountHome||typeof rec.accountHome !== "object") return
   if (rec.accountHome.variable === "GEMINI_HOME") {
      rec.accountHome.path = join(targetHomeDir, ".gemini")
   } else if (rec.accountHome.variable === "CLAUDE_CONFIG_DIR") {
      rec.accountHome.path = join(targetHomeDir, ".claude")
   } else if (rec.accountHome.variable === "CODEX_HOME") {
      rec.accountHome.path = join(targetHomeDir, ".codex")
   }
}

export function importChatBundle(orcaDataDir, options) {
   const bundlePath = options.bundlePath
   const targetRepoId = options.targetRepoId
   const requestedTargetWorktreeId = options.targetWorktreeId
   const newDisplayName = options.newDisplayName
   const importAsCopy = options.importAsCopy ?? false
   const allowWhileRunning = options.allowWhileRunning ?? false

   const paths = resolveOrcaPaths(orcaDataDir)
   if (!allowWhileRunning) {
      const running = detectRunningOrca(paths)
      if (running.running) {
         throw new Error(
            `Orca is still running (PID ${running.pids.join(", ")}). Stop Orca before importing bundle.`
         )
      }
   }

   const { extractDir, manifest, sessionDbData } = readBundleArchive(bundlePath)
   const now = Date.now()
   const stamp = new Date(now).toISOString().replace(/[:.]/g, "-")
   const backupId = `${stamp}_import_${randomUUID().slice(0, 8)}`
   const backupDir = join(paths.backupsDir, backupId)

   copySqliteWithSidecars(paths.profileStateDbPath, backupDir, "profile-state.db")
   copySqliteWithSidecars(paths.agentSessionDbPath, backupDir, "agent-session-domain.db")

   const profileDb = new DatabaseSync(paths.profileStateDbPath)
   const sessionDb = new DatabaseSync(paths.agentSessionDbPath)

   try {
      profileDb.exec("PRAGMA busy_timeout = 5000;")
      sessionDb.exec("PRAGMA busy_timeout = 5000;")
      profileDb.exec("BEGIN IMMEDIATE")
      sessionDb.exec("BEGIN IMMEDIATE")

      const repos = readDomain(profileDb, "repos")?.value ?? []
      const projectHostSetups = readDomain(profileDb, "projectHostSetups")?.value ?? []
      const worktreeMeta = readDomain(profileDb, "worktreeMeta")?.value ?? {}
      const worktreeIdentityAliases = readDomain(profileDb, "worktreeIdentityAliases")?.value ?? {}
      const workspaceSession = readDomain(profileDb, "workspaceSession")?.value ?? {}
      const ui = readDomain(profileDb, "ui")?.value ?? {}

      const targetRepo = repos.find((r) => r.id === targetRepoId)
      if (!targetRepo) {
         throw new Error(`Target project not found: ${targetRepoId}`)
      }
      const targetSetup = projectHostSetups.find((s) => s?.repoId === targetRepo.id)
      const targetHostId = targetSetup?.hostId ?? "local"

      const sessionIdMap = new Map()
      const hashMap = new Map()
      for (const sm of manifest.sessions) {
         const exists = sessionDb
            .prepare("SELECT 1 FROM agent_session_records WHERE session_id = ?")
            .get(sm.sessionId)
         if (exists&&!importAsCopy) {
            throw new Error(
               `Chat session "${sm.conversationName || sm.sessionId}" already exists on this computer. Enable "Import as copy" to import a duplicate.`
            )
         }
         const nextSid = exists||importAsCopy ? randomUUID() : sm.sessionId
         const nextNativeId =
            (exists||importAsCopy)&&sm.provider === "claude"&&sm.nativeId
               ? randomUUID()
               : (sm.nativeId ?? null)
         sessionIdMap.set(sm.sessionId, nextSid)
         hashMap.set(sm.sessionId, {
            oldHash: sm.agyHash,
            newHash: agySessionDirHash(nextSid),
            oldNativeId: sm.nativeId ?? null,
            newNativeId: nextNativeId
         })
      }

      let targetWorktreeId = requestedTargetWorktreeId
      let newInstanceId = null
      let createdNewWorkspace = false

      if (!targetWorktreeId||targetWorktreeId === "__new__") {
         if (targetRepo.kind === "git") {
            targetWorktreeId = `${targetRepo.id}::${targetRepo.path}`
         } else {
            createdNewWorkspace = true
            newInstanceId = randomUUID()
            targetWorktreeId = `${targetRepo.id}::${targetRepo.path}${FOLDER_WORKSPACE_SEP}${newInstanceId}`
         }
      }

      const displayName =
         newDisplayName?.trim() || manifest.workspace.displayName || "Imported Chat"

      if (createdNewWorkspace) {
         worktreeMeta[targetWorktreeId] = {
            instanceId: newInstanceId,
            displayName,
            comment: manifest.workspace.comment ?? "",
            isUnread: false,
            sortOrder: now,
            lastActivityAt: now,
            workspaceStatus: manifest.workspace.workspaceStatus ?? "in-progress",
            projectId: `repo:${targetRepo.id}`,
            hostId: targetHostId,
            projectHostSetupId: targetSetup?.id ?? targetRepo.id,
            displayNameIsPinned: true,
            createdAt: now
         }
         worktreeIdentityAliases[`${targetHostId}|${targetWorktreeId}`] = [
            `wt2:${targetHostId}:${newInstanceId}`
         ]
         workspaceSession.tabsByWorktree ??= {}
         workspaceSession.tabsByWorktree[targetWorktreeId] = []
         workspaceSession.defaultTerminalTabsAppliedByWorktreeId ??= {}
         workspaceSession.defaultTerminalTabsAppliedByWorktreeId[targetWorktreeId] = true
      }

      workspaceSession.unifiedTabs ??= {}
      workspaceSession.tabGroups ??= {}
      workspaceSession.tabGroupLayouts ??= {}
      workspaceSession.unifiedTabs[targetWorktreeId] ??= []
      workspaceSession.tabGroups[targetWorktreeId] ??= []

      if (workspaceSession.tabGroups[targetWorktreeId].length === 0) {
         const gid = randomUUID()
         workspaceSession.tabGroups[targetWorktreeId].push({
            id: gid,
            worktreeId: targetWorktreeId,
            activeTabId: null,
            tabOrder: []
         })
         workspaceSession.tabGroupLayouts[targetWorktreeId] = { type: "leaf", groupId: gid }
      }

      const targetGroup = workspaceSession.tabGroups[targetWorktreeId][0]
      const targetTabs = workspaceSession.unifiedTabs[targetWorktreeId]

      const oldTabByOldSid = new Map()
      for (const tab of manifest.tabs?.unifiedTabs ?? []) {
         if (tab?.entityId) oldTabByOldSid.set(tab.entityId, tab)
      }

      const importedSessionIds = []
      for (const sm of manifest.sessions) {
         const newSid = sessionIdMap.get(sm.sessionId)
         importedSessionIds.push(newSid)
         const oldTab = oldTabByOldSid.get(sm.sessionId)
         const newTabId = `structured-agent-session-${newSid}`
         targetTabs.push({
            ...(oldTab ?? {
               contentType: "agent-session",
               label: "",
               customLabel: null,
               color: null,
               agentSessionAgent: sm.provider || "antigravity"
            }),
            id: newTabId,
            entityId: newSid,
            groupId: targetGroup.id,
            worktreeId: targetWorktreeId,
            executionHostId: targetHostId,
            sortOrder: targetTabs.length,
            createdAt: now
         })
         targetGroup.tabOrder ??= []
         if (!targetGroup.tabOrder.includes(newTabId)) {
            targetGroup.tabOrder.push(newTabId)
         }
         if (!targetGroup.activeTabId) {
            targetGroup.activeTabId = newTabId
         }
      }

      workspaceSession.terminalTopologyRevisionByRepoId ??= {}
      workspaceSession.terminalTopologyRevisionByRepoId[targetRepo.id] =
         Number(workspaceSession.terminalTopologyRevisionByRepoId[targetRepo.id] ?? 0) + 1

      const nextRev = getProfileRevision(profileDb) + 1
      writeDomain(profileDb, "worktreeMeta", worktreeMeta, nextRev, now)
      writeDomain(profileDb, "worktreeIdentityAliases", worktreeIdentityAliases, nextRev, now)
      writeDomain(profileDb, "workspaceSession", workspaceSession, nextRev, now)
      writeDomain(profileDb, "ui", ui, nextRev, now)
      setProfileRevision(profileDb, nextRev)
      verifyProfileStateDb(profileDb)

      const targetHome = homedir()
      const targetTables = new Set(
         sessionDb
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all()
            .map((r) => r.name)
      )

      const allBundledTables = sessionDbData.tables ?? {}
      const orderedNames = [
         ...TABLE_INSERT_ORDER.filter((n) => n in allBundledTables),
         ...Object.keys(allBundledTables).filter((n) => !TABLE_INSERT_ORDER.includes(n))
      ]

      for (const tableName of orderedNames) {
         if (SKIP_IMPORT_TABLES.has(tableName)||!targetTables.has(tableName)) continue
         const xCols = sessionDb
            .prepare(`PRAGMA table_xinfo("${tableName}")`)
            .all()
            .filter((c) => Number(c.hidden) === 0)
            .map((c) => c.name)
         const colSet = new Set(xCols)

         for (const rawRow of allBundledTables[tableName]) {
            const decoded = decodeRowValues(rawRow)
            const oldSid = decoded.session_id
            const newSid = sessionIdMap.get(oldSid) ?? oldSid

            if (tableName === "agent_session_records") {
               const rec = JSON.parse(decoded.record_json)
               rec.sessionId = newSid
               rec.location = {
                  ...(rec.location ?? { executionHostId: targetHostId, wslDistro: null }),
                  executionHostId: targetHostId,
                  workspaceId: targetWorktreeId,
                  workspaceKind: rec.location?.workspaceKind ?? "git-worktree"
               }
               rewriteAccountHomeForTarget(rec, targetHome)
               const hashInfo = hashMap.get(oldSid)
               if (
                  hashInfo?.oldNativeId&&
                  hashInfo?.newNativeId&&
                  hashInfo.newNativeId !== hashInfo.oldNativeId&&
                  Array.isArray(rec.providerHandleChain)
               ) {
                  for (const entry of rec.providerHandleChain) {
                     if (entry?.handle&&typeof entry.handle === "object") {
                        if (entry.handle.nativeId === hashInfo.oldNativeId) {
                           entry.handle.nativeId = hashInfo.newNativeId
                        }
                        if (entry.handle.sessionId === hashInfo.oldNativeId) {
                           entry.handle.sessionId = hashInfo.newNativeId
                        }
                     }
                  }
               }
               if (rec.lease&&typeof rec.lease === "object") {
                  rec.lease = {
                     ...rec.lease,
                     sessionId: newSid,
                     ownerProcess: null,
                     reservedSpawnToken: null,
                     claimStatus: "released",
                     deathEvidence: {
                        kind: "exit-observed",
                        detail: "imported across computers by Chat Mover",
                        observedAt: now,
                        ownerFence: rec.lease.runtimeFence ?? 1
                     }
                  }
               }
               rec.updatedAt = now
               decoded.session_id = newSid
               decoded.record_json = JSON.stringify(rec)
            } else {
               decoded.session_id = newSid
               if (tableName === "journal_chat_state") {
                  decoded.workspace_id = targetWorktreeId
               }
               if (tableName === "agent_session_tabs") {
                  decoded.tab_id = `structured-agent-session-${newSid}`
               }
            }

            const insertCols = Object.keys(decoded).filter((c) => colSet.has(c))
            const placeholders = insertCols.map(() => "?").join(",")
            const vals = insertCols.map((c) => decoded[c])
            sessionDb
               .prepare(
                  `INSERT OR REPLACE INTO "${tableName}" (${insertCols
                     .map((c) => `"${c}"`)
                     .join(",")}) VALUES (${placeholders})`
               )
               .run(...vals)
         }
      }

      const filesRoot = join(extractDir, "files")
      for (const sm of manifest.sessions) {
         const info = hashMap.get(sm.sessionId)
         const oldHash = info.oldHash
         const newHash = info.newHash

         const srcAgy = join(filesRoot, "agy-sessions", oldHash)
         if (existsSync(srcAgy)) {
            const dstAgy = join(paths.dataDir, "agy-sessions", newHash)
            mkdirSync(dstAgy, { recursive: true })
            cpSync(srcAgy, dstAgy, { recursive: true, force: true })
         }

         const srcScratch = join(filesRoot, "chat-scratch", oldHash)
         if (existsSync(srcScratch)) {
            const dstScratch = join(paths.dataDir, "chat-scratch", newHash)
            mkdirSync(dstScratch, { recursive: true })
            cpSync(srcScratch, dstScratch, { recursive: true, force: true })
         }

         const srcClaude = join(filesRoot, "claude-transcripts", sm.sessionId)
         if (existsSync(srcClaude)&&sm.nativeId) {
            const claudeDestDir = join(
               targetHome,
               ".claude",
               "projects",
               encodeClaudeProjectDir(targetRepo.path)
            )
            mkdirSync(claudeDestDir, { recursive: true })
            const dstNativeId = info.newNativeId || sm.nativeId
            const srcJsonl = join(srcClaude, `${sm.nativeId}.jsonl`)
            const dstJsonl = join(claudeDestDir, `${dstNativeId}.jsonl`)
            if (existsSync(srcJsonl)) {
               const rewritten = transformClaudeTranscriptJsonl(
                  readFileSync(srcJsonl, "utf8"),
                  sm.nativeId,
                  dstNativeId,
                  targetRepo.path
               )
               writeFileSync(dstJsonl, rewritten)
            }
            const srcSubDir = join(srcClaude, sm.nativeId)
            if (existsSync(srcSubDir)) {
               cpSync(srcSubDir, join(claudeDestDir, dstNativeId), { recursive: true, force: true })
            }
         }

         const srcCodex = join(filesRoot, "codex-transcripts", sm.sessionId)
         if (existsSync(srcCodex)) {
            const d = new Date(now)
            const codexDestDir = join(
               targetHome,
               ".codex",
               "sessions",
               String(d.getUTCFullYear()),
               String(d.getUTCMonth() + 1).padStart(2, "0"),
               String(d.getUTCDate()).padStart(2, "0")
            )
            mkdirSync(codexDestDir, { recursive: true })
            cpSync(srcCodex, codexDestDir, { recursive: true, force: true })
         }
      }

      const srcAttachments = join(filesRoot, "attachments")
      if (existsSync(srcAttachments)) {
         const dstAttRoot = join(paths.dataDir, "agent-session-attachments")
         mkdirSync(dstAttRoot, { recursive: true })
         cpSync(srcAttachments, dstAttRoot, { recursive: true, force: true })
      }

      writeFileSync(
         join(backupDir, "manifest.json"),
         JSON.stringify(
            {
               backupId,
               createdAt: now,
               summary: `Import "${displayName}" from ${manifest.sourceMachine?.hostname ?? "bundle"} -> "${targetRepo.displayName}"`,
               sourceWorktreeId: manifest.workspace.sourceWorktreeId,
               targetWorktreeId,
               sessionIds: importedSessionIds
            },
            null,
            3
         )
      )

      profileDb.exec("COMMIT")
      sessionDb.exec("COMMIT")

      try {
         profileDb.exec("PRAGMA wal_checkpoint(TRUNCATE);")
         sessionDb.exec("PRAGMA wal_checkpoint(TRUNCATE);")
      } catch {
         // ignore WAL checkpoint failure when concurrent readers exist
      }

      return {
         ok: true,
         backupId,
         backupDir,
         targetRepoId: targetRepo.id,
         targetRepoName: targetRepo.displayName,
         targetWorktreeId,
         displayName,
         importedSessionIds,
         sourceMachine: manifest.sourceMachine?.hostname ?? null
      }
   } catch (err) {
      try {
         if (profileDb.isTransaction) profileDb.exec("ROLLBACK")
      } catch {
         // ignore rollback failure
      }
      try {
         if (sessionDb.isTransaction) sessionDb.exec("ROLLBACK")
      } catch {
         // ignore rollback failure
      }
      profileDb.close()
      sessionDb.close()
      try {
         restoreSqliteWithSidecars(backupDir, paths.profileStateDbPath, "profile-state.db")
         restoreSqliteWithSidecars(backupDir, paths.agentSessionDbPath, "agent-session-domain.db")
      } catch {
         // best-effort fallback restore if backup read fails
      }
      throw err
   } finally {
      try {
         if (profileDb.isOpen) profileDb.close()
      } catch {
         // ignore
      }
      try {
         if (sessionDb.isOpen) sessionDb.close()
      } catch {
         // ignore
      }
      rmSync(extractDir, { recursive: true, force: true })
   }
}

function validateSshTarget(target) {
   const s = String(target ?? "").trim()
   if (!s||s.startsWith("-")) {
      throw new Error("Invalid SSH target host.")
   }
   if (/[\s;&|`$<>\\]/.test(s)) {
      throw new Error("SSH target contains unsupported characters.")
   }
   return s
}

function findTailscaleBin() {
   const candidates = [
      "tailscale",
      join(homedir(), ".local", "bin", "tailscale"),
      "/opt/homebrew/bin/tailscale",
      "/usr/local/bin/tailscale",
      "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
   ]
   for (const bin of candidates) {
      try {
         const res = spawnSync(bin, ["version"], { stdio: "ignore", timeout: 2000 })
         if (res.status === 0) return bin
      } catch {
         // try next tailscale location
      }
   }
   return null
}

export function listTailscalePeers() {
   const bin = findTailscaleBin()
   if (!bin) return []
   try {
      const raw = execFileSync(bin, ["status", "--json"], {
         encoding: "utf8",
         timeout: 4000
      })
      const parsed = JSON.parse(raw)
      const peers = []
      for (const p of Object.values(parsed?.Peer ?? {})) {
         if (!p||typeof p !== "object") continue
         const hostName = String(p.HostName || "")
         const dnsName = String(p.DNSName || "").replace(/\.$/, "")
         if (!hostName&&!dnsName) continue
         peers.push({
            hostName: hostName || dnsName.split(".")[0],
            dnsName: dnsName || hostName,
            os: String(p.OS || "unknown"),
            online: Boolean(p.Online),
            ips: Array.isArray(p.TailscaleIPs) ? p.TailscaleIPs : []
         })
      }
      peers.sort((a, b) => {
         if (a.online !== b.online) return a.online ? -1 : 1
         return a.hostName.localeCompare(b.hostName)
      })
      return peers
   } catch {
      return []
   }
}

export function listConfiguredSshHosts(sshConfigPath = join(homedir(), ".ssh", "config")) {
   if (!existsSync(sshConfigPath)) return []
   try {
      const text = readFileSync(sshConfigPath, "utf8")
      const hosts = []
      const seen = new Set()
      for (const rawLine of text.split(/\r?\n/)) {
         const trimmed = rawLine.trim()
         if (!trimmed || trimmed.startsWith("#")) continue
         const match = /^Host\s+(.+)$/i.exec(trimmed)
         if (!match) continue
         for (const token of match[1].split(/\s+/)) {
            const clean = token.trim()
            if (
               !clean ||
               clean.includes("*") ||
               clean.includes("?") ||
               clean.startsWith("!") ||
               clean === "localhost" ||
               clean === "127.0.0.1" ||
               clean === "::1"
            ) {
               continue
            }
            if (!seen.has(clean)) {
               seen.add(clean)
               hosts.push(clean)
            }
            break
         }
      }
      return hosts
   } catch {
      return []
   }
}

export function discoverRemoteTargets(sshConfigPath) {
   const targets = []
   const seen = new Set()
   const seenShort = new Set()
   for (const alias of listConfiguredSshHosts(sshConfigPath)) {
      const short = alias.toLowerCase().split(".")[0]
      if (!seen.has(alias)) {
         seen.add(alias)
         seenShort.add(short)
         targets.push(alias)
      }
   }
   const localShort = hostname().toLowerCase().split(".")[0]
   for (const peer of listTailscalePeers()) {
      if (!peer.online) continue
      const candidate = String(peer.hostName || "").trim()
      if (!candidate) continue
      const candidateShort = candidate.toLowerCase().split(".")[0]
      if (candidateShort === localShort || candidateShort === "localhost") continue
      if (!seen.has(candidate) && !seenShort.has(candidateShort)) {
         seen.add(candidate)
         seenShort.add(candidateShort)
         targets.push(candidate)
      }
   }
   return targets
}

function formatSshError(sshTarget, detail) {
   const msg = String(detail || "").trim()
   if (/permission denied/i.test(msg)) {
      const userHint = sshTarget.includes("@") ? sshTarget : `<user>@${sshTarget}`
      return `${msg}. Configure key-based auth for non-interactive SSH (e.g. run "ssh-copy-id ${userHint}" in a terminal) or set the SSH username.`
   }
   return msg
}

function runSshStream(sshTarget, remoteCmd, inputSource, timeoutMs = 120000) {
   return new Promise((resolve, reject) => {
      const child = spawn("ssh", [...SSH_OPTS, sshTarget, remoteCmd], {
         stdio: ["pipe", "pipe", "pipe"],
         windowsHide: true
      })
      const stdoutChunks = []
      const stderrChunks = []
      let settled = false

      const timer = setTimeout(() => {
         if (settled) return
         settled = true
         try {
            child.kill("SIGTERM")
         } catch {
            // ignore kill error after timeout
         }
         reject(new Error(`SSH command timed out after ${Math.round(timeoutMs/1000)}s`))
      }, timeoutMs)

      child.stdout.on("data", (d) => stdoutChunks.push(d))
      child.stderr.on("data", (d) => stderrChunks.push(d))
      child.on("error", (err) => {
         if (settled) return
         settled = true
         clearTimeout(timer)
         reject(err)
      })
      child.on("close", (code) => {
         if (settled) return
         settled = true
         clearTimeout(timer)
         const stdout = Buffer.concat(stdoutChunks).toString("utf8")
         const stderr = Buffer.concat(stderrChunks).toString("utf8")
         if (code !== 0) {
            reject(
               new Error(
                  formatSshError(sshTarget, stderr || stdout) || `SSH exited with code ${code}`
               )
            )
            return
         }
         resolve(stdout)
      })

      if (typeof inputSource === "string"||Buffer.isBuffer(inputSource)) {
         child.stdin.end(inputSource)
      } else if (inputSource&&typeof inputSource.pipe === "function") {
         inputSource.on("error", (err) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            try {
               child.kill("SIGTERM")
            } catch {
               // ignore kill error after stream failure
            }
            reject(err)
         })
         inputSource.pipe(child.stdin)
      } else {
         child.stdin.end()
      }
   })
}

function getModuleBundleArchive() {
   const srcDir = dirname(fileURLToPath(import.meta.url))
   const files = ["sqlite.mjs", "transfer.mjs", "runner.mjs"]
   return execFileSync("tar", ["-czf", "-", "-C", srcDir, ...files])
}

export async function inspectRemoteOrca(sshTargetRaw) {
   const sshTarget = validateSshTarget(sshTargetRaw)
   const modulesTar = getModuleBundleArchive()
   const remoteId = randomUUID().slice(0, 8)
   const remoteDir = `/tmp/orca-cm-${remoteId}`

   await runSshStream(
      sshTarget,
      `mkdir -p ${remoteDir} && tar -xzf - -C ${remoteDir}`,
      modulesTar,
      60000
   )

   try {
      const script = `
set -e
${REMOTE_RUN_NODE_SH}
cd ${remoteDir}
cat > _inspect.mjs << 'ORCA_INSPECT_EOF'
import os from "node:os";
import { scanOrcaState } from "./sqlite.mjs";
const scan = scanOrcaState();
console.log(JSON.stringify({
  hostname: os.hostname(),
  platform: process.platform,
  dataDir: scan.dataDir,
  profileId: scan.profileId,
  orcaRunning: scan.orcaRunning,
  projects: scan.projects,
  workspaces: scan.workspaces
}));
ORCA_INSPECT_EOF
run_node_file _inspect.mjs
`
      const out = await runSshStream(sshTarget, "sh -s", script, 60000)
      const parsed = JSON.parse(out.trim().split("\n").pop())
      return {
         sshTarget,
         ...parsed
      }
   } finally {
      await runSshStream(sshTarget, `rm -rf ${remoteDir}`, null, 15000).catch(() => {})
   }
}

export async function pushChatOverSsh(orcaDataDir, options) {
   const sshTarget = validateSshTarget(options.sshTarget)
   const tmpLocalDir = mkdtempSync(join(tmpdir(), "orca-ssh-push-"))
   const localBundle = join(tmpLocalDir, "chat-bundle.orca-chat.tar.gz")
   const remoteId = randomUUID().slice(0, 8)
   const remoteDir = `/tmp/orca-cm-${remoteId}`

   try {
      const exported = exportChatBundle(orcaDataDir, {
         sourceWorktreeId: options.sourceWorktreeId,
         sessionIds: options.sessionIds,
         outputPath: localBundle
      })

      const modulesTar = getModuleBundleArchive()
      await runSshStream(
         sshTarget,
         `mkdir -p ${remoteDir} && tar -xzf - -C ${remoteDir}`,
         modulesTar,
         60000
      )

      await runSshStream(
         sshTarget,
         `cat > ${remoteDir}/bundle.orca-chat.tar.gz`,
         createReadStream(localBundle),
         600000
      )

      const jobSpec = JSON.stringify({
         jobId: `ssh-${remoteId}`,
         action: "import-bundle",
         bundlePath: `${remoteDir}/bundle.orca-chat.tar.gz`,
         statusPath: `${remoteDir}/status.json`,
         importOptions: {
            targetRepoId: options.targetRepoId,
            targetWorktreeId: options.targetWorktreeId,
            newDisplayName: options.newDisplayName,
            importAsCopy: options.importAsCopy ?? false
         }
      })

      const expectedSessionItems = []
      for (const s of exported.manifest.sessions) {
         expectedSessionItems.push({
            sessionId: s.sessionId,
            itemCount: s.itemCount
         })
      }
      const expectSpec = JSON.stringify({
         sessions: expectedSessionItems
      })

      const remoteScript = `
set -e
${REMOTE_RUN_NODE_SH}
cat > ${remoteDir}/job.json << 'ORCA_JOB_EOF'
${jobSpec}
ORCA_JOB_EOF
cat > ${remoteDir}/expect.json << 'ORCA_EXPECT_EOF'
${expectSpec}
ORCA_EXPECT_EOF
cd ${remoteDir}
cat > _push.mjs << 'ORCA_PUSH_EOF'
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { readDomain, resolveOrcaPaths, verifyProfileStateDb } from "./sqlite.mjs";
import { runJob } from "./runner.mjs";

const result = await runJob("./job.json");
if (!result?.ok || !result?.targetWorktreeId) {
   throw new Error("Remote import did not report a valid targetWorktreeId.");
}

const expect = JSON.parse(readFileSync("./expect.json", "utf8"));
const expectedSessions = Array.isArray(expect.sessions) ? expect.sessions : [];
const importedIds = Array.isArray(result.importedSessionIds) ? result.importedSessionIds : [];
if (importedIds.length !== expectedSessions.length) {
   throw new Error(
      "Remote verification failed: expected " + expectedSessions.length + " imported session(s), got " + importedIds.length
   );
}

const paths = resolveOrcaPaths();
const pDb = new DatabaseSync(paths.profileStateDbPath, { readOnly: true });
const sDb = new DatabaseSync(paths.agentSessionDbPath, { readOnly: true });
let totalVerifiedItems = 0;
try {
   verifyProfileStateDb(pDb);
   const worktreeMeta = readDomain(pDb, "worktreeMeta")?.value ?? {};
   if (!(result.targetWorktreeId in worktreeMeta)) {
      throw new Error("Remote verification failed: target workspace missing from worktreeMeta: " + result.targetWorktreeId);
   }
   for (let i = 0; i < expectedSessions.length; i++) {
      const sid = importedIds[i];
      const expectedItems = Number(expectedSessions[i].itemCount ?? 0);
      const rec = sDb
         .prepare("SELECT json_extract(record_json, '$.location.workspaceId') AS wid FROM agent_session_records WHERE session_id = ?")
         .get(sid);
      if (rec?.wid !== result.targetWorktreeId) {
         throw new Error("Remote verification failed: agent_session_records workspace mismatch for " + sid);
      }
      const chatRow = sDb
         .prepare("SELECT workspace_id FROM journal_chat_state WHERE session_id = ?")
         .get(sid);
      if (chatRow && chatRow.workspace_id !== result.targetWorktreeId) {
         throw new Error("Remote verification failed: journal_chat_state workspace mismatch for " + sid);
      }
      const cntRow = sDb
         .prepare("SELECT COUNT(*) AS cnt FROM journal_items WHERE hidden = 0 AND session_id = ?")
         .get(sid);
      const actualItems = Number(cntRow?.cnt ?? 0);
      if (actualItems < expectedItems) {
         throw new Error("Remote verification failed: journal_items count " + actualItems + " < expected " + expectedItems + " for " + sid);
      }
      totalVerifiedItems += actualItems;
   }
} finally {
   pDb.close();
   sDb.close();
}

console.log(JSON.stringify({
   ok: true,
   result,
   verification: {
      verified: true,
      targetWorktreeId: result.targetWorktreeId,
      verifiedSessions: importedIds.length,
      totalVerifiedItems
   }
}));
ORCA_PUSH_EOF
run_node_file _push.mjs
`
      const out = await runSshStream(sshTarget, "sh -s", remoteScript, 180000)
      const parsed = JSON.parse(out.trim().split("\n").pop())
      if (!parsed?.ok || !parsed?.verification?.verified) {
         throw new Error("Remote verification did not complete; local source chat was preserved untouched.")
      }

      const keepSource = Boolean(options.keepSource) || options.removeSource === false
      let localRemoved = false
      let localBackupId = null
      if (!keepSource && options.removeLocalInline !== false) {
         const paths = resolveOrcaPaths(orcaDataDir)
         if (!detectRunningOrca(paths).running) {
            const removed = removeLocalSource(orcaDataDir, {
               sourceWorktreeId: options.sourceWorktreeId,
               sessionIds: options.sessionIds,
               summary: `Move "${exported.manifest.workspace.displayName}" -> ${sshTarget}`,
               remoteTargetWorktreeId: parsed.result?.targetWorktreeId ?? null
            })
            localRemoved = true
            localBackupId = removed.backupId
         }
      }

      return {
         ok: true,
         sshTarget,
         bundleSizeBytes: exported.sizeBytes,
         restartedOrca: Boolean(parsed.result?.restartedOrca),
         verifiedRemote: true,
         verification: parsed.verification,
         localRemoved,
         localBackupId,
         displayName: exported.manifest.workspace.displayName,
         remoteResult: parsed.result
      }
   } finally {
      rmSync(tmpLocalDir, { recursive: true, force: true })
      await runSshStream(sshTarget, `rm -rf ${remoteDir}`, null, 15000).catch(() => {})
   }
}
