import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { handleMcpLine } from "../src/mcp.mjs"
import { runJob } from "../src/runner.mjs"
import {
   applyMovePlan,
   deleteBackup,
   pruneBackups,
   removeLocalSource,
   restoreBackup,
   scanOrcaState,
   setProfileRevision,
   sha256Text,
   verifyProfileStateDb,
   writeDomain
} from "../src/sqlite.mjs"
import { exportChatBundle, inspectChatBundle, listConfiguredSshHosts } from "../src/transfer.mjs"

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

test("MCP protocol server: initialize, tools/list, dry-run, offline move, queued live move, and stdio pipe", async () => {
   const { dir, wtA } = makeCoreEnv()
   try {
      const badJson = await handleMcpLine("{bad", { dataDir: dir })
      assert.equal(badJson.error.code, -32700)

      const notif = await handleMcpLine(
         JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
         { dataDir: dir }
      )
      assert.equal(notif, null)

      const initRes = await handleMcpLine(
         JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }),
         { dataDir: dir }
      )
      assert.equal(initRes.result.protocolVersion, "2025-03-26")
      assert.equal(initRes.result.serverInfo.name, "chat-mover")

      const listRes = await handleMcpLine(
         JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
         { dataDir: dir }
      )
      assert.equal(listRes.result.tools.length >= 9, true)

      const scanRes = await handleMcpLine(
         JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "list_chats_and_projects", arguments: { projectQuery: "alpha" } }
         }),
         { dataDir: dir }
      )
      const scanData = JSON.parse(scanRes.result.content[0].text)
      assert.equal(scanData.projects.length, 1)
      assert.equal(scanData.workspaces.length, 1)

      const previewRes = await handleMcpLine(
         JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: {
               name: "preview_move_chat",
               arguments: { sourceWorktreeId: wtA, targetRepoId: "repo-b" }
            }
         }),
         { dataDir: dir }
      )
      const previewData = JSON.parse(previewRes.result.content[0].text)
      assert.equal(previewData.targetRepoId, "repo-b")

      const moveRes = await handleMcpLine(
         JSON.stringify({
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: {
               name: "move_chat",
               arguments: { sourceWorktreeId: wtA, targetRepoId: "repo-b" }
            }
         }),
         { dataDir: dir }
      )
      const moveData = JSON.parse(moveRes.result.content[0].text)
      assert.equal(moveData.queued, false)
      assert.equal(moveData.plan.targetRepoId, "repo-b")

      writeFileSync(join(dir, "orcad.lock"), JSON.stringify({ pid: process.pid, role: "desktop" }))
      const dryRunSpawns = []
      const queuedRes = await handleMcpLine(
         JSON.stringify({
            jsonrpc: "2.0",
            id: 6,
            method: "tools/call",
            params: {
               name: "move_chat",
               arguments: { sourceWorktreeId: moveData.plan.targetWorktreeId, targetRepoId: "repo-a" }
            }
         }),
         { dataDir: dir, dryRunSpawns }
      )
      const queuedData = JSON.parse(queuedRes.result.content[0].text)
      assert.equal(queuedData.queued, true)
      assert.equal(dryRunSpawns.length, 1)
      rmSync(join(dir, "orcad.lock"), { force: true })

      const stdioInput = [
         JSON.stringify({ jsonrpc: "2.0", id: 10, method: "initialize", params: { protocolVersion: "2024-11-05" } }),
         JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
         JSON.stringify({
            jsonrpc: "2.0",
            id: 11,
            method: "tools/call",
            params: { name: "list_chats_and_projects", arguments: {} }
         })
      ].join("\n") + "\n"
      const proc = spawnSync(process.execPath, ["src/_mcp.mjs"], {
         input: stdioInput,
         encoding: "utf8",
         env: { ...process.env, ORCA_CHAT_MOVER_DATA_DIR: dir }
      })
      assert.equal(proc.status, 0, proc.stderr)
      const lines = proc.stdout.trim().split("\n")
      assert.equal(lines.length, 2)
      assert.equal(JSON.parse(lines[0]).result.protocolVersion, "2024-11-05")
      const stdioScan = JSON.parse(JSON.parse(lines[1]).result.content[0].text)
      assert.equal(stdioScan.projects.length, 2)
   } finally {
      rmSync(dir, { recursive: true, force: true })
   }
})

test("moving the last chat of a project leaves source project intact with zero workspaces and valid DB", () => {
   const { dir, wtA } = makeCoreEnv()
   try {
      const pDbWrite = new DatabaseSync(join(dir, "profiles", "local-default", "profile-state.db"))
      writeDomain(pDbWrite, "ui", { lastActiveWorktreeId: wtA, lastActiveRepoId: "repo-a" }, 2, 1700000001000)
      setProfileRevision(pDbWrite, 2)
      pDbWrite.close()

      const res = applyMovePlan(dir, {
         mode: "sessions",
         sourceWorktreeId: wtA,
         sessionIds: ["sess-core-1"],
         targetRepoId: "repo-b",
         cleanupEmptySource: true
      })
      assert.equal(res.plan.targetRepoId, "repo-b")

      const pDbRead = new DatabaseSync(join(dir, "profiles", "local-default", "profile-state.db"), {
         readOnly: true
      })
      verifyProfileStateDb(pDbRead)
      pDbRead.close()

      const after = scanOrcaState(dir)
      let alpha = null
      let beta = null
      for (const proj of after.projects) {
         if (proj.id === "repo-a") alpha = proj
         if (proj.id === "repo-b") beta = proj
      }
      assert.ok(alpha)
      assert.equal(alpha.workspaceCount, 0)
      assert.equal(alpha.chatCount, 0)
      assert.equal(beta.workspaceCount, 1)
      assert.equal(beta.chatCount, 1)
   } finally {
      rmSync(dir, { recursive: true, force: true })
   }
})

test("verifyProfileStateDb accepts negative sparse ordinals and removeLocalSource cleans up safely with backup", async () => {
   const { dir, wtA } = makeCoreEnv()
   try {
      const pDb = new DatabaseSync(join(dir, "profiles", "local-default", "profile-state.db"))
      const payload1 = JSON.stringify({ [wtA]: [] })
      const payload2 = JSON.stringify({})
      const fullPayload = JSON.stringify({ unifiedTabs: { [wtA]: [] }, tabGroups: {} })
      pDb.prepare(
         "INSERT OR REPLACE INTO profile_state_documents (domain, payload, domain_version, revision, updated_at, content_hash) VALUES (?, ?, ?, ?, ?, ?)"
      ).run("workspaceSession", fullPayload, 1, 3, 1700000002000, sha256Text(fullPayload))
      pDb.prepare(
         "INSERT OR REPLACE INTO profile_state_document_parts_meta (domain, domain_version, revision, updated_at, content_hash, legacy_revision) VALUES (?, ?, ?, ?, ?, ?)"
      ).run("workspaceSession", 1, 3, 1700000002000, sha256Text(fullPayload), 3)
      pDb.prepare("DELETE FROM profile_state_document_parts WHERE domain = ?").run("workspaceSession")
      pDb.prepare(
         "INSERT INTO profile_state_document_parts (domain, part_key, ordinal, payload, content_hash) VALUES (?, ?, ?, ?, ?)"
      ).run("workspaceSession", JSON.stringify(["unifiedTabs"]), -1507307, payload1, sha256Text(payload1))
      pDb.prepare(
         "INSERT INTO profile_state_document_parts (domain, part_key, ordinal, payload, content_hash) VALUES (?, ?, ?, ?, ?)"
      ).run("workspaceSession", JSON.stringify(["tabGroups"]), -786415, payload2, sha256Text(payload2))
      setProfileRevision(pDb, 3)
      verifyProfileStateDb(pDb)
      pDb.close()

      const jobPath = join(dir, "pending-job-rm.json")
      writeFileSync(
         jobPath,
         JSON.stringify({
            jobId: "ci-rm-source",
            action: "remove-source",
            orcaDataDir: dir,
            removeSpec: {
               sourceWorktreeId: wtA,
               sessionIds: ["sess-core-1"],
               summary: "Move Chat 1 -> remote",
               remoteTargetWorktreeId: "remote-repo::/remote/path::workspace:1234"
            }
         })
      )
      const jobRes = await runJob(jobPath)
      assert.equal(jobRes.ok, true)
      assert.equal(jobRes.removedWorkspace, true)
      assert.equal(scanOrcaState(dir).workspaces.length, 0)

      restoreBackup(dir, jobRes.backupId)
      const restored = scanOrcaState(dir)
      assert.equal(restored.workspaces.length, 1)
      assert.equal(restored.workspaces[0].sessions.length, 1)

      const removedMain = removeLocalSource(dir, {
         sourceWorktreeId: wtA,
         sessionIds: ["sess-core-1"],
         summary: "Direct source remove"
      })
      assert.equal(removedMain.ok, true)
      assert.equal(scanOrcaState(dir).workspaces.length, 0)
   } finally {
      rmSync(dir, { recursive: true, force: true })
   }
})

test("targetWorktreeId auto-selects session merge mode and MCP discovers SSH hosts and chat titles", async () => {
   const { dir, wtA } = makeCoreEnv()
   try {
      const targetWt = "repo-b::/tmp/proj-b::workspace:22222222-2222-4222-8222-222222222222"
      const pDb = new DatabaseSync(join(dir, "profiles", "local-default", "profile-state.db"))
      writeDomain(
         pDb,
         "worktreeMeta",
         {
            [wtA]: {
               instanceId: "11111111-1111-4111-8111-111111111111",
               displayName: "Chat 1",
               hostId: "local"
            },
            [targetWt]: {
               instanceId: "22222222-2222-4222-8222-222222222222",
               displayName: "Target Chat",
               hostId: "local"
            }
         },
         2,
         1700000001000
      )
      writeDomain(
         pDb,
         "workspaceSession",
         { unifiedTabs: { [wtA]: [], [targetWt]: [] }, tabGroups: {} },
         2,
         1700000001000
      )
      setProfileRevision(pDb, 2)
      pDb.close()

      const res = await handleMcpLine(
         JSON.stringify({
            jsonrpc: "2.0",
            id: 20,
            method: "tools/call",
            params: {
               name: "list_chats_and_projects",
               arguments: { projectQuery: "Target Chat" }
            }
         }),
         { dataDir: dir, skipRemoteDiscovery: true }
      )
      const listData = JSON.parse(res.result.content[0].text)
      assert.equal(listData.workspaces.length, 1)
      assert.equal(listData.workspaces[0].worktreeId, targetWt)
      assert.ok(typeof listData.localHostname === "string")
      assert.ok(Array.isArray(listData.knownRemoteTargets))

      const mergeRes = await handleMcpLine(
         JSON.stringify({
            jsonrpc: "2.0",
            id: 21,
            method: "tools/call",
            params: {
               name: "move_chat",
               arguments: {
                  sourceWorktreeId: wtA,
                  targetWorktreeId: targetWt
               }
            }
         }),
         { dataDir: dir, skipRemoteDiscovery: true }
      )
      const mergeData = JSON.parse(mergeRes.result.content[0].text)
      assert.equal(mergeData.plan.effectiveMode, "sessions")
      assert.equal(mergeData.plan.targetWorktreeId, targetWt)
      assert.equal(mergeData.plan.targetRepoId, "repo-b")

      const sshCfg = join(dir, "ssh_config")
      writeFileSync(
         sshCfg,
         "Host *\n  ServerAliveInterval 60\n\nHost localhost\n  User ignored\n\nHost legion-box legion-box.ts.net\n  User alice\n\nHost mini-mac\n  User alice\n"
      )
      assert.deepEqual(listConfiguredSshHosts(sshCfg), ["legion-box", "mini-mac"])
   } finally {
      rmSync(dir, { recursive: true, force: true })
   }
})
