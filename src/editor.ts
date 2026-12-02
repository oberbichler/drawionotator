/**
 * Editing commands in the spirit of draw.io's Actions: everything the
 * style bar, the format panel, the context menu and the keyboard can do to the
 * diagram of a `DiagramView`. All changes go through the graph
 * model, so they are undoable and end up in the file via autosave.
 */
import { type DefaultKey, type StyleDefaults, styleFor } from "./lib/tools";
import { randomId } from "./lib/xml";

import type { DiagramView, DrawResult } from "./viewer";

const DEFAULTS_KEY = "drawionotator.styleDefaults";

function loadDefaults(): StyleDefaults {
  try {
    return JSON.parse(localStorage.getItem(DEFAULTS_KEY) ?? "{}") as StyleDefaults;
  } catch {
    return {};
  }
}

/** Text clipboard: the system clipboard where possible, else in-memory. */
export interface Clipboard {
  read(): Promise<string>;
  write(text: string): Promise<void>;
}

export type Align = "left" | "center" | "right" | "top" | "middle" | "bottom";

export class EditActions {
  private pasteCount = 0;
  /** Text typed on a selected shape before draw.io's editor took focus. */
  private pending: string | null = null;
  private lastCopy = "";

  /** Style of newly drawn shapes, set in the style bar while nothing is selected. */
  readonly defaults: StyleDefaults = loadDefaults();
  /** The defaults changed (nothing selected while styling). */
  onDefaultsChange: () => void = () => {};
  /** Tell the user why a command did less than asked. */
  onMessage: (message: string) => void = () => {};

  constructor(
    private readonly view: () => DiagramView | undefined,
    private readonly clipboard: Clipboard,
  ) {}

  // ---- style bar: the selection's style, or the defaults for new shapes ----

  /** Value of `key` for the style bar. */
  styleValue(key: string): string | undefined {
    const g = this.g;
    const cell = g?.getSelectionCell();
    if (g && cell) {
      const v = (g.getCurrentCellStyle(cell) as Record<string, unknown>)[key];
      return v === undefined || v === null ? undefined : String(v);
    }
    const d = this.defaults[key as DefaultKey];
    return d === null ? undefined : d;
  }

  /** Set style keys on the selection, or (nothing selected) as defaults for new shapes. */
  applyStyle(values: Record<string, string | null>, cells = this.cells()): void {
    if (cells.length > 0) {
      this.setStyles(values, cells);
      return;
    }
    for (const [k, v] of Object.entries(values)) this.defaults[k as DefaultKey] = v;
    this.onDefaultsChange();
    try {
      localStorage.setItem(DEFAULTS_KEY, JSON.stringify(this.defaults));
    } catch {
      // defaults are a convenience; without storage they last for the session
    }
  }

  // ---- drawing ----

  /** Create what the user drew with a tool. Returns the new cell. */
  draw(d: DrawResult): MxCell | null {
    const view = this.view();
    const g = this.g;
    if (!view || !g) return null;
    const tool = d.tool;
    const style = styleFor(tool, this.defaults);
    let cell: MxCell | null = null;
    if (tool.kind === "edge") {
      const from: [number, number] = d.source ? d.from : [g.snap(d.from[0]), g.snap(d.from[1])];
      let to: [number, number] = d.click ? [from[0] + tool.w, from[1]] : d.to;
      if (!d.target) to = [g.snap(to[0]), g.snap(to[1])];
      this.batch((graph) => {
        const geo = new mxGeometry();
        geo.relative = true;
        if (!d.source) geo.setTerminalPoint(new mxPoint(from[0], from[1]), true);
        if (!d.target) geo.setTerminalPoint(new mxPoint(to[0], to[1]), false);
        const edge = new mxCell("", geo, style);
        edge.setEdge(true);
        cell = graph.addCell(edge, graph.getDefaultParent(), null, d.source, d.target);
      });
    } else {
      let [x, y, w, h] = d.rect;
      if (d.click || w < 8 || h < 8) {
        [x, y, w, h] = [d.from[0] - tool.w / 2, d.from[1] - tool.h / 2, tool.w, tool.h];
      }
      const gs = g.gridSize;
      [x, y] = [g.snap(x), g.snap(y)];
      [w, h] = [Math.max(gs, g.snap(w)), Math.max(gs, g.snap(h))];
      // drawn inside a container (swimlane): it becomes its child
      const container = this.containerAt(view, x + w / 2, y + h / 2);
      const origin = container ? view.cellBounds(container) : null;
      this.batch((graph) => {
        const parent = container ?? graph.getDefaultParent();
        cell = graph.insertVertex(
          parent,
          null,
          tool.value ?? "",
          x - (origin?.[0] ?? 0),
          y - (origin?.[1] ?? 0),
          w,
          h,
          style,
        );
      });
    }
    if (cell) {
      g.setSelectionCell(cell);
      // the placeholder stays selected, so typing replaces it
      if (tool.kind === "text") this.editText();
    }
    return cell;
  }

  /** Innermost container (swimlane or `container=1`) at a diagram point. */
  private containerAt(view: DiagramView, x: number, y: number): MxCell | null {
    const g = view.graph;
    const v = view.view();
    let cell = view.vertexAt((x + v.tx) * v.scale, (y + v.ty) * v.scale);
    const model = g.getModel();
    while (cell && cell !== model.root && !model.isLayer(cell)) {
      const st = g.getCurrentCellStyle(cell) as Record<string, unknown>;
      if (g.isSwimlane(cell) || String(st.container) === "1") return cell;
      cell = model.getParent(cell);
    }
    return null;
  }

  private get g(): MxGraph | null {
    return this.view()?.graph ?? null;
  }

  cells(): MxCell[] {
    return this.g?.getSelectionCells() ?? [];
  }

  /** Run changes as one undoable step. */
  batch(fn: (g: MxGraph, model: MxGraphModel) => void): void {
    const g = this.g;
    if (!g) return;
    const model = g.getModel();
    model.beginUpdate();
    try {
      fn(g, model);
    } finally {
      model.endUpdate();
    }
  }

  // ---- history ----

  canUndo(): boolean {
    return this.view()?.undo.canUndo() ?? false;
  }

  canRedo(): boolean {
    return this.view()?.undo.canRedo() ?? false;
  }

  undo(): void {
    const g = this.g;
    if (g?.isEditing()) g.stopEditing(false);
    this.view()?.undo.undo();
  }

  redo(): void {
    this.view()?.undo.redo();
  }

  // ---- selection & structure ----

  selectAll(kind?: "vertices" | "edges"): void {
    const g = this.g;
    if (!g) return;
    if (kind === "vertices") g.selectVertices();
    else if (kind === "edges") g.selectEdges();
    else g.selectAll(g.getDefaultParent());
  }

  delete(withConnections = false): void {
    const g = this.g;
    const cells = this.cells();
    if (!g || cells.length === 0) return;
    g.deleteCells(g.getDeletableCells(g.addAllEdges(cells)), withConnections);
  }

  duplicate(): void {
    const g = this.g;
    if (!g || this.cells().length === 0) return;
    g.setSelectionCells(g.duplicateCells());
  }

  /** Group the selection. Like draw.io, only cells sharing a parent (container) are grouped together. */
  group(): void {
    const g = this.g;
    const selected = this.cells();
    if (!g || selected.length < 2) return;
    const cells = g.getCellsForGroup(selected);
    if (cells.length < 2) {
      this.onMessage("Only shapes in the same container can be grouped");
      return;
    }
    const group = g.createGroupCell(cells);
    group.id = randomId(); // like every new cell: unique across pages, never a counter like "2"
    g.setSelectionCell(g.groupCells(group, 0, cells));
    if (cells.length < selected.length) {
      this.onMessage(`Grouped ${cells.length} of ${selected.length}: the others are in another container`);
    }
  }

  ungroup(): void {
    const g = this.g;
    if (!g || this.cells().length === 0) return;
    g.setSelectionCells(g.ungroupCells());
  }

  toFront(): void {
    this.g?.orderCells(false);
  }

  toBack(): void {
    this.g?.orderCells(true);
  }

  /** Arrow keys: nudge by 1 px, with Shift by the grid size. */
  nudge(dx: number, dy: number, grid: boolean): void {
    const g = this.g;
    const cells = g?.getMovableCells(this.cells()) ?? [];
    if (!g || cells.length === 0) return;
    const step = grid ? g.gridSize : 1;
    g.moveCells(cells, dx * step, dy * step);
  }

  align(how: Align): void {
    const g = this.g;
    if (!g) return;
    const map: Record<Align, string> = {
      left: mxConstants.ALIGN_LEFT,
      center: mxConstants.ALIGN_CENTER,
      right: mxConstants.ALIGN_RIGHT,
      top: mxConstants.ALIGN_TOP,
      middle: mxConstants.ALIGN_MIDDLE,
      bottom: mxConstants.ALIGN_BOTTOM,
    };
    g.alignCells(map[how]);
  }

  distribute(horizontal: boolean): void {
    this.g?.distributeCells(horizontal);
  }

  /** Start editing the label (`text` replaces it, like typing on a selected shape in draw.io). */
  editText(text?: string): void {
    const g = this.g;
    const cell = g?.getSelectionCell();
    if (!g || !cell) return;
    g.startEditingAtCell(cell);
    // draw.io focuses its editor asynchronously: keep what is typed meanwhile
    // (with `text`, it replaces the label; otherwise typing replaces the selected label)
    this.pending = text ?? "";
    this.flushPending(g, 0);
  }

  /** A key typed while the text editor is starting. Returns whether it was taken. */
  typeAhead(e: KeyboardEvent): boolean {
    if (this.pending === null || e.metaKey || e.ctrlKey) return false;
    if (e.key.length === 1) this.pending += e.key;
    else if (e.key === "Backspace") this.pending = this.pending.slice(0, -1);
    else return false;
    return true;
  }

  private flushPending(g: MxGraph, tries: number): void {
    const input = g.cellEditor?.textarea as HTMLElement | undefined;
    if (!g.isEditing() || tries > 50) {
      this.pending = null;
      return;
    }
    // wait until the editor has focus and draw.io has selected its text
    // (WebKit focuses at once but selects a moment later)
    if (!input || document.activeElement !== input || tries < 5) {
      window.setTimeout(() => this.flushPending(g, tries + 1), 10);
      return;
    }
    const text = this.pending ?? "";
    this.pending = null;
    document.execCommand("selectAll", false);
    if (text) document.execCommand("insertText", false, text);
  }

  // ---- style ----

  setStyle(key: string, value: string | null, cells = this.cells()): void {
    const g = this.g;
    if (!g || cells.length === 0) return;
    g.setCellStyles(key, value, cells);
  }

  /** Several keys at once, one undo step. */
  setStyles(values: Record<string, string | null>, cells = this.cells()): void {
    this.batch((g) => {
      for (const [k, v] of Object.entries(values)) g.setCellStyles(k, v, cells);
    });
  }

  toggleFontFlag(flag: number, cells = this.cells()): void {
    const g = this.g;
    if (!g || cells.length === 0) return;
    g.toggleCellStyleFlags(mxConstants.STYLE_FONTSTYLE, flag, cells);
  }

  /** Replace the raw style of the selected cells (Edit Style). */
  replaceStyle(style: string, cells = this.cells()): void {
    this.batch((_g, model) => {
      for (const c of cells) model.setStyle(c, style);
    });
  }

  /** Set one geometry field of the selected vertices. */
  setGeometry(field: "x" | "y" | "width" | "height", value: number, cells = this.cells()): void {
    if (!Number.isFinite(value)) return;
    this.batch((_g, model) => {
      for (const c of cells) {
        const geo = model.getGeometry(c);
        if (!geo || geo.relative || c.isEdge()) continue;
        const next = geo.clone();
        next[field] = field === "width" || field === "height" ? Math.max(1, value) : value;
        model.setGeometry(c, next);
      }
    });
  }

  // ---- clipboard (draw.io compatible: `<mxGraphModel>` XML as text) ----

  async copy(cut = false): Promise<void> {
    const g = this.g;
    const cells = this.cells();
    if (!g || cells.length === 0) return;
    const exportable = g.getExportableCells(g.model.getTopmostCells(cells));
    const xml = mxUtils.getXml(g.encodeCells(exportable));
    this.lastCopy = xml;
    this.pasteCount = 0;
    await this.clipboard.write(xml).catch(() => {});
    if (cut) this.delete(true);
  }

  async paste(): Promise<void> {
    const g = this.g;
    if (!g) return;
    const text = (await this.clipboard.read().catch(() => "")) || this.lastCopy;
    if (!text.trim()) return;
    const model = parseClipboardModel(text);
    if (model) {
      const own = text === this.lastCopy;
      this.pasteCount = own ? this.pasteCount + 1 : 0;
      const d = own ? g.gridSize * this.pasteCount : 0;
      const cells = g.importGraphModel(model, d, d);
      g.setSelectionCells(cells ?? []);
      return;
    }
    // plain text becomes a text shape in the middle of the view
    const view = this.view();
    if (!view) return;
    const [cx, cy] = view.viewCenter();
    let cell: MxCell | null = null;
    this.batch((graph) => {
      const value = mxUtils.htmlEntities(text.trim(), false).replace(/\n/g, "<br>");
      cell = graph.insertVertex(
        graph.getDefaultParent(),
        null,
        value,
        g.snap(cx - 100),
        g.snap(cy - 20),
        200,
        40,
        "text;html=1;align=left;verticalAlign=top;whiteSpace=wrap;",
      );
    });
    if (cell) g.setSelectionCell(cell);
  }
}

/** Cells from clipboard text in any of draw.io's formats (plain, URI-encoded or compressed XML). */
export function parseClipboardModel(text: string): Element | null {
  let xml = text.trim();
  try {
    if (xml.startsWith("%3C")) xml = decodeURIComponent(xml);
    else if (!xml.startsWith("<") && /^[A-Za-z0-9+/=\s]+$/.test(xml)) xml = Graph.decompress(xml);
  } catch {
    return null;
  }
  if (!xml.startsWith("<mx")) return null;
  try {
    const root = mxUtils.parseXml(xml).documentElement;
    if (root.nodeName === "mxGraphModel") return root;
    if (root.nodeName === "mxfile") {
      const d = root.getElementsByTagName("diagram")[0];
      return d ? Editor.parseDiagramNode(d) : null;
    }
  } catch {
    return null;
  }
  return null;
}
