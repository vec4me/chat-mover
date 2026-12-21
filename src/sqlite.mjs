import { createHash, randomUUID } from "node:crypto"
import {
   copyFileSync,
   existsSync,
   mkdirSync,
   readdirSync,
   readFileSync,
   rmSync,
   statSync,
   writeFileSync
} from "node:fs"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import { DatabaseSync } from "node:sqlite"

export const FOLDER_WORKSPACE_SEP = "::workspace:"
const FOLDER_WORKSPACE_RE = /::workspace:[0-9a-f-]{36}$/

export const PARTED_DOMAIN_DEPTHS = new Map([
   ["workspaceSessionsByHostId", 3],
   ["workspaceSession", 2],
   ["remoteLayoutSnapshots", 3],
   ["worktreeMeta", 1],
   ["worktreeMetaByIdentity", 1],
   ["worktreeIdentityAliases", 1],
   ["worktreeLineageById", 1],
   ["workspaceLineageByChildKey", 1],
   ["crossStoreLineageByChildKey", 1]
])

export function sha256Text(text) {
   return createHash("sha256").update(text, "utf8").digest("hex")
}

function isPlainRecord(value) {
   return typeof value === "object"&&value !== null&&!Array.isArray(value)
}

function visitObjectPart(cur, path, remaining, parts) {
   if (remaining > 0&&isPlainRecord(cur)&&typeof cur.toJSON !== "function") {
      const entries = Object.entries(cur)
      let wroteChild = false
      for (const [k, v] of entries) {
         if (v !== undefined&&typeof v !== "function"&&typeof v !== "symbol") {
            wroteChild = true
            visitObjectPart(v, [...path, k], remaining - 1, parts)
         }
      }
      if (wroteChild) return
   }
   const payload = JSON.stringify(cur)
   if (payload !== undefined) {
      parts.push({ path, key: JSON.stringify(path), payload })
   }
}

export function splitObjectToParts(value, depth) {
   const parts = []
   visitObjectPart(value, [], depth, parts)
   return parts
}

export function reconstructFromParts(parts) {
   let prevPath = []
   let depth = 0
   let count = 0
   let rootScalar
   let out = ""

   for (const part of parts) {
      const path = Array.isArray(part.path) ? part.path : JSON.parse(part.key ?? part.part_key)
      let common = 0
      while (common < depth&&common < path.length - 1&&prevPath[common] === path[common]) {
         common++
      }
      if (count === 0) {
         if (path.length === 0) {
            rootScalar = part.payload
            count++
            continue
         }
         out += "{"
      } else {
         if (rootScalar !== undefined) {
            out += `{${rootScalar}`
            rootScalar = undefined
         }
         out += "}".repeat(depth - common) + ","
      }
      for (let i = common; i < path.length - 1; i++) {
         out += `${JSON.stringify(path[i])}:{`
      }
      if (path.length > 0) {
         out += `${JSON.stringify(path[path.length - 1])}:`
      }
      out += part.payload
      prevPath = path
      depth = Math.max(path.length - 1, 0)
      count++
   }

   if (count === 0) return "{}"
   if (rootScalar !== undefined) return rootScalar
   return out + "}".repeat(depth + 1)
}

function hasPartsTables(db) {
   const rows = db
      .prepare(
         "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('profile_state_document_parts', 'profile_state_document_parts_meta')"
      )
      .all()
   return rows.length === 2
}

export function getProfileRevision(db) {
   const row = db.prepare("SELECT value FROM profile_state_meta WHERE key = 'revision'").get()
   if (!row||typeof row.value !== "string") return 0
   const n = Number(row.value)
   if (!Number.isSafeInteger(n)||n < 0) {
      throw new Error(`Invalid profile_state_meta revision: ${row.value}`)
   }
   return n
}

export function readDomain(db, domain) {
   const docRow = db
      .prepare(
         "SELECT domain, payload, domain_version, revision, updated_at, content_hash FROM profile_state_documents WHERE domain = ?"
      )
      .get(domain)

   const partsEnabled = hasPartsTables(db)&&PARTED_DOMAIN_DEPTHS.has(domain)
   if (partsEnabled&&docRow) {
      const meta = db
         .prepare(
            "SELECT domain_version, revision, updated_at, content_hash, legacy_revision FROM profile_state_document_parts_meta WHERE domain = ?"
         )
         .get(domain)
      if (meta&&meta.legacy_revision === docRow.revision) {
         const parts = db
            .prepare(
               "SELECT part_key, payload, content_hash FROM profile_state_document_parts WHERE domain = ? ORDER BY ordinal"
            )
            .all(domain)
         for (const p of parts) {
            if (sha256Text(p.payload) !== p.content_hash) {
               throw new Error(`Part hash mismatch in ${domain} (${p.part_key})`)
            }
         }
         const reconstructed = reconstructFromParts(parts)
         if (sha256Text(reconstructed) !== meta.content_hash) {
            throw new Error(`Aggregate parts hash mismatch in ${domain}`)
         }
         return {
            domain,
            value: JSON.parse(reconstructed),
            domainVersion: Number(meta.domain_version),
            revision: Number(meta.revision),
            updatedAt: Number(meta.updated_at),
            isParted: true
         }
      }
   }

   if (!docRow) return undefined
   return {
      domain,
      value: JSON.parse(docRow.payload),
      domainVersion: Number(docRow.domain_version),
      revision: Number(docRow.revision),
      updatedAt: Number(docRow.updated_at),
      isParted: false
   }
}

// Cross-boundary protocol: Orca compares content_hash and legacy_revision === document.revision across document + parts tables.
export function writeDomain(db, domain, value, nextRevision, now) {
   const existingDoc = db
      .prepare("SELECT domain_version FROM profile_state_documents WHERE domain = ?")
      .get(domain)
   const domainVersion = existingDoc ? Number(existingDoc.domain_version) : 1

   const depth = PARTED_DOMAIN_DEPTHS.get(domain)
   const partsEnabled = depth !== undefined&&hasPartsTables(db)

   if (partsEnabled) {
      const parts = splitObjectToParts(value, depth)
      const fullPayload = reconstructFromParts(parts)
      const fullHash = sha256Text(fullPayload)

      db.prepare(
         "INSERT INTO profile_state_documents (domain, payload, domain_version, revision, updated_at, content_hash) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(domain) DO UPDATE SET payload = excluded.payload, domain_version = excluded.domain_version, revision = excluded.revision, updated_at = excluded.updated_at, content_hash = excluded.content_hash"
      ).run(domain, fullPayload, domainVersion, nextRevision, now, fullHash)

      db.prepare("DELETE FROM profile_state_document_parts WHERE domain = ?").run(domain)
      const insertPart = db.prepare(
         "INSERT INTO profile_state_document_parts (domain, part_key, ordinal, payload, content_hash) VALUES (?, ?, ?, ?, ?)"
      )
      for (let ordinal = 0; ordinal < parts.length; ordinal++) {
         const part = parts[ordinal]
         insertPart.run(domain, part.key, ordinal, part.payload, sha256Text(part.payload))
      }

      db.prepare(
         "INSERT INTO profile_state_document_parts_meta (domain, domain_version, revision, updated_at, content_hash, legacy_revision) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(domain) DO UPDATE SET domain_version = excluded.domain_version, revision = excluded.revision, updated_at = excluded.updated_at, content_hash = excluded.content_hash, legacy_revision = excluded.legacy_revision"
      ).run(domain, domainVersion, nextRevision, now, fullHash, nextRevision)
      return
   }

   const payload = JSON.stringify(value)
   const hash = sha256Text(payload)
   db.prepare(
      "INSERT INTO profile_state_documents (domain, payload, domain_version, revision, updated_at, content_hash) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(domain) DO UPDATE SET payload = excluded.payload, domain_version = excluded.domain_version, revision = excluded.revision, updated_at = excluded.updated_at, content_hash = excluded.content_hash"
   ).run(domain, payload, domainVersion, nextRevision, now, hash)
}

export function setProfileRevision(db, nextRevision) {
   db.prepare(
      "INSERT INTO profile_state_meta (key, value) VALUES ('revision', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
   ).run(String(nextRevision))
}

export function verifyProfileStateDb(db) {
   const profileRev = getProfileRevision(db)
   const partsEnabled = hasPartsTables(db)

   const docRows = db
      .prepare(
         "SELECT domain, payload, domain_version, revision, updated_at, content_hash FROM profile_state_documents"
      )
      .all()

   const docRevByDomain = new Map()
   for (const row of docRows) {
      const rev = Number(row.revision)
      if (rev > profileRev) {
         throw new Error(`Document ${row.domain} revision ${rev} exceeds profile revision ${profileRev}`)
      }
      docRevByDomain.set(row.domain, rev)
      if (typeof row.payload === "string") {
         if (sha256Text(row.payload) !== row.content_hash) {
            throw new Error(`Document ${row.domain} content_hash mismatch`)
         }
         JSON.parse(row.payload)
      }
   }

   if (!partsEnabled) return

   const metaRows = db
      .prepare(
         "SELECT domain, domain_version, revision, updated_at, content_hash, legacy_revision FROM profile_state_document_parts_meta"
      )
      .all()

   for (const meta of metaRows) {
      const rev = Number(meta.revision)
      if (rev > profileRev) {
         throw new Error(`Part meta ${meta.domain} revision ${rev} exceeds profile revision ${profileRev}`)
      }
      const legacyRev = docRevByDomain.get(meta.domain)
      if (meta.legacy_revision !== legacyRev) {
         throw new Error(
            `Part meta ${meta.domain} legacy_revision (${meta.legacy_revision}) !== document revision (${legacyRev})`
         )
      }
      const parts = db
         .prepare(
            "SELECT part_key, ordinal, payload, content_hash FROM profile_state_document_parts WHERE domain = ? ORDER BY ordinal"
         )
         .all(meta.domain)
      let prevOrdinal = Number.MIN_SAFE_INTEGER
      for (let i = 0; i < parts.length; i++) {
         const ord = Number(parts[i].ordinal)
         if (!Number.isSafeInteger(ord)||(i > 0&&ord <= prevOrdinal)) {
            throw new Error(
               `Part ordinal order invalid in ${meta.domain}: ${parts[i].ordinal} after ${prevOrdinal}`
            )
         }
         prevOrdinal = ord
         if (sha256Text(parts[i].payload) !== parts[i].content_hash) {
            throw new Error(`Part hash mismatch in ${meta.domain} (${parts[i].part_key})`)
         }
      }
      const full = reconstructFromParts(parts)
      if (sha256Text(full) !== meta.content_hash) {
         throw new Error(`Reconstructed aggregate hash mismatch in ${meta.domain}`)
      }
      JSON.parse(full)
   }
}

export function defaultOrcaDataDir() {
   if (process.env.ORCA_USER_DATA_PATH) return process.env.ORCA_USER_DATA_PATH
   if (process.platform === "darwin") {
      return join(homedir(), "Library", "Application Support", "orca")
   }
   if (process.platform === "win32") {
      return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "orca")
   }
   return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "orca")
}

export function resolveOrcaPaths(orcaDataDir) {
   const dataDir = orcaDataDir || defaultOrcaDataDir()
   let profileId = "local-default"
   const profileIndexPath = join(dataDir, "orca-profile-index.json")
   if (existsSync(profileIndexPath)) {
      try {
         const parsed = JSON.parse(readFileSync(profileIndexPath, "utf8"))
         if (typeof parsed?.activeProfileId === "string"&&parsed.activeProfileId) {
            profileId = parsed.activeProfileId
         }
      } catch {
         // keep default profileId when index file is unreadable
      }
   }
   const profileDir = join(dataDir, "profiles", profileId)
   return {
      dataDir,
      profileId,
      profileDir,
      profileStateDbPath: join(profileDir, "profile-state.db"),
      agentSessionDbPath: join(dataDir, "agent-session-domain.db"),
      lockPath: join(dataDir, "orcad.lock"),
      runtimeJsonPath: join(dataDir, "orca-runtime.json"),
      backupsDir: join(profileDir, "chat-mover-backups")
   }
}

export function splitWorktreeId(worktreeId) {
   const idx = worktreeId.indexOf("::")
   if (idx === -1) return null
   const repoId = worktreeId.slice(0, idx)
   const rest = worktreeId.slice(idx + 2)
   const wsIdx = rest.lastIndexOf(FOLDER_WORKSPACE_SEP)
   if (wsIdx > 0&&FOLDER_WORKSPACE_RE.test(rest.slice(wsIdx))) {
      return {
         repoId,
         path: rest.slice(0, wsIdx),
         instanceId: rest.slice(wsIdx + FOLDER_WORKSPACE_SEP.length),
         isFolderInstance: true
      }
   }
   return {
      repoId,
      path: rest,
      instanceId: null,
      isFolderInstance: false
   }
}

export function isProcessAlive(pid) {
   if (!Number.isInteger(pid)||pid <= 0) return false
   try {
      process.kill(pid, 0)
      return true
   } catch (err) {
      return err?.code === "EPERM"
   }
}

export function detectRunningOrca(paths) {
   const pids = new Set()
   let role = null
   if (existsSync(paths.lockPath)) {
      try {
         const lock = JSON.parse(readFileSync(paths.lockPath, "utf8"))
         if (isProcessAlive(lock?.pid)) {
            pids.add(lock.pid)
            if (typeof lock?.role === "string") role = lock.role
         }
      } catch {
         // ignore unreadable lock file
      }
   }
   if (existsSync(paths.runtimeJsonPath)) {
      try {
         const rt = JSON.parse(readFileSync(paths.runtimeJsonPath, "utf8"))
         if (isProcessAlive(rt?.pid)) pids.add(rt.pid)
      } catch {
         // ignore unreadable runtime json
      }
   }
   return { running: pids.size > 0, pids: [...pids], role }
}

function listBackups(backupsDir) {
   if (!existsSync(backupsDir)) return []
   const items = []
   for (const entry of readdirSync(backupsDir)) {
      const dir = join(backupsDir, entry)
      try {
         if (!statSync(dir).isDirectory()) continue
         const manifestPath = join(dir, "manifest.json")
         if (existsSync(manifestPath)) {
            const m = JSON.parse(readFileSync(manifestPath, "utf8"))
            items.push({
               id: entry,
               createdAt: m.createdAt ?? 0,
               summary: m.summary ?? entry,
               sourceWorktreeId: m.sourceWorktreeId ?? null,
               targetWorktreeId: m.targetWorktreeId ?? null
            })
         } else if (existsSync(join(dir, "profile-state.db"))) {
            items.push({
               id: entry,
               createdAt: statSync(dir).mtimeMs,
               summary: entry,
               sourceWorktreeId: null,
               targetWorktreeId: null
            })
         }
      } catch {
         // skip unreadable backup folder
      }
   }
   items.sort((a, b) => b.createdAt - a.createdAt)
   return items
}

function readAllStateFromDbs(profileDb, sessionDb) {
   const repos = readDomain(profileDb, "repos")?.value ?? []
   const projects = readDomain(profileDb, "projects")?.value ?? []
   const projectHostSetups = readDomain(profileDb, "projectHostSetups")?.value ?? []
   const worktreeMeta = readDomain(profileDb, "worktreeMeta")?.value ?? {}
   const worktreeIdentityAliases = readDomain(profileDb, "worktreeIdentityAliases")?.value ?? {}
   const workspaceSession = readDomain(profileDb, "workspaceSession")?.value ?? {}
   const worktreeLineageById = readDomain(profileDb, "worktreeLineageById")?.value ?? {}
   const workspaceLineageByChildKey = readDomain(profileDb, "workspaceLineageByChildKey")?.value ?? {}
   const ui = readDomain(profileDb, "ui")?.value ?? {}

   const sessionRows = sessionDb
      .prepare("SELECT session_id, record_json FROM agent_session_records")
      .all()
   const chatStateRows = sessionDb
      .prepare("SELECT session_id, workspace_id, last_activity_at FROM journal_chat_state")
      .all()
   const itemCounts = new Map()
   for (const r of sessionDb
      .prepare("SELECT session_id, COUNT(*) AS cnt FROM journal_items WHERE hidden = 0 GROUP BY session_id")
      .all()) {
      itemCounts.set(r.session_id, Number(r.cnt))
   }

   return {
      repos,
      projects,
      projectHostSetups,
      worktreeMeta,
      worktreeIdentityAliases,
      workspaceSession,
      worktreeLineageById,
      workspaceLineageByChildKey,
      ui,
      sessionRows,
      chatStateRows,
      itemCounts
   }
}

export function scanOrcaState(orcaDataDir) {
   const paths = resolveOrcaPaths(orcaDataDir)
   if (!existsSync(paths.profileStateDbPath)) {
      throw new Error(`Orca profile database not found: ${paths.profileStateDbPath}`)
   }
   if (!existsSync(paths.agentSessionDbPath)) {
      throw new Error(`Orca agent session database not found: ${paths.agentSessionDbPath}`)
   }

   const profileDb = new DatabaseSync(paths.profileStateDbPath, { readOnly: true })
   const sessionDb = new DatabaseSync(paths.agentSessionDbPath, { readOnly: true })

   try {
      const raw = readAllStateFromDbs(profileDb, sessionDb)
      const setupByRepoId = new Map()
      for (const s of raw.projectHostSetups) {
         if (s?.repoId) setupByRepoId.set(s.repoId, s)
      }

      const repoById = new Map()
      for (const r of raw.repos) {
         if (r?.id) repoById.set(r.id, r)
      }

      const sessionsByWorktreeId = new Map()
      for (const row of raw.sessionRows) {
         let rec
         try {
            rec = JSON.parse(row.record_json)
         } catch {
            continue
         }
         const wsId = rec?.location?.workspaceId ?? ""
         const session = {
            sessionId: row.session_id,
            workspaceId: wsId,
            provider: rec?.provider ?? "unknown",
            conversationName: rec?.conversationName || rec?.providerConversationTitle?.title || "",
            createdAt: Number(rec?.createdAt ?? 0),
            updatedAt: Number(rec?.updatedAt ?? 0),
            isLive: rec?.lease?.claimStatus === "live",
            lastPrompt: rec?.lastTurn?.prompt ?? "",
            itemCount: raw.itemCounts.get(row.session_id) ?? 0
         }
         if (wsId) {
            const list = sessionsByWorktreeId.get(wsId) ?? []
            list.push(session)
            sessionsByWorktreeId.set(wsId, list)
         }
      }

      const unifiedTabs = raw.workspaceSession?.unifiedTabs ?? {}
      const allWorktreeIds = new Set([
         ...Object.keys(raw.worktreeMeta),
         ...Object.keys(unifiedTabs),
         ...sessionsByWorktreeId.keys()
      ])

      const workspaces = []
      for (const worktreeId of allWorktreeIds) {
         const parsed = splitWorktreeId(worktreeId)
         const meta = raw.worktreeMeta[worktreeId] ?? null
         const repoId = parsed?.repoId ?? meta?.projectHostSetupId ?? ""
         const repo = repoById.get(repoId) ?? null
         const tabs = Array.isArray(unifiedTabs[worktreeId]) ? unifiedTabs[worktreeId] : []
         const wsSessions = (sessionsByWorktreeId.get(worktreeId) ?? []).slice().sort((a, b) => {
            return (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt)
         })
         const isMainWorktree = Boolean(repo&&worktreeId === `${repo.id}::${repo.path}`)
         const isFolderInstance = Boolean(parsed?.isFolderInstance)
         const primarySession = wsSessions[0] ?? null
         const fallbackName = parsed?.path ? basename(parsed.path) : worktreeId
         const displayName = meta?.displayName || primarySession?.conversationName || fallbackName
         const lastActivityAt = Math.max(
            Number(meta?.lastActivityAt ?? 0),
            ...wsSessions.map((s) => Number(s.updatedAt || s.createdAt || 0)),
            0
         )

         workspaces.push({
            worktreeId,
            repoId,
            repoName: repo?.displayName ?? (repoId || "Unknown project"),
            repoKind: repo?.kind ?? "folder",
            repoHidden: Boolean(repo?.hiddenAt),
            displayName,
            isMainWorktree,
            isFolderInstance,
            instanceId: parsed?.instanceId ?? meta?.instanceId ?? null,
            path: parsed?.path ?? repo?.path ?? "",
            hostId: meta?.hostId ?? setupByRepoId.get(repoId)?.hostId ?? "local",
            workspaceStatus: meta?.workspaceStatus ?? null,
            tabCount: tabs.length,
            sessions: wsSessions,
            isLive: wsSessions.some((s) => s.isLive),
            lastActivityAt
         })
      }

      workspaces.sort((a, b) => b.lastActivityAt - a.lastActivityAt)

      const projects = raw.repos
         .map((r) => {
            const setup = setupByRepoId.get(r.id)
            const ownWorkspaces = workspaces.filter((w) => w.repoId === r.id)
            let chatCount = 0
            for (const w of ownWorkspaces) {
               chatCount += Math.max(w.sessions.length, w.tabCount)
            }
            return {
               id: r.id,
               projectId: setup?.projectId ?? `repo:${r.id}`,
               displayName: r.displayName || basename(r.path || r.id),
               path: r.path,
               kind: r.kind === "git" ? "git" : "folder",
               hidden: Boolean(r.hiddenAt),
               hostId: setup?.hostId ?? "local",
               setupId: setup?.id ?? r.id,
               workspaceCount: ownWorkspaces.length,
               chatCount
            }
         })
         .sort((a, b) => {
            if (a.hidden !== b.hidden) return a.hidden ? 1 : -1
            return a.displayName.localeCompare(b.displayName)
         })

      const runningInfo = detectRunningOrca(paths)

      return {
         dataDir: paths.dataDir,
         profileId: paths.profileId,
         orcaRunning: runningInfo.running,
         orcaPids: runningInfo.pids,
         orcaRole: runningInfo.role,
         projects,
         workspaces,
         backups: listBackups(paths.backupsDir)
      }
   } finally {
      profileDb.close()
      sessionDb.close()
   }
}

function moveRecordKey(obj, oldKey, newKey) {
   if (!obj||typeof obj !== "object"||!(oldKey in obj)) return false
   const val = obj[oldKey]
   delete obj[oldKey]
   obj[newKey] = val
   return true
}

function cloneJson(value) {
   return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function chooseTargetWorkspaceName(sessions, fallback) {
   const named = sessions.find((s) => s.conversationName&&s.conversationName.trim())
   if (named) return named.conversationName.trim()
   if (fallback&&fallback.trim()) return fallback.trim()
   return "Moved chat"
}

export function computeMovePlan(raw, request) {
   const targetWorktreeId = request.targetWorktreeId
   const mode =
      request.mode ??
      (targetWorktreeId&&targetWorktreeId !== "__new__" ? "sessions" : "workspace")
   const sourceWorktreeId = request.sourceWorktreeId
   const sessionIds = request.sessionIds
   const targetRepoId = request.targetRepoId
   const newDisplayName = request.newDisplayName
   const cleanupEmptySource = request.cleanupEmptySource ?? true

   const repoById = new Map(raw.repos.map((r) => [r.id, r]))
   const setupByRepoId = new Map()
   for (const s of raw.projectHostSetups) {
      if (s?.repoId) setupByRepoId.set(s.repoId, s)
   }

   const targetRepo = repoById.get(targetRepoId)
   if (!targetRepo) {
      throw new Error(`Target project not found: ${targetRepoId}`)
   }

   const parsedSource = splitWorktreeId(sourceWorktreeId)
   const sourceRepo = parsedSource ? repoById.get(parsedSource.repoId) : null
   const sourceMeta = raw.worktreeMeta[sourceWorktreeId] ?? null

   const allSessions = []
   for (const row of raw.sessionRows) {
      try {
         const rec = JSON.parse(row.record_json)
         allSessions.push({ sessionId: row.session_id, record: rec })
      } catch {
         // skip unparseable record row
      }
   }
   const sourceSessions = allSessions.filter(
      (s) => s.record?.location?.workspaceId === sourceWorktreeId
   )

   const warnings = []
   const dbOperations = []
   const targetSetup = setupByRepoId.get(targetRepo.id)
   const targetHostId = targetSetup?.hostId ?? sourceMeta?.hostId ?? "local"

   let effectiveMode = mode
   let resolvedTargetWorktreeId = targetWorktreeId

   if (effectiveMode === "workspace"&&targetRepo.kind === "git") {
      if (sourceSessions.length === 0) {
         throw new Error(
            `Cannot move empty workspace "${sourceMeta?.displayName || sourceWorktreeId}" into Git project "${targetRepo.displayName}" because it has no chat sessions.`
         )
      }
      effectiveMode = "sessions"
      resolvedTargetWorktreeId = targetWorktreeId || `${targetRepo.id}::${targetRepo.path}`
      warnings.push(
         `Target "${targetRepo.displayName}" is a Git project: sessions will be moved into workspace ${basename(
            splitWorktreeId(resolvedTargetWorktreeId)?.path ?? targetRepo.path
         )}.`
      )
   }

   if (effectiveMode === "workspace") {
      if (targetRepo.kind !== "folder") {
         throw new Error(`Workspace move requires a folder target project; got ${targetRepo.kind}.`)
      }
      const isSourceMain = Boolean(
         sourceRepo&&sourceWorktreeId === `${sourceRepo.id}::${sourceRepo.path}`
      )
      if (sourceRepo?.id === targetRepo.id&&!isSourceMain) {
         throw new Error(`Chat is already inside project "${targetRepo.displayName}".`)
      }

      let instanceId =
         parsedSource?.isFolderInstance&&parsedSource.instanceId
            ? parsedSource.instanceId
            : randomUUID()
      let nextWorktreeId = `${targetRepo.id}::${targetRepo.path}${FOLDER_WORKSPACE_SEP}${instanceId}`
      if (nextWorktreeId in raw.worktreeMeta||nextWorktreeId === sourceWorktreeId) {
         instanceId = randomUUID()
         nextWorktreeId = `${targetRepo.id}::${targetRepo.path}${FOLDER_WORKSPACE_SEP}${instanceId}`
      }

      const movedSessionIds = sourceSessions.map((s) => s.sessionId)
      for (const s of sourceSessions) {
         if (s.record?.lease?.claimStatus === "live") {
            warnings.push(
               `Chat "${s.record.conversationName || s.sessionId}" is currently live and will be paused during Orca restart.`
            )
         }
         if (s.record?.provider === "claude"&&sourceRepo?.path !== targetRepo.path) {
            warnings.push(
               `Claude Code session "${s.record.conversationName || s.sessionId}" stores transcripts under its original directory; Orca chat history stays intact, while native CLI resume may reference the original folder.`
            )
         }
      }

      if (isSourceMain) {
         warnings.push(
            `Source is the main workspace of "${sourceRepo.displayName}": its sessions and tabs will be extracted into a new chat in "${targetRepo.displayName}", and "${sourceRepo.displayName}"'s main workspace will stay intact.`
         )
      }

      dbOperations.push(
         `profile-state.db -> worktreeMeta: ${isSourceMain ? "extract to" : "re-key"} ${nextWorktreeId}`,
         `profile-state.db -> worktreeIdentityAliases: bind ${targetHostId}|${nextWorktreeId}`,
         "profile-state.db -> workspaceSession: move unifiedTabs, tabGroups, tabGroupLayouts and workspace maps",
         `agent-session-domain.db -> agent_session_records: update ${movedSessionIds.length} record(s)`,
         `agent-session-domain.db -> journal_chat_state: update workspace_id for ${movedSessionIds.length} session(s)`
      )

      return {
         effectiveMode: "workspace",
         sourceWorktreeId,
         targetWorktreeId: nextWorktreeId,
         targetInstanceId: instanceId,
         targetRepoId: targetRepo.id,
         targetRepoName: targetRepo.displayName,
         targetRepoPath: targetRepo.path,
         targetHostId,
         targetSetupId: targetSetup?.id ?? targetRepo.id,
         sourceRepoId: sourceRepo?.id ?? null,
         sourceRepoName: sourceRepo?.displayName ?? null,
         isSourceMain,
         willCreateNewWorkspace: true,
         willCleanupSourceWorkspace: !isSourceMain&&Boolean(parsedSource?.isFolderInstance),
         displayName:
            newDisplayName?.trim() ||
            sourceMeta?.displayName ||
            chooseTargetWorkspaceName(
               sourceSessions.map((s) => ({
                  conversationName: s.record?.conversationName || s.record?.providerConversationTitle?.title
               })),
               targetRepo.displayName
            ),
         sessionIds: movedSessionIds,
         warnings,
         dbOperations,
         summary: `Move "${sourceMeta?.displayName || sourceWorktreeId}" -> "${targetRepo.displayName}"`
      }
   }

   const selectedIds =
      Array.isArray(sessionIds)&&sessionIds.length > 0
         ? sessionIds
         : sourceSessions.map((s) => s.sessionId)
   if (selectedIds.length === 0) {
      throw new Error("No chat sessions selected to move.")
   }
   const selectedSet = new Set(selectedIds)
   const movingSessions = allSessions.filter((s) => selectedSet.has(s.sessionId))
   if (movingSessions.length === 0) {
      throw new Error("Selected chat session(s) could not be found in agent_session_records.")
   }

   let willCreateNewWorkspace = false
   let targetInstanceId = null
   if (!resolvedTargetWorktreeId||resolvedTargetWorktreeId === "__new__") {
      if (targetRepo.kind !== "folder") {
         resolvedTargetWorktreeId = `${targetRepo.id}::${targetRepo.path}`
      } else {
         willCreateNewWorkspace = true
         targetInstanceId = randomUUID()
         resolvedTargetWorktreeId = `${targetRepo.id}::${targetRepo.path}${FOLDER_WORKSPACE_SEP}${targetInstanceId}`
      }
   } else {
      targetInstanceId = splitWorktreeId(resolvedTargetWorktreeId)?.instanceId ?? null
   }

   if (resolvedTargetWorktreeId === sourceWorktreeId) {
      throw new Error("Source and target workspaces are the same.")
   }

   const remainingSourceTabs = (raw.workspaceSession?.unifiedTabs?.[sourceWorktreeId] ?? []).filter(
      (t) => !selectedSet.has(t?.entityId)
   )
   const remainingSourceSessions = sourceSessions.filter((s) => !selectedSet.has(s.sessionId))
   const willCleanupSourceWorkspace =
      cleanupEmptySource&&
      Boolean(parsedSource?.isFolderInstance)&&
      remainingSourceTabs.length === 0&&
      remainingSourceSessions.length === 0

   for (const s of movingSessions) {
      if (s.record?.lease?.claimStatus === "live") {
         warnings.push(
            `Chat "${s.record.conversationName || s.sessionId}" is currently live and will be paused during Orca restart.`
         )
      }
      if (s.record?.provider === "claude"&&sourceRepo?.path !== targetRepo.path) {
         warnings.push(
            `Claude Code session "${s.record.conversationName || s.sessionId}" stores transcripts under its original directory.`
         )
      }
   }

   const displayName =
      newDisplayName?.trim() ||
      chooseTargetWorkspaceName(
         movingSessions.map((s) => ({
            conversationName: s.record?.conversationName || s.record?.providerConversationTitle?.title
         })),
         sourceMeta?.displayName || targetRepo.displayName
      )

   dbOperations.push(
      willCreateNewWorkspace
         ? `profile-state.db -> worktreeMeta: create new chat workspace ${resolvedTargetWorktreeId}`
         : `profile-state.db -> workspaceSession: attach tab(s) to ${resolvedTargetWorktreeId}`,
      `profile-state.db -> workspaceSession: move ${movingSessions.length} tab(s) in unifiedTabs and tabGroups`,
      ...(willCleanupSourceWorkspace
         ? [`profile-state.db -> worktreeMeta: clean up empty source workspace ${sourceWorktreeId}`]
         : []),
      `agent-session-domain.db -> agent_session_records: update ${movingSessions.length} record(s)`,
      `agent-session-domain.db -> journal_chat_state: update workspace_id for ${movingSessions.length} session(s)`
   )

   return {
      effectiveMode: "sessions",
      sourceWorktreeId,
      targetWorktreeId: resolvedTargetWorktreeId,
      targetInstanceId,
      targetRepoId: targetRepo.id,
      targetRepoName: targetRepo.displayName,
      targetRepoPath: targetRepo.path,
      targetHostId,
      targetSetupId: targetSetup?.id ?? targetRepo.id,
      sourceRepoId: sourceRepo?.id ?? null,
      sourceRepoName: sourceRepo?.displayName ?? null,
      isSourceMain: Boolean(
         sourceRepo&&sourceWorktreeId === `${sourceRepo.id}::${sourceRepo.path}`
      ),
      willCreateNewWorkspace,
      willCleanupSourceWorkspace,
      displayName,
      sessionIds: movingSessions.map((s) => s.sessionId),
      warnings,
      dbOperations,
      summary: `Move ${movingSessions.length} chat(s) -> "${targetRepo.displayName}"`
   }
}

export function previewMove(orcaDataDir, request) {
   const paths = resolveOrcaPaths(orcaDataDir)
   const profileDb = new DatabaseSync(paths.profileStateDbPath, { readOnly: true })
   const sessionDb = new DatabaseSync(paths.agentSessionDbPath, { readOnly: true })
   try {
      const raw = readAllStateFromDbs(profileDb, sessionDb)
      return computeMovePlan(raw, request)
   } finally {
      profileDb.close()
      sessionDb.close()
   }
}

function advanceRawSessionLocations(raw, plan, now) {
   const sidSet = new Set(plan.sessionIds)
   for (const row of raw.sessionRows) {
      if (!sidSet.has(row.session_id)) continue
      try {
         const rec = JSON.parse(row.record_json)
         rec.location = {
            ...(rec.location ?? { executionHostId: plan.targetHostId, wslDistro: null }),
            workspaceId: plan.targetWorktreeId,
            workspaceKind: rec.location?.workspaceKind ?? "git-worktree"
         }
         rec.updatedAt = now
         row.record_json = JSON.stringify(rec)
      } catch {
         // skip unparseable row
      }
   }
}

export function computeBatchMovePlan(raw, requests, now = Date.now()) {
   if (!Array.isArray(requests)||requests.length === 0) {
      throw new Error("Select at least one chat to move.")
   }
   const plans = []
   const warnings = []
   const dbOperations = []
   const seenWarnings = new Set()
   const seenWorkspaceMoves = new Set()

   for (const req of requests) {
      if ((req.mode ?? "workspace") === "workspace") {
         if (seenWorkspaceMoves.has(req.sourceWorktreeId)) {
            throw new Error(`Duplicate workspace selected in batch move: ${req.sourceWorktreeId}`)
         }
         seenWorkspaceMoves.add(req.sourceWorktreeId)
      }
      const plan = computeMovePlan(raw, req)
      plans.push(plan)
      rewriteWorktreeReferencesInDomains(raw, plan, now)
      advanceRawSessionLocations(raw, plan, now)
      for (const w of plan.warnings) {
         if (!seenWarnings.has(w)) {
            seenWarnings.add(w)
            warnings.push(w)
         }
      }
      dbOperations.push(...plan.dbOperations)
   }

   let totalSessions = 0
   for (const p of plans) totalSessions += p.sessionIds.length
   const targetNames = [...new Set(plans.map((p) => p.targetRepoName))]
   const summary =
      plans.length === 1
         ? plans[0].summary
         : `Move ${plans.length} chats (${totalSessions} session(s)) -> ${targetNames.join(", ")}`

   return {
      plans,
      totalChats: plans.length,
      totalSessions,
      warnings,
      dbOperations,
      summary
   }
}

export function previewBatchMove(orcaDataDir, requests) {
   const paths = resolveOrcaPaths(orcaDataDir)
   const profileDb = new DatabaseSync(paths.profileStateDbPath, { readOnly: true })
   const sessionDb = new DatabaseSync(paths.agentSessionDbPath, { readOnly: true })
   try {
      const raw = readAllStateFromDbs(profileDb, sessionDb)
      return computeBatchMovePlan(raw, requests)
   } finally {
      profileDb.close()
      sessionDb.close()
   }
}

export function copySqliteWithSidecars(srcDbPath, destDir, baseName) {
   mkdirSync(destDir, { recursive: true })
   for (const suffix of ["", "-wal", "-shm"]) {
      const src = srcDbPath + suffix
      if (existsSync(src)) {
         copyFileSync(src, join(destDir, baseName + suffix))
      }
   }
}

export function restoreSqliteWithSidecars(backupDir, destDbPath, baseName) {
   for (const suffix of ["-wal", "-shm"]) {
      const targetSidecar = destDbPath + suffix
      if (existsSync(targetSidecar)) rmSync(targetSidecar, { force: true })
   }
   copyFileSync(join(backupDir, baseName), destDbPath)
   for (const suffix of ["-wal", "-shm"]) {
      const backupSidecar = join(backupDir, baseName + suffix)
      if (existsSync(backupSidecar)) {
         copyFileSync(backupSidecar, destDbPath + suffix)
      }
   }
}

function ensureTargetTabGroup(workspaceSession, targetWorktreeId) {
   workspaceSession.unifiedTabs ??= {}
   workspaceSession.tabGroups ??= {}
   workspaceSession.tabGroupLayouts ??= {}

   if (!Array.isArray(workspaceSession.unifiedTabs[targetWorktreeId])) {
      workspaceSession.unifiedTabs[targetWorktreeId] = []
   }
   if (!Array.isArray(workspaceSession.tabGroups[targetWorktreeId])) {
      workspaceSession.tabGroups[targetWorktreeId] = []
   }
   const groups = workspaceSession.tabGroups[targetWorktreeId]
   if (groups.length === 0) {
      const groupId = randomUUID()
      groups.push({
         id: groupId,
         worktreeId: targetWorktreeId,
         activeTabId: null,
         tabOrder: []
      })
      workspaceSession.tabGroupLayouts[targetWorktreeId] = {
         type: "leaf",
         groupId
      }
   }
   return groups[0]
}

function removeWorkspaceArtifacts(raw, worktreeId, hostId) {
   delete raw.worktreeMeta[worktreeId]
   delete raw.worktreeIdentityAliases[`${hostId}|${worktreeId}`]

   const ws = raw.workspaceSession
   const perWorktreeMaps = [
      "unifiedTabs",
      "tabGroups",
      "tabGroupLayouts",
      "tabsByWorktree",
      "defaultTerminalTabsAppliedByWorktreeId",
      "openFilesByWorktree",
      "activeTabIdByWorktree",
      "activeFileIdByWorktree",
      "activeTabTypeByWorktree",
      "browserTabsByWorktree",
      "activeBrowserTabIdByWorktree",
      "browserPagesByWorkspace"
   ]
   for (const key of perWorktreeMaps) {
      if (ws[key]&&typeof ws[key] === "object") {
         delete ws[key][worktreeId]
      }
   }
   if (raw.ui&&typeof raw.ui === "object") {
      for (const k of [
         "explorerDisplayRootByWorktree",
         "showDotfilesByWorktree",
         "notificationsMutedByWorktree"
      ]) {
         if (raw.ui[k]&&typeof raw.ui[k] === "object") {
            delete raw.ui[k][worktreeId]
         }
      }
   }
}

function rewriteWorktreeReferencesInDomains(raw, plan, now) {
   const sourceWorktreeId = plan.sourceWorktreeId
   const targetWorktreeId = plan.targetWorktreeId
   const sourceHostId = raw.worktreeMeta[sourceWorktreeId]?.hostId ?? plan.targetHostId ?? "local"
   const ws = raw.workspaceSession

   if (plan.effectiveMode === "workspace") {
      const srcMeta = cloneJson(raw.worktreeMeta[sourceWorktreeId] ?? {})
      const newMeta = {
         ...srcMeta,
         instanceId: plan.targetInstanceId,
         displayName: plan.displayName,
         projectId: `repo:${plan.targetRepoId}`,
         hostId: plan.targetHostId,
         projectHostSetupId: plan.targetSetupId,
         displayNameIsPinned: true,
         sortOrder: srcMeta.sortOrder ?? now,
         lastActivityAt: Math.max(Number(srcMeta.lastActivityAt ?? 0), now)
      }
      raw.worktreeMeta[targetWorktreeId] = newMeta
      raw.worktreeIdentityAliases[`${plan.targetHostId}|${targetWorktreeId}`] = [
         `wt2:${plan.targetHostId}:${plan.targetInstanceId}`
      ]

      const preserveSourceWorkspace = plan.isSourceMain || !plan.willCleanupSourceWorkspace

      if (preserveSourceWorkspace) {
         raw.worktreeMeta[sourceWorktreeId] = {
            ...srcMeta,
            ...(plan.isSourceMain
               ? {
                    displayName: plan.sourceRepoName || srcMeta.displayName,
                    displayNameIsPinned: false
                 }
               : {})
         }
      } else {
         delete raw.worktreeMeta[sourceWorktreeId]
         delete raw.worktreeIdentityAliases[`${sourceHostId}|${sourceWorktreeId}`]
      }

      if (Array.isArray(ws.unifiedTabs?.[sourceWorktreeId])) {
         const movedTabs = ws.unifiedTabs[sourceWorktreeId].map((t) => ({
            ...t,
            worktreeId: targetWorktreeId
         }))
         ws.unifiedTabs[targetWorktreeId] = movedTabs
         if (preserveSourceWorkspace) ws.unifiedTabs[sourceWorktreeId] = []
         else delete ws.unifiedTabs[sourceWorktreeId]
      }

      if (Array.isArray(ws.tabGroups?.[sourceWorktreeId])) {
         const movedGroups = ws.tabGroups[sourceWorktreeId].map((g) => ({
            ...g,
            worktreeId: targetWorktreeId
         }))
         ws.tabGroups[targetWorktreeId] = movedGroups
         if (preserveSourceWorkspace) {
            const freshGroupId = randomUUID()
            ws.tabGroups[sourceWorktreeId] = [
               { id: freshGroupId, worktreeId: sourceWorktreeId, activeTabId: null, tabOrder: [] }
            ]
            ws.tabGroupLayouts[sourceWorktreeId] = { type: "leaf", groupId: freshGroupId }
         } else {
            delete ws.tabGroups[sourceWorktreeId]
         }
      }

      if (ws.tabGroupLayouts?.[sourceWorktreeId] !== undefined) {
         const layout = cloneJson(ws.tabGroupLayouts[sourceWorktreeId])
         ws.tabGroupLayouts[targetWorktreeId] = layout
         if (!preserveSourceWorkspace) delete ws.tabGroupLayouts[sourceWorktreeId]
      }

      for (const key of [
         "tabsByWorktree",
         "defaultTerminalTabsAppliedByWorktreeId",
         "openFilesByWorktree"
      ]) {
         if (ws[key]&&sourceWorktreeId in ws[key]) {
            const val = cloneJson(ws[key][sourceWorktreeId])
            if (Array.isArray(val)) {
               ws[key][targetWorktreeId] = val.map((item) =>
                  item&&typeof item === "object"&&"worktreeId" in item
                     ? { ...item, worktreeId: targetWorktreeId }
                     : item
               )
            } else {
               ws[key][targetWorktreeId] = val
            }
            if (preserveSourceWorkspace) {
               ws[key][sourceWorktreeId] = Array.isArray(val) ? [] : val
            } else {
               delete ws[key][sourceWorktreeId]
            }
         }
      }

      if (!preserveSourceWorkspace) {
         for (const key of [
            "activeTabIdByWorktree",
            "activeFileIdByWorktree",
            "activeTabTypeByWorktree",
            "browserTabsByWorktree",
            "activeBrowserTabIdByWorktree",
            "browserPagesByWorkspace"
         ]) {
            if (ws[key]&&typeof ws[key] === "object") {
               moveRecordKey(ws[key], sourceWorktreeId, targetWorktreeId)
            }
         }
      }

      if (
         ws.closedTerminalTabTombstonesByTabId &&
         typeof ws.closedTerminalTabTombstonesByTabId === "object"
      ) {
         for (const tombstone of Object.values(ws.closedTerminalTabTombstonesByTabId)) {
            if (tombstone&&typeof tombstone === "object"&&tombstone.worktreeId === sourceWorktreeId) {
               tombstone.worktreeId = targetWorktreeId
            }
         }
      }

      if (!preserveSourceWorkspace) {
         moveRecordKey(raw.worktreeLineageById, sourceWorktreeId, targetWorktreeId)
         for (const entry of Object.values(raw.worktreeLineageById)) {
            if (entry&&typeof entry === "object"&&entry.parentWorktreeId === sourceWorktreeId) {
               entry.parentWorktreeId = targetWorktreeId
            }
         }
         for (const entry of Object.values(raw.workspaceLineageByChildKey)) {
            if (entry&&typeof entry === "object"&&entry.parentWorktreeId === sourceWorktreeId) {
               entry.parentWorktreeId = targetWorktreeId
            }
         }
      }

      if (raw.ui&&typeof raw.ui === "object") {
         if (raw.ui.lastActiveWorktreeId === sourceWorktreeId&&!preserveSourceWorkspace) {
            raw.ui.lastActiveWorktreeId = targetWorktreeId
            raw.ui.lastActiveRepoId = plan.targetRepoId
         }
         if (!preserveSourceWorkspace) {
            for (const k of [
               "explorerDisplayRootByWorktree",
               "showDotfilesByWorktree",
               "notificationsMutedByWorktree"
            ]) {
               if (raw.ui[k]&&typeof raw.ui[k] === "object") {
                  moveRecordKey(raw.ui[k], sourceWorktreeId, targetWorktreeId)
               }
            }
         }
      }
   } else {
      const sessionSet = new Set(plan.sessionIds)
      if (plan.willCreateNewWorkspace) {
         raw.worktreeMeta[targetWorktreeId] = {
            instanceId: plan.targetInstanceId,
            displayName: plan.displayName,
            comment: "",
            isUnread: false,
            sortOrder: now,
            lastActivityAt: now,
            workspaceStatus: "in-progress",
            projectId: `repo:${plan.targetRepoId}`,
            hostId: plan.targetHostId,
            projectHostSetupId: plan.targetSetupId,
            displayNameIsPinned: true,
            createdAt: now
         }
         raw.worktreeIdentityAliases[`${plan.targetHostId}|${targetWorktreeId}`] = [
            `wt2:${plan.targetHostId}:${plan.targetInstanceId}`
         ]
         ws.tabsByWorktree ??= {}
         ws.tabsByWorktree[targetWorktreeId] = []
         ws.defaultTerminalTabsAppliedByWorktreeId ??= {}
         ws.defaultTerminalTabsAppliedByWorktreeId[targetWorktreeId] = true
      }

      const targetGroup = ensureTargetTabGroup(ws, targetWorktreeId)
      const targetTabs = ws.unifiedTabs[targetWorktreeId]

      const srcTabs = Array.isArray(ws.unifiedTabs?.[sourceWorktreeId])
         ? ws.unifiedTabs[sourceWorktreeId]
         : []
      const movedTabs = []
      const keptTabs = []
      for (const tab of srcTabs) {
         if (sessionSet.has(tab?.entityId)) {
            movedTabs.push(tab)
         } else {
            keptTabs.push(tab)
         }
      }

      const movedTabIds = new Set(movedTabs.map((t) => t.id))
      for (const sid of plan.sessionIds) {
         movedTabIds.add(`structured-agent-session-${sid}`)
      }

      if (ws.unifiedTabs&&sourceWorktreeId in ws.unifiedTabs) {
         ws.unifiedTabs[sourceWorktreeId] = keptTabs
      }
      if (Array.isArray(ws.tabGroups?.[sourceWorktreeId])) {
         for (const g of ws.tabGroups[sourceWorktreeId]) {
            if (Array.isArray(g.tabOrder)) {
               g.tabOrder = g.tabOrder.filter((id) => !movedTabIds.has(id))
            }
            if (g.activeTabId&&movedTabIds.has(g.activeTabId)) {
               g.activeTabId = g.tabOrder?.[0] ?? null
            }
         }
      }

      const existingMovedSessionIds = new Set(movedTabs.map((t) => t.entityId))
      for (const sid of plan.sessionIds) {
         if (!existingMovedSessionIds.has(sid)) {
            const recRow = raw.sessionRows.find((r) => r.session_id === sid)
            let provider = "antigravity"
            if (recRow) {
               try {
                  provider = JSON.parse(recRow.record_json)?.provider || "antigravity"
               } catch {
                  // default to antigravity when record JSON is unreadable
               }
            }
            movedTabs.push({
               id: `structured-agent-session-${sid}`,
               entityId: sid,
               groupId: targetGroup.id,
               worktreeId: targetWorktreeId,
               executionHostId: plan.targetHostId,
               contentType: "agent-session",
               label: "",
               customLabel: null,
               color: null,
               sortOrder: targetTabs.length + movedTabs.length,
               createdAt: now,
               agentSessionAgent: provider
            })
         }
      }

      for (const tab of movedTabs) {
         const nextTab = {
            ...tab,
            worktreeId: targetWorktreeId,
            groupId: targetGroup.id,
            sortOrder: targetTabs.length
         }
         targetTabs.push(nextTab)
         if (!Array.isArray(targetGroup.tabOrder)) targetGroup.tabOrder = []
         if (!targetGroup.tabOrder.includes(nextTab.id)) {
            targetGroup.tabOrder.push(nextTab.id)
         }
      }
      if (!targetGroup.activeTabId&&targetGroup.tabOrder.length > 0) {
         targetGroup.activeTabId = targetGroup.tabOrder[0]
      }

      if (
         ws.activeTabIdByWorktree?.[sourceWorktreeId]&&
         movedTabIds.has(ws.activeTabIdByWorktree[sourceWorktreeId])
      ) {
         ws.activeTabIdByWorktree[sourceWorktreeId] = keptTabs[0]?.id ?? null
      }

      if (plan.willCleanupSourceWorkspace) {
         removeWorkspaceArtifacts(raw, sourceWorktreeId, sourceHostId)
         if (raw.ui?.lastActiveWorktreeId === sourceWorktreeId) {
            raw.ui.lastActiveWorktreeId = targetWorktreeId
            raw.ui.lastActiveRepoId = plan.targetRepoId
         }
      }
   }

   ws.terminalTopologyRevisionByRepoId ??= {}
   ws.terminalTopologyRevisionByRepoId[plan.targetRepoId] =
      Number(ws.terminalTopologyRevisionByRepoId[plan.targetRepoId] ?? 0) + 1
   if (plan.sourceRepoId) {
      ws.terminalTopologyRevisionByRepoId[plan.sourceRepoId] =
         Number(ws.terminalTopologyRevisionByRepoId[plan.sourceRepoId] ?? 0) + 1
   }
}

export function applyBatchMovePlan(orcaDataDir, requests, options = {}) {
   const paths = resolveOrcaPaths(orcaDataDir)
   const allowWhileRunning = options.allowWhileRunning === true
   if (!allowWhileRunning) {
      const running = detectRunningOrca(paths)
      if (running.running) {
         throw new Error(
            `Orca is still running (PID ${running.pids.join(", ")}). Stop Orca before mutating databases.`
         )
      }
   }
   if (!Array.isArray(requests)||requests.length === 0) {
      throw new Error("Select at least one chat to move.")
   }

   const now = Date.now()
   const stamp = new Date(now).toISOString().replace(/[:.]/g, "-")
   const backupId = `${stamp}_${randomUUID().slice(0, 8)}`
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

      const raw = readAllStateFromDbs(profileDb, sessionDb)
      const batch = computeBatchMovePlan(raw, requests, now)

      const currentRev = getProfileRevision(profileDb)
      const nextRev = currentRev + 1

      writeDomain(profileDb, "worktreeMeta", raw.worktreeMeta, nextRev, now)
      writeDomain(profileDb, "worktreeIdentityAliases", raw.worktreeIdentityAliases, nextRev, now)
      writeDomain(profileDb, "workspaceSession", raw.workspaceSession, nextRev, now)
      if (readDomain(profileDb, "worktreeLineageById")) {
         writeDomain(profileDb, "worktreeLineageById", raw.worktreeLineageById, nextRev, now)
      }
      if (readDomain(profileDb, "workspaceLineageByChildKey")) {
         writeDomain(
            profileDb,
            "workspaceLineageByChildKey",
            raw.workspaceLineageByChildKey,
            nextRev,
            now
         )
      }
      writeDomain(profileDb, "ui", raw.ui, nextRev, now)
      setProfileRevision(profileDb, nextRev)

      verifyProfileStateDb(profileDb)

      const updateRecord = sessionDb.prepare(
         "UPDATE agent_session_records SET record_json = ? WHERE session_id = ?"
      )
      const updateChatState = sessionDb.prepare(
         "UPDATE journal_chat_state SET workspace_id = ? WHERE session_id = ?"
      )

      const finalTargetBySession = new Map()
      for (const plan of batch.plans) {
         for (const sid of plan.sessionIds) {
            finalTargetBySession.set(sid, {
               targetWorktreeId: plan.targetWorktreeId,
               targetHostId: plan.targetHostId
            })
         }
      }

      for (const [sid, dest] of finalTargetBySession.entries()) {
         const row = sessionDb
            .prepare("SELECT record_json FROM agent_session_records WHERE session_id = ?")
            .get(sid)
         if (!row) {
            throw new Error(`Missing agent_session_records row for ${sid}`)
         }
         const rec = JSON.parse(row.record_json)
         rec.location = {
            ...(rec.location ?? { executionHostId: dest.targetHostId, wslDistro: null }),
            workspaceId: dest.targetWorktreeId,
            workspaceKind: rec.location?.workspaceKind ?? "git-worktree"
         }
         if (rec.lease&&typeof rec.lease === "object"&&rec.lease.claimStatus === "live") {
            rec.lease = {
               ...rec.lease,
               sessionId: sid,
               ownerProcess: null,
               reservedSpawnToken: null,
               claimStatus: "released",
               deathEvidence: {
                  kind: "exit-observed",
                  detail: "moved by Chat Mover",
                  observedAt: now,
                  ownerFence: rec.lease.runtimeFence ?? 1
               }
            }
         }
         rec.updatedAt = now
         updateRecord.run(JSON.stringify(rec), sid)
         updateChatState.run(dest.targetWorktreeId, sid)
      }

      for (const [sid, dest] of finalTargetBySession.entries()) {
         const checkRec = sessionDb
            .prepare(
               "SELECT json_extract(record_json, '$.location.workspaceId') AS wid FROM agent_session_records WHERE session_id = ?"
            )
            .get(sid)
         if (checkRec?.wid !== dest.targetWorktreeId) {
            throw new Error(`Post-write verification failed on agent_session_records for ${sid}`)
         }
         const checkState = sessionDb
            .prepare("SELECT workspace_id FROM journal_chat_state WHERE session_id = ?")
            .get(sid)
         if (checkState&&checkState.workspace_id !== dest.targetWorktreeId) {
            throw new Error(`Post-write verification failed on journal_chat_state for ${sid}`)
         }
      }

      const firstPlan = batch.plans[0]
      const lastPlan = batch.plans[batch.plans.length - 1]
      writeFileSync(
         join(backupDir, "manifest.json"),
         JSON.stringify(
            {
               backupId,
               createdAt: now,
               summary: batch.summary,
               sourceWorktreeId: firstPlan.sourceWorktreeId,
               targetWorktreeId: lastPlan.targetWorktreeId,
               sessionIds: [...finalTargetBySession.keys()]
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
         // ignore checkpoint errors if another reader holds a read lock
      }

      return {
         ok: true,
         backupId,
         backupDir,
         batch
      }
   } catch (err) {
      try {
         if (profileDb.isTransaction) profileDb.exec("ROLLBACK")
      } catch {
         // ignore rollback errors
      }
      try {
         if (sessionDb.isTransaction) sessionDb.exec("ROLLBACK")
      } catch {
         // ignore rollback errors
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
   }
}

export function applyMovePlan(orcaDataDir, request, options = {}) {
   const res = applyBatchMovePlan(orcaDataDir, [request], options)
   return {
      ok: true,
      backupId: res.backupId,
      backupDir: res.backupDir,
      plan: res.batch.plans[0]
   }
}

export function restoreBackup(orcaDataDir, backupId, options = {}) {
   const paths = resolveOrcaPaths(orcaDataDir)
   if (!options.allowWhileRunning) {
      const running = detectRunningOrca(paths)
      if (running.running) {
         throw new Error(
            `Orca is still running (PID ${running.pids.join(", ")}). Stop Orca before restoring backup.`
         )
      }
   }
   const backupDir = join(paths.backupsDir, backupId)
   if (
      !existsSync(join(backupDir, "profile-state.db")) ||
      !existsSync(join(backupDir, "agent-session-domain.db"))
   ) {
      throw new Error(`Backup not found or incomplete: ${backupId}`)
   }

   restoreSqliteWithSidecars(backupDir, paths.profileStateDbPath, "profile-state.db")
   restoreSqliteWithSidecars(backupDir, paths.agentSessionDbPath, "agent-session-domain.db")

   const profileDb = new DatabaseSync(paths.profileStateDbPath, { readOnly: true })
   try {
      verifyProfileStateDb(profileDb)
   } finally {
      profileDb.close()
   }

   return { ok: true, backupId, restoredAt: Date.now() }
}

export function deleteBackup(orcaDataDir, backupId) {
   const id = String(backupId ?? "").trim()
   if (!id||id.includes("/")||id.includes("\\")||id === "."||id === "..") {
      throw new Error(`Invalid backup ID: ${backupId}`)
   }
   const paths = resolveOrcaPaths(orcaDataDir)
   const dir = join(paths.backupsDir, id)
   if (!existsSync(dir)) {
      throw new Error(`Backup not found: ${id}`)
   }
   rmSync(dir, { recursive: true, force: true })
   return { ok: true, deletedId: id }
}

export function pruneBackups(orcaDataDir, keepCount = 10) {
   const keep = Math.max(1, Number.isFinite(keepCount) ? Math.floor(keepCount) : 10)
   const paths = resolveOrcaPaths(orcaDataDir)
   const backups = listBackups(paths.backupsDir)
   const toDelete = backups.slice(keep)
   for (const b of toDelete) {
      rmSync(join(paths.backupsDir, b.id), { recursive: true, force: true })
   }
   return {
      ok: true,
      deletedIds: toDelete.map((b) => b.id),
      deletedCount: toDelete.length,
      remainingCount: Math.min(backups.length, keep)
   }
}

export function removeLocalSource(orcaDataDir, spec, options = {}) {
   const paths = resolveOrcaPaths(orcaDataDir)
   const allowWhileRunning = options.allowWhileRunning === true
   if (!allowWhileRunning) {
      const running = detectRunningOrca(paths)
      if (running.running) {
         throw new Error(
            `Orca is still running (PID ${running.pids.join(", ")}). Stop Orca before removing moved source chat.`
         )
      }
   }

   const sourceWorktreeId = spec?.sourceWorktreeId
   if (!sourceWorktreeId) {
      throw new Error("sourceWorktreeId is required to remove moved local source.")
   }

   const now = Date.now()
   const stamp = new Date(now).toISOString().replace(/[:.]/g, "-")
   const backupId = `${stamp}_ssh_${randomUUID().slice(0, 8)}`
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

      const raw = readAllStateFromDbs(profileDb, sessionDb)
      const parsedSource = splitWorktreeId(sourceWorktreeId)
      const repoById = new Map()
      for (const r of raw.repos) {
         repoById.set(r.id, r)
      }
      const sourceRepo = parsedSource ? repoById.get(parsedSource.repoId) : null
      const sourceMeta = raw.worktreeMeta[sourceWorktreeId] ?? null
      const isSourceMain = Boolean(
         sourceRepo&&sourceWorktreeId === `${sourceRepo.id}::${sourceRepo.path}`
      )
      const sourceHostId = sourceMeta?.hostId ?? "local"

      const workspaceSessions = []
      for (const row of raw.sessionRows) {
         try {
            const rec = JSON.parse(row.record_json)
            if (rec?.location?.workspaceId === sourceWorktreeId) {
               workspaceSessions.push(row.session_id)
            }
         } catch {
            // ignore unparseable session record
         }
      }

      const requestedIds =
         Array.isArray(spec.sessionIds)&&spec.sessionIds.length > 0
            ? spec.sessionIds
            : workspaceSessions
      const removeSet = new Set(requestedIds)
      let allRemoved = true
      for (const sid of workspaceSessions) {
         if (!removeSet.has(sid)) {
            allRemoved = false
            break
         }
      }

      const shouldRemoveWorkspace = !isSourceMain&&allRemoved&&(
         !Array.isArray(spec.sessionIds)||spec.sessionIds.length === 0||workspaceSessions.length > 0
      )

      const ws = raw.workspaceSession
      if (shouldRemoveWorkspace) {
         removeWorkspaceArtifacts(raw, sourceWorktreeId, sourceHostId)
         for (const [k, entry] of Object.entries(raw.worktreeLineageById || {})) {
            if (k === sourceWorktreeId||(entry&&entry.parentWorktreeId === sourceWorktreeId)) {
               delete raw.worktreeLineageById[k]
            }
         }
         for (const [k, entry] of Object.entries(raw.workspaceLineageByChildKey || {})) {
            if (entry&&entry.parentWorktreeId === sourceWorktreeId) {
               delete raw.workspaceLineageByChildKey[k]
            }
         }
         if (raw.ui&&raw.ui.lastActiveWorktreeId === sourceWorktreeId) {
            raw.ui.lastActiveWorktreeId = null
         }
      } else {
         const removedTabIds = new Set()
         if (Array.isArray(ws.unifiedTabs?.[sourceWorktreeId])) {
            const keptTabs = []
            for (const tab of ws.unifiedTabs[sourceWorktreeId]) {
               if (removeSet.has(tab?.entityId)) {
                  if (tab?.id) removedTabIds.add(tab.id)
               } else {
                  keptTabs.push(tab)
               }
            }
            ws.unifiedTabs[sourceWorktreeId] = keptTabs
         }
         for (const sid of removeSet) {
            removedTabIds.add(`structured-agent-session-${sid}`)
         }
         if (Array.isArray(ws.tabGroups?.[sourceWorktreeId])) {
            for (const g of ws.tabGroups[sourceWorktreeId]) {
               if (Array.isArray(g.tabOrder)) {
                  const nextOrder = []
                  for (const id of g.tabOrder) {
                     if (!removedTabIds.has(id)) nextOrder.push(id)
                  }
                  g.tabOrder = nextOrder
               }
               if (g.activeTabId&&removedTabIds.has(g.activeTabId)) {
                  g.activeTabId = g.tabOrder?.[0] ?? null
               }
            }
         }
         if (
            ws.activeTabIdByWorktree?.[sourceWorktreeId] &&
            removedTabIds.has(ws.activeTabIdByWorktree[sourceWorktreeId])
         ) {
            ws.activeTabIdByWorktree[sourceWorktreeId] =
               ws.unifiedTabs?.[sourceWorktreeId]?.[0]?.id ?? null
         }
      }

      if (sourceRepo) {
         ws.terminalTopologyRevisionByRepoId ??= {}
         ws.terminalTopologyRevisionByRepoId[sourceRepo.id] =
            Number(ws.terminalTopologyRevisionByRepoId[sourceRepo.id] ?? 0) + 1
      }

      const currentRev = getProfileRevision(profileDb)
      const nextRev = currentRev + 1
      writeDomain(profileDb, "worktreeMeta", raw.worktreeMeta, nextRev, now)
      writeDomain(profileDb, "worktreeIdentityAliases", raw.worktreeIdentityAliases, nextRev, now)
      writeDomain(profileDb, "workspaceSession", raw.workspaceSession, nextRev, now)
      if (readDomain(profileDb, "worktreeLineageById")) {
         writeDomain(profileDb, "worktreeLineageById", raw.worktreeLineageById, nextRev, now)
      }
      if (readDomain(profileDb, "workspaceLineageByChildKey")) {
         writeDomain(
            profileDb,
            "workspaceLineageByChildKey",
            raw.workspaceLineageByChildKey,
            nextRev,
            now
         )
      }
      writeDomain(profileDb, "ui", raw.ui, nextRev, now)
      setProfileRevision(profileDb, nextRev)
      verifyProfileStateDb(profileDb)

      const existingTables = new Set()
      for (const row of sessionDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
         existingTables.add(row.name)
      }
      const delTables = [
         "journal_items",
         "journal_chat_state",
         "agent_session_records",
         "journal_ended_turn_counts",
         "journal_ended_turn_rows",
         "journal_retire_pending",
         "journal_text_tail",
         "journal_prompt_backfill"
      ]
      for (const sid of removeSet) {
         for (const table of delTables) {
            if (existingTables.has(table)) {
               sessionDb.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(sid)
            }
         }
      }

      const summaryText =
         spec.summary ||
         `Move "${sourceMeta?.displayName || sourceRepo?.displayName || sourceWorktreeId}" to remote host`
      writeFileSync(
         join(backupDir, "manifest.json"),
         JSON.stringify(
            {
               backupId,
               createdAt: now,
               summary: summaryText,
               sourceWorktreeId,
               targetWorktreeId: spec.remoteTargetWorktreeId ?? null,
               sessionIds: [...removeSet]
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
         // ignore checkpoint errors if another reader holds a read lock
      }

      return {
         ok: true,
         backupId,
         backupDir,
         removedWorkspace: shouldRemoveWorkspace,
         removedSessionIds: [...removeSet]
      }
   } catch (err) {
      try {
         if (profileDb.isTransaction) profileDb.exec("ROLLBACK")
      } catch {
         // ignore
      }
      try {
         if (sessionDb.isTransaction) sessionDb.exec("ROLLBACK")
      } catch {
         // ignore
      }
      profileDb.close()
      sessionDb.close()
      try {
         restoreSqliteWithSidecars(backupDir, paths.profileStateDbPath, "profile-state.db")
         restoreSqliteWithSidecars(backupDir, paths.agentSessionDbPath, "agent-session-domain.db")
      } catch {
         // ignore fallback errors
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
   }
}
