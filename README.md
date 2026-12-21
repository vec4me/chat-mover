# Chat Mover (`chat-mover`)

An Orca plugin for moving chats and folder workspaces between projects — locally on one computer or across separate computers (macOS, Linux, Windows).

## Features

1. **Move Local:** Move folder chat workspaces (`::workspace:<uuid>`), extract chats from a project's main workspace, or move individual chat session tabs (single or batch) into another Folder or Git project.
2. **Platform-Independent Stage -> Quit -> Apply:** When Orca is stopped, changes apply immediately inline. When Orca is running, Chat Mover stages the job and gives you a single portable Node command (`Stage -> Quit Orca -> Run command -> Reopen Orca`) with zero OS-specific service-manager or init-system dependencies (`launchctl`, `systemctl`, etc.).
3. **Cross-Computer Portable Bundles (`.orca-chat.tar.gz`):**
   - **Export** any chat (all `agent-session-domain.db` tables & BLOBs, `agy-sessions/<hash>`, `chat-scratch/<hash>`, attachments, and Claude/Codex transcripts) into a `.orca-chat.tar.gz` archive.
   - **Import** on another computer (macOS ↔ Linux ↔ Windows), automatically remapping `accountHome` paths, Antigravity CLI symlinks, `worktreeId`, and optional duplicate-copy `sessionId`s.
4. **Direct Transfer over SSH / Tailscale:** Discover online Tailscale peers (or enter any `user@host`), inspect remote Orca projects, and stream + import over SSH (applies immediately if remote Orca is stopped, or stages a portable remote apply command if remote Orca is running).
5. **Safety & Backups:** Saves full pre-migration backups (`profile-state.db` + `agent-session-domain.db` + WAL/SHM) before any write, verifies all SHA-256 hashes & revision invariants prior to commit, and supports restoring from the **Backups** tab.

## Development & Verification

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```
