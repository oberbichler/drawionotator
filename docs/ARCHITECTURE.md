# Architecture

drawionotator is a [Tauri 2](https://v2.tauri.app) app modelled on
[PDFnotator](https://github.com/oberbichler/pdfnotator): a Rust backend owns the open diagrams, file watching,
validation and the MCP server; a TypeScript frontend renders and edits the diagram with draw.io's own `Graph`
and handles all interaction.

```
 ┌──────────────┐  stdio (JSON-RPC)   ┌─────────────────────┐   HTTP (loopback)    ┌───────────────────────────┐
 │  AI agent    │ ──────────────────▶ │ drawionotator --mcp │ ───────────────────▶ │  drawionotator app        │
 │ (Claude, …)  │ ◀────────────────── │  (bridge.rs)        │ ◀─────────────────── │  http.rs → mcp/ → session │
 └──────────────┘                     └─────────────────────┘   launches on demand └─────────────┬─────────────┘
                                                                                                  │ Tauri events / commands
                                                                                        ┌─────────▼─────────┐
                                                                                        │  WebView (src/)   │
                                                                                        └───────────────────┘
```

## Backend (`src-tauri/src`)

| Module        | Responsibility                                                                                                    |
| ------------- | ----------------------------------------------------------------------------------------------------------------- |
| `lib.rs`      | CLI (`--mcp`, `--help`, file argument), single-instance hand-over, Tauri setup                                    |
| `session.rs`  | All open diagrams (tabs), agent names, in-flight calls and early cancels; routes tool calls by `path`             |
| `document.rs` | One diagram: watcher with debounce, validation, last-good XML, saving user edits, feedback queue, waiters         |
| `diagram.rs`  | Parses `.drawio` (pages, cells, labels, **line numbers**), decompresses pages, validates references, uncompresses |
| `feedback.rs` | `FeedbackItem` / `CellRef` and `FeedbackQueue`, the hand-over between UI (producer) and agent (blocking consumer) |
| `mcp/`        | Transport-independent MCP: version negotiation, tools, prompt, **tasks**, rendering feedback for the agent        |
| `http.rs`     | axum router: `POST /mcp` (streamable HTTP, JSON responses), `/api/status`, `/api/open`; request guard             |
| `bridge.rs`   | stdio transport. Answers `initialize`/`server/discover`/`tools/list` locally, forwards tool calls and `tasks/*`   |
| `events.rs`   | `EventSink` trait: the session emits UI events without depending on Tauri (tests use a recording sink)            |
| `commands.rs` | Tauri commands called by the frontend                                                                             |
| `paths.rs`    | Paths and `file://` URLs from agents and the CLI                                                                  |

### Design notes

- **No Tauri in the core.** `Session` only knows `EventSink`, so the whole MCP flow (open → wait → reply, tasks,
  saving, conflicts) is tested with plain `cargo test`, including real file watching.
- **Validation is the compiler.** Every file change is parsed and checked: well-formed XML, pages decodable,
  duplicate ids, and `parent`/`source`/`target` pointing nowhere. Problems are returned by `reply`,
  `wait_for_feedback` and `viewer_status`, and the viewer keeps showing the last valid version.
- **Comments point into the source.** The UI sends what it rendered (id, label, style, absolute bounds, edge ends,
  container). The backend adds each cell's line in the file, so the agent can jump straight to it.
- **`reply` settles first.** It re-reads the file before answering, so the agent learns about a broken edit
  immediately, and the cells it lists in `changed_cells` exist when the UI flashes them.
- **The user edits too.** `save_diagram` writes the viewer's edit only if the file is still the version the edit
  started from, unchanged on disk, and not a newer broken version the viewer does not show. Otherwise it answers
  `conflict`, and the UI lets the user keep their version (`force`) or reload.
  - Reading + loading and checking + writing + loading run under one lock per document, so a slow reload never
    brings back an older version.
  - Writes are atomic (temp file + rename, permissions kept).
  - Cells the user changed are reported once to the agent (`user_edit_note`).
- **Compressed pages** cannot be edited as XML. `open_diagram` says so, and `uncompress: true` rewrites them in
  place: only the `<diagram>` text is replaced, and attribute values are kept byte for byte.
- **Waits as tasks.** Clients that declare the MCP Tasks extension get `wait_for_feedback` as a task
  (`mcp/tasks.rs`) and poll `tasks/get`. The wait runs on its own tokio task for up to 9 min.
  - No comment is lost:
    - A completed result that is not fetched within a minute, expires, or is cancelled puts its comments back
      in the queue.
    - A task nobody polls for 30 s is abandoned, and its wait stops.
  - The bridge remembers the tasks it saw created. If the viewer is gone, it answers `tasks/get` with a
    "wait again" result.
- **Many agents, many diagrams.** Calls are routed by `path`, never by MCP session (VS Code shares one server
  process between chats). Only the newest wait on a diagram receives comments; an older one learns who took over.
- **Cancellation.** `notifications/cancelled` stops a running wait. A cancel that overtakes its call (bridge and
  call use different connections) is remembered for 10 s.

### Security

- The HTTP server listens on 127.0.0.1 only. It rejects requests whose `Host` or `Origin` is not loopback
  (DNS rebinding), and requests a browser marks as `Sec-Fetch-Site: cross-site`/`same-site`, so web pages can
  neither read comments nor end an agent's wait.
- Comments are only handed out over MCP (`POST` with JSON), never over a simple `GET`.
- Screenshots go to a fresh per-run directory with mode `0700`, never to a shared, predictable path.
- Untrusted input (files written by agents, labels, clipboard) never panics the backend, as the property tests
  check. The release build aborts on panic, so this matters. Decompression is capped at 64 MB per page.
- The UI never inserts diagram text as HTML; draw.io sanitises the labels it renders.

## Frontend (`src`)

| Path          | Responsibility                                                                                                                                                         |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `main.ts`     | Composition root: one `DiagramView` per tab, tools, backend events, keyboard, closing with unsaved edits                                                               |
| `viewer.ts`   | draw.io `Graph` (editable; undo, rubberband, hover icons), drawing and comment tools, file document with all pages, `serialize()`, pan/zoom, grid, badges, screenshots |
| `editor.ts`   | Edit commands (draw.io's Actions): history, clipboard, structure, styles, geometry, drawing                                                                            |
| `editmode.ts` | draw.io keyboard shortcuts and the canvas / page context menus                                                                                                         |
| `autosave.ts` | Debounced saving, one save at a time, version-based conflicts, retries after errors                                                                                    |
| `store.ts`    | Application state; subscribers re-render once per microtask                                                                                                            |
| `backend.ts`  | Typed wrappers for Tauri commands and events                                                                                                                           |
| `demo.ts`     | Browser-only stand-in backend with a scripted agent (`npm run dev`, UI tests, demo recording)                                                                          |
| `sketch.ts`   | Sketch layer of a view: strokes with their own undo, typed notes, hint, sent sketches                                                                                  |
| `lib/`        | Pure logic: comment model, view geometry, styles, drawing tools, sketches, XML output                                                                                  |
| `ui/`         | Tool palette, style bar, format panel, composer, conversation, popovers, menus, dialogs, title bar                                                                     |
| `drawio.d.ts` | Types for the draw.io globals the app uses                                                                                                                             |

### Design notes

- **draw.io does the editing.** The viewer build contains mxGraph's handlers and draw.io's `Graph` extensions
  (handles, `HoverIcons`, `importGraphModel`, `setCellStyles`, …). draw.io's editor UI (Format panel, Sidebar,
  Menus) is not in that build, so drawionotator has its own, modelled on draw.io.
- **Tools run before draw.io.** Drawing, comment, hand and space-panning tools listen in the pointer capture
  phase and stop the event, so draw.io's rubberband or move handler never sees it.
- **One file document, many pages.**
  - The viewer keeps the whole `.drawio` file as a DOM document. Leaving a page writes the graph back into it
    (`commitPage`), and `serialize()` turns it into the file. Clicking the page already shown never reloads it.
  - Pages are decoded from documents of their own, because `mxCodec` resolves ids document-wide and all pages
    share ids like `0` and `1`.
  - Comments remember a page by its stable `id`, not by its index.
- **A reload keeps the view.** mxGraph resets zoom and position when the model's root changes
  (`resetViewOnRootChange`, turned off).
- **WebKit is the target.** The macOS app runs in WKWebView, so every UI test runs in WebKit as well as Chromium.
  WebKit-specific handling:
  - Shadows use an SVG `<filter>`, because WebKit ignores draw.io's CSS `drop-shadow` on SVG elements.
  - Keys typed while draw.io's text editor starts are buffered, because WebKit focuses the editor before it
    selects the label.
  - A click on the canvas releases focus from panel fields.
  - Backspace in a `<select>` must not navigate back.
- **The grid is SVG lines** at the diagram's exact grid positions. CSS background tiles are rounded per layer, so
  minor and major lines drift apart when zoomed.
- **Fields bind to their shapes.** Format panel and style bar fields commit on blur, when a click may already have
  selected another shape. They act on the cells that were selected when they were rendered.
- **Sketches** (PDFnotator's draw tool) live in diagram units in one SVG layer whose transform follows zoom and
  pan, so they stay put while the user zooms or the agent reloads the file. Before sending, each stroke is
  matched against the page's cells (`lib/sketch.ts`): a loop names what it encircles, an open stroke what it
  crosses (not containers it only passes through), an arrow the cells at its ends, a rectangle what it encloses.
  The screenshot is taken twice, with the sketch painted on top and without it.
- **Screenshots** are drawn with `mxImageExport` into an `mxSvgCanvas2D` with `foreignObject` disabled (HTML labels
  become plain SVG text), so the SVG can be rasterised without tainting the canvas.

## Feedback lifecycle

```
sent ──agent fetches──▶ delivered ──reply(resolved_ids)──▶ resolved
```

## Testing

| Command                 | What                                                                                                                                                                                                                 |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cargo test`            | ~95 tests: parser, validation, (un)compression, queue, documents with real file watching, saving and conflicts, session, MCP incl. tasks and cancellation, HTTP router and guard, stdio bridge against a live server |
| `cargo test properties` | Property tests (proptest): parsing never panics on arbitrary or mutated files, uncompressing keeps every label, line numbers are right, text shortening is Unicode-safe                                              |
| `npm test`              | Vitest: comment rules, geometry, styles, tools, XML output, store, autosave (races, retries, conflicts), composer (jsdom), keyboard shortcuts                                                                        |
| `npm run test:ui`       | Playwright in **WebKit and Chromium** against the demo backend: drawing, editing commands, clipboard, pages, comments, conflicts with agent edits, failed saves, grid, shadows, and every regression found in review |
| `npm run coverage`      | Unit coverage (V8) plus coverage of the UI tests in Chromium, mapped back to the TypeScript sources                                                                                                                  |
| `cargo llvm-cov`        | Rust coverage (about 88 % of lines; uncovered is mostly Tauri glue that needs the running app)                                                                                                                       |
| `cargo audit`           | Known vulnerabilities in dependencies                                                                                                                                                                                |

## Known limitations

- Stateless HTTP clients (MCP 2026-07-28 without the stdio bridge) are identified by their client name. Two such
  clients with the same name share in-flight call ids. The stdio bridge sends a per-process session id and is not
  affected.
- Two bridges starting the app at the same moment (not via macOS `open`) can start a second instance, which then
  reports that its port is taken.
- Rare stencils are loaded from viewer.diagrams.net on demand. Without a network they fall back to a rectangle.
