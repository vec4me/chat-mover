import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir, hostname } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  detectRunningOrca,
  resolveOrcaPaths,
  scanOrcaState,
  splitWorktreeId
} from './migrator.mjs'
import {
  getProfileRevision,
  readDomain,
  setProfileRevision,
  verifyProfileStateDb,
  writeDomain
} from './profile-parts.mjs'

const FOLDER_WORKSPACE_SEP = '::workspace:'
const BUNDLE_FORMAT = 'orca-chat-bundle-v1'

// Trigger-managed or cache tables derived automatically from journal_items / journal_chat_state
const SKIP_IMPORT_TABLES = new Set([
  'journal_ended_turn_counts',
  'journal_ended_turn_rows',
  'journal_retire_pending',
  'journal_text_tail',
  'journal_prompt_backfill'
])

// Preferred insertion order respecting foreign keys and triggers
const TABLE_INSERT_ORDER = [
  'agent_session_records',
  'agent_session_tabs',
  'agent_session_background',
  'agent_session_command_receipts',
  'agent_session_attachment_claims',
  'journal_chat_state',
  'journal_items',
  'journal_events',
  'journal_submission_attempts',
  'journal_delivered_prompts',
  'journal_input_end_observations',
  'journal_item_aliases',
  'journal_item_subagent_names',
  'journal_item_tombstones',
  'journal_provider_activity',
  'journal_queue_cards',
  'journal_queue_clear_members',
  'journal_removed_turns',
  'journal_rewind_checkpoints',
  'journal_send_receipts',
  'journal_settlements',
  'journal_outline_cache',
  'journal_edit_leases',
  'journal_connector_replies'
]

export function agySessionDirHash(sessionId) {
  return createHash('sha256').update(sessionId, 'utf8').digest('hex').slice(0, 32)
}

function slugify(text) {
  const s = String(text || 'chat')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return s.slice(0, 48) || 'chat'
}

function encodeRowValues(row) {
  const out = {}
  for (const [k, v] of Object.entries(row)) {
    if (v instanceof Uint8Array) {
      out[k] = { __orcaBinB64: Buffer.from(v).toString('base64') }
    } else {
      out[k] = v
    }
  }
  return out
}

function decodeRowValues(row) {
  const out = {}
  for (const [k, v] of Object.entries(row)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof v.__orcaBinB64 === 'string') {
      out[k] = new Uint8Array(Buffer.from(v.__orcaBinB64, 'base64'))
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
    'bin',
    'builtin',
    'cache',
    'crashes',
    'daemon',
    'log',
    'installation_id',
    'mcp_oauth_tokens.json',
    'plugin_bin'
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

function linkAgyAntigravityCliFiles(targetAgyDir, homePath) {
  const cliDir = join(homePath, '.gemini', 'antigravity-cli')
  for (const name of ['installation_id', 'mcp_oauth_tokens.json', 'plugin_bin']) {
    const src = join(cliDir, name)
    const dst = join(targetAgyDir, name)
    if (existsSync(src) && !existsSync(dst)) {
      try {
        symlinkSync(src, dst)
      } catch {
        // non-fatal; agy recreates if needed
      }
    }
  }
}

function encodeClaudeProjectDir(fsPath) {
  return String(fsPath || '').replace(/[^a-zA-Z0-9]/g, '-')
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function collectRelativeFileHashes(rootDir, prefix = '', out = {}) {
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

function transformClaudeTranscriptJsonl(rawText, { oldNativeId, newNativeId, targetCwd }) {
  return rawText
    .split('\n')
    .map((line) => {
      if (!line.trim()) return line
      try {
        const obj = JSON.parse(line)
        if (obj && typeof obj === 'object') {
          if (oldNativeId && newNativeId && obj.sessionId === oldNativeId) {
            obj.sessionId = newNativeId
          }
          if (targetCwd && typeof obj.cwd === 'string') {
            obj.cwd = targetCwd
          }
          return JSON.stringify(obj)
        }
      } catch {
        // leave unparseable lines intact
      }
      return line
    })
    .join('\n')
}

function findCodexRolloutFile(sessionsRoot, threadId) {
  if (!existsSync(sessionsRoot) || !threadId) return null
  const stack = [sessionsRoot]
  while (stack.length > 0) {
    const cur = stack.pop()
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile() && entry.name.includes(threadId) && entry.name.endsWith('.jsonl')) {
        return full
      }
    }
  }
  return null
}

function listSessionTables(sessionDb) {
  const tables = sessionDb
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
    .all()
    .map((r) => r.name)
  const result = []
  for (const name of tables) {
    if (SKIP_IMPORT_TABLES.has(name)) continue
    const cols = sessionDb.prepare(`PRAGMA table_info("${name}")`).all()
    if (cols.some((c) => c.name === 'session_id')) {
      result.push({ name, cols: cols.map((c) => c.name) })
    }
  }
  result.sort((a, b) => {
    const ia = TABLE_INSERT_ORDER.indexOf(a.name)
    const ib = TABLE_INSERT_ORDER.indexOf(b.name)
    if (ia === -1 && ib === -1) return a.name.localeCompare(b.name)
    if (ia === -1) return 1
    if (ib === -1) return -1
    return ia - ib
  })
  return result
}

export function defaultBundleOutputPath(displayName) {
  const downloads = join(homedir(), 'Downloads')
  const baseDir = existsSync(downloads) ? downloads : homedir()
  const stamp = new Date().toISOString().slice(0, 10)
  return join(baseDir, `${slugify(displayName)}-${stamp}.orca-chat.tar.gz`)
}

export function listLocalBundleFiles() {
  const dirs = [join(homedir(), 'Downloads'), join(homedir(), 'Desktop')]
  const seen = new Set()
  const files = []
  for (const d of dirs) {
    if (!existsSync(d)) continue
    try {
      for (const entry of readdirSync(d)) {
        if (!entry.endsWith('.orca-chat.tar.gz')) continue
        const full = join(d, entry)
        if (seen.has(full)) continue
        seen.add(full)
        try {
          const st = lstatSync(full)
          if (st.isFile()) {
            files.push({ path: full, name: entry, sizeBytes: st.size, mtimeMs: st.mtimeMs })
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

/**
 * Exports a workspace's chat(s) (or selected sessionIds) into a portable `.orca-chat.tar.gz` bundle
 * that can be imported into any Orca instance on macOS, Linux, or Windows.
 */
export function exportChatBundle(orcaDataDir, options) {
  const { sourceWorktreeId, sessionIds, outputPath } = options
  const paths = resolveOrcaPaths(orcaDataDir)
  const scan = scanOrcaState(orcaDataDir)
  const ws = scan.workspaces.find((w) => w.worktreeId === sourceWorktreeId)
  if (!ws) {
    throw new Error(`Workspace not found: ${sourceWorktreeId}`)
  }

  const chosenIds =
    Array.isArray(sessionIds) && sessionIds.length > 0
      ? sessionIds
      : ws.sessions.map((s) => s.sessionId)
  const chosenSet = new Set(chosenIds)

  const profileDb = new DatabaseSync(paths.profileStateDbPath, { readOnly: true })
  const sessionDb = new DatabaseSync(paths.agentSessionDbPath, { readOnly: true })

  const stageDir = mkdtempSync(join(dirname(paths.profileStateDbPath), 'bundle-export-'))
  try {
    const worktreeMeta = readDomain(profileDb, 'worktreeMeta')?.value ?? {}
    const workspaceSession = readDomain(profileDb, 'workspaceSession')?.value ?? {}
    const repos = readDomain(profileDb, 'repos')?.value ?? []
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
      const placeholders = chosenIds.map(() => '?').join(',')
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
    const filesDir = join(stageDir, 'files')
    mkdirSync(filesDir, { recursive: true })

    for (const row of tableRows.agent_session_records ?? []) {
      const rec = JSON.parse(row.record_json)
      const sid = rec.sessionId
      const hash = agySessionDirHash(sid)
      const nativeId =
        rec?.providerHandleChain?.at(-1)?.handle?.nativeId ??
        rec?.providerHandleChain?.at(-1)?.handle?.sessionId ??
        rec?.providerHandleChain?.at(-1)?.handle?.threadId ??
        null

      let hasAgyFiles = false
      let hasScratchFiles = false
      let hasProviderTranscript = false

      if (rec.provider === 'antigravity') {
        hasAgyFiles = copyAgySessionData(
          join(paths.dataDir, 'agy-sessions', hash),
          join(filesDir, 'agy-sessions', hash)
        )
      }

      const scratchSrc = join(paths.dataDir, 'chat-scratch', hash)
      if (existsSync(scratchSrc)) {
        cpSync(scratchSrc, join(filesDir, 'chat-scratch', hash), { recursive: true, force: true })
        hasScratchFiles = true
      }

      if (rec.provider === 'claude' && nativeId && sourceRepo?.path) {
        const claudeBase = join(homedir(), '.claude', 'projects', encodeClaudeProjectDir(sourceRepo.path))
        const jsonlSrc = join(claudeBase, `${nativeId}.jsonl`)
        if (existsSync(jsonlSrc)) {
          const outClaude = join(filesDir, 'claude-transcripts', sid)
          mkdirSync(outClaude, { recursive: true })
          cpSync(jsonlSrc, join(outClaude, `${nativeId}.jsonl`))
          const subDir = join(claudeBase, nativeId)
          if (existsSync(subDir)) {
            cpSync(subDir, join(outClaude, nativeId), { recursive: true, force: true })
          }
          hasProviderTranscript = true
        }
      } else if (rec.provider === 'codex' && nativeId) {
        const codexSrc = findCodexRolloutFile(join(homedir(), '.codex', 'sessions'), nativeId)
        if (codexSrc) {
          const outCodex = join(filesDir, 'codex-transcripts', sid)
          mkdirSync(outCodex, { recursive: true })
          cpSync(codexSrc, join(outCodex, basename(codexSrc)))
          hasProviderTranscript = true
        }
      }

      sessionMetaList.push({
        sessionId: sid,
        agyHash: hash,
        provider: rec.provider ?? 'unknown',
        nativeId,
        conversationName: rec.conversationName || rec?.providerConversationTitle?.title || '',
        itemCount: (tableRows.journal_items ?? []).filter((r) => r.session_id === sid).length,
        hasAgyFiles,
        hasScratchFiles,
        hasProviderTranscript
      })
    }

    // Attachments
    for (const claim of tableRows.agent_session_attachment_claims ?? []) {
      const srcAtt = join(paths.dataDir, 'agent-session-attachments', claim.upload_id)
      if (existsSync(srcAtt)) {
        cpSync(srcAtt, join(filesDir, 'attachments', claim.upload_id), {
          recursive: true,
          force: true
        })
      }
    }

    const sessionDbBytes = Buffer.from(JSON.stringify({ tables: tableRows }), 'utf8')
    writeFileSync(join(stageDir, 'session-db.json'), sessionDbBytes)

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
        comment: worktreeMeta[sourceWorktreeId]?.comment ?? '',
        workspaceStatus: worktreeMeta[sourceWorktreeId]?.workspaceStatus ?? 'in-progress',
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
        algorithm: 'sha256',
        sessionDbSha256: sha256Buffer(sessionDbBytes),
        files: collectRelativeFileHashes(filesDir)
      }
    }

    writeFileSync(join(stageDir, 'manifest.json'), JSON.stringify(manifest, null, 2))

    const finalOut = outputPath || defaultBundleOutputPath(ws.displayName)
    mkdirSync(dirname(finalOut), { recursive: true })
    execFileSync('tar', ['-czf', finalOut, '-C', stageDir, '.'])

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
  const extractDir = mkdtempSync(join(dirname(bundlePath), '.orca-bundle-read-'))
  try {
    execFileSync('tar', ['-xzf', bundlePath, '-C', extractDir])
    const manifestPath = join(extractDir, 'manifest.json')
    const dbPath = join(extractDir, 'session-db.json')
    if (!existsSync(manifestPath) || !existsSync(dbPath)) {
      throw new Error('Invalid bundle archive: missing manifest.json or session-db.json')
    }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (manifest.format !== BUNDLE_FORMAT) {
      throw new Error(`Unsupported bundle format: ${manifest.format}`)
    }
    const dbBuf = readFileSync(dbPath)
    if (manifest.integrity?.algorithm === 'sha256') {
      if (sha256Buffer(dbBuf) !== manifest.integrity.sessionDbSha256) {
        throw new Error('Bundle integrity check failed: session-db.json SHA-256 mismatch.')
      }
      const filesDir = join(extractDir, 'files')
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
    const sessionDbData = JSON.parse(dbBuf.toString('utf8'))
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
  if (!rec?.accountHome || typeof rec.accountHome !== 'object') return
  if (rec.accountHome.variable === 'GEMINI_HOME') {
    rec.accountHome.path = join(targetHomeDir, '.gemini')
  } else if (rec.accountHome.variable === 'CLAUDE_CONFIG_DIR') {
    rec.accountHome.path = join(targetHomeDir, '.claude')
  } else if (rec.accountHome.variable === 'CODEX_HOME') {
    rec.accountHome.path = join(targetHomeDir, '.codex')
  }
}

function copySqliteWithSidecars(srcDbPath, destDir, baseName) {
  mkdirSync(destDir, { recursive: true })
  for (const suffix of ['', '-wal', '-shm']) {
    const src = srcDbPath + suffix
    if (existsSync(src)) copyFileSyncOrThrow(src, join(destDir, baseName + suffix))
  }
}

function copyFileSyncOrThrow(src, dst) {
  writeFileSync(dst, readFileSync(src))
}

function restoreSqliteWithSidecars(backupDir, destDbPath, baseName) {
  for (const suffix of ['-wal', '-shm']) {
    const targetSidecar = destDbPath + suffix
    if (existsSync(targetSidecar)) rmSync(targetSidecar, { force: true })
  }
  copyFileSyncOrThrow(join(backupDir, baseName), destDbPath)
  for (const suffix of ['-wal', '-shm']) {
    const backupSidecar = join(backupDir, baseName + suffix)
    if (existsSync(backupSidecar)) copyFileSyncOrThrow(backupSidecar, destDbPath + suffix)
  }
}

/**
 * Imports a `.orca-chat.tar.gz` bundle into a target project on this computer.
 */
export function importChatBundle(orcaDataDir, options) {
  const {
    bundlePath,
    targetRepoId,
    targetWorktreeId: requestedTargetWorktreeId,
    newDisplayName,
    importAsCopy = false,
    allowWhileRunning = false
  } = options

  const paths = resolveOrcaPaths(orcaDataDir)
  if (!allowWhileRunning) {
    const running = detectRunningOrca(paths)
    if (running.running) {
      throw new Error(
        `Orca is still running (PID ${running.pids.join(', ')}). Stop Orca before importing bundle.`
      )
    }
  }

  const { extractDir, manifest, sessionDbData } = readBundleArchive(bundlePath)
  const now = Date.now()
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-')
  const backupId = `${stamp}_import_${randomUUID().slice(0, 8)}`
  const backupDir = join(paths.backupsDir, backupId)

  copySqliteWithSidecars(paths.profileStateDbPath, backupDir, 'profile-state.db')
  copySqliteWithSidecars(paths.agentSessionDbPath, backupDir, 'agent-session-domain.db')

  const profileDb = new DatabaseSync(paths.profileStateDbPath)
  const sessionDb = new DatabaseSync(paths.agentSessionDbPath)

  try {
    profileDb.exec('PRAGMA busy_timeout = 5000;')
    sessionDb.exec('PRAGMA busy_timeout = 5000;')
    profileDb.exec('BEGIN IMMEDIATE')
    sessionDb.exec('BEGIN IMMEDIATE')

    const repos = readDomain(profileDb, 'repos')?.value ?? []
    const projectHostSetups = readDomain(profileDb, 'projectHostSetups')?.value ?? []
    const worktreeMeta = readDomain(profileDb, 'worktreeMeta')?.value ?? {}
    const worktreeIdentityAliases = readDomain(profileDb, 'worktreeIdentityAliases')?.value ?? {}
    const workspaceSession = readDomain(profileDb, 'workspaceSession')?.value ?? {}
    const ui = readDomain(profileDb, 'ui')?.value ?? {}

    const targetRepo = repos.find((r) => r.id === targetRepoId)
    if (!targetRepo) {
      throw new Error(`Target project not found: ${targetRepoId}`)
    }
    const targetSetup = projectHostSetups.find((s) => s?.repoId === targetRepo.id)
    const targetHostId = targetSetup?.hostId ?? 'local'

    // Check existing session IDs & build mapping if importAsCopy
    const sessionIdMap = new Map()
    const hashMap = new Map()
    for (const sm of manifest.sessions) {
      const exists = sessionDb
        .prepare(`SELECT 1 FROM agent_session_records WHERE session_id = ?`)
        .get(sm.sessionId)
      if (exists && !importAsCopy) {
        throw new Error(
          `Chat session "${sm.conversationName || sm.sessionId}" already exists on this computer. Enable "Import as copy" to import a duplicate.`
        )
      }
      const nextSid = exists || importAsCopy ? randomUUID() : sm.sessionId
      const nextNativeId =
        (exists || importAsCopy) && sm.provider === 'claude' && sm.nativeId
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

    if (!targetWorktreeId || targetWorktreeId === '__new__') {
      if (targetRepo.kind === 'git') {
        targetWorktreeId = `${targetRepo.id}::${targetRepo.path}`
      } else {
        createdNewWorkspace = true
        newInstanceId = randomUUID()
        targetWorktreeId = `${targetRepo.id}::${targetRepo.path}${FOLDER_WORKSPACE_SEP}${newInstanceId}`
      }
    }

    const displayName =
      newDisplayName?.trim() || manifest.workspace.displayName || 'Imported Chat'

    if (createdNewWorkspace) {
      worktreeMeta[targetWorktreeId] = {
        instanceId: newInstanceId,
        displayName,
        comment: manifest.workspace.comment ?? '',
        isUnread: false,
        sortOrder: now,
        lastActivityAt: now,
        workspaceStatus: manifest.workspace.workspaceStatus ?? 'in-progress',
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
      workspaceSession.tabGroupLayouts[targetWorktreeId] = { type: 'leaf', groupId: gid }
    }

    const targetGroup = workspaceSession.tabGroups[targetWorktreeId][0]
    const targetTabs = workspaceSession.unifiedTabs[targetWorktreeId]

    // Insert tabs from bundle (remapping sessionId & worktreeId)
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
          contentType: 'agent-session',
          label: '',
          customLabel: null,
          color: null,
          agentSessionAgent: sm.provider || 'antigravity'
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
    writeDomain(profileDb, 'worktreeMeta', worktreeMeta, nextRev, now)
    writeDomain(profileDb, 'worktreeIdentityAliases', worktreeIdentityAliases, nextRev, now)
    writeDomain(profileDb, 'workspaceSession', workspaceSession, nextRev, now)
    writeDomain(profileDb, 'ui', ui, nextRev, now)
    setProfileRevision(profileDb, nextRev)
    verifyProfileStateDb(profileDb)

    // Insert into agent-session-domain.db in table dependency order
    const targetHome = homedir()
    const targetTables = new Set(
      sessionDb
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .all()
        .map((r) => r.name)
    )

    const allBundledTables = sessionDbData.tables ?? {}
    const orderedNames = [
      ...TABLE_INSERT_ORDER.filter((n) => n in allBundledTables),
      ...Object.keys(allBundledTables).filter((n) => !TABLE_INSERT_ORDER.includes(n))
    ]

    for (const tableName of orderedNames) {
      if (SKIP_IMPORT_TABLES.has(tableName) || !targetTables.has(tableName)) continue
      const targetCols = sessionDb
        .prepare(`PRAGMA table_info("${tableName}")`)
        .all()
        .filter((c) => !c.hidden) // excludes generated virtual columns if hidden=2, wait: check PRAGMA table_xinfo!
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

        if (tableName === 'agent_session_records') {
          const rec = JSON.parse(decoded.record_json)
          rec.sessionId = newSid
          rec.location = {
            ...(rec.location ?? { executionHostId: targetHostId, wslDistro: null }),
            executionHostId: targetHostId,
            workspaceId: targetWorktreeId,
            workspaceKind: rec.location?.workspaceKind ?? 'git-worktree'
          }
          rewriteAccountHomeForTarget(rec, targetHome)
          const hashInfo = hashMap.get(oldSid)
          if (
            hashInfo?.oldNativeId &&
            hashInfo?.newNativeId &&
            hashInfo.newNativeId !== hashInfo.oldNativeId &&
            Array.isArray(rec.providerHandleChain)
          ) {
            for (const entry of rec.providerHandleChain) {
              if (entry?.handle && typeof entry.handle === 'object') {
                if (entry.handle.nativeId === hashInfo.oldNativeId) {
                  entry.handle.nativeId = hashInfo.newNativeId
                }
                if (entry.handle.sessionId === hashInfo.oldNativeId) {
                  entry.handle.sessionId = hashInfo.newNativeId
                }
              }
            }
          }
          if (rec.lease && typeof rec.lease === 'object') {
            rec.lease = {
              ...rec.lease,
              sessionId: newSid,
              ownerProcess: null,
              reservedSpawnToken: null,
              claimStatus: 'released',
              deathEvidence: {
                kind: 'exit-observed',
                detail: 'imported across computers by Chat Mover',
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
          if (tableName === 'journal_chat_state') {
            decoded.workspace_id = targetWorktreeId
          }
          if (tableName === 'agent_session_tabs') {
            decoded.tab_id = `structured-agent-session-${newSid}`
          }
        }

        const insertCols = Object.keys(decoded).filter((c) => colSet.has(c))
        const placeholders = insertCols.map(() => '?').join(',')
        const vals = insertCols.map((c) => decoded[c])
        sessionDb
          .prepare(
            `INSERT OR REPLACE INTO "${tableName}" (${insertCols
              .map((c) => `"${c}"`)
              .join(',')}) VALUES (${placeholders})`
          )
          .run(...vals)
      }
    }

    // Copy provider files (agy-sessions, chat-scratch, attachments, claude/codex transcripts)
    const filesRoot = join(extractDir, 'files')
    for (const sm of manifest.sessions) {
      const newSid = sessionIdMap.get(sm.sessionId)
      const { oldHash, newHash } = hashMap.get(sm.sessionId)

      const srcAgy = join(filesRoot, 'agy-sessions', oldHash)
      if (existsSync(srcAgy)) {
        const dstAgy = join(paths.dataDir, 'agy-sessions', newHash)
        mkdirSync(dstAgy, { recursive: true })
        cpSync(srcAgy, dstAgy, { recursive: true, force: true })
        linkAgyAntigravityCliFiles(dstAgy, targetHome)
      }

      const srcScratch = join(filesRoot, 'chat-scratch', oldHash)
      if (existsSync(srcScratch)) {
        const dstScratch = join(paths.dataDir, 'chat-scratch', newHash)
        mkdirSync(dstScratch, { recursive: true })
        cpSync(srcScratch, dstScratch, { recursive: true, force: true })
      }

      const srcClaude = join(filesRoot, 'claude-transcripts', sm.sessionId)
      if (existsSync(srcClaude) && sm.nativeId) {
        const claudeDestDir = join(
          targetHome,
          '.claude',
          'projects',
          encodeClaudeProjectDir(targetRepo.path)
        )
        mkdirSync(claudeDestDir, { recursive: true })
        const info = hashMap.get(sm.sessionId)
        const dstNativeId = info?.newNativeId || sm.nativeId
        const srcJsonl = join(srcClaude, `${sm.nativeId}.jsonl`)
        const dstJsonl = join(claudeDestDir, `${dstNativeId}.jsonl`)
        if (existsSync(srcJsonl)) {
          const rewritten = transformClaudeTranscriptJsonl(readFileSync(srcJsonl, 'utf8'), {
            oldNativeId: sm.nativeId,
            newNativeId: dstNativeId,
            targetCwd: targetRepo.path
          })
          writeFileSync(dstJsonl, rewritten)
        }
        const srcSubDir = join(srcClaude, sm.nativeId)
        if (existsSync(srcSubDir)) {
          cpSync(srcSubDir, join(claudeDestDir, dstNativeId), { recursive: true, force: true })
        }
      }

      const srcCodex = join(filesRoot, 'codex-transcripts', sm.sessionId)
      if (existsSync(srcCodex)) {
        const d = new Date(now)
        const codexDestDir = join(
          targetHome,
          '.codex',
          'sessions',
          String(d.getUTCFullYear()),
          String(d.getUTCMonth() + 1).padStart(2, '0'),
          String(d.getUTCDate()).padStart(2, '0')
        )
        mkdirSync(codexDestDir, { recursive: true })
        cpSync(srcCodex, codexDestDir, { recursive: true, force: true })
      }
    }

    const srcAttachments = join(filesRoot, 'attachments')
    if (existsSync(srcAttachments)) {
      const dstAttRoot = join(paths.dataDir, 'agent-session-attachments')
      mkdirSync(dstAttRoot, { recursive: true })
      cpSync(srcAttachments, dstAttRoot, { recursive: true, force: true })
    }

    writeFileSync(
      join(backupDir, 'manifest.json'),
      JSON.stringify(
        {
          backupId,
          createdAt: now,
          summary: `Import "${displayName}" from ${manifest.sourceMachine?.hostname ?? 'bundle'} -> "${targetRepo.displayName}"`,
          sourceWorktreeId: manifest.workspace.sourceWorktreeId,
          targetWorktreeId,
          sessionIds: importedSessionIds
        },
        null,
        2
      )
    )

    profileDb.exec('COMMIT')
    sessionDb.exec('COMMIT')

    try {
      profileDb.exec('PRAGMA wal_checkpoint(TRUNCATE);')
      sessionDb.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    } catch {
      // ignore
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
      if (profileDb.isTransaction) profileDb.exec('ROLLBACK')
    } catch {
      // ignore
    }
    try {
      if (sessionDb.isTransaction) sessionDb.exec('ROLLBACK')
    } catch {
      // ignore
    }
    profileDb.close()
    sessionDb.close()
    try {
      restoreSqliteWithSidecars(backupDir, paths.profileStateDbPath, 'profile-state.db')
      restoreSqliteWithSidecars(backupDir, paths.agentSessionDbPath, 'agent-session-domain.db')
    } catch {
      // ignore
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
