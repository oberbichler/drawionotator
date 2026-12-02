/**
 * Composition root: one `DiagramView` per open diagram, the tool palette
 * (drawing and comment tools), style bar, format panel, composer and
 * conversation, wired to backend events and the keyboard.
 */
import "./styles.css";
import { Autosave } from "./autosave";
import { type AppInfo, backend, isDesktop, on } from "./backend";
import { type EditContext, editKey, editMenu, pageMenu } from "./editmode";
import { type Clipboard, EditActions } from "./editor";
import { type Comment, type CommentDraft, toPayload } from "./lib/comments";
import { type Rect, roundRect } from "./lib/geometry";
import {
  describeShapes,
  type Point,
  SHAPE_NAMES,
  SHAPE_TYPES,
  type ShapeType,
  sketchBounds,
} from "./lib/sketch";
import { DRAW_TOOLS } from "./lib/tools";
import {
  activeDoc,
  addComment,
  addMessage,
  applyStatus,
  markComments,
  nextCommentId,
  setActive,
  setSave,
  setSideTab,
  state,
  subscribe,
  toggleSidebar,
} from "./store";
import {
  renderAgentChip,
  renderPagebar,
  renderProblem,
  renderTabs,
  setupConnect,
  showHint,
  toast,
} from "./ui/chrome";
import { Composer } from "./ui/composer";
import { choose, editStyleDialog, promptText } from "./ui/dialog";
import { basename, byId, isEditing, isMac, renderIcons } from "./ui/dom";
import { FormatPanel } from "./ui/format";
import { showMenu } from "./ui/menu";
import { renderSidebar } from "./ui/sidebar";
import { StyleBar } from "./ui/stylebar";
import { renderToolbox, type ToolId } from "./ui/toolbox";
import { type CommentTool, DiagramView } from "./viewer";

renderIcons();
// draw.io's own CSS (rubberband, in-place text editor, handles)
GraphViewer.initCss();

const views = new Map<number, DiagramView>();
const loading = new Map<number, Promise<void>>();
let info: AppInfo | null = null;

const activeView = (): DiagramView | undefined =>
  state.active === null ? undefined : views.get(state.active);

// ---- comments ----

const composer = new Composer({
  nextId: nextCommentId,
  submit: async (doc: number, c: Comment) => {
    addComment(doc, c);
    views.get(doc)?.setSelection([]);
    if (c.sketch) views.get(doc)?.sketch.clear(); // the sketch stays visible as the comment's mark
    if (!toolLocked && (tool === "comment" || tool === "comment-area")) setTool("select");
    try {
      await backend.submitFeedback(doc, [toPayload(c)]);
    } catch (e) {
      toast(`Could not send ${c.id}: ${e}`, "error");
    }
  },
  onClose: () => {
    syncSketchHint();
    updateHint();
  },
  onOpen: () => {
    syncSketchHint();
    updateHint();
  },
});

/** The sketch's "type to comment" hint hides while the composer is open. */
function syncSketchHint(): void {
  for (const v of views.values()) v.sketch.hintVisible = !composer.isOpen;
}

const hideConnect = setupConnect(
  () => info,
  (m) => toast(m),
);

function cellDraft(view: DiagramView): CommentDraft | null {
  if (view.selected.length === 0) return null;
  return {
    kind: "cells",
    page: view.page + 1,
    pageName: view.pageName,
    pageId: view.pageId,
    cells: view.describe(view.selected),
    rect: null,
    image: null,
    preview: null,
  };
}

function openArea(doc: number, view: DiagramView, rect: Rect): void {
  const draft: CommentDraft = {
    kind: "area",
    page: view.page + 1,
    pageName: view.pageName,
    pageId: view.pageId,
    cells: view.describe(view.cellsIn(rect)),
    rect: roundRect(rect),
    image: null,
    preview: null,
  };
  composer.open(doc, draft, { shot: view.screenshot(rect) });
}

function openMessage(): void {
  if (state.active === null) return;
  composer.open(state.active, {
    kind: "general",
    page: 0,
    pageName: null,
    pageId: null,
    cells: [],
    rect: null,
    image: null,
    preview: null,
  });
}

/**
 * Open the composer for the pending sketch (`text`: the key that started
 * typing). The agent gets the screenshot with and without the sketch, and for
 * each stroke, arrow or rectangle the cells it points at.
 */
function commentSketch(text = ""): boolean {
  const view = activeView();
  if (!view || state.active === null) return false;
  view.sketch.commitNote();
  if (!view.sketch.pending) return false;
  const shapes = view.sketch.shapes.map((s) => ({ ...s, points: s.points.map((p) => [...p] as Point) }));
  const rect = sketchBounds(shapes);
  // a stroke points at a cell when it comes within 8 screen pixels
  const described = describeShapes(shapes, view.sketchCells(), 8 / view.view().scale);
  const draft: CommentDraft = {
    kind: "area",
    page: view.page + 1,
    pageName: view.pageName,
    pageId: view.pageId,
    cells: view.describe(described.ids),
    rect: roundRect(rect),
    image: null,
    preview: null,
    sketch: shapes,
    shapes: described.shapes,
  };
  composer.open(state.active, draft, { text, shot: view.screenshot(rect, shapes) });
  return true;
}

/** Keys of the sketch tool. Returns true if the key was handled. */
function sketchKey(e: KeyboardEvent, view: DiagramView): boolean {
  const s = view.sketch;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" && !e.altKey) {
    // undo takes back strokes first, then diagram edits
    if (e.shiftKey ? !s.canRedo : !s.canUndo) return false;
    if (e.shiftKey) s.redo();
    else s.undo();
    return true;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return false;
  if (e.key === "Tab") {
    const i = SHAPE_TYPES.indexOf(sketchShape);
    const n = SHAPE_TYPES.length;
    setSketchShape(SHAPE_TYPES[(i + (e.shiftKey ? -1 : 1) + n) % n] ?? "pen");
    return true;
  }
  if (!s.pending) return false;
  if (e.key === "Escape") {
    s.clear();
    return true;
  }
  if (e.key === "Enter") return commentSketch();
  if (e.key.length === 1 && e.key !== " ") return commentSketch(e.key);
  return false;
}

/** Comment on the selection; without one, pick shapes with the comment tool. */
function commentOnSelection(): void {
  const view = activeView();
  if (!view || state.active === null) return;
  const draft = cellDraft(view);
  if (draft) composer.open(state.active, draft);
  else setTool("comment");
}

function focusComment(c: Comment): void {
  const view = activeView();
  if (!view) return;
  const page = c.pageId === null ? -1 : view.pageIndexOf(c.pageId);
  if (page >= 0 && view.page !== page) view.showPage(page, true);
  if (page < 0 && c.kind !== "general") return; // the page was deleted
  if (c.kind === "cells") view.setSelection(c.cells.map((x) => x.id));
  else if (c.rect) view.flashRect(c.rect);
}

// ---- editing ----

/** System clipboard via Tauri (no permission prompts), the browser's otherwise. */
const clipboard: Clipboard = isDesktop
  ? {
      read: async () => (await import("@tauri-apps/plugin-clipboard-manager")).readText(),
      write: async (t) => (await import("@tauri-apps/plugin-clipboard-manager")).writeText(t),
    }
  : { read: () => navigator.clipboard.readText(), write: (t) => navigator.clipboard.writeText(t) };

const actions = new EditActions(() => activeView(), clipboard);
actions.onMessage = (m) => toast(m);
const autosave = new Autosave(
  (doc) => views.get(doc),
  (m) => toast(m, "error"),
);
const format = new FormatPanel(byId("format"), {
  view: () => activeView(),
  actions,
  editStyle: () => editStyle(),
});
const styleBar = new StyleBar(byId("edit-toolbar"), {
  actions,
  graph: () => activeView()?.graph ?? null,
  comment: () => commentOnSelection(),
});
actions.onDefaultsChange = () => styleBar.render();

let formatQueued = false;
/** Re-render format panel and style bar (batched per frame unless forced). */
function refreshFormat(force = false): void {
  if (force) {
    format.render(true);
    styleBar.render();
    return;
  }
  if (formatQueued) return;
  formatQueued = true;
  requestAnimationFrame(() => {
    formatQueued = false;
    format.render();
    styleBar.render();
  });
}

function editContext(view: DiagramView): EditContext {
  return {
    actions,
    view,
    save: () => state.active !== null && void autosave.flush(state.active),
    editStyle,
    comment: commentOnSelection,
    commentArea: () => setTool("comment-area"),
    message: openMessage,
  };
}

function editStyle(): void {
  const cells = activeView()?.graph.getSelectionCells() ?? [];
  const first = cells[0];
  if (!first) return;
  editStyleDialog(first.style ?? "", (style) => actions.replaceStyle(style, cells));
}

// ---- tools ----

let tool: ToolId = "select";
/** The sketch tool's shape. */
let sketchShape: ShapeType = "pen";
/** Keep the tool after drawing / commenting. */
let toolLocked = false;

const HINTS: Record<string, string> = {
  hand: "Drag to move the view",
  comment: "Click a shape to comment for the agent · ⇧-click adds more shapes",
  "comment-area": "Drag a rectangle around what you want to comment on",
};

function sketchHint(): string {
  return `Sketch · ${SHAPE_NAMES[sketchShape]}: draw for the agent, then type to comment · ⇥ switches shape · ⌘Z takes back a stroke`;
}

function commentToolOf(id: ToolId): CommentTool | null {
  if (id === "comment-sketch") return "sketch";
  return id === "comment" ? "cell" : id === "comment-area" ? "area" : null;
}

function applyTool(view: DiagramView): void {
  const draw = DRAW_TOOLS.find((t) => t.id === tool) ?? null;
  view.setTool({ draw, pan: tool === "hand", comment: commentToolOf(tool) });
  view.setSketchShape(sketchShape);
}

function setTool(id: ToolId): void {
  tool = id;
  for (const v of views.values()) applyTool(v);
  if (DRAW_TOOLS.some((t) => t.id === id) || id === "comment-area" || id === "comment-sketch")
    activeView()?.graph.clearSelection();
  renderTools();
  updateHint();
}

function setSketchShape(shape: ShapeType): void {
  sketchShape = shape;
  for (const v of views.values()) v.setSketchShape(shape);
  renderTools();
  updateHint();
}

function renderTools(): void {
  renderToolbox(tool, toolLocked, sketchShape, {
    select: setTool,
    lock: toggleLock,
    message: openMessage,
    shape: setSketchShape,
  });
}

function toggleLock(): void {
  toolLocked = !toolLocked;
  renderTools();
}

function updateHint(): void {
  const draw = DRAW_TOOLS.find((t) => t.id === tool);
  if (!activeView() || composer.isOpen) showHint(null);
  else if (draw) showHint(`${draw.name}: drag to draw · click for the default size · ⇧ keeps proportions`);
  else if (tool === "comment-sketch") showHint(sketchHint());
  else showHint(HINTS[tool] ?? null);
}

// ---- views ----

function createView(id: number): DiagramView {
  const view = new DiagramView(byId("views"));
  view.insets = { left: 96, top: 56 };
  applyTool(view);
  view.onSelectionChange = () => {
    if (state.active !== id) return;
    composer.retarget(cellDraft(view));
    refreshFormat(true);
  };
  view.onPageChange = (i) => {
    void backend.setView(id, i + 1).catch(() => {});
    render();
  };
  view.onEdit = (cells) => {
    autosave.edited(id, cells);
    if (state.active === id) refreshFormat();
  };
  view.onPagesChange = () => render();
  view.onUndoChange = () => styleBar.render();
  view.onDraw = (d) => {
    // switch tools first: switching ends text editing, and the text tool starts it
    if (!toolLocked) setTool("select");
    actions.draw(d);
  };
  view.onArea = (rect) => openArea(id, view, rect);
  view.sketch.onComment = () => commentSketch();
  view.onCommentCell = (cell, additive) => {
    if (!cell) {
      view.setSelection([]);
      return;
    }
    const sel = view.selected;
    view.setSelection(
      additive ? (sel.includes(cell) ? sel.filter((c) => c !== cell) : [...sel, cell]) : [cell],
    );
    const draft = cellDraft(view);
    if (draft && !composer.isOpen) composer.open(id, draft);
  };
  view.onZoom = (scale) => {
    if (state.active === id) byId("zoom-label").textContent = `${Math.round(scale * 100)}%`;
  };
  views.set(id, view);
  return view;
}

/**
 * Show the file's current state. With `unchanged`, the load is skipped (and
 * becomes a conflict) when the user edited while it was being read.
 */
function loadDoc(id: number, reload: boolean, unchanged?: () => boolean): Promise<void> {
  const run = async () => {
    const view = views.get(id) ?? createView(id);
    try {
      const { xml, version } = await backend.readDiagram(id);
      if (unchanged && !unchanged()) {
        setSave(id, "conflict");
        return;
      }
      view.load(xml, reload && view.pageCount > 0);
      setSave(id, "saved", version);
    } catch (e) {
      toast(`Could not show the diagram: ${e}`, "error");
    }
    render();
  };
  const p = (loading.get(id) ?? Promise.resolve()).then(run);
  loading.set(id, p);
  return p;
}

// ---- rendering ----

const SAVE_LABELS: Record<string, string> = {
  saved: "Saved",
  dirty: "Unsaved changes",
  saving: "Saving…",
  conflict: "Not saved — conflict",
  error: "Not saved",
};

function render(): void {
  const doc = activeDoc();
  const hasDocs = state.docs.size > 0;
  byId("empty").classList.toggle("hidden", hasDocs);
  for (const id of ["dock", "toolbox", "edit-toolbar"]) byId(id).classList.toggle("hidden", !hasDocs);
  for (const [id, view] of views) view.el.classList.toggle("inactive", id !== state.active);
  renderTabs(
    state,
    (id) => setActive(id),
    (id) => void closeDoc(id),
    tabMenu,
  );
  renderAgentChip(doc?.status ?? null, state.server?.serverError ?? null);
  renderSidebar(doc, state.sidebar, focusComment);
  const formatTab = state.sideTab === "format";
  byId("format").classList.toggle("hidden", !formatTab);
  byId("thread").classList.toggle("hidden", formatTab);
  if (formatTab) byId("side-empty").classList.add("hidden");
  for (const b of Array.from(document.querySelectorAll<HTMLElement>("[data-side]"))) {
    b.classList.toggle("active", b.dataset.side === state.sideTab);
  }
  renderProblem(doc?.status.error ?? null);
  const save = doc?.save ?? "saved";
  const saveEl = byId("save-state");
  saveEl.classList.toggle("hidden", !doc);
  saveEl.dataset.state = save;
  saveEl.textContent = SAVE_LABELS[save] ?? "";
  byId("conflict").classList.toggle("hidden", save !== "conflict");
  const view = activeView();
  if (view && doc) {
    renderPagebar(view.pageNames, view.page, (i) => view.showPage(i, true), {
      menu: (i, x, y) => pageMenu(x, y, view, i, () => void renamePage(view, i)),
      rename: (i) => void renamePage(view, i),
      add: () => view.addPage(),
    });
    byId("zoom-label").textContent = `${Math.round(view.view().scale * 100)}%`;
    view.sketch.setMarks(
      doc.comments
        .filter((c) => c.pageId === view.pageId && c.status !== "resolved")
        .flatMap((c) => (c.sketch ? [{ shapes: c.sketch, status: c.status }] : [])),
    );
    view.setMarks(
      doc.comments
        .filter((c) => c.kind === "cells" && c.pageId === view.pageId && c.status !== "resolved")
        .flatMap((c) =>
          c.cells.map((cell) => ({
            cell: cell.id,
            label: c.id,
            status: c.status,
            onClick: () => focusComment(c),
          })),
        ),
    );
  } else {
    renderPagebar([], 0, () => {});
  }
  document.title = doc ? `drawionotator — ${doc.status.path?.split(/[\\/]/).pop() ?? ""}` : "drawionotator";
}

async function renamePage(view: DiagramView, index: number): Promise<void> {
  const name = await promptText("Rename page", view.pageNames[index] ?? "");
  if (name !== null) view.renamePage(index, name);
}

/** Save pending edits; if that is not possible, ask. Returns whether closing may go on. */
async function settleEdits(id: number): Promise<boolean> {
  if (autosave.isDirty(id) && state.docs.get(id)?.save !== "conflict") await autosave.flush(id);
  if (!autosave.isDirty(id)) return true;
  const name = state.docs.get(id)?.status.path?.split(/[\\/]/).pop() ?? "this diagram";
  const choice = await choose(
    `Unsaved changes in ${name}`,
    state.docs.get(id)?.save === "conflict"
      ? "The file was changed on disk while you were editing."
      : "Your last changes could not be saved.",
    ["Keep my version", "Discard my changes", "Cancel"],
  );
  if (choice === 0) {
    await autosave.flush(id, true);
    return !autosave.isDirty(id);
  }
  if (choice === 1) autosave.discard(id);
  return choice === 1;
}

/** Close a tab (asks about unsaved edits). Returns whether it was closed. */
async function closeDoc(id: number): Promise<boolean> {
  if (!(await settleEdits(id))) return false;
  await backend.closeDocument(id);
  return true;
}

/** Close tabs one by one; stops when the user keeps one open. */
async function closeDocs(ids: number[]): Promise<void> {
  for (const id of ids) {
    if (!(await closeDoc(id))) return;
  }
}

function copyText(text: string, what: string): void {
  clipboard.write(text).then(
    () => toast(`${what} copied`),
    (e) => toast(`Could not copy: ${e}`, "error"),
  );
}

function copyPath(id: number | null): void {
  const path = id === null ? null : state.docs.get(id)?.status.path;
  if (path) copyText(path, "Path");
}

const isWindows = typeof navigator !== "undefined" && /Win/.test(navigator.platform);
const MOD = isMac ? "⌘" : "Ctrl+";
const ALT = isMac ? "⌥" : "Alt+";

/** Right-click on a tab: the classic tab commands. */
function tabMenu(id: number, x: number, y: number): void {
  const path = state.docs.get(id)?.status.path;
  if (!path) return;
  const docs = [...state.docs.keys()];
  const i = docs.indexOf(id);
  const reveal = (how: "folder" | "app") =>
    void backend.revealDocument(id, how).catch((e) => toast(String(e), "error"));
  showMenu(x, y, [
    { label: "Copy path", shortcut: `${ALT}${MOD}C`, action: () => copyPath(id) },
    { label: "Copy file name", action: () => copyText(basename(path), "File name") },
    {
      label: "Copy prompt for the agent",
      action: () => copyText(`Open ${path} in drawionotator`, "Prompt"),
    },
    "-",
    {
      label: isMac ? "Reveal in Finder" : isWindows ? "Reveal in File Explorer" : "Open containing folder",
      action: () => reveal("folder"),
    },
    { label: "Open in default app", action: () => reveal("app") },
    "-",
    { label: "Close", shortcut: `${MOD}W`, action: () => void closeDoc(id) },
    {
      label: "Close others",
      disabled: docs.length < 2,
      action: () => void closeDocs(docs.filter((d) => d !== id)),
    },
    {
      label: "Close tabs to the right",
      disabled: i === docs.length - 1,
      action: () => void closeDocs(docs.slice(i + 1)),
    },
    { label: "Close all", action: () => void closeDocs(docs) },
  ]);
}

let lastActive: number | null = null;
subscribe(() => {
  if (state.active !== lastActive) {
    composer.close();
    lastActive = state.active;
    refreshFormat(true);
  }
  render();
  updateHint();
});

// ---- backend events ----

void on("status", applyStatus);
void on("diagram-opened", ({ doc }) => void loadDoc(doc, views.has(doc)));
void on("diagram-changed", async ({ doc }) => {
  // the agent (or another program) changed the file: reload, unless the user has unsaved edits
  await autosave.settled(doc);
  const editingText = views.get(doc)?.graph.isEditing() ?? false;
  if (autosave.isDirty(doc) || editingText) {
    setSave(doc, "conflict");
    return;
  }
  const edits = autosave.generation(doc);
  await loadDoc(doc, true, () => autosave.generation(doc) === edits);
});
void on("focus", ({ doc }) => setActive(doc));
void on("doc-closed", ({ doc }) => {
  views.get(doc)?.destroy();
  views.delete(doc);
  loading.delete(doc);
});
void on("feedback-delivered", ({ doc, ids }) => markComments(doc, ids, "delivered"));
void on("agent-message", async ({ doc, message, resolved, highlight }) => {
  addMessage(doc, { message, resolved, highlight, createdAt: Date.now() });
  if (message) toast(message, "agent", 7000);
  await loading.get(doc);
  const view = views.get(doc);
  if (!view || highlight.length === 0) return;
  const pages = highlight.map((id) => view.pageOf(id)).filter((p) => p >= 0);
  const busy = view.graph.isEditing() || composer.isOpen;
  if (pages.length && !pages.includes(view.page) && doc === state.active && !busy)
    view.showPage(pages[0] ?? 0, true);
  view.flash(highlight);
});

// ---- UI controls ----

async function openDialog(): Promise<void> {
  if (!isDesktop) return;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({
    multiple: true,
    filters: [{ name: "draw.io diagram", extensions: ["drawio", "dio", "xml"] }],
  });
  for (const path of Array.isArray(picked) ? picked : picked ? [picked] : []) {
    await backend.openDocument(path).catch((e) => toast(String(e), "error"));
  }
}

byId("btn-open").addEventListener("click", () => void openDialog());
byId("btn-new-tab").addEventListener("click", () => void openDialog());
byId("btn-sidebar").addEventListener("click", toggleSidebar);
byId("zoom-in").addEventListener("click", () => activeView()?.zoomBy(1.25));
byId("zoom-out").addEventListener("click", () => activeView()?.zoomBy(0.8));
byId("zoom-label").addEventListener("click", () => activeView()?.fit());
for (const b of Array.from(document.querySelectorAll<HTMLElement>("[data-side]"))) {
  b.addEventListener("click", () => setSideTab(b.dataset.side as "format" | "conversation"));
}
byId("conflict-reload").addEventListener("click", () => {
  const doc = state.active;
  if (doc === null) return;
  autosave.discard(doc);
  void loadDoc(doc, true);
});
byId("conflict-keep").addEventListener("click", () => {
  if (state.active !== null) void autosave.flush(state.active, true);
});

// WebKit keeps focus in a field when the canvas is clicked: release it, so the
// field commits and keyboard shortcuts reach the diagram again
byId("views").addEventListener(
  "pointerdown",
  () => {
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      active.matches("input, select, textarea") &&
      !active.closest(".diagram")
    ) {
      active.blur();
    }
  },
  true,
);

byId("views").addEventListener("contextmenu", (e) => {
  const view = activeView();
  if (!view || state.active === null) return;
  e.preventDefault();
  const g = view.graph;
  const r = view.el.getBoundingClientRect();
  const cell = g.getCellAt(e.clientX - r.left, e.clientY - r.top);
  const model = g.getModel();
  if (cell && cell !== model.root && !model.isLayer(cell)) {
    if (!g.getSelectionCells().includes(cell)) g.setSelectionCell(cell);
  } else {
    g.clearSelection();
  }
  editMenu(e.clientX, e.clientY, editContext(view));
});

if (isDesktop) {
  // quitting or closing the window: save what is pending, ask about the rest
  void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => {
    const win = getCurrentWindow();
    void win.onCloseRequested(async (e) => {
      const dirty = [...state.docs.keys()].filter((id) => autosave.isDirty(id));
      if (dirty.length === 0) return;
      e.preventDefault();
      for (const id of dirty) {
        if (!(await settleEdits(id))) return;
      }
      await win.destroy();
    });
  });
  void import("@tauri-apps/api/webview").then(({ getCurrentWebview }) =>
    getCurrentWebview().onDragDropEvent((e) => {
      document.body.classList.toggle("dropping", e.payload.type === "over" || e.payload.type === "enter");
      if (e.payload.type === "drop") {
        for (const path of e.payload.paths) {
          void backend.openDocument(path).catch((err) => toast(String(err), "error"));
        }
      }
    }),
  );
}

window.addEventListener(
  "keydown",
  (e) => {
    // typed while draw.io's text editor is starting (even if it already has focus)
    if (actions.typeAhead(e)) {
      e.preventDefault();
      e.stopPropagation();
    }
  },
  true,
);

window.addEventListener("keydown", (e) => {
  // WebKit navigates back on Backspace in a select box: the app has no "back"
  if (e.key === "Backspace" && e.target instanceof HTMLSelectElement) e.preventDefault();
  if (e.defaultPrevented || isEditing(e.target) || document.querySelector(".dialog-backdrop")) return;
  const mod = e.metaKey || e.ctrlKey;
  const view = activeView();
  if (mod) {
    const k = e.key.toLowerCase();
    const docs = [...state.docs.keys()];
    let used = true;
    if (e.altKey && e.code === "KeyC") copyPath(state.active);
    else if (k === "o") void openDialog();
    else if (k === "w" && state.active !== null) void closeDoc(state.active);
    else if (/^[1-9]$/.test(k) && docs[Number(k) - 1] !== undefined) setActive(docs[Number(k) - 1] as number);
    else if (k === "0") view?.fit();
    else if (k === "=" || k === "+") view?.zoomBy(1.25);
    else if (k === "-") view?.zoomBy(0.8);
    else if (k === "\\") toggleSidebar();
    else used = false;
    if (used) {
      e.preventDefault();
      return;
    }
  }
  if (!view || state.active === null || view.graph.isEditing()) return;
  if (tool === "comment-sketch" && !composer.isOpen && sketchKey(e, view)) {
    e.preventDefault();
    return;
  }

  // tools
  if (!mod && !e.altKey) {
    const k = e.key.toLowerCase();
    const has = view.selected.length > 0;
    let used = true;
    if (k === "c" && e.shiftKey) setTool("comment-area");
    else if (k === "c" && has) commentOnSelection();
    else if (k === "c") setTool("comment");
    else if (e.key === "/") openMessage();
    else if (k === "p") setTool("comment-sketch");
    else if (k === "v") setTool("select");
    else if (k === "h") setTool("hand");
    else if (k === "q") toggleLock();
    else if (e.key === "Escape" && tool !== "select") setTool("select");
    else if (e.key === "PageDown" && view.page < view.pageCount - 1) view.showPage(view.page + 1, true);
    else if (e.key === "PageUp" && view.page > 0) view.showPage(view.page - 1, true);
    else {
      const draw = e.shiftKey ? undefined : DRAW_TOOLS.find((t) => t.key === k);
      if (draw) setTool(draw.id);
      else used = false;
    }
    if (used) {
      hideConnect();
      e.preventDefault();
      return;
    }
  }
  if (editKey(e, editContext(view))) e.preventDefault();
});

// ---- start ----

async function start(): Promise<void> {
  if (!isDesktop) {
    const { startDemo } = await import("./demo");
    await startDemo();
  }
  info = await backend.appInfo().catch(() => null);
  applyStatus(await backend.getStatus());
  await Promise.all([...state.docs.keys()].map((id) => loadDoc(id, false)));
  setTool("select");
  render();
  refreshFormat(true);
}

void start();
