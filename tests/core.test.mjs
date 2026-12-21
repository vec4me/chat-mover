import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { runJob } from "../src/runner.mjs"
import {
   applyMovePlan,
   deleteBackup,
   pruneBackups,
   restoreBackup,
   scanOrcaState,
   setProfileRevision,
   verifyProfileStateDb,
   writeDomain
} from "../src/sqlite.mjs"
import { exportChatBundle, inspectChatBundle } from "../src/transfer.mjs"

function makeCoreEnv() {
   const dir = mkdtempSync(join(tmpdir(), "chat-mover-core-ci-"))
   const profileDir = join(dir, "profiles", "local-default")
   mkdirSync(profileDir, { recursive: true })
   writeFileSync(
      join(dir, "orca-profile-index.json"),
      JSON.stringify({ schemaVersion: 1, activeProfileId: "local-default" })
   )

   const pDb = new DatabaseSync(join(profileDir, "profile-state.db"))
   pDb.exec(`
      CREATE TABLE profile_state_meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT, domain_version INTEGER, revision INTEGER, updated_at INTEGER, content_hash TEXT);
      CREATE TABLE profile_state_document_parts_meta (domain TEXT PRIMARY KEY, domain_version INTEGER, revision INTEGER, updated_at INTEGER, content_hash TEXT, legacy_revision INTEGER);
      CREATE TABLE profile_state_document_parts (domain TEXT, part_key TEXT, ordinal INTEGER, payload TEXT, content_hash TEXT, PRIMARY KEY (domain, part_key));
   `)
   const wtA = "repo-a::/tmp/proj-a::workspace:11111111-1111-4111-8111-111111111111"
   writeDomain(
      pDb,
      "repos",
      [
         { id: "repo-a", path: "/tmp/proj-a", displayName: "Alpha", kind: "folder" },
         { id: "repo-b", path: "/tmp/proj-b", displayName: "Beta", kind: "folder" }
      ],
      1,
      1700000000000
   )
   writeDomain(
      pDb,
      "projectHostSetups",
      [
         { id: "repo-a", repoId: "repo-a", projectId: "repo:repo-a", hostId: "local" },
         { id: "repo-b", repoId: "repo-b", projectId: "repo:repo-b", hostId: "local" }
      ],
      1,
      1700000000000
   )
   writeDomain(
      pDb,
      "worktreeMeta",
      {
         [wtA]: {
            instanceId: "11111111-1111-4111-8111-111111111111",
            displayName: "Chat 1",
            hostId: "local"
         }
      },
      1,
      1700000000000
   )
   writeDomain(pDb, "worktreeIdentityAliases", {}, 1, 1700000000000)
   writeDomain(pDb, "workspaceSession", { unifiedTabs: { [wtA]: [] }, tabGroups: {} }, 1, 1700000000000)
   writeDomain(pDb, "ui", {}, 1, 1700000000000)
   setProfileRevision(pDb, 1)
   pDb.close()

   const sDb = new DatabaseSync(join(dir, "agent-session-domain.db"))
   sDb.exec(`
      CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT);
      CREATE TABLE journal_chat_state (session_id TEXT PRIMARY KEY, workspace_id TEXT, last_activity_at INTEGER);
      CREATE TABLE journal_items (item_id TEXT PRIMARY KEY, session_id TEXT, hidden INTEGER DEFAULT 0, payload BLOB);
   `)
   sDb.prepare("INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)").run(
      "sess-core-1",
      JSON.stringify({
         sessionId: "sess-core-1",
         provider: "codex",
         conversationName: "Core CI Chat",
         createdAt: 1700000000000,
         updatedAt: 1700000000000,
         location: { workspaceId: wtA, workspaceKind: "git-worktree", executionHostId: "local" }
      })
   )
   sDb.prepare(
      "INSERT INTO journal_chat_state (session_id, workspace_id, last_activity_at) VALUES (?, ?, ?)"
   ).run("sess-core-1", wtA, 1700000000000)
   sDb.prepare("INSERT INTO journal_items (item_id, session_id, hidden, payload) VALUES (?, ?, 0, ?)").run(
      "item-1",
      "sess-core-1",
      new Uint8Array([1, 2, 3, 4])
   )
   sDb.close()
   return { dir, wtA }
}

test("cross-platform core CI: move, prune backups, bundle checksum tamper detection, and serve lock guard", async () => {
   const { dir, wtA } = makeCoreEnv()
   try {
      const m1 = applyMovePlan(dir, { mode: "workspace", sourceWorktreeId: wtA, targetRepoId: "repo-b" })
      const m2 = applyMovePlan(dir, {
         mode: "workspace",
         sourceWorktreeId: m1.plan.targetWorktreeId,
         targetRepoId: "repo-a"
      })
      assert.equal(scanOrcaState(dir).backups.length, 2)

      const pruned = pruneBackups(dir, 1)
      assert.equal(pruned.deletedCount, 1)
      assert.equal(pruned.remainingCount, 1)

      const pDb = new DatabaseSync(join(dir, "profiles", "local-default", "profile-state.db"), {
         readOnly: true
      })
      verifyProfileStateDb(pDb)
      pDb.close()

      const bundlePath = join(dir, "core.orca-chat.tar.gz")
      const exported = exportChatBundle(dir, {
         sourceWorktreeId: m2.plan.targetWorktreeId,
         outputPath: bundlePath
      })
      assert.equal(exported.manifest.integrity?.algorithm, "sha256")
      assert.equal(inspectChatBundle(bundlePath).manifest.workspace.displayName, "Chat 1")

      const tamperDir = mkdtempSync(join(tmpdir(), "cm-tamper-"))
      try {
         execFileSync("tar", ["-xzf", bundlePath, "-C", tamperDir])
         writeFileSync(join(tamperDir, "session-db.json"), "{\"tables\":{}}")
         execFileSync("tar", ["-czf", bundlePath, "-C", tamperDir, "."])
         assert.throws(() => inspectChatBundle(bundlePath), /integrity check failed/i)
      } finally {
         rmSync(tamperDir, { recursive: true, force: true })
      }

      writeFileSync(join(dir, "orcad.lock"), JSON.stringify({ pid: process.pid, role: "serve" }))
      const jobPath = join(dir, "pending-job-ci.json")
      writeFileSync(
         jobPath,
         JSON.stringify({
            jobId: "ci-serve",
            action: "move",
            orcaDataDir: dir,
            request: { mode: "workspace", sourceWorktreeId: m2.plan.targetWorktreeId, targetRepoId: "repo-b" }
         })
      )
      await assert.rejects(() => runJob(jobPath), /supervised "serve" mode/)
      assert.equal(existsSync(jobPath), false)

      rmSync(join(dir, "orcad.lock"), { force: true })
      restoreBackup(dir, m2.backupId)
      assert.equal(deleteBackup(dir, m2.backupId).ok, true)
      assert.equal(scanOrcaState(dir).backups.length, 0)
   } finally {
      rmSync(dir, { recursive: true, force: true })
   }
})
