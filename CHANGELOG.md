# Changelog

## v0.1.0

- Initial release of drawionotator: draw.io desktop viewer and editor for pair-designing diagrams with AI coding agents over MCP (`2024-11-05` … `2026-07-28`, including the `io.modelcontextprotocol/tasks` extension).
- Drawing and editing tools: shapes, connectors, styles, groups, pages, autosave and conflict resolution with concurrent agent edits.
- Agent feedback tools: shape comments, area screenshots, freehand sketches and direct messages.
- Tab context menu and user-close handling (closing the window ends the review instead of restarting the viewer).
- Hardened agent integration: EOF cancellation of running waits and tasks, differentiated HTTP timeouts, cross-process launch locking, graceful HTTP shutdown, MCP Tasks lifecycle fixes, HTTP/1.1 keep-alive pooling, O(n) XML parsing and single-worker file watching.
