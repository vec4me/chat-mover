# Chat Mover (`local.chat-mover`)

An Orca plugin for moving chats and folder workspaces between Orca projects safely.

## What it updates

Moving a chat across projects in Orca requires updating both of Orca's SQLite stores atomically while Orca is not holding stale in-memory state:

1. `profile-state.db` (`profiles/<profile>/profile-state.db`):
   - `worktreeMeta`, `worktreeIdentityAliases`
   - `workspaceSession` (`unifiedTabs`, `tabGroups`, `tabGroupLayouts`, `tabsByWorktree`, `defaultTerminalTabsAppliedByWorktreeId`, `openFilesByWorktree`, `activeTabIdByWorktree`, `closedTerminalTabTombstonesByTabId`, `terminalTopologyRevisionByRepoId`, etc.)
   - `worktreeLineageById`, `workspaceLineageByChildKey`, `ui`
   - Recomputes every parted domain (`profile_state_document_parts`, `profile_state_document_parts_meta`, `profile_state_documents`) SHA-256 hash and advances `profile_state_meta.revision` so Orca's startup integrity checks pass.
2. `agent-session-domain.db`:
   - `agent_session_records.record_json.location.workspaceId`
   - `journal_chat_state.workspace_id`

## Safety & Backups

- Automatically saves a full copy of `profile-state.db` and `agent-session-domain.db` (including WAL/SHM sidecars) under `profiles/<profile>/chat-mover-backups/` before every move.
- Runs post-write SHA-256 and revision verification inside the transaction before committing, rolling back automatically on any mismatch.
- Includes a **Backups** tab in the panel to restore any pre-migration snapshot.

## Development & Verification

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```
