import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  applyMovePlan,
  previewMove,
  restoreBackup,
  scanOrcaState
} from './migrator.mjs'
import { readDomain, setProfileRevision, verifyProfileStateDb, writeDomain } from './profile-parts.mjs'
import { runJob } from './detached-runner.mjs'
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
    CREATE TABLE journal_chat_state (
      session_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      last_activity_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE journal_items (
      session_id TEXT NOT NULL,
      epoch TEXT NOT NULL,
      item_id TEXT NOT NULL,
      hidden INTEGER NOT NULL DEFAULT 0,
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

    // Live Orca -> detached job path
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
    assert.equal(spawned.length, 1)
    await worker2.deactivate()
  } finally {
    rmSync(offline.dir, { recursive: true, force: true })
    rmSync(live.dir, { recursive: true, force: true })
  }
})

test('detached runner executes job file and writes completion status', async () => {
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
