Chat Mover

Move your Orca chats and workspaces between projects on one computer or across separate computers (macOS, Linux, and Windows).

What it does:
- Move single chats, extract chats from a project's main workspace, or batch-move multiple chats between Folder and Git projects.
- Save a full database backup before any edit, and restore, prune, or delete backups from the Backups tab.
- Export portable chat bundles (.orca-chat.tar.gz) with SHA-256 verification and import them on another machine.
- Move chats directly over Tailscale or SSH: verifies remote SQLite import before backing up and removing the local source chat (optional keep-copy toggle).
- Expose an MCP server ("chat-mover") so AI agents launched inside Orca can inspect projects/chats and preview or run moves automatically.

Notes:
- On Linux desktop installs, ensure Node.js (node) is on your shell PATH so Orca can launch the built-in MCP server.
