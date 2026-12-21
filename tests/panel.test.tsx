import { assert, mockHost, mount, test } from "orca/testing"
import * as panel from "../src/_panel"
import type { MovePlan, OrcaScanResult } from "../src/sqlite.mjs"

const sampleState: OrcaScanResult = {
   dataDir: "/tmp/orca",
   profileId: "local-default",
   orcaRunning: true,
   orcaPids: [1234],
   projects: [
      {
         id: "repo-a",
         projectId: "repo:repo-a",
         displayName: "Jeff's life",
         path: "/tmp/life",
         kind: "folder",
         hidden: false,
         hostId: "local",
         setupId: "repo-a",
         workspaceCount: 1,
         chatCount: 1
      },
      {
         id: "repo-b",
         projectId: "repo:repo-b",
         displayName: "Work",
         path: "/tmp/work",
         kind: "folder",
         hidden: false,
         hostId: "local",
         setupId: "repo-b",
         workspaceCount: 0,
         chatCount: 0
      }
   ],
   workspaces: [
      {
         worktreeId: "repo-a::/tmp/life::workspace:11111111-1111-4111-8111-111111111111",
         repoId: "repo-a",
         repoName: "Jeff's life",
         repoKind: "folder",
         repoHidden: false,
         displayName: "Dietary log",
         isMainWorktree: false,
         isFolderInstance: true,
         instanceId: "11111111-1111-4111-8111-111111111111",
         path: "/tmp/life",
         hostId: "local",
         workspaceStatus: "in-progress",
         tabCount: 1,
         sessions: [
            {
               sessionId: "sess-1",
               workspaceId: "repo-a::/tmp/life::workspace:11111111-1111-4111-8111-111111111111",
               provider: "antigravity",
               conversationName: "Dietary log",
               createdAt: 1700000000000,
               updatedAt: 1700000000000,
               isLive: false,
               lastPrompt: "doog",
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
   effectiveMode: "workspace",
   sourceWorktreeId: sampleState.workspaces[0].worktreeId,
   targetWorktreeId: "repo-b::/tmp/work::workspace:11111111-1111-4111-8111-111111111111",
   targetInstanceId: "11111111-1111-4111-8111-111111111111",
   targetRepoId: "repo-b",
   targetRepoName: "Work",
   targetRepoPath: "/tmp/work",
   targetHostId: "local",
   targetSetupId: "repo-b",
   sourceRepoId: "repo-a",
   sourceRepoName: "Jeff's life",
   isSourceMain: false,
   willCreateNewWorkspace: true,
   willCleanupSourceWorkspace: true,
   displayName: "Dietary log",
   sessionIds: ["sess-1"],
   warnings: [],
   dbOperations: [
      "profile-state.db -> worktreeMeta: re-key",
      "agent-session-domain.db -> agent_session_records: update 1 record(s)"
   ],
   summary: "Move \"Dietary log\" -> \"Work\""
}

test("renders chats, previews move, and triggers confirmed portable restart execution", async () => {
   let executed = 0
   const host = mockHost({
      requests: {
         "state.scan": () => ({
            state: sampleState,
            lastJob: null
         }),
         "move.preview": () => ({ plan: samplePlan }),
         "move.execute": () => {
            executed++
            return {
               mode: "detached",
               jobId: "job-1",
               status: "stopping-orca",
               message: "Restarting Orca cleanly to apply: Move \"Dietary log\" -> \"Work\"."
            }
         },
         "move.previewBatch": () => ({
            batch: {
               plans: [samplePlan],
               totalChats: 1,
               totalSessions: 1,
               warnings: [],
               dbOperations: samplePlan.dbOperations,
               summary: samplePlan.summary
            }
         }),
         "move.executeBatch": () => ({
            mode: "detached",
            jobId: "batch-1",
            status: "stopping-orca",
            message: "Restarting Orca cleanly to apply batch."
         }),
         "bundle.listLocal": () => ({ files: [] }),
         "remote.peers": () => ({
            peers: [
               {
                  hostName: "linux-workstation",
                  dnsName: "linux-workstation.example.ts.net",
                  os: "linux",
                  online: true,
                  ips: ["100.64.0.10"]
               }
            ]
         }),
         "job.dismiss": () => ({ ok: true })
      }
   })

   const view = await mount(panel, { host })
   await view.settled()
   assert.ok(view.find({ label: "Dietary log" }))
   assert.ok(view.find({ label: "3. Review & Apply" }))
   assert.ok(view.find({ text: /Move Chat & Restart Orca/ }))

   await view.press({ text: "Move Chat & Restart Orca" })
   await view.settled()
   assert.ok(view.find({ text: "Confirm Move" }))

   await view.press({ text: "Confirm Move" })
   await view.settled()
   assert.equal(executed, 1)

   await view.toggle({ label: "Select multiple" })
   await view.settled()
   assert.ok(view.find({ text: /Move 1 Chats & Restart Orca/ }))

   await view.select({ label: "Chat Mover Views" }, "transfer")
   await view.settled()
   assert.ok(view.find({ label: "Direct Transfer via SSH / Tailscale" }))
   assert.ok(view.find({ label: "Export Portable Bundle" }))

   assert.deepEqual(view.errors, [])
   assert.deepEqual(view.refusals, [])
   await view.unmount()
})
