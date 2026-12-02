/**
 * Sketches for the agent, ported from PDFnotator: freehand strokes, arrows,
 * rectangles and typed notes drawn in red over the diagram. Shape model,
 * geometry, SVG paths and the description sent to the agent. All points are
 * in diagram units, so a sketch stays in place when the view zooms or pans.
 */
import { contains, type Rect } from "./geometry";

export type ShapeType = "pen" | "arrow" | "rect" | "text";
export const SHAPE_TYPES: readonly ShapeType[] = ["pen", "arrow", "rect", "text"];
export const SHAPE_NAMES: Record<ShapeType, string> = {
  pen: "Freehand",
  arrow: "Arrow",
  rect: "Rectangle",
  text: "Note",
};

export type Point = [x: number, y: number];

export interface Shape {
  type: ShapeType;
  /** Pen: the whole stroke; arrow and rectangle: start and end; text: its box (top-left, bottom-right). */
  points: Point[];
  /** Typed note (text shapes). */
  label?: string;
}

export const SKETCH_COLOR = "#e11d48";
/** Stroke width on screen in px (independent of the zoom). */
export const STROKE_PX = 2.5;
/** Notes: font size in diagram units (they zoom with the diagram), and the font (also used to measure them). */
export const NOTE_SIZE = 14;
export const NOTE_FONT = `600 ${NOTE_SIZE}px -apple-system, "Segoe UI", system-ui, sans-serif`;
const NOTE_LINE = 1.3;
const NOTE_BASELINE = 0.95;

/** Wire format of one shape (`feedback::SketchShape` in Rust). Diagram units. */
export interface ShapePayload {
  type: ShapeType;
  /** Bounding box `[x, y, w, h]`. */
  bounds: Rect;
  from?: Point;
  to?: Point;
  /** Pen stroke that ends where it started (encircles something). */
  closed?: boolean;
  /** Cells the shape touches (pen), encircles (loop) or encloses (rectangle), as `id "label"`. */
  cells?: string[];
  fromCell?: string;
  toCell?: string;
  label?: string;
}

/** A cell as the sketch description needs it. */
export interface SketchCell {
  id: string;
  /** `id "label"`, as shown to the agent. */
  name: string;
  /** Bounds in diagram units. */
  bounds: Rect;
  /** Edges: the route (shapes are hit by their bounds, edges by their line). */
  points?: Point[];
}

/** Extend the shape being drawn by `p` (pen: append unless closer than `minDist`; others: move the end). */
export function extendShape(shape: Shape, p: Point, minDist = 1): void {
  if (shape.type === "text") return;
  if (shape.type !== "pen") {
    shape.points = [shape.points[0] ?? p, p];
    return;
  }
  const last = shape.points.at(-1);
  if (!last || dist(last, p) >= minDist) shape.points.push(p);
}

const dist = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** Shapes smaller than `minPx` screen pixels in every direction are accidental clicks. */
export function isAccidental(shape: Shape, scale: number, minPx = 3): boolean {
  if (shape.type === "text") return !shape.label?.trim();
  const [, , w, h] = shapeBounds(shape);
  return w * scale < minPx && h * scale < minPx;
}

export function shapeBounds(shape: Shape): Rect {
  const xs = shape.points.map((p) => p[0]);
  const ys = shape.points.map((p) => p[1]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return [x, y, Math.max(...xs) - x, Math.max(...ys) - y];
}

/** A typed note placed at `p` (left edge, vertically centred), `width` wide as measured with {@link NOTE_FONT}. */
export function textShape(p: Point, label: string, width: number): Shape {
  const h = NOTE_SIZE * NOTE_LINE;
  return {
    type: "text",
    label,
    points: [
      [p[0], p[1] - h / 2],
      [p[0] + width, p[1] + h / 2],
    ],
  };
}

/** Baseline origin of a note. */
export function textOrigin(shape: Shape): Point {
  const [x, y] = shape.points[0] ?? [0, 0];
  return [f(x), f(y + NOTE_SIZE * NOTE_BASELINE)];
}

/** Area shown in the screenshot: all shapes plus `pad` around them. */
export function sketchBounds(shapes: readonly Shape[], pad = 24): Rect {
  const boxes = shapes.map(shapeBounds);
  const x1 = Math.min(...boxes.map((b) => b[0])) - pad;
  const y1 = Math.min(...boxes.map((b) => b[1])) - pad;
  const x2 = Math.max(...boxes.map((b) => b[0] + b[2])) + pad;
  const y2 = Math.max(...boxes.map((b) => b[1] + b[3])) + pad;
  return [x1, y1, x2 - x1, y2 - y1];
}

/** A pen stroke whose ends meet, relative to its size (a loop around something). */
export function isClosed(shape: Shape): boolean {
  if (shape.type !== "pen" || shape.points.length < 8) return false;
  const [, , w, h] = shapeBounds(shape);
  const size = Math.max(w, h);
  const first = shape.points[0] as Point;
  const last = shape.points.at(-1) as Point;
  return size > 10 && dist(first, last) < size * 0.3;
}

const f = (v: number) => Number(v.toFixed(2));

/** Length of an arrow head for an arrow of length `len`. */
export const headLength = (len: number, max = 14) => Math.max(5, Math.min(max, len * 0.35));

/** SVG path of a shape in diagram units. */
export function shapePath(shape: Shape): string {
  const pts = shape.points.map(([x, y]) => [f(x), f(y)] as const);
  const [a, b = a] = [pts[0], pts.at(-1)];
  if (!a || !b) return "";
  switch (shape.type) {
    case "text":
      return ""; // drawn as text, see textOrigin
    case "rect":
      return `M${a[0]} ${a[1]}H${b[0]}V${b[1]}H${a[0]}Z`;
    case "arrow": {
      const head = headLength(Math.hypot(b[0] - a[0], b[1] - a[1]));
      const angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
      const wing = (side: number) => {
        const t = angle + Math.PI + side * 0.45;
        return `${f(b[0] + head * Math.cos(t))} ${f(b[1] + head * Math.sin(t))}`;
      };
      return `M${a[0]} ${a[1]}L${b[0]} ${b[1]}M${wing(-1)}L${b[0]} ${b[1]}L${wing(1)}`;
    }
    case "pen": {
      if (pts.length < 3) return `M${a[0]} ${a[1]}L${b[0] + (pts.length === 1 ? 0.01 : 0)} ${b[1]}`;
      // quadratic curves through the midpoints smooth out pointer jitter
      let d = `M${a[0]} ${a[1]}`;
      for (let i = 1; i < pts.length - 1; i++) {
        const p = pts[i] as (typeof pts)[number];
        const q = pts[i + 1] as (typeof pts)[number];
        d += `Q${p[0]} ${p[1]} ${f((p[0] + q[0]) / 2)} ${f((p[1] + q[1]) / 2)}`;
      }
      return `${d}L${b[0]} ${b[1]}`;
    }
  }
}

// ---- what the sketch points at ----

/** Distance from `p` to the segment `a`–`b`. */
export function segmentDistance(p: Point, a: Point, b: Point): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/** Ray casting: is `p` inside the polygon? */
export function insidePolygon(p: Point, poly: readonly Point[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i] as Point;
    const [xj, yj] = poly[j] as Point;
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

const grow = (r: Rect, d: number): Rect => [r[0] - d, r[1] - d, r[2] + 2 * d, r[3] + 2 * d];
const inRect = (p: Point, r: Rect) =>
  p[0] >= r[0] && p[1] >= r[1] && p[0] <= r[0] + r[2] && p[1] <= r[1] + r[3];
const center = (r: Rect): Point => [r[0] + r[2] / 2, r[1] + r[3] / 2];
const area = (r: Rect) => r[2] * r[3];

/** Is `p` on the cell: inside a shape, or within `reach` of an edge's line (or a shape's border)? */
function hits(cell: SketchCell, p: Point, reach: number): boolean {
  const route = cell.points;
  if (route && route.length > 1) {
    return route.slice(1).some((b, i) => segmentDistance(p, route[i] as Point, b) <= reach);
  }
  return inRect(p, grow(cell.bounds, reach));
}

/** The innermost cell at `p` (smallest first; connectors count as thin). */
export function cellAt(cells: readonly SketchCell[], p: Point, reach: number): SketchCell | null {
  const hit = cells.filter((c) => hits(c, p, reach));
  // a connector is thin: on its line it is meant rather than the shape or container around it
  const size = (c: SketchCell) => (c.points ? (2 * reach) ** 2 : area(c.bounds));
  hit.sort((a, b) => size(a) - size(b));
  return hit[0] ?? null;
}

/** Cells a shape points at, outermost first as given. */
function targets(shape: Shape, cells: readonly SketchCell[], reach: number): SketchCell[] {
  switch (shape.type) {
    case "rect": {
      const box = shapeBounds(shape);
      const inside = cells.filter((c) =>
        c.points ? c.points.every((p) => inRect(p, box)) : contains(box, c.bounds),
      );
      // a frame drawn inside one shape (e.g. around part of its label) means that shape
      if (inside.length) return inside;
      const around = cellAt(cells, center(box), 0);
      return around ? [around] : [];
    }
    case "pen": {
      if (isClosed(shape)) {
        const loop = shape.points;
        const inside = cells.filter((c) =>
          c.points
            ? insidePolygon(c.points[Math.floor(c.points.length / 2)] as Point, loop)
            : insidePolygon(center(c.bounds), loop),
        );
        if (inside.length) return inside;
        const around = cellAt(cells, center(shapeBounds(shape)), 0);
        return around ? [around] : [];
      }
      // an open stroke means what it crosses; a container it only passes through is not meant
      const touched = new Set<SketchCell>();
      for (const p of densify(shape.points, Math.max(reach, 1e-6))) {
        const c = cellAt(cells, p, reach);
        if (c) touched.add(c);
      }
      const all = [...touched];
      const outer = (c: SketchCell) => all.some((o) => o !== c && !c.points && contains(c.bounds, o.bounds));
      return cells.filter((c) => touched.has(c) && !outer(c));
    }
    default:
      return [];
  }
}

/** The points of a polyline with extra points so that no two are more than `step` apart. */
export function densify(points: readonly Point[], step: number): Point[] {
  const out: Point[] = points.slice(0, 1);
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1] as Point;
    const b = points[i] as Point;
    const n = Math.max(1, Math.ceil(dist(a, b) / step));
    for (let k = 1; k <= n; k++) out.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
  }
  return out;
}

const MAX_CELLS = 12;

/**
 * Describe a sketch for the agent. `reach` is how close (diagram units) a
 * stroke or arrow end must come to a cell to point at it. Also returns the ids
 * of all cells pointed at, outermost first.
 */
export function describeShapes(
  shapes: readonly Shape[],
  cells: readonly SketchCell[],
  reach: number,
): { shapes: ShapePayload[]; ids: string[] } {
  const ids = new Set<string>();
  const round = (p: Point): Point => [Math.round(p[0]), Math.round(p[1])];
  const out = shapes.map((shape): ShapePayload => {
    const box = shapeBounds(shape);
    const payload: ShapePayload = { type: shape.type, bounds: box.map(Math.round) as Rect };
    if (shape.type === "text") {
      if (shape.label !== undefined) payload.label = shape.label;
    } else if (shape.type === "arrow") {
      const from = shape.points[0] as Point;
      const to = shape.points.at(-1) as Point;
      payload.from = round(from);
      payload.to = round(to);
      const tail = cellAt(cells, from, reach);
      const head = cellAt(cells, to, reach);
      if (tail) {
        payload.fromCell = tail.name;
        ids.add(tail.id);
      }
      if (head) {
        payload.toCell = head.name;
        ids.add(head.id);
      }
    } else {
      const hit = targets(shape, cells, reach);
      for (const c of hit) ids.add(c.id);
      const names = hit.slice(0, MAX_CELLS).map((c) => c.name);
      if (hit.length > MAX_CELLS) names.push(`… ${hit.length - MAX_CELLS} more`);
      payload.cells = names;
      if (isClosed(shape)) payload.closed = true;
    }
    return payload;
  });
  // keep the diagram's order (outermost first)
  return { shapes: out, ids: cells.filter((c) => ids.has(c.id)).map((c) => c.id) };
}
