# Chat Mover (`chat-mover`)

An Orca plugin for moving chats and folder workspaces between projects — locally on one computer or across separate computers (macOS, Linux, Windows).

## Features

1. **Move Local:** Move folder chat workspaces (`::workspace:<uuid>`), extract chats from a project's main workspace, or move individual chat session tabs (single or batch) into another Folder or Git project.
2. **Platform-Independent Auto-Restart:** Executes immediately when Orca is stopped; when Orca is running, Chat Mover spawns a portable detached Node runner (`SIGTERM` via `orcad.lock` PIDs -> atomic SQLite migration -> `orca open`) with zero OS init/service-manager dependencies (`launchctl`, `systemctl`, `osascript`, etc.).
3. **Cross-Computer Portable Bundles (`.orca-chat.tar.gz`):**
   - **Export** any chat (all `agent-session-domain.db` tables & BLOBs, `agy-sessions/<hash>`, `chat-scratch/<hash>`, attachments, and Claude/Codex transcripts) into a SHA-256 checksummed `.orca-chat.tar.gz` archive.
   - **Import** on another computer (macOS ↔ Linux ↔ Windows), verifying bundle integrity before touching backups and automatically remapping `accountHome` paths, Antigravity CLI symlinks, Claude `.jsonl` transcript IDs/`cwd` on copy, and `worktreeId`.
4. **Direct Transfer over SSH / Tailscale:** Discover online Tailscale peers (or enter any host + optional SSH username), inspect remote Orca projects asynchronously, and stream + import + cleanly restart remote Orca over SSH in one click.
5. **Safety & Backups:** Saves full pre-migration backups (`profile-state.db` + `agent-session-domain.db` + WAL/SHM) before any write, verifies all SHA-256 hashes & revision invariants prior to commit, guards against supervised `serve` respawns, and supports restoring, deleting, or pruning backups from the **Backups** tab.

## Development & Verification

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
node --test src/core.test.mjs
```
