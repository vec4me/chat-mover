import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  agySessionDirHash,
  exportChatBundle,
  importChatBundle,
  inspectChatBundle
} from './bundle.mjs'
import { runJob } from './detached-runner.mjs'
import {
  applyBatchMovePlan,
  applyMovePlan,
  isProcessAlive,
  previewBatchMove,
  previewMove,
  restoreBackup,
  scanOrcaState
} from './migrator.mjs'
import {
  readDomain,
  setProfileRevision,
  verifyProfileStateDb,
  writeDomain
} from './profile-parts.mjs'
import { registerHandlers } from './worker'

function createSyntheticOrcaEnv(options?: { liveOrca?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), 'chat-mover-test-'))
  const profileDir = join(dir, 'profiles', 'local-default')
  mkdirSync(profileDir, { recursive: true })

  writeFileSync(
    join(dir, 'orca-profile-index.json'),
    JSON.stringify({ schemaVersion: 1, activeProfileId: 'local-default' })
  )

  if (options?.liveOrca) {
    writeFileSync(join(dir, 'orcad.lock'), JSON.stringify({ pid: process.pid }))
  }

  const profileDb = new DatabaseSync(join(profileDir, 'profile-state.db'))
  profileDb.exec(`
    CREATE TABLE profile_state_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
    CREATE TABLE profile_state_documents (
      domain TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL,
      domain_version INTEGER NOT NULL, revision INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, content_hash TEXT NOT NULL
    );
    CREATE TABLE profile_state_automation_runs_meta (
      domain TEXT PRIMARY KEY NOT NULL, presence TEXT NOT NULL,
      domain_version INTEGER NOT NULL, revision INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, content_hash TEXT NOT NULL
    );
    CREATE TABLE profile_state_automation_runs (
      run_id TEXT PRIMARY KEY NOT NULL, ordinal INTEGER NOT NULL,
      payload TEXT NOT NULL, content_hash TEXT NOT NULL,
      revision INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE profile_state_document_parts_meta (
      domain TEXT PRIMARY KEY NOT NULL, domain_version INTEGER NOT NULL,
      revision INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      content_hash TEXT NOT NULL, legacy_revision INTEGER
    );
    CREATE TABLE profile_state_document_parts (
      domain TEXT NOT NULL, part_key TEXT NOT NULL, ordinal INTEGER NOT NULL,
      payload TEXT NOT NULL, content_hash TEXT NOT NULL,
      PRIMARY KEY (domain, part_key)
    );
  `)

  const repoA = { id: 'repo-a', path: '/tmp/proj-a', displayName: 'Project A', kind: 'folder' }
  const repoB = { id: 'repo-b', path: '/tmp/proj-b', displayName: 'Project B', kind: 'folder' }
  const repoGit = { id: 'repo-git', path: '/tmp/proj-git', displayName: 'Git Repo', kind: 'git' }

  const wtMainA = 'repo-a::/tmp/proj-a'
  const wtSubA = 'repo-a::/tmp/proj-a::workspace:11111111-1111-4111-8111-111111111111'
  const wtMainGit = 'repo-git::/tmp/proj-git'

  const now = 1700000000000
  const rev = 10

  writeDomain(profileDb, 'repos', [repoA, repoB, repoGit], rev, now)
  writeDomain(
    profileDb,
    'projects',
    [
      { id: 'repo:repo-a', displayName: 'Project A', kind: 'folder', sourceRepoIds: ['repo-a'] },
      { id: 'repo:repo-b', displayName: 'Project B', kind: 'folder', sourceRepoIds: ['repo-b'] },
      { id: 'repo:repo-git', displayName: 'Git Repo', kind: 'git', sourceRepoIds: ['repo-git'] }
    ],
    rev,
    now
  )
  writeDomain(
    profileDb,
    'projectHostSetups',
    [
      { id: 'repo-a', projectId: 'repo:repo-a', hostId: 'local', repoId: 'repo-a', path: '/tmp/proj-a', displayName: 'Project A', kind: 'folder' },
      { id: 'repo-b', projectId: 'repo:repo-b', hostId: 'local', repoId: 'repo-b', path: '/tmp/proj-b', displayName: 'Project B', kind: 'folder' },
      { id: 'repo-git', projectId: 'repo:repo-git', hostId: 'local', repoId: 'repo-git', path: '/tmp/proj-git', displayName: 'Git Repo', kind: 'git' }
    ],
    rev,
    now
  )
  writeDomain(
    profileDb,
    'worktreeMeta',
    {
      [wtMainA]: {
        instanceId: 'main-a-inst',
        displayName: 'Main Chat A',
        projectId: 'repo:repo-a',
        hostId: 'local',
        projectHostSetupId: 'repo-a',
        displayNameIsPinned: true,
        lastActivityAt: now - 1000
      },
      [wtSubA]: {
        instanceId: '11111111-1111-4111-8111-111111111111',
        displayName: 'Dietary Log',
        projectId: 'repo:repo-a',
        hostId: 'local',
        projectHostSetupId: 'repo-a',
        displayNameIsPinned: true,
        lastActivityAt: now
      },
      [wtMainGit]: {
        instanceId: 'main-git-inst',
        displayName: 'main',
        projectId: 'repo:repo-git',
        hostId: 'local',
        projectHostSetupId: 'repo-git',
        lastActivityAt: now - 2000
      }
    },
    rev,
    now
  )
  writeDomain(
    profileDb,
    'worktreeIdentityAliases',
    {
      [`local|${wtMainA}`]: ['wt2:local:main-a-inst'],
      [`local|${wtSubA}`]: ['wt2:local:11111111-1111-4111-8111-111111111111'],
      [`local|${wtMainGit}`]: ['wt2:local:main-git-inst']
    },
    rev,
    now
  )
  writeDomain(
    profileDb,
    'workspaceSession',
    {
      activeRepoId: 'repo-a',
      activeWorktreeId: wtSubA,
      unifiedTabs: {
        [wtMainA]: [
          {
            id: 'structured-agent-session-sess-main',
            entityId: 'sess-main',
            groupId: 'grp-main-a',
            worktreeId: wtMainA,
            executionHostId: 'local',
            contentType: 'agent-session',
            agentSessionAgent: 'antigravity'
          }
        ],
        [wtSubA]: [
          {
            id: 'structured-agent-session-sess-sub',
            entityId: 'sess-sub',
            groupId: 'grp-sub-a',
            worktreeId: wtSubA,
            executionHostId: 'local',
            contentType: 'agent-session',
            agentSessionAgent: 'antigravity'
          }
        ]
      },
      tabGroups: {
        [wtMainA]: [{ id: 'grp-main-a', worktreeId: wtMainA, activeTabId: null, tabOrder: ['structured-agent-session-sess-main'] }],
        [wtSubA]: [{ id: 'grp-sub-a', worktreeId: wtSubA, activeTabId: 'structured-agent-session-sess-sub', tabOrder: ['structured-agent-session-sess-sub'] }]
      },
      tabGroupLayouts: {
        [wtMainA]: { type: 'leaf', groupId: 'grp-main-a' },
        [wtSubA]: { type: 'leaf', groupId: 'grp-sub-a' }
      },
      tabsByWorktree: { [wtMainA]: [], [wtSubA]: [] },
      defaultTerminalTabsAppliedByWorktreeId: { [wtMainA]: true, [wtSubA]: true },
      activeTabIdByWorktree: { [wtSubA]: 'structured-agent-session-sess-sub' },
      terminalTopologyRevisionByRepoId: { 'repo-a': 1, 'repo-b': 1 }
    },
    rev,
    now
  )
  writeDomain(
    profileDb,
    'ui',
    {
      lastActiveWorktreeId: wtSubA,
      lastActiveRepoId: 'repo-a',
      notificationsMutedByWorktree: { [wtSubA]: true }
    },
    rev,
    now
  )
  setProfileRevision(profileDb, rev)
  verifyProfileStateDb(profileDb)
  profileDb.close()

  const sessionDb = new DatabaseSync(join(dir, 'agent-session-domain.db'))
  sessionDb.exec(`
    CREATE TABLE agent_session_records (
      session_id TEXT PRIMARY KEY,
      record_json TEXT NOT NULL,
      adopted_native_id TEXT GENERATED ALWAYS AS (
        CASE WHEN json_valid(record_json) THEN COALESCE(
          json_extract(record_json,'$.providerHandleChain[#-1].handle.nativeId'),
          json_extract(record_json,'$.providerHandleChain[#-1].handle.sessionId'),
          json_extract(record_json,'$.providerHandleChain[#-1].handle.threadId')) END
      ) VIRTUAL
    );
    CREATE TABLE agent_session_tabs (
      tab_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      position INTEGER NOT NULL
    );
    CREATE TABLE journal_chat_state (
      session_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      epoch TEXT,
      last_activity_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE journal_items (
      session_id TEXT NOT NULL,
      epoch TEXT NOT NULL,
      item_id TEXT NOT NULL,
      hidden INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT,
      output_blob BLOB,
      PRIMARY KEY (session_id, epoch, item_id)
    );
  `)

  const insertRec = sessionDb.prepare(`INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)`)
  const insertState = sessionDb.prepare(`INSERT INTO journal_chat_state (session_id, workspace_id, last_activity_at) VALUES (?, ?, ?)`)

  insertRec.run(
    'sess-main',
    JSON.stringify({
      sessionId: 'sess-main',
      provider: 'antigravity',
      conversationName: 'Main Chat A',
      location: { executionHostId: 'local', wslDistro: null, workspaceId: wtMainA, workspaceKind: 'git-worktree' },
      createdAt: now - 1000,
      updatedAt: now - 1000,
      lease: { claimStatus: 'released' }
    })
  )
  insertState.run('sess-main', wtMainA, now - 1000)

  insertRec.run(
    'sess-sub',
    JSON.stringify({
      sessionId: 'sess-sub',
      provider: 'antigravity',
      conversationName: 'Dietary Log',
      location: { executionHostId: 'local', wslDistro: null, workspaceId: wtSubA, workspaceKind: 'git-worktree' },
      createdAt: now,
      updatedAt: now,
      lease: { claimStatus: 'released' }
    })
  )
  insertState.run('sess-sub', wtSubA, now)
  sessionDb.close()

  return { dir, wtMainA, wtSubA, wtMainGit }
}

test('moves a folder chat workspace between folder projects and restores backup', () => {
  const { dir, wtSubA } = createSyntheticOrcaEnv()
  try {
    const before = scanOrcaState(dir)
    assert.equal(before.projects.length, 3)
    assert.equal(before.orcaRunning, false)

    const plan = previewMove(dir, {
      mode: 'workspace',
      sourceWorktreeId: wtSubA,
      targetRepoId: 'repo-b'
    })
    assert.equal(plan.effectiveMode, 'workspace')
    assert.equal(plan.targetWorktreeId, 'repo-b::/tmp/proj-b::workspace:11111111-1111-4111-8111-111111111111')
    assert.deepEqual(plan.sessionIds, ['sess-sub'])

    const res = applyMovePlan(dir, {
      mode: 'workspace',
      sourceWorktreeId: wtSubA,
      targetRepoId: 'repo-b'
    })
    assert.equal(res.ok, true)

    const after = scanOrcaState(dir)
    const movedWs = after.workspaces.find((w) => w.worktreeId === res.plan.targetWorktreeId)
    assert.ok(movedWs, 'moved workspace should exist under repo-b')
    assert.equal(movedWs.repoId, 'repo-b')
    assert.equal(movedWs.displayName, 'Dietary Log')
    assert.equal(movedWs.sessions.length, 1)
    assert.equal(movedWs.sessions[0].sessionId, 'sess-sub')
    assert.equal(after.workspaces.some((w) => w.worktreeId === wtSubA), false)

    // Verify profile-state invariants and UI tracking
    const pDb = new DatabaseSync(join(dir, 'profiles', 'local-default', 'profile-state.db'), { readOnly: true })
    verifyProfileStateDb(pDb)
    const ui = readDomain(pDb, 'ui')?.value as Record<string, unknown>
    assert.equal(ui.lastActiveWorktreeId, res.plan.targetWorktreeId)
    assert.equal(ui.lastActiveRepoId, 'repo-b')
    pDb.close()

    // Restore backup and verify rollback
    restoreBackup(dir, res.backupId)
    const restored = scanOrcaState(dir)
    assert.equal(restored.workspaces.some((w) => w.worktreeId === wtSubA), true)
    assert.equal(restored.workspaces.some((w) => w.worktreeId === res.plan.targetWorktreeId), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('extracts a chat from a project main workspace without deleting the source main workspace', () => {
  const { dir, wtMainA } = createSyntheticOrcaEnv()
  try {
    const res = applyMovePlan(dir, {
      mode: 'workspace',
      sourceWorktreeId: wtMainA,
      targetRepoId: 'repo-b'
    })
    assert.equal(res.plan.isSourceMain, true)
    const after = scanOrcaState(dir)
    const sourceMain = after.workspaces.find((w) => w.worktreeId === wtMainA)
    assert.ok(sourceMain, 'source main workspace must remain')
    assert.equal(sourceMain.displayName, 'Project A')
    assert.equal(sourceMain.sessions.length, 0)

    const moved = after.workspaces.find((w) => w.worktreeId === res.plan.targetWorktreeId)
    assert.ok(moved)
    assert.equal(moved.repoId, 'repo-b')
    assert.equal(moved.displayName, 'Main Chat A')
    assert.equal(moved.sessions[0].sessionId, 'sess-main')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('moves a chat session into a Git project worktree', () => {
  const { dir, wtSubA, wtMainGit } = createSyntheticOrcaEnv()
  try {
    const res = applyMovePlan(dir, {
      mode: 'workspace',
      sourceWorktreeId: wtSubA,
      targetRepoId: 'repo-git'
    })
    assert.equal(res.plan.effectiveMode, 'sessions')
    assert.equal(res.plan.targetWorktreeId, wtMainGit)

    const after = scanOrcaState(dir)
    const gitWs = after.workspaces.find((w) => w.worktreeId === wtMainGit)
    assert.ok(gitWs)
    assert.equal(gitWs.sessions.some((s) => s.sessionId === 'sess-sub'), true)
    assert.equal(gitWs.tabCount, 1)
    assert.equal(after.workspaces.some((w) => w.worktreeId === wtSubA), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('worker handlers execute inline offline and spawn detached runner when Orca is live', async () => {
  const offline = createSyntheticOrcaEnv({ liveOrca: false })
  const live = createSyntheticOrcaEnv({ liveOrca: true })
  try {
    const host1 = mockHost()
    const worker1 = await mountWorker(
      { default: (orca) => registerHandlers(orca, { dataDir: offline.dir }) },
      { host: host1 }
    )
    const scanned = await worker1.request('state.scan')
    assert.equal(scanned.state.orcaRunning, false)
    assert.equal(scanned.state.projects.length, 3)

    const execRes = await worker1.request('move.execute', {
      request: { mode: 'workspace', sourceWorktreeId: offline.wtSubA, targetRepoId: 'repo-b' }
    })
    assert.equal(execRes.mode, 'inline')
    assert.equal(execRes.status, 'completed')
    assert.equal(worker1.posts.some((p) => p.event === 'state.updated'), true)
    await worker1.deactivate()

    // Live Orca -> portable detached runner path (no OS service manager)
    const spawned: string[] = []
    const host2 = mockHost()
    const worker2 = await mountWorker(
      {
        default: (orca) =>
          registerHandlers(orca, {
            dataDir: live.dir,
            spawnDetached: (jobPath) => spawned.push(jobPath)
          })
      },
      { host: host2 }
    )
    const execLive = await worker2.request('move.execute', {
      request: { mode: 'workspace', sourceWorktreeId: live.wtSubA, targetRepoId: 'repo-b' }
    })
    assert.equal(execLive.mode, 'detached')
    assert.equal(execLive.status, 'stopping-orca')
    assert.equal(spawned.length, 1)
    await worker2.deactivate()
  } finally {
    rmSync(offline.dir, { recursive: true, force: true })
    rmSync(live.dir, { recursive: true, force: true })
  }
})

test('portable runner executes job file and writes completion status', async () => {
  const { dir, wtSubA } = createSyntheticOrcaEnv({ liveOrca: false })
  try {
    const jobPath = join(dir, 'job.json')
    const statusPath = join(dir, 'status.json')
    writeFileSync(
      jobPath,
      JSON.stringify({
        jobId: 'runner-test-1',
        action: 'move',
        orcaDataDir: dir,
        statusPath,
        restartOrca: false,
        skipProcessControl: true,
        request: { mode: 'workspace', sourceWorktreeId: wtSubA, targetRepoId: 'repo-b' }
      })
    )
    await runJob(jobPath)
    const { readFileSync } = await import('node:fs')
    const status = JSON.parse(readFileSync(statusPath, 'utf8'))
    assert.equal(status.status, 'completed')
    assert.equal(status.result.ok, true)

    const after = scanOrcaState(dir)
    assert.equal(
      after.workspaces.some(
        (w) => w.worktreeId === 'repo-b::/tmp/proj-b::workspace:11111111-1111-4111-8111-111111111111'
      ),
      true
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('exports and imports portable chat bundle across separate Orca environments', () => {
  const source = createSyntheticOrcaEnv({ liveOrca: false })
  const dest = createSyntheticOrcaEnv({ liveOrca: false })
  const bundleDir = mkdtempSync(join(tmpdir(), 'chat-mover-bundle-'))
  try {
    // Seed a journal_item with a binary BLOB + agy-sessions + chat-scratch on source
    const srcSessionDb = new DatabaseSync(join(source.dir, 'agent-session-domain.db'))
    srcSessionDb
      .prepare(
        `INSERT INTO journal_items (session_id, epoch, item_id, hidden, payload_json, output_blob)
         VALUES (?, ?, ?, 0, ?, ?)`
      )
      .run(
        'sess-sub',
        'epoch-1',
        'item-1',
        JSON.stringify({ kind: 'assistant', text: 'Hello from MacBook' }),
        new Uint8Array([1, 2, 3, 4])
      )
    srcSessionDb
      .prepare(`INSERT INTO agent_session_tabs (tab_id, session_id, position) VALUES (?, ?, 0)`)
      .run('structured-agent-session-sess-sub', 'sess-sub')
    srcSessionDb.close()

    const oldHash = agySessionDirHash('sess-sub')
    const srcAgy = join(source.dir, 'agy-sessions', oldHash, 'brain')
    mkdirSync(srcAgy, { recursive: true })
    writeFileSync(join(srcAgy, 'notes.md'), '# Portable memory')
    const srcScratch = join(source.dir, 'chat-scratch', oldHash)
    mkdirSync(srcScratch, { recursive: true })
    writeFileSync(join(srcScratch, 'scratch.txt'), 'temp data')

    const bundlePath = join(bundleDir, 'dietary.orca-chat.tar.gz')
    const exp = exportChatBundle(source.dir, {
      sourceWorktreeId: source.wtSubA,
      outputPath: bundlePath
    })
    assert.equal(exp.ok, true)
    assert.equal(existsSync(bundlePath), true)

    const inspected = inspectChatBundle(bundlePath)
    assert.equal(inspected.manifest.workspace.displayName, 'Dietary Log')
    assert.equal(inspected.manifest.sessions[0].itemCount, 1)

    // Destination already has 'sess-sub' in synthetic fixture, so test duplicate guard first
    assert.throws(
      () =>
        importChatBundle(dest.dir, {
          bundlePath,
          targetRepoId: 'repo-b',
          importAsCopy: false
        }),
      /already exists/
    )

    // Import as copy into repo-b on destination machine
    const imp = importChatBundle(dest.dir, {
      bundlePath,
      targetRepoId: 'repo-b',
      importAsCopy: true
    })
    assert.equal(imp.ok, true)
    assert.equal(imp.importedSessionIds.length, 1)
    const newSid = imp.importedSessionIds[0]
    assert.notEqual(newSid, 'sess-sub')

    const destScan = scanOrcaState(dest.dir)
    const importedWs = destScan.workspaces.find((w) => w.worktreeId === imp.targetWorktreeId)
    assert.ok(importedWs)
    assert.equal(importedWs.repoId, 'repo-b')
    assert.equal(importedWs.sessions[0].itemCount, 1)

    // Verify BLOB round-tripped cleanly
    const dstSessionDb = new DatabaseSync(join(dest.dir, 'agent-session-domain.db'), {
      readOnly: true
    })
    const itemRow = dstSessionDb
      .prepare(`SELECT output_blob FROM journal_items WHERE session_id = ?`)
      .get(newSid) as { output_blob: Uint8Array }
    assert.deepEqual(Array.from(itemRow.output_blob), [1, 2, 3, 4])
    dstSessionDb.close()

    // Verify agy-sessions & chat-scratch files were copied under new hash
    const newHash = agySessionDirHash(newSid)
    assert.equal(
      readFileSync(join(dest.dir, 'agy-sessions', newHash, 'brain', 'notes.md'), 'utf8'),
      '# Portable memory'
    )
    assert.equal(
      readFileSync(join(dest.dir, 'chat-scratch', newHash, 'scratch.txt'), 'utf8'),
      'temp data'
    )
  } finally {
    rmSync(source.dir, { recursive: true, force: true })
    rmSync(dest.dir, { recursive: true, force: true })
    rmSync(bundleDir, { recursive: true, force: true })
  }
})

test('batch moves multiple chats in one atomic transaction and one backup', () => {
  const { dir, wtMainA, wtSubA } = createSyntheticOrcaEnv({ liveOrca: false })
  try {
    const requests = [
      { mode: 'workspace' as const, sourceWorktreeId: wtSubA, targetRepoId: 'repo-b' },
      { mode: 'workspace' as const, sourceWorktreeId: wtMainA, targetRepoId: 'repo-b' }
    ]
    const preview = previewBatchMove(dir, requests)
    assert.equal(preview.totalChats, 2)
    assert.equal(preview.totalSessions, 2)

    const res = applyBatchMovePlan(dir, requests)
    assert.equal(res.ok, true)
    assert.equal(res.batch.plans.length, 2)

    const after = scanOrcaState(dir)
    const repoBChats = after.workspaces.filter((w) => w.repoId === 'repo-b')
    assert.equal(repoBChats.length, 2)
    assert.equal(
      repoBChats.reduce((acc, w) => acc + w.sessions.length, 0),
      2
    )
    assert.equal(after.workspaces.some((w) => w.worktreeId === wtSubA), false)

    // Verify source main workspace still intact with 0 sessions
    const srcMain = after.workspaces.find((w) => w.worktreeId === wtMainA)
    assert.ok(srcMain)
    assert.equal(srcMain.sessions.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('moves chat between afart and bfart with sparse part ordinals and restores backup cleanly', () => {
  const { dir, wtSubA } = createSyntheticOrcaEnv({ liveOrca: false })
  try {
    // Rename repo-a/repo-b to afart/bfart and inject Orca-style sparse ordinals (0, 65536, 131072)
    const pDb = new DatabaseSync(join(dir, 'profiles', 'local-default', 'profile-state.db'))
    const repos = readDomain(pDb, 'repos')?.value as Array<Record<string, unknown>>
    for (const r of repos) {
      if (r.id === 'repo-a') r.displayName = 'afart'
      if (r.id === 'repo-b') r.displayName = 'bfart'
    }
    writeDomain(pDb, 'repos', repos, 11, 1700000001000)
    setProfileRevision(pDb, 11)
    pDb.exec(`UPDATE profile_state_document_parts SET ordinal = ordinal * 65536`)
    verifyProfileStateDb(pDb)
    pDb.close()

    const moved = applyMovePlan(dir, {
      mode: 'workspace',
      sourceWorktreeId: wtSubA,
      targetRepoId: 'repo-b'
    })
    assert.equal(moved.plan.targetRepoName, 'bfart')

    const mid = scanOrcaState(dir)
    const inBfart = mid.workspaces.find((w) => w.worktreeId === moved.plan.targetWorktreeId)
    assert.ok(inBfart)
    assert.equal(inBfart.repoName, 'bfart')

    // Move back from bfart to afart
    const movedBack = applyMovePlan(dir, {
      mode: 'workspace',
      sourceWorktreeId: moved.plan.targetWorktreeId,
      targetRepoId: 'repo-a'
    })
    assert.equal(movedBack.plan.targetRepoName, 'afart')

    // Restore original pre-move backup (which has sparse 65536 ordinals!)
    restoreBackup(dir, moved.backupId)
    const restored = scanOrcaState(dir)
    assert.equal(restored.workspaces.some((w) => w.worktreeId === wtSubA), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('edge case: real detached runner kills live dummy Orca PID via SIGTERM and applies move cleanly', async () => {
  const { dir, wtSubA } = createSyntheticOrcaEnv({ liveOrca: false })
  const dummy = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    stdio: 'ignore'
  })
  try {
    assert.ok(dummy.pid)
    writeFileSync(join(dir, 'orcad.lock'), JSON.stringify({ pid: dummy.pid, role: 'desktop' }))
    assert.equal(isProcessAlive(dummy.pid), true)

    const host = mockHost()
    const worker = await mountWorker(
      { default: (orca) => registerHandlers(orca, { dataDir: dir }) },
      { host }
    )
    const trigger = await worker.request('move.execute', {
      request: { mode: 'workspace', sourceWorktreeId: wtSubA, targetRepoId: 'repo-b' }
    })
    assert.equal(trigger.mode, 'detached')
    assert.equal(trigger.status, 'stopping-orca')

    const statusPath = join(dir, 'profiles', 'local-default', 'chat-mover-backups', 'last-job.json')
    const deadline = Date.now() + 10_000
    let doneStatus: Record<string, unknown> | null = null
    while (Date.now() < deadline) {
      if (existsSync(statusPath)) {
        const parsed = JSON.parse(readFileSync(statusPath, 'utf8'))
        if (parsed.status === 'completed' || parsed.status === 'error') {
          doneStatus = parsed
          break
        }
      }
      await new Promise((r) => setTimeout(r, 100))
    }

    assert.ok(doneStatus, 'detached runner did not finish within 10s')
    assert.equal(doneStatus.status, 'completed')
    assert.equal(isProcessAlive(dummy.pid), false)

    const after = scanOrcaState(dir)
    assert.equal(
      after.workspaces.some(
        (w) => w.worktreeId === 'repo-b::/tmp/proj-b::workspace:11111111-1111-4111-8111-111111111111'
      ),
      true
    )
    await worker.deactivate()
  } finally {
    try {
      if (dummy.pid) process.kill(dummy.pid, 'SIGKILL')
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('edge case: empty workspace bundle export/import and duplicate import handling', () => {
  const src = createSyntheticOrcaEnv({ liveOrca: false })
  const dst = createSyntheticOrcaEnv({ liveOrca: false })
  try {
    // Create an empty 0-session folder workspace in src
    const emptyWtId = 'repo-a::/tmp/proj-a::workspace:99999999-9999-4999-8999-999999999999'
    const pDb = new DatabaseSync(join(src.dir, 'profiles', 'local-default', 'profile-state.db'))
    const wm = (readDomain(pDb, 'worktreeMeta')?.value ?? {}) as Record<string, unknown>
    wm[emptyWtId] = { instanceId: '99999999-9999-4999-8999-999999999999', displayName: 'Empty BFart', hostId: 'local' }
    writeDomain(pDb, 'worktreeMeta', wm, 11, 1700000000000)
    setProfileRevision(pDb, 11)
    pDb.close()

    const emptyBundlePath = join(src.dir, 'empty.orca-chat.tar.gz')
    const expEmpty = exportChatBundle(src.dir, { sourceWorktreeId: emptyWtId, outputPath: emptyBundlePath })
    assert.equal(expEmpty.manifest.sessions.length, 0)

    const impEmpty = importChatBundle(dst.dir, {
      bundlePath: emptyBundlePath,
      targetRepoId: 'repo-b',
      newDisplayName: 'Empty Imported'
    })
    assert.equal(impEmpty.displayName, 'Empty Imported')
    assert.equal(impEmpty.importedSessionIds.length, 0)

    // Populated bundle: colliding session ID in dst blocked without importAsCopy, allowed with importAsCopy: true
    const fullBundlePath = join(src.dir, 'full.orca-chat.tar.gz')
    exportChatBundle(src.dir, { sourceWorktreeId: src.wtSubA, outputPath: fullBundlePath })

    assert.throws(
      () => importChatBundle(dst.dir, { bundlePath: fullBundlePath, targetRepoId: 'repo-b', importAsCopy: false }),
      /already exists/
    )

    const copied = importChatBundle(dst.dir, {
      bundlePath: fullBundlePath,
      targetRepoId: 'repo-b',
      importAsCopy: true,
      newDisplayName: 'Copied Chat'
    })
    assert.equal(copied.importedSessionIds.length, 1)
    assert.notEqual(copied.importedSessionIds[0], 'sess-1')
    assert.equal(copied.displayName, 'Copied Chat')
  } finally {
    rmSync(src.dir, { recursive: true, force: true })
    rmSync(dst.dir, { recursive: true, force: true })
  }
})

test('edge case: stale lock PID, same-project extract, git worktree shell preservation, and invalid batch errors', () => {
  const { dir, wtMainA, wtSubA } = createSyntheticOrcaEnv({ liveOrca: false })
  try {
    // 1. Stale dead PID in orcad.lock must be ignored
    writeFileSync(join(dir, 'orcad.lock'), JSON.stringify({ pid: 999999 }))
    assert.equal(scanOrcaState(dir).orcaRunning, false)

    // 2. Duplicate workspace selection in batch throws cleanly
    assert.throws(
      () =>
        previewBatchMove(dir, [
          { mode: 'workspace', sourceWorktreeId: wtSubA, targetRepoId: 'repo-b' },
          { mode: 'workspace', sourceWorktreeId: wtSubA, targetRepoId: 'repo-b' }
        ]),
      /Duplicate workspace/
    )

    // 3. Same-project extract (main workspace -> new sub-chat inside repo-a)
    const sameProj = applyMovePlan(dir, {
      mode: 'workspace',
      sourceWorktreeId: wtMainA,
      targetRepoId: 'repo-a',
      newDisplayName: 'Extracted Same Project'
    })
    const afterSame = scanOrcaState(dir)
    const extracted = afterSame.workspaces.find((w) => w.worktreeId === sameProj.plan.targetWorktreeId)
    assert.ok(extracted)
    assert.equal(extracted.displayName, 'Extracted Same Project')
    assert.equal(extracted.sessions[0].sessionId, 'sess-main')

    // 4. Empty workspace into Git repo gives descriptive error instead of generic missing sessions
    const emptyWtId = 'repo-a::/tmp/proj-a::workspace:88888888-8888-4888-8888-888888888888'
    const pDb = new DatabaseSync(join(dir, 'profiles', 'local-default', 'profile-state.db'))
    const wm = (readDomain(pDb, 'worktreeMeta')?.value ?? {}) as Record<string, unknown>
    wm[emptyWtId] = { instanceId: '88888888-8888-4888-8888-888888888888', displayName: 'Empty One', hostId: 'local' }
    // Also register a non-main Git worktree in repo-git with 1 session to verify its shell stays intact
    const gitFeatWt = 'repo-git::/tmp/proj-git-feat'
    wm[gitFeatWt] = { instanceId: 'git-feat-inst', displayName: 'feat-branch', hostId: 'local' }
    writeDomain(pDb, 'worktreeMeta', wm, 20, 1700000000000)
    setProfileRevision(pDb, 20)
    pDb.close()

    assert.throws(
      () =>
        previewMove(dir, {
          mode: 'workspace',
          sourceWorktreeId: emptyWtId,
          targetRepoId: 'repo-git'
        }),
      /Cannot move empty workspace/
    )

    // Move session out of non-main Git worktree and ensure gitFeatWt shell is preserved
    const sDb = new DatabaseSync(join(dir, 'agent-session-domain.db'))
    sDb.prepare(
      `INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)`
    ).run(
      'sess-git-feat',
      JSON.stringify({
        sessionId: 'sess-git-feat',
        provider: 'codex',
        conversationName: 'Git Feat Chat',
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        location: { workspaceId: gitFeatWt, workspaceKind: 'git-worktree', executionHostId: 'local' }
      })
    )
    sDb.prepare(
      `INSERT INTO journal_chat_state (session_id, workspace_id, last_activity_at) VALUES (?, ?, ?)`
    ).run('sess-git-feat', gitFeatWt, 1700000000000)
    sDb.close()

    const movedGitFeat = applyMovePlan(dir, {
      mode: 'workspace',
      sourceWorktreeId: gitFeatWt,
      targetRepoId: 'repo-b'
    })
    assert.equal(movedGitFeat.plan.willCleanupSourceWorkspace, false)
    const afterGitMove = scanOrcaState(dir)
    const preservedGitWt = afterGitMove.workspaces.find((w) => w.worktreeId === gitFeatWt)
    assert.ok(preservedGitWt, 'non-main git worktree shell must remain in worktreeMeta')
    assert.equal(preservedGitWt.sessions.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('edge case: job.dismiss clears running banner and local move releases live lease', async () => {
  const { dir, wtSubA } = createSyntheticOrcaEnv({ liveOrca: false })
  try {
    // 1. Mark sess-1 lease as live in DB, move locally, and confirm lease is released cleanly
    const sDb = new DatabaseSync(join(dir, 'agent-session-domain.db'))
    const row = sDb
      .prepare(
        `SELECT session_id, record_json FROM agent_session_records WHERE json_extract(record_json, '$.location.workspaceId') = ?`
      )
      .get(wtSubA) as { session_id: string; record_json: string }
    const rec = JSON.parse(row.record_json)
    rec.lease = {
      sessionId: row.session_id,
      claimStatus: 'live',
      ownerProcess: { pid: 4444 },
      runtimeFence: 3
    }
    sDb.prepare(`UPDATE agent_session_records SET record_json = ? WHERE session_id = ?`).run(
      JSON.stringify(rec),
      row.session_id
    )
    sDb.close()

    applyMovePlan(dir, { mode: 'workspace', sourceWorktreeId: wtSubA, targetRepoId: 'repo-b' })
    const sDbCheck = new DatabaseSync(join(dir, 'agent-session-domain.db'), { readOnly: true })
    const movedRow = sDbCheck
      .prepare(`SELECT record_json FROM agent_session_records WHERE session_id = ?`)
      .get(row.session_id) as { record_json: string }
    const movedRec = JSON.parse(movedRow.record_json)
    assert.equal(movedRec.lease.claimStatus, 'released')
    assert.equal(movedRec.lease.ownerProcess, null)
    sDbCheck.close()

    // 2. Simulate a crashed/stuck running last-job.json and verify job.dismiss hides it
    const statusPath = join(dir, 'profiles', 'local-default', 'chat-mover-backups', 'last-job.json')
    writeFileSync(
      statusPath,
      JSON.stringify({ jobId: 'stuck-job-1', action: 'move', status: 'running', step: 'stopping-orca', startedAt: 1700000000000 })
    )
    const host = mockHost()
    const worker = await mountWorker(
      { default: (orca) => registerHandlers(orca, { dataDir: dir }) },
      { host }
    )
    const beforeDismiss = await worker.request('state.scan')
    assert.equal(beforeDismiss.lastJob?.jobId, 'stuck-job-1')
    await worker.request('job.dismiss')
    const afterDismiss = await worker.request('state.scan')
    assert.equal(afterDismiss.lastJob, null)

    // 3. backup.prune & backup.delete via worker handlers
    applyMovePlan(dir, {
      mode: 'workspace',
      sourceWorktreeId: 'repo-b::/tmp/proj-b::workspace:11111111-1111-4111-8111-111111111111',
      targetRepoId: 'repo-a'
    })
    assert.equal((await worker.request('state.scan')).state.backups.length, 2)
    const pruned = await worker.request('backup.prune', { keepCount: 1 })
    assert.equal(pruned.deletedCount, 1)
    assert.equal(pruned.remainingCount, 1)
    const remaining = (await worker.request('state.scan')).state.backups
    await worker.request('backup.delete', { backupId: remaining[0].id })
    assert.equal((await worker.request('state.scan')).state.backups.length, 0)

    // 4. Supervised serve role rejects live detached execution
    writeFileSync(join(dir, 'orcad.lock'), JSON.stringify({ pid: process.pid, role: 'serve' }))
    await assert.rejects(
      () =>
        worker.request('move.execute', {
          request: {
            mode: 'workspace',
            sourceWorktreeId: scanOrcaState(dir).workspaces.find((w) => w.isFolderInstance)!.worktreeId,
            targetRepoId: 'repo-b'
          }
        }),
      /supervised "serve" mode/
    )
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
