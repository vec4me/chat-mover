import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { MovePlan, OrcaScanResult } from './migrator.mjs'

const sampleState: OrcaScanResult = {
  dataDir: '/tmp/orca',
  profileId: 'local-default',
  orcaRunning: true,
  orcaPids: [1234],
  projects: [
    {
      id: 'repo-a',
      projectId: 'repo:repo-a',
      displayName: "Jeff's life",
      path: '/tmp/life',
      kind: 'folder',
      hidden: false,
      hostId: 'local',
      setupId: 'repo-a',
      workspaceCount: 1,
      chatCount: 1
    },
    {
      id: 'repo-b',
      projectId: 'repo:repo-b',
      displayName: 'Work',
      path: '/tmp/work',
      kind: 'folder',
      hidden: false,
      hostId: 'local',
      setupId: 'repo-b',
      workspaceCount: 0,
      chatCount: 0
    }
  ],
  workspaces: [
    {
      worktreeId: 'repo-a::/tmp/life::workspace:11111111-1111-4111-8111-111111111111',
      repoId: 'repo-a',
      repoName: "Jeff's life",
      repoKind: 'folder',
      repoHidden: false,
      displayName: 'Dietary log',
      isMainWorktree: false,
      isFolderInstance: true,
      instanceId: '11111111-1111-4111-8111-111111111111',
      path: '/tmp/life',
      hostId: 'local',
      workspaceStatus: 'in-progress',
      tabCount: 1,
      sessions: [
        {
          sessionId: 'sess-1',
          workspaceId: 'repo-a::/tmp/life::workspace:11111111-1111-4111-8111-111111111111',
          provider: 'antigravity',
          conversationName: 'Dietary log',
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
          isLive: false,
          lastPrompt: 'doog',
          itemCount: 12
        }
      ],
      isLive: false,
      lastActivityAt: 1700000000000
    }
  ],
  backups: []
}

const samplePlan: MovePlan = {
  effectiveMode: 'workspace',
  sourceWorktreeId: sampleState.workspaces[0].worktreeId,
  targetWorktreeId: 'repo-b::/tmp/work::workspace:11111111-1111-4111-8111-111111111111',
  targetInstanceId: '11111111-1111-4111-8111-111111111111',
  targetRepoId: 'repo-b',
  targetRepoName: 'Work',
  targetRepoPath: '/tmp/work',
  targetHostId: 'local',
  targetSetupId: 'repo-b',
  sourceRepoId: 'repo-a',
  sourceRepoName: "Jeff's life",
  isSourceMain: false,
  willCreateNewWorkspace: true,
  willCleanupSourceWorkspace: true,
  displayName: 'Dietary log',
  sessionIds: ['sess-1'],
  warnings: [],
  dbOperations: [
    'profile-state.db -> worktreeMeta: re-key',
    'agent-session-domain.db -> agent_session_records: update 1 record(s)'
  ],
  summary: 'Move "Dietary log" -> "Work"'
}

const sampleStagedJob = {
  jobId: 'job-1',
  action: 'move' as const,
  summary: 'Move "Dietary log" -> "Work"',
  jobPath: '/tmp/orca/chat-mover-backups/staged-job.json',
  command: 'node "/tmp/plugin/src/detached-runner.mjs" "/tmp/orca/chat-mover-backups/staged-job.json"',
  createdAt: 1700000000000
}

test('renders chats, previews move, and triggers confirmed staged execution', async () => {
  let executed = 0
  const host = mockHost({
    requests: {
      'state.scan': () => ({
        state: sampleState,
        lastJob: null,
        stagedJob: executed > 0 ? sampleStagedJob : null
      }),
      'move.preview': () => ({ plan: samplePlan }),
      'move.execute': () => {
        executed++
        return {
          mode: 'staged',
          jobId: 'job-1',
          status: 'staged',
          stagedJob: sampleStagedJob,
          message: 'Staged "Move Dietary log -> Work". Quit Orca, run the command below, then reopen Orca.'
        }
      },
      'move.previewBatch': () => ({
        batch: {
          plans: [samplePlan],
          totalChats: 1,
          totalSessions: 1,
          warnings: [],
          dbOperations: samplePlan.dbOperations,
          summary: samplePlan.summary
        }
      }),
      'move.executeBatch': () => ({
        mode: 'staged',
        jobId: 'batch-1',
        status: 'staged',
        stagedJob: { ...sampleStagedJob, jobId: 'batch-1', action: 'batch-move' },
        message: 'Staged batch move. Quit Orca, run the command below, then reopen Orca.'
      }),
      'bundle.listLocal': () => ({ files: [] }),
      'remote.peers': () => ({
        peers: [
          {
            hostName: 'jeffs-legion-5',
            dnsName: 'jeffs-legion-5.example.ts.net',
            os: 'linux',
            online: true,
            ips: ['100.126.93.35']
          }
        ]
      }),
      'job.dismiss': () => ({ ok: true }),
      'job.clearStaged': () => ({ ok: true })
    }
  })

  const view = await mount(panel, { host })
  await view.settled()
  assert.ok(view.find({ label: 'Dietary log' }))
  assert.ok(view.find({ label: '3. Review & Apply' }))
  assert.ok(view.find({ text: /Stage Move/ }))

  await view.press({ text: 'Stage Move' })
  await view.settled()
  assert.ok(view.find({ text: 'Confirm Stage' }))

  await view.press({ text: 'Confirm Stage' })
  await view.settled()
  assert.equal(executed, 1)
  assert.ok(view.find({ text: /Cancel Staged/ }))

  // Toggle multi-select batch mode
  await view.toggle({ label: 'Select multiple' })
  await view.settled()
  assert.ok(view.find({ text: /Stage Move \(1 Chats\)/ }))

  // Switch to Cross-Computer tab
  await view.select({ label: 'Chat Mover Views' }, 'transfer')
  await view.settled()
  assert.ok(view.find({ label: 'Direct Transfer via SSH / Tailscale' }))
  assert.ok(view.find({ label: 'Export Portable Bundle' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
