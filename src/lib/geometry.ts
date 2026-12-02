/** Rectangles and view math, independent of the DOM and of draw.io. */

/** `[x, y, w, h]`. */
export type Rect = [number, number, number, number];

export interface View {
  scale: number;
  /** draw.io's view translate (in diagram units): screen = (diagram + t) * scale. */
  tx: number;
  ty: number;
}

/** Rectangle spanned by two corner points, with positive size. */
export function span(ax: number, ay: number, bx: number, by: number): Rect {
  return [Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay)];
}

export function intersects(a: Rect, b: Rect): boolean {
  return a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
}

export function contains(outer: Rect, inner: Rect): boolean {
  return (
    inner[0] >= outer[0] &&
    inner[1] >= outer[1] &&
    inner[0] + inner[2] <= outer[0] + outer[2] &&
    inner[1] + inner[3] <= outer[1] + outer[3]
  );
}

export function toDiagram(v: View, sx: number, sy: number): [number, number] {
  return [sx / v.scale - v.tx, sy / v.scale - v.ty];
}

export function toScreen(v: View, r: Rect): Rect {
  return [(r[0] + v.tx) * v.scale, (r[1] + v.ty) * v.scale, r[2] * v.scale, r[3] * v.scale];
}

export function clamp(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}

export const MIN_SCALE = 0.05;
export const MAX_SCALE = 8;

/** Zoom by `factor` keeping the diagram point under the screen point `(sx, sy)` in place. */
export function zoomAt(v: View, factor: number, sx: number, sy: number): View {
  const [gx, gy] = toDiagram(v, sx, sy);
  const scale = clamp(v.scale * factor, MIN_SCALE, MAX_SCALE);
  return { scale, tx: sx / scale - gx, ty: sy / scale - gy };
}

/** View that shows `bounds` (diagram units) centred in a `w`×`h` viewport. */
export function fitView(bounds: Rect, w: number, h: number, padding = 40, maxScale = 1): View {
  const [x, y, bw, bh] = bounds;
  const scale = clamp(
    Math.min((w - 2 * padding) / Math.max(bw, 1), (h - 2 * padding) / Math.max(bh, 1), maxScale),
    MIN_SCALE,
    MAX_SCALE,
  );
  return { scale, tx: (w / scale - bw) / 2 - x, ty: (h / scale - bh) / 2 - y };
}

/** Round to a sensible precision for the agent. */
export function roundRect(r: Rect): Rect {
  return r.map((n) => Math.round(n)) as Rect;
}
