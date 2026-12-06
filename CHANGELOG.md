# Changelog

## v0.2.1

- Instruct agents consistently across `wait_for_feedback`, `reply`, `edit_diagram`, `open_diagram` and `quit_note` to keep the review loop inside one turn without writing chat replies between rounds (prevents Copilot CLI from hitting `--max-autopilot-continues` mid-review).
- Trim whitespace from `HOMEBREW_TAP_TOKEN` in `.github/workflows/release.yml` so secrets with a trailing newline still push cleanly to `oberbichler/homebrew-tap`.

## v0.2.0

- Added `edit_diagram` MCP tool for atomic, XML-safe batch edits (`add_vertex`, `add_edge`, `relabel`, `style`, `geometry`, `connect`, `reparent`, `group`, `ungroup`, `align`, `delete` with cascade, `add_page`) with optional inline `message`/`resolved_ids` to save a roundtrip.
- Added `inspect_diagram` MCP tool for compact queries over large and complex multi-container diagrams (by `ids` neighborhood, `container`, `query`, `area`, or pagination) without reading raw XML (150–565× smaller payloads on 3,050-cell diagrams).
- Copy-on-write XML serializer preserves untouched pages, cells, comments and custom `<object>` attributes verbatim; executes an 8-op complex batch on a 3,050-cell (662 KB) diagram in ~10.9 ms.

## v0.1.0

- Initial release of drawionotator: draw.io desktop viewer and editor for pair-designing diagrams with AI coding agents over MCP (`2024-11-05` … `2026-07-28`, including the `io.modelcontextprotocol/tasks` extension).
- Drawing and editing tools: shapes, connectors, styles, groups, pages, autosave and conflict resolution with concurrent agent edits.
- Agent feedback tools: shape comments, area screenshots, freehand sketches and direct messages.
- Tab context menu and user-close handling (closing the window ends the review instead of restarting the viewer).
- Hardened agent integration: EOF cancellation of running waits and tasks, differentiated HTTP timeouts, cross-process launch locking, graceful HTTP shutdown, MCP Tasks lifecycle fixes, HTTP/1.1 keep-alive pooling, O(n) XML parsing and single-worker file watching.
