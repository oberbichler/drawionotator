/**
 * Renders a draw.io diagram with draw.io's own `Graph` (from the bundled
 * viewer build) and handles pointer interaction on the canvas.
 *
 * The graph behaves like draw.io (select, move, resize, connect, edit text,
 * undo). On top come the drawing tools (drag to draw a shape or line) and the
 * comment tools (click a shape / drag an area to comment for the agent).
 * Edits are written back into the file document, which `serialize()` turns
 * into the `.drawio` file again.
 */
import type { CellRef } from "./lib/comments";
import { fitView, intersects, type Rect, span, toDiagram, toScreen, type View, zoomAt } from "./lib/geometry";
import { type Point, type Shape, type ShapeType, type SketchCell, STROKE_PX } from "./lib/sketch";
import { type DrawTool, dragRect, lineEnd } from "./lib/tools";
import { prettyXml, randomId } from "./lib/xml";
import { paintShapes, SketchLayer } from "./sketch";

export interface Page {
  /** The `<diagram>` element in the file document. */
  diagram: Element;
  id: string | null;
  name: string;
  /** `<mxGraphModel>` (decompressed). */
  model: Element;
}

/** Comment tools: click a shape, or drag an area. */
export type CommentTool = "cell" | "area" | "sketch";

export interface Mark {
  cell: string;
  label: string;
  status: string;
  onClick: () => void;
}

/** A shape or line the user drew (diagram units). */
export interface DrawResult {
  tool: DrawTool;
  /** Bounds for shapes. */
  rect: Rect;
  from: [number, number];
  to: [number, number];
  /** Placed with a click (no drag): use the tool's default size. */
  click: boolean;
  /** Shapes the line starts / ends on (it connects to them). */
  source: MxCell | null;
  target: MxCell | null;
}

export interface Screenshot {
  image: string;
  preview: string;
  /** The area without the sketch painted on top (sketches only). */
  clean?: string;
}

const FLASH_COLOR = "#16a34a";
const PREVIEW_SIDE = 640;
const MAX_SIDE = 2400;
const EMPTY_MODEL =
  '<mxGraphModel grid="1" gridSize="10"><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel>';

/**
 * Parse a .drawio file into its document and pages (handles compressed pages;
 * a bare `<mxGraphModel>` file is wrapped into an `<mxfile>`).
 */
export function parseFile(xml: string): { doc: Document; pages: Page[] } {
  let doc = mxUtils.parseXml(xml);
  if (doc.documentElement.nodeName === "mxGraphModel") {
    const model = doc.documentElement;
    doc = mxUtils.parseXml('<mxfile><diagram id="page-1" name="Page-1"/></mxfile>');
    doc.documentElement.firstElementChild?.append(doc.importNode(model, true));
  }
  const pages: Page[] = [];
  for (const d of Array.from(doc.documentElement.getElementsByTagName("diagram"))) {
    const model = Editor.parseDiagramNode(d);
    if (model) {
      pages.push({
        diagram: d,
        id: d.getAttribute("id"),
        name: d.getAttribute("name") ?? `Page-${pages.length + 1}`,
        model,
      });
    }
  }
  return { doc, pages };
}

/** HTML label → plain text, without ever running the HTML. */
export function plainText(label: string): string {
  if (!/[<&]/.test(label)) return label.trim();
  const html = label.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(div|p|li|h\d)>/gi, "\n");
  const text = new DOMParser().parseFromString(html, "text/html").body.textContent ?? "";
  return text
    .split("\n")
    .map((l) => l.replace(/\u00a0/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

/**
 * draw.io draws shape shadows with a CSS `filter: drop-shadow()` on SVG
 * elements, which WebKit (the app's web view on macOS) does not render. Use an
 * SVG `<filter>` instead — it renders everywhere and looks the same.
 */
function installSvgShadows(): void {
  const proto = mxShape.prototype as {
    updateSvgFilters: (this: ShadowShape, scale: number) => void;
    svgShadowsInstalled?: boolean;
  };
  if (proto.svgShadowsInstalled) return;
  proto.svgShadowsInstalled = true;
  const css = proto.updateSvgFilters;
  proto.updateSvgFilters = function (scale: number) {
    const node = this.node;
    const svg = node?.ownerSVGElement;
    if (!node || !svg) {
      css.call(this, scale);
      return;
    }
    node.style.filter = "";
    if (this.isShadowEnabled())
      node.setAttribute("filter", `url(#${shadowFilter(svg, this.getShadowStyle(), scale)})`);
    else node.removeAttribute("filter");
  };
}

interface ShadowShape {
  node: SVGElement | null;
  isShadowEnabled(): boolean;
  getShadowStyle(): { dx: number; dy: number; blur: number; color: string; opacity: number };
}

/** Id of a (shared) drop shadow filter in `svg`'s defs, created on first use. */
export function shadowFilter(
  svg: SVGSVGElement,
  s: { dx: number; dy: number; blur: number; color: string; opacity: number },
  scale: number,
): string {
  const round = (n: number) => Math.round(Number(n) * scale * 100) / 100;
  const color = /^#[0-9a-f]{3,8}$/i.test(String(s.color)) ? String(s.color) : "#000000";
  const parts = [round(s.dx), round(s.dy), round(s.blur), color.slice(1), Math.round(Number(s.opacity))];
  const id = `dn-shadow-${parts.join("-").replace(/[^\w-]/g, "_")}`;
  if (svg.querySelector(`#${id}`)) return id;
  const ns = "http://www.w3.org/2000/svg";
  let defs = svg.querySelector("defs");
  if (!defs) {
    defs = document.createElementNS(ns, "defs");
    svg.prepend(defs);
  }
  const filter = document.createElementNS(ns, "filter");
  filter.id = id;
  for (const [k, v] of [
    ["x", "-50%"],
    ["y", "-50%"],
    ["width", "200%"],
    ["height", "200%"],
  ])
    filter.setAttribute(k as string, v as string);
  const drop = document.createElementNS(ns, "feDropShadow");
  drop.setAttribute("dx", String(parts[0]));
  drop.setAttribute("dy", String(parts[1]));
  // CSS blur radius = 2 × standard deviation
  drop.setAttribute("stdDeviation", String(round(s.blur) / 2));
  drop.setAttribute("flood-color", color);
  drop.setAttribute("flood-opacity", String(Number(s.opacity) / 100));
  filter.append(drop);
  defs.append(filter);
  return id;
}

/** Focus is in a text field (keys belong to it). */
function isTyping(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest("textarea, input, select, [contenteditable=true]");
}

/** Ids of the cells an mxGraph edit touched. */
function changedIds(edit: { changes?: Array<{ cell?: MxCell; child?: MxCell }> } | null): string[] {
  const ids = new Set<string>();
  for (const c of edit?.changes ?? []) {
    const cell = c.cell ?? c.child;
    if (cell?.id) ids.add(cell.id);
  }
  return [...ids];
}

export class DiagramView {
  readonly el: HTMLElement;
  private readonly canvas: HTMLElement;
  private readonly overlay: HTMLElement;
  /** Sketches for the agent (pending and sent), drawn over the diagram. */
  readonly sketch: SketchLayer;
  /** The grid, drawn as SVG lines below the diagram (minor and major lines from one formula). */
  private readonly gridLayer: SVGSVGElement;
  private readonly gridMinor: SVGPathElement;
  private readonly gridMajor: SVGPathElement;
  readonly graph: MxGraph;
  private file: Document | null = null;
  private pages: Page[] = [];
  private pageIndex = 0;
  private loading = false;
  readonly undo: MxUndoManager;
  private readonly hoverIcons: { reset(): void };
  private spaceDown = false;
  /** Active drawing tool (`null`: select). */
  private drawToolValue: DrawTool | null = null;
  /** The hand tool: left drag pans. */
  private panTool = false;
  private commentToolValue: CommentTool | null = null;
  /** Outline of the shape the comment tool points at. */
  private hoverMark: MxCellHighlight | null = null;
  private hoverCell: MxCell | null = null;
  private marks: Mark[] = [];
  /** Removes window listeners and observers when the view is destroyed. */
  private readonly lifetime = new AbortController();
  private resize: ResizeObserver | null = null;

  onSelectionChange: (ids: string[]) => void = () => {};
  onPageChange: (index: number) => void = () => {};
  /** The area comment tool was dragged (diagram units). */
  onArea: (rect: Rect) => void = () => {};
  /** The comment tool clicked a cell (`null`: empty canvas). */
  onCommentCell: (cell: string | null, additive: boolean) => void = () => {};
  onZoom: (scale: number) => void = () => {};
  /** The user changed the diagram (cells: ids of changed cells; pages: page list changed). */
  onEdit: (ids: string[]) => void = () => {};
  onPagesChange: () => void = () => {};
  onUndoChange: () => void = () => {};
  onDraw: (d: DrawResult) => void = () => {};

  constructor(host: HTMLElement) {
    this.el = document.createElement("div");
    this.el.className = "diagram";
    this.canvas = document.createElement("div");
    this.canvas.className = "diagram-canvas";
    this.overlay = document.createElement("div");
    this.overlay.className = "diagram-overlay";
    this.sketch = new SketchLayer(this.overlay, () => this.view());
    const ns = "http://www.w3.org/2000/svg";
    this.gridLayer = document.createElementNS(ns, "svg");
    this.gridLayer.setAttribute("class", "grid-layer");
    this.gridLayer.setAttribute("aria-hidden", "true");
    this.gridMinor = document.createElementNS(ns, "path");
    this.gridMinor.setAttribute("class", "grid-minor");
    this.gridMajor = document.createElementNS(ns, "path");
    this.gridMajor.setAttribute("class", "grid-major");
    this.gridLayer.append(this.gridMinor, this.gridMajor);
    this.el.append(this.gridLayer, this.canvas, this.overlay);
    // the view is moved by translate, never by scrolling (focusing the text editor would scroll)
    for (const el of [this.el, this.canvas]) {
      el.addEventListener("scroll", () => {
        el.scrollTop = 0;
        el.scrollLeft = 0;
      });
    }
    host.append(this.el);

    installSvgShadows();
    this.graph = new Graph(this.canvas);
    const g = this.graph;
    g.setEnabled(true);
    g.setConnectable(true);
    g.setHtmlLabels(true);
    g.setTooltips(false);
    g.foldingEnabled = false;
    g.gridEnabled = false;
    g.pageVisible = false;
    g.resizeContainer = false;
    g.border = 0;
    g.setPanning(false);
    // a reload replaces the model's root: keep zoom and position (mxGraph resets them by default)
    g.resetViewOnRootChange = false;
    // like draw.io: ⇧-click (and ⌘/Ctrl-click) adds to or removes from the selection
    g.isToggleEvent = (evt: MouseEvent) => evt.shiftKey || (mxClient.IS_MAC ? evt.metaKey : evt.ctrlKey);
    new mxRubberband(g);
    this.hoverIcons = new HoverIcons(g);

    this.undo = new mxUndoManager();
    const remember = (_s: unknown, evt: MxEventObject) => {
      if (!this.loading) this.undo.undoableEditHappened(evt.getProperty("edit"));
    };
    g.getModel().addListener(mxEvent.UNDO, remember);
    g.getView().addListener(mxEvent.UNDO, remember);
    const reselect = (_s: unknown, evt: MxEventObject) => {
      const edit = evt.getProperty("edit") as { changes?: Array<{ cell?: MxCell; child?: MxCell }> };
      const model = g.getModel();
      const cells = changedIds(edit)
        .map((id) => model.getCell(id))
        .filter((c): c is MxCell => c != null && model.contains(c) && (c.isVertex() || c.isEdge()));
      g.setSelectionCells(cells);
      this.onUndoChange();
    };
    this.undo.addListener(mxEvent.UNDO, reselect);
    this.undo.addListener(mxEvent.REDO, reselect);
    this.undo.addListener(mxEvent.ADD, () => this.onUndoChange());
    this.undo.addListener(mxEvent.CLEAR, () => this.onUndoChange());

    g.getModel().addListener(mxEvent.CHANGE, (_s: unknown, evt: MxEventObject) => {
      if (this.loading) return;
      this.layout();
      this.onEdit(changedIds(evt.getProperty("edit")));
    });
    g.getSelectionModel().addListener(mxEvent.CHANGE, () => this.onSelectionChange(this.selected));
    this.installPointer();
  }

  // ---- tools ----

  get drawTool(): DrawTool | null {
    return this.drawToolValue;
  }

  get commentTool(): CommentTool | null {
    return this.commentToolValue;
  }

  /** Activate a drawing tool, the hand, a comment tool or (all empty) plain selection. */
  setTool(t: { draw?: DrawTool | null; pan?: boolean; comment?: CommentTool | null }): void {
    this.drawToolValue = t.draw ?? null;
    this.panTool = t.pan ?? false;
    this.commentToolValue = t.comment ?? null;
    this.el.classList.toggle("drawing", this.drawToolValue !== null || this.commentToolValue === "area");
    this.el.classList.toggle("hand", this.panTool);
    this.el.classList.toggle("commenting", this.commentToolValue === "cell");
    this.el.classList.toggle("sketching", this.commentToolValue === "sketch");
    if (this.commentToolValue !== "sketch") this.sketch.clear();
    this.hoverIcons.reset();
    this.setHover(null);
    if (this.graph.isEditing()) this.graph.stopEditing(false);
  }

  /** The shape the sketch tool draws. */
  setSketchShape(shape: ShapeType): void {
    if (shape !== "text") this.sketch.commitNote();
    this.sketch.shape = shape;
    this.el.classList.toggle("sketch-text", shape === "text");
  }

  private setHover(cell: MxCell | null): void {
    this.hoverMark?.destroy();
    this.hoverMark = null;
    this.hoverCell = cell;
    if (!cell) return;
    this.hoverMark = new mxCellHighlight(this.graph, "#4f46e5", 3);
    this.hoverMark.highlight(this.graph.view.getState(cell));
  }

  /** Any shape or line at a canvas position. */
  private cellAt(x: number, y: number): MxCell | null {
    const model = this.graph.getModel();
    const cell = this.graph.getCellAt(x, y);
    if (!cell || cell === model.root || model.isLayer(cell)) return null;
    return cell;
  }

  /** Topmost shape at a canvas position (lines snap to it). */
  vertexAt(x: number, y: number): MxCell | null {
    const model = this.graph.getModel();
    const cell = this.graph.getCellAt(x, y, null, true, false);
    if (!cell || cell === model.root || model.isLayer(cell) || !cell.isVertex()) return null;
    return cell;
  }

  /** Absolute bounds of a cell in diagram units. */
  cellBounds(cell: MxCell): Rect | null {
    return this.bounds(cell);
  }

  private selectCells(ids: string[]): void {
    const model = this.graph.getModel();
    this.graph.setSelectionCells(ids.map((id) => model.getCell(id)).filter((c): c is MxCell => c != null));
  }

  get pageCount(): number {
    return this.pages.length;
  }

  get page(): number {
    return this.pageIndex;
  }

  get pageNames(): string[] {
    return this.pages.map((p) => p.name);
  }

  get pageName(): string | null {
    return this.pages[this.pageIndex]?.name ?? null;
  }

  /** Load (or reload) the diagram. A reload keeps page, zoom and selection. */
  load(xml: string, reload: boolean): void {
    const previous = this.pages[this.pageIndex];
    const parsed = parseFile(xml);
    this.file = parsed.doc;
    this.pages = parsed.pages;
    let index = 0;
    if (reload && previous) {
      const byId = previous.id ? this.pages.findIndex((p) => p.id === previous.id) : -1;
      const byName = this.pages.findIndex((p) => p.name === previous.name);
      index = byId >= 0 ? byId : byName >= 0 ? byName : Math.min(this.pageIndex, this.pages.length - 1);
    }
    this.showPage(Math.max(0, index), !reload, false);
  }

  /**
   * Show page `index`. Before leaving a page, the graph is written back into
   * it (`commit`); `load` passes `false` because its pages are fresh from disk.
   */
  showPage(index: number, fitView = true, commit = true): void {
    const page = this.pages[index];
    if (!page) return;
    const changed = index !== this.pageIndex;
    if (!changed && commit) {
      // already shown: the graph is newer than the file document, never reload it
      if (fitView) this.fit();
      return;
    }
    // write the page being left back first: pageIndex still points at it
    if (changed && commit) this.commitPage();
    if (changed) this.sketch.clear();
    this.pageIndex = index;
    const model = this.graph.getModel();
    const keep = changed ? [] : this.selected;
    if (this.graph.isEditing()) this.graph.stopEditing(true);
    this.loading = true;
    model.beginUpdate();
    try {
      model.clear();
      // decode from a document of its own: mxCodec resolves ids document-wide,
      // and all pages of the file share ids like "0" and "1"
      const own = mxUtils.parseXml(mxUtils.getXml(page.model)).documentElement;
      new mxCodec(own.ownerDocument).decode(own, model);
    } finally {
      model.endUpdate();
      this.loading = false;
    }
    this.undo.clear();
    this.graph.gridSize = Number(page.model.getAttribute("gridSize")) || 10;
    this.graph.setGridEnabled(page.model.getAttribute("grid") !== "0");
    this.selectCells(keep);
    const bg = page.model.getAttribute("background");
    this.el.style.setProperty("--diagram-bg", bg && bg !== "none" ? bg : "#ffffff");
    if (fitView || changed) this.fit();
    this.setHover(null);
    this.layout();
    if (changed) this.onPageChange(index);
  }

  view(): View {
    const v = this.graph.view;
    return { scale: v.scale, tx: v.translate.x, ty: v.translate.y };
  }

  setView(v: View): void {
    this.graph.view.scaleAndTranslate(v.scale, v.tx, v.ty);
    this.layout();
    this.updateGrid();
    this.onZoom(v.scale);
  }

  /** Bounds of the page's content in diagram units. */
  contentBounds(): Rect | null {
    const b = this.graph.getGraphBounds();
    if (b.width === 0 && b.height === 0) return null;
    const v = this.view();
    return [b.x / v.scale - v.tx, b.y / v.scale - v.ty, b.width / v.scale, b.height / v.scale];
  }

  /** Space taken by floating panels (tool palette, style bar) that fitting keeps free. */
  insets = { left: 0, top: 0 };

  fit(): void {
    const bounds = this.contentBounds() ?? [0, 0, 400, 300];
    const { left, top } = this.insets;
    const v = fitView(bounds, (this.el.clientWidth || 800) - left, (this.el.clientHeight || 600) - top);
    this.setView({ scale: v.scale, tx: v.tx + left / v.scale, ty: v.ty + top / v.scale });
  }

  zoomBy(factor: number, sx = this.el.clientWidth / 2, sy = this.el.clientHeight / 2): void {
    this.setView(zoomAt(this.view(), factor, sx, sy));
  }

  /**
   * draw.io's background grid: a line every grid step, a stronger one every
   * fourth. Drawn as SVG lines at the exact positions of the diagram's grid
   * (CSS background tiles are rounded per layer and drift apart when zoomed).
   */
  private updateGrid(): void {
    const v = this.view();
    const step = this.graph.gridSize;
    const on = this.graph.isGridEnabled() && step * v.scale >= 4;
    this.gridLayer.style.display = on ? "" : "none";
    if (!on) return;
    const w = this.el.clientWidth;
    const h = this.el.clientHeight;
    const lines = (length: number, offset: number, across: number, vertical: boolean): [string, string] => {
      let minor = "";
      let major = "";
      const first = Math.floor(-offset / step);
      const last = Math.ceil((length / v.scale - offset) / step);
      for (let k = first; k <= last; k++) {
        // centre on a device pixel for crisp 1px lines
        const p = Math.round((k * step + offset) * v.scale) + 0.5;
        const seg = vertical ? `M${p} 0V${across}` : `M0 ${p}H${across}`;
        if (((k % 4) + 4) % 4 === 0) major += seg;
        else minor += seg;
      }
      return [minor, major];
    };
    const [minorX, majorX] = lines(w, v.tx, h, true);
    const [minorY, majorY] = lines(h, v.ty, w, false);
    this.gridMinor.setAttribute("d", minorX + minorY);
    this.gridMajor.setAttribute("d", majorX + majorY);
  }

  setGridEnabled(on: boolean): void {
    this.graph.setGridEnabled(on);
    this.currentPage()?.model.setAttribute("grid", on ? "1" : "0");
    this.updateGrid();
    this.onEdit([]);
  }

  setGridSize(size: number): void {
    if (!(size >= 1)) return;
    this.graph.gridSize = size;
    this.currentPage()?.model.setAttribute("gridSize", String(size));
    this.updateGrid();
    this.onEdit([]);
  }

  /** Page background colour (`null`: none). */
  get background(): string | null {
    const bg = this.currentPage()?.model.getAttribute("background");
    return bg && bg !== "none" ? bg : null;
  }

  setBackground(color: string | null): void {
    const page = this.currentPage();
    if (!page) return;
    if (color) page.model.setAttribute("background", color);
    else page.model.removeAttribute("background");
    this.el.style.setProperty("--diagram-bg", color ?? "#ffffff");
    this.onEdit([]);
  }

  /** Centre of the visible area in diagram units (where new shapes go). */
  viewCenter(): [number, number] {
    return toDiagram(this.view(), this.el.clientWidth / 2, this.el.clientHeight / 2);
  }

  /** Diagram point under a client (window) position. */
  diagramPoint(clientX: number, clientY: number): [number, number] {
    const [x, y] = this.local({ clientX, clientY });
    return toDiagram(this.view(), x, y);
  }

  zoomTo(scale: number): void {
    this.zoomBy(scale / this.view().scale);
  }

  private panBy(dx: number, dy: number): void {
    const v = this.view();
    this.setView({ ...v, tx: v.tx + dx / v.scale, ty: v.ty + dy / v.scale });
  }

  /** Screen position relative to the canvas. */
  private local(e: { clientX: number; clientY: number }): [number, number] {
    const r = this.el.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  /**
   * Pointer handling in the capture phase, before draw.io's handlers: panning
   * (space/hand/middle button), drawing tools and comment tools. Everything
   * else (select, move, resize, connect) is draw.io's own.
   */
  private installPointer(): void {
    const el = this.el;
    let pan: [number, number] | null = null;
    const stop = (e: Event) => {
      e.stopPropagation();
      e.preventDefault();
    };

    el.addEventListener(
      "pointerdown",
      (e) => {
        if ((e.target as Element).closest(".mark, .sketch-hint, .sketch-note")) return;
        if (e.button === 1 || (e.button === 0 && (this.spaceDown || this.panTool))) {
          stop(e);
          pan = this.local(e);
          el.setPointerCapture(e.pointerId);
          el.classList.add("panning");
          return;
        }
        if (e.button !== 0) return;
        if (this.drawToolValue) {
          stop(e);
          this.startDraw(e);
        } else if (this.commentToolValue === "area") {
          stop(e);
          this.startArea(e);
        } else if (this.commentToolValue === "sketch") {
          stop(e);
          this.startSketch(e);
        } else if (this.commentToolValue === "cell") {
          stop(e);
          const [x, y] = this.local(e);
          this.onCommentCell(this.cellAt(x, y)?.id ?? null, e.shiftKey || e.metaKey || e.ctrlKey);
        }
      },
      true,
    );
    el.addEventListener(
      "pointermove",
      (e) => {
        if (pan) {
          e.stopPropagation();
          const [x, y] = this.local(e);
          this.panBy(x - pan[0], y - pan[1]);
          pan = [x, y];
        } else if (this.commentToolValue === "cell") {
          e.stopPropagation();
          const [x, y] = this.local(e);
          const cell = this.cellAt(x, y);
          if (cell !== this.hoverCell) this.setHover(cell);
        }
      },
      true,
    );
    const endPan = () => {
      pan = null;
      el.classList.remove("panning");
    };
    el.addEventListener("pointerup", endPan, true);
    el.addEventListener("pointercancel", endPan, true);
    el.addEventListener("pointerleave", () => this.setHover(null));

    const signal = this.lifetime.signal;
    window.addEventListener(
      "keydown",
      (e) => {
        // only the visible view pans, and Space on a focused button still presses it
        const button = e.target instanceof Element && !!e.target.closest("button");
        if (
          e.key === " " &&
          !el.classList.contains("inactive") &&
          !this.graph.isEditing() &&
          !isTyping(e.target) &&
          !button
        ) {
          this.spaceDown = true;
          el.classList.add("space");
          e.preventDefault();
        }
      },
      { signal },
    );
    window.addEventListener(
      "keyup",
      (e) => {
        if (e.key === " ") {
          this.spaceDown = false;
          el.classList.remove("space");
        }
      },
      { signal },
    );

    // links inside HTML labels must never navigate the app away
    el.addEventListener(
      "click",
      (e) => {
        if ((e.target as Element).closest("a")) e.preventDefault();
      },
      true,
    );

    el.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const [x, y] = this.local(e);
        if (e.ctrlKey || e.metaKey) {
          // pinch sends small deltas, a mouse wheel notch ~100: cap the step
          this.zoomBy(Math.exp(-Math.max(-25, Math.min(25, e.deltaY)) * 0.01), x, y);
        } else {
          const k = e.deltaMode === 1 ? 16 : 1;
          this.panBy(-e.deltaX * k, -e.deltaY * k);
        }
      },
      { passive: false },
    );

    // Safari / WKWebView pinch
    let gestureScale = 1;
    el.addEventListener("gesturestart", (e) => {
      e.preventDefault();
      gestureScale = 1;
    });
    el.addEventListener("gesturechange", (e) => {
      e.preventDefault();
      const ge = e as unknown as { scale: number; clientX: number; clientY: number };
      const [x, y] = this.local(ge);
      this.zoomBy(ge.scale / gestureScale, x, y);
      gestureScale = ge.scale;
    });

    this.resize = new ResizeObserver(() => {
      this.layout();
      this.updateGrid();
    });
    this.resize.observe(el);
  }

  /** Area comment tool: drag a rectangle. */
  private startArea(e: PointerEvent): void {
    const el = this.el;
    const [sx, sy] = this.local(e);
    const box = document.createElement("div");
    box.className = "area-box";
    this.overlay.append(box);
    let end: [number, number] = [sx, sy];
    const move = (ev: PointerEvent) => {
      ev.stopPropagation();
      end = this.local(ev);
      const [l, t, w, h] = span(sx, sy, end[0], end[1]);
      Object.assign(box.style, { left: `${l}px`, top: `${t}px`, width: `${w}px`, height: `${h}px` });
    };
    const done = (ev: PointerEvent) => {
      ev.stopPropagation();
      el.removeEventListener("pointermove", move, true);
      el.removeEventListener("pointerup", done, true);
      box.remove();
      const v = this.view();
      const [ax, ay] = toDiagram(v, sx, sy);
      const [bx, by] = toDiagram(v, end[0], end[1]);
      const rect = span(ax, ay, bx, by);
      if (rect[2] * v.scale > 6 && rect[3] * v.scale > 6) this.onArea(rect);
    };
    el.setPointerCapture(e.pointerId);
    el.addEventListener("pointermove", move, true);
    el.addEventListener("pointerup", done, true);
  }

  /** Sketch tool: a stroke, arrow or rectangle follows the pointer; a note is placed where clicked. */
  private startSketch(e: PointerEvent): void {
    const el = this.el;
    const at = (ev: PointerEvent): Point => {
      const [x, y] = this.local(ev);
      return toDiagram(this.view(), x, y);
    };
    if (this.sketch.shape === "text") {
      this.sketch.placeNote(at(e));
      return;
    }
    this.sketch.begin(at(e));
    const move = (ev: PointerEvent) => {
      ev.stopPropagation();
      this.sketch.extend(at(ev));
    };
    const done = (ev: PointerEvent) => {
      ev.stopPropagation();
      el.removeEventListener("pointermove", move, true);
      el.removeEventListener("pointerup", done, true);
      el.removeEventListener("pointercancel", done, true);
      this.sketch.end(ev.type === "pointercancel");
    };
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      // synthetic or already released pointer: drawing works without capture
    }
    el.addEventListener("pointermove", move, true);
    el.addEventListener("pointerup", done, true);
    el.addEventListener("pointercancel", done, true);
  }

  // ---- drawing ----

  private startDraw(e: PointerEvent): void {
    const tool = this.drawToolValue;
    if (!tool) return;
    const el = this.el;
    const [sx, sy] = this.local(e);
    const isEdge = tool.kind === "edge";
    const source = isEdge ? this.vertexAt(sx, sy) : null;
    const marks: MxCellHighlight[] = [];
    const mark = (cell: MxCell | null) => {
      for (const m of marks.splice(0)) m.destroy();
      for (const c of [source, cell]) {
        if (!c) continue;
        const h = new mxCellHighlight(this.graph, "#29b6f2", 3);
        h.highlight(this.graph.view.getState(c));
        marks.push(h);
      }
    };
    mark(null);
    let preview: Element;
    if (isEdge) {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("class", "draw-line");
      const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
      svg.append(line);
      preview = svg;
    } else {
      preview = document.createElement("div");
      preview.className = `draw-box ${tool.id === "ellipse" ? "round" : ""}`;
    }
    this.overlay.append(preview);
    let end: [number, number] = [sx, sy];
    let target: MxCell | null = null;
    let moved = false;

    const move = (ev: PointerEvent) => {
      ev.stopPropagation();
      const [x, y] = this.local(ev);
      if (!moved && Math.hypot(x - sx, y - sy) < 4) return;
      moved = true;
      if (isEdge) {
        end = lineEnd(sx, sy, x, y, ev.shiftKey);
        target = this.vertexAt(x, y);
        if (target === source) target = null;
        mark(target);
        const line = preview.firstElementChild as SVGLineElement;
        line.setAttribute("x1", String(sx));
        line.setAttribute("y1", String(sy));
        line.setAttribute("x2", String(end[0]));
        line.setAttribute("y2", String(end[1]));
      } else {
        end = [x, y];
        const [l, t, w, h] = dragRect(sx, sy, x, y, ev.shiftKey);
        Object.assign((preview as HTMLElement).style, {
          left: `${l}px`,
          top: `${t}px`,
          width: `${w}px`,
          height: `${h}px`,
        });
      }
    };
    const up = (ev: PointerEvent) => {
      ev.stopPropagation();
      el.removeEventListener("pointermove", move, true);
      el.removeEventListener("pointerup", up, true);
      el.removeEventListener("pointercancel", cancel, true);
      preview.remove();
      for (const m of marks) m.destroy();
      const v = this.view();
      const from = toDiagram(v, sx, sy);
      const to = toDiagram(v, end[0], end[1]);
      const [l, t, w, h] = dragRect(sx, sy, end[0], end[1], ev.shiftKey && !isEdge);
      const [rx, ry] = toDiagram(v, l, t);
      this.onDraw({
        tool,
        rect: [rx, ry, w / v.scale, h / v.scale],
        from,
        to,
        click: !moved,
        source,
        target,
      });
    };
    const cancel = () => {
      el.removeEventListener("pointermove", move, true);
      el.removeEventListener("pointerup", up, true);
      el.removeEventListener("pointercancel", cancel, true);
      preview.remove();
      for (const m of marks) m.destroy();
    };
    el.setPointerCapture(e.pointerId);
    el.addEventListener("pointermove", move, true);
    el.addEventListener("pointerup", up, true);
    el.addEventListener("pointercancel", cancel, true);
  }

  // ---- selection, highlights, marks ----

  get selected(): string[] {
    return this.graph.getSelectionCells().map((c) => c.id);
  }

  setSelection(ids: string[]): void {
    this.selectCells(ids);
  }

  // ---- file, pages, saving ----

  private currentPage(): Page | undefined {
    return this.pages[this.pageIndex];
  }

  /** Write the graph's model back into the current page of the file document. */
  private commitPage(): void {
    const page = this.currentPage();
    if (!page || !this.file) return;
    const node = new mxCodec(mxUtils.createXmlDocument()).encode(this.graph.getModel()) as Element;
    for (const a of Array.from(page.model.attributes)) {
      if (!node.hasAttribute(a.name)) node.setAttribute(a.name, a.value);
    }
    node.setAttribute("grid", this.graph.isGridEnabled() ? "1" : "0");
    node.setAttribute("gridSize", String(this.graph.gridSize));
    const imported = this.file.importNode(node, true) as Element;
    page.diagram.replaceChildren(imported);
    page.model = imported;
  }

  /** The whole file as it should be saved (edited pages as plain XML). */
  serialize(): string {
    this.commitPage();
    if (!this.file) return "";
    return `${prettyXml(this.file.documentElement)}\n`;
  }

  addPage(): void {
    if (!this.file) return;
    this.commitPage();
    const names = new Set(this.pages.map((p) => p.name));
    let n = this.pages.length + 1;
    while (names.has(`Page-${n}`)) n += 1;
    const d = this.file.createElement("diagram");
    d.setAttribute("id", randomId());
    d.setAttribute("name", `Page-${n}`);
    d.append(this.file.importNode(mxUtils.parseXml(EMPTY_MODEL).documentElement, true));
    this.file.documentElement.append(d);
    this.pages.push({
      diagram: d,
      id: d.getAttribute("id"),
      name: d.getAttribute("name") ?? "",
      model: d.firstElementChild as Element,
    });
    this.showPage(this.pages.length - 1, true);
    this.pagesChanged();
  }

  duplicatePage(index: number): void {
    const page = this.pages[index];
    if (!page || !this.file) return;
    this.commitPage();
    const d = page.diagram.cloneNode(true) as Element;
    d.setAttribute("id", randomId());
    d.setAttribute("name", `${page.name} (copy)`);
    page.diagram.after(d);
    const model = Editor.parseDiagramNode(d) ?? (d.firstElementChild as Element);
    this.pages.splice(index + 1, 0, {
      diagram: d,
      id: d.getAttribute("id"),
      name: d.getAttribute("name") ?? "",
      model,
    });
    // the page shown may have moved one place to the right
    if (index < this.pageIndex) this.pageIndex += 1;
    this.showPage(index + 1, true);
    this.pagesChanged();
  }

  renamePage(index: number, name: string): void {
    const page = this.pages[index];
    if (!page || !name.trim() || name === page.name) return;
    page.name = name.trim();
    page.diagram.setAttribute("name", page.name);
    this.pagesChanged();
  }

  deletePage(index: number): void {
    if (this.pages.length < 2 || !this.pages[index]) return;
    this.commitPage();
    const current = this.currentPage()?.diagram;
    this.pages[index]?.diagram.remove();
    this.pages.splice(index, 1);
    if (index === this.pageIndex) {
      this.pageIndex = -1; // the shown page is gone: load the neighbour
      this.showPage(Math.min(index, this.pages.length - 1), true);
    } else {
      this.pageIndex = this.pages.findIndex((p) => p.diagram === current);
    }
    this.pagesChanged();
  }

  movePage(from: number, to: number): void {
    if (from === to || !this.pages[from] || to < 0 || to >= this.pages.length) return;
    this.commitPage();
    const current = this.currentPage()?.diagram;
    const [page] = this.pages.splice(from, 1);
    if (!page) return;
    this.pages.splice(to, 0, page);
    this.file?.documentElement.insertBefore(page.diagram, this.pages[to + 1]?.diagram ?? null);
    this.pageIndex = this.pages.findIndex((p) => p.diagram === current);
    this.pagesChanged();
  }

  private pagesChanged(): void {
    this.onPagesChange();
    this.onEdit([]);
  }

  /** Index of the page that contains cell `id` (the shown page first: duplicated pages share ids), or -1. */
  pageOf(id: string): number {
    if (this.graph.getModel().getCell(id)) return this.pageIndex;
    return this.pages.findIndex((p) =>
      Array.from(p.model.querySelectorAll("mxCell, object, UserObject")).some(
        (n) => n.getAttribute("id") === id,
      ),
    );
  }

  /** Stable id of the shown page (survives moving and deleting other pages). */
  get pageId(): string | null {
    return this.pages[this.pageIndex]?.diagram.getAttribute("id") ?? null;
  }

  /** Index of the page with this id, or -1. */
  pageIndexOf(id: string | null): number {
    return id === null ? -1 : this.pages.findIndex((p) => p.diagram.getAttribute("id") === id);
  }

  /** Briefly outline cells (e.g. the ones the agent just changed). */
  flash(ids: string[]): void {
    const model = this.graph.getModel();
    const states = ids
      .map((id) => model.getCell(id))
      .filter((c): c is MxCell => c != null)
      .map((c) => this.graph.view.getState(c));
    const marks = states.map((s) => {
      const h = new mxCellHighlight(this.graph, FLASH_COLOR, 4);
      h.highlight(s);
      return h;
    });
    window.setTimeout(() => {
      for (const h of marks) h.destroy();
    }, 2400);
  }

  /** Briefly outline an area (diagram units), e.g. when its comment is clicked. */
  flashRect(rect: Rect): void {
    const [l, t, w, hgt] = this.screenRect(rect);
    const el = document.createElement("div");
    el.className = "area-flash";
    Object.assign(el.style, { left: `${l}px`, top: `${t}px`, width: `${w}px`, height: `${hgt}px` });
    this.overlay.append(el);
    window.setTimeout(() => el.remove(), 1800);
  }

  /** Comment badges on cells of the current page. */
  setMarks(marks: Mark[]): void {
    this.marks = marks;
    this.layout();
  }

  /** Reposition overlays after the view changed. */
  private layout(): void {
    this.sketch.layout();
    for (const el of Array.from(this.overlay.querySelectorAll(".mark"))) el.remove();
    const model = this.graph.getModel();
    const placed = new Map<string, number>();
    for (const m of this.marks) {
      const cell = model.getCell(m.cell);
      const state = cell ? this.graph.view.getState(cell) : null;
      if (!state) continue;
      const n = placed.get(m.cell) ?? 0;
      placed.set(m.cell, n + 1);
      const el = document.createElement("button");
      el.className = `mark ${m.status}`;
      el.textContent = m.label;
      el.style.left = `${state.x + state.width - 6 - n * 26}px`;
      el.style.top = `${state.y - 10}px`;
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        m.onClick();
      });
      this.overlay.append(el);
    }
  }

  // ---- description for the agent ----

  private name(cell: MxCell | null): string | null {
    if (!cell) return null;
    const label = plainText(this.graph.convertValueToString(cell) ?? "").replace(/\s+/g, " ");
    return label ? `${cell.id} "${label.length > 60 ? `${label.slice(0, 59)}…` : label}"` : cell.id;
  }

  private bounds(cell: MxCell): Rect | null {
    const state = this.graph.view.getState(cell);
    if (!state) return null;
    const v = this.view();
    return [
      state.x / v.scale - v.tx,
      state.y / v.scale - v.ty,
      state.width / v.scale,
      state.height / v.scale,
    ];
  }

  /** `{ children }` for groups and containers: the cells directly inside. */
  private childNames(cell: MxCell): { children?: string[] } {
    const model = this.graph.getModel();
    const names = Array.from({ length: cell.getChildCount() }, (_, i) => model.getChildAt(cell, i))
      .filter((c): c is MxCell => c != null && (c.isVertex() || c.isEdge()))
      .map((c) => this.name(c) ?? c.id);
    return names.length ? { children: names } : {};
  }

  describe(ids: string[]): CellRef[] {
    const model = this.graph.getModel();
    return ids
      .map((id) => model.getCell(id))
      .filter((c): c is MxCell => c != null)
      .map((cell): CellRef => {
        const parent = model.getParent(cell);
        const isContainer = parent !== null && parent !== model.root && !model.isLayer(parent);
        const b = this.bounds(cell);
        return {
          id: cell.id,
          kind: cell.isEdge() ? "edge" : cell.getChildCount() > 0 ? "group" : "vertex",
          label: plainText(this.graph.convertValueToString(cell) ?? ""),
          style: cell.style,
          bounds: b ? (b.map((n) => Math.round(n)) as Rect) : null,
          source: cell.isEdge() ? this.name(cell.source) : null,
          target: cell.isEdge() ? this.name(cell.target) : null,
          container: isContainer ? this.name(parent) : null,
          ...this.childNames(cell),
        };
      });
  }

  /** All shapes and connectors of the page as the sketch description needs them, outermost first. */
  sketchCells(): SketchCell[] {
    const model = this.graph.getModel();
    const v = this.view();
    const out: SketchCell[] = [];
    for (const c of model.getDescendants(model.root)) {
      if (!(c.isVertex() || c.isEdge()) || model.isLayer(c)) continue;
      const bounds = this.bounds(c);
      if (!bounds) continue;
      const cell: SketchCell = { id: c.id, name: this.name(c) ?? c.id, bounds };
      if (c.isEdge()) {
        const route = this.graph.view.getState(c)?.absolutePoints ?? [];
        cell.points = route
          .filter((p): p is { x: number; y: number } => p !== null)
          .map((p) => toDiagram(v, p.x, p.y));
      }
      out.push(cell);
    }
    return out;
  }

  /** Cells overlapping an area (diagram units), outermost first. */
  cellsIn(rect: Rect): string[] {
    const model = this.graph.getModel();
    return model
      .getDescendants(model.root)
      .filter((c) => (c.isVertex() || c.isEdge()) && !model.isLayer(c))
      .filter((c) => {
        const b = this.bounds(c);
        return b !== null && intersects(rect, b);
      })
      .map((c) => c.id);
  }

  /** Screen rectangle (relative to the canvas) of a diagram-space rect. */
  screenRect(rect: Rect): Rect {
    return toScreen(this.view(), rect);
  }

  // ---- screenshots ----

  /**
   * Render an area (diagram units) to PNG. HTML labels are drawn as SVG text
   * (no foreignObject), which keeps the canvas exportable.
   */
  async screenshot(rect: Rect, sketch: readonly Shape[] = []): Promise<Screenshot | null> {
    const bg = getComputedStyle(this.el).getPropertyValue("--diagram-bg").trim() || "#ffffff";
    const { svg, width, height } = graphToSvg(
      this.graph,
      rect,
      Math.min(2, MAX_SIDE / Math.max(rect[2], rect[3], 1)),
      bg,
    );
    const url = svgDataUri(svg);
    try {
      const img = await loadImage(url);
      // the sketch is painted on top, in diagram units: image px = (diagram - origin) * px per unit
      const paint = (w: number) =>
        sketch.length
          ? (ctx: CanvasRenderingContext2D) => {
              const k = w / rect[2];
              ctx.setTransform(k, 0, 0, k, -rect[0] * k, -rect[1] * k);
              paintShapes(ctx, sketch, (STROKE_PX * Math.max(1, width / 800)) / k);
            }
          : undefined;
      const image = rasterize(img, width, height, paint(width));
      const k = Math.min(1, PREVIEW_SIDE / Math.max(width, height));
      const pw = Math.round(width * k);
      const preview = k < 1 ? rasterize(img, pw, Math.round(height * k), paint(pw)) : image;
      const shot: Screenshot = { image, preview };
      if (sketch.length) shot.clean = rasterize(img, width, height);
      return shot;
    } catch (e) {
      // external images in the diagram taint the canvas
      console.warn("screenshot failed", e);
      return null;
    }
  }

  destroy(): void {
    this.lifetime.abort();
    this.resize?.disconnect();
    this.hoverMark?.destroy();
    this.sketch.clear();
    this.graph.destroy();
    this.el.remove();
  }
}

/**
 * Draw an area (diagram units) of `graph` as standalone SVG. HTML labels are
 * drawn as plain SVG text (no foreignObject), which keeps the result usable
 * as an image and exportable to a canvas.
 */
export function graphToSvg(
  graph: MxGraph,
  rect: Rect,
  scale: number,
  background: string | null,
): { svg: Element; width: number; height: number } {
  const [x, y, w, h] = rect;
  const width = Math.max(1, Math.round(w * scale));
  const height = Math.max(1, Math.round(h * scale));
  const v = graph.view;
  const doc = mxUtils.createXmlDocument();
  const svg = doc.createElementNS(mxConstants.NS_SVG, "svg");
  svg.setAttribute("xmlns", mxConstants.NS_SVG);
  svg.setAttribute("xmlns:xlink", "http://www.w3.org/1999/xlink");
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  if (background) {
    const bg = doc.createElementNS(mxConstants.NS_SVG, "rect");
    bg.setAttribute("width", "100%");
    bg.setAttribute("height", "100%");
    bg.setAttribute("fill", background);
    svg.append(bg);
  }
  const group = doc.createElementNS(mxConstants.NS_SVG, "g");
  svg.append(group);
  doc.append(svg);
  const canvas = new mxSvgCanvas2D(group, false);
  canvas.foEnabled = false;
  const text = canvas.text as (...args: unknown[]) => void;
  canvas.text = function (this: unknown, ...args: unknown[]) {
    if (args[8] === "html" && typeof args[4] === "string") {
      args[4] = plainText(args[4]);
      args[8] = "";
    }
    return text.apply(this, args);
  };
  // state coordinates are screen pixels: out = (screen - (t + x) * s_view) * (scale / s_view)
  canvas.translate(-(v.translate.x + x) * v.scale, -(v.translate.y + y) * v.scale);
  canvas.scale(scale / v.scale);
  new mxImageExport().drawState(v.getState(graph.getModel().root), canvas);
  return { svg, width, height };
}

export function svgDataUri(svg: Element): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(mxUtils.getXml(svg))}`;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("could not render the area"));
    img.src = src;
  });
}

function rasterize(
  img: HTMLImageElement,
  width: number,
  height: number,
  paint?: (ctx: CanvasRenderingContext2D) => void,
): string {
  const c = document.createElement("canvas");
  c.width = width;
  c.height = height;
  const ctx = c.getContext("2d");
  if (!ctx) throw new Error("no 2d context");
  ctx.drawImage(img, 0, 0, width, height);
  paint?.(ctx);
  return c.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
}
