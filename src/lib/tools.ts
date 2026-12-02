/**
 * Drawing tools of the edit mode: every basic shape and line is drawn by
 * dragging on the canvas (a click places it in its default size).
 */
export type ToolKind = "vertex" | "text" | "edge";

export interface DrawTool {
  id: string;
  name: string;
  /** Keyboard shortcut in edit mode. */
  key?: string;
  icon: string;
  kind: ToolKind;
  /** draw.io style of what is drawn (the current style defaults are added). */
  style: string;
  /** Size when placed with a click. */
  w: number;
  h: number;
  value?: string;
}

export const SHAPE_TOOLS: DrawTool[] = [
  {
    id: "rect",
    name: "Rectangle",
    key: "r",
    icon: "t-rect",
    kind: "vertex",
    style: "rounded=0;whiteSpace=wrap;html=1;",
    w: 120,
    h: 60,
  },
  {
    id: "rounded",
    name: "Rounded rectangle",
    icon: "t-rounded",
    kind: "vertex",
    style: "rounded=1;whiteSpace=wrap;html=1;",
    w: 120,
    h: 60,
  },
  {
    id: "ellipse",
    name: "Ellipse",
    key: "o",
    icon: "t-ellipse",
    kind: "vertex",
    style: "ellipse;whiteSpace=wrap;html=1;",
    w: 120,
    h: 80,
  },
  {
    id: "diamond",
    name: "Diamond",
    key: "d",
    icon: "t-diamond",
    kind: "vertex",
    style: "rhombus;whiteSpace=wrap;html=1;",
    w: 80,
    h: 80,
  },
  {
    id: "triangle",
    name: "Triangle",
    icon: "t-triangle",
    kind: "vertex",
    style: "triangle;whiteSpace=wrap;html=1;direction=north;",
    w: 80,
    h: 70,
  },
  {
    id: "hexagon",
    name: "Hexagon",
    icon: "t-hexagon",
    kind: "vertex",
    style: "shape=hexagon;perimeter=hexagonPerimeter2;whiteSpace=wrap;html=1;fixedSize=1;",
    w: 120,
    h: 80,
  },
  {
    id: "parallelogram",
    name: "Parallelogram",
    icon: "t-parallelogram",
    kind: "vertex",
    style: "shape=parallelogram;perimeter=parallelogramPerimeter;whiteSpace=wrap;html=1;fixedSize=1;",
    w: 120,
    h: 60,
  },
  {
    id: "cylinder",
    name: "Cylinder",
    icon: "t-cylinder",
    kind: "vertex",
    style: "shape=cylinder3;whiteSpace=wrap;html=1;boundedLbl=1;backgroundOutline=1;size=15;",
    w: 60,
    h: 80,
  },
  {
    id: "cloud",
    name: "Cloud",
    icon: "t-cloud",
    kind: "vertex",
    style: "ellipse;shape=cloud;whiteSpace=wrap;html=1;",
    w: 120,
    h: 80,
  },
  {
    id: "document",
    name: "Document",
    icon: "t-document",
    kind: "vertex",
    style: "shape=document;whiteSpace=wrap;html=1;boundedLbl=1;",
    w: 120,
    h: 80,
  },
  {
    id: "note",
    name: "Note",
    icon: "t-note",
    kind: "vertex",
    style: "shape=note;whiteSpace=wrap;html=1;backgroundOutline=1;size=14;",
    w: 80,
    h: 100,
  },
  {
    id: "actor",
    name: "Person",
    icon: "t-actor",
    kind: "vertex",
    style: "shape=umlActor;verticalLabelPosition=bottom;verticalAlign=top;html=1;outlineConnect=0;",
    w: 30,
    h: 60,
  },
  {
    id: "container",
    name: "Container",
    icon: "t-container",
    kind: "vertex",
    style: "swimlane;whiteSpace=wrap;html=1;",
    w: 200,
    h: 160,
    value: "Container",
  },
  {
    id: "text",
    name: "Text",
    key: "t",
    icon: "t-text",
    kind: "text",
    style: "text;html=1;align=center;verticalAlign=middle;whiteSpace=wrap;rounded=0;",
    w: 80,
    h: 30,
    value: "Text",
  },
];

export const LINE_TOOLS: DrawTool[] = [
  {
    id: "line",
    name: "Line",
    key: "l",
    icon: "t-line",
    kind: "edge",
    style: "endArrow=none;html=1;rounded=0;",
    w: 120,
    h: 0,
  },
  {
    id: "arrow",
    name: "Arrow",
    key: "a",
    icon: "t-arrow",
    kind: "edge",
    style: "endArrow=classic;html=1;rounded=0;",
    w: 120,
    h: 0,
  },
  {
    id: "double",
    name: "Double arrow",
    icon: "t-double",
    kind: "edge",
    style: "startArrow=classic;endArrow=classic;html=1;rounded=0;",
    w: 120,
    h: 0,
  },
  {
    id: "connector",
    name: "Elbow connector",
    key: "c",
    icon: "t-connector",
    kind: "edge",
    style: "edgeStyle=orthogonalEdgeStyle;rounded=0;orthogonalLoop=1;jettySize=auto;html=1;endArrow=classic;",
    w: 120,
    h: 0,
  },
  {
    id: "curve",
    name: "Curved connector",
    icon: "t-curve",
    kind: "edge",
    style: "edgeStyle=orthogonalEdgeStyle;curved=1;orthogonalLoop=1;jettySize=auto;html=1;endArrow=classic;",
    w: 120,
    h: 0,
  },
];

export const DRAW_TOOLS = [...SHAPE_TOOLS, ...LINE_TOOLS];

/** Style keys that the style bar sets as defaults for new shapes. */
export type DefaultKey =
  | "strokeColor"
  | "fillColor"
  | "strokeWidth"
  | "dashed"
  | "dashPattern"
  | "opacity"
  | "fontColor"
  | "fontSize"
  | "rounded";

export type StyleDefaults = Partial<Record<DefaultKey, string | null>>;

/** Which defaults apply to which kind of tool (lines have no fill, text no outline). */
const APPLIES: Record<ToolKind, DefaultKey[]> = {
  vertex: [
    "strokeColor",
    "fillColor",
    "strokeWidth",
    "dashed",
    "dashPattern",
    "opacity",
    "fontColor",
    "fontSize",
    "rounded",
  ],
  text: ["fontColor", "fontSize", "opacity"],
  edge: ["strokeColor", "strokeWidth", "dashed", "dashPattern", "opacity", "fontColor", "fontSize"],
};

/** The tool's style with the current defaults applied. */
export function styleFor(tool: DrawTool, defaults: StyleDefaults): string {
  const parts = new Map<string, string>();
  for (const p of tool.style.split(";").filter(Boolean)) {
    const i = p.indexOf("=");
    parts.set(i < 0 ? p : p.slice(0, i), i < 0 ? "" : p.slice(i + 1));
  }
  for (const key of APPLIES[tool.kind]) {
    const v = defaults[key];
    if (v === undefined) continue;
    // rounded only makes sense for shapes that have corners
    if (key === "rounded" && tool.id !== "rect" && tool.id !== "rounded") continue;
    if (v === null) parts.delete(key);
    else parts.set(key, v);
  }
  return [...parts].map(([k, v]) => (v === "" ? `${k};` : `${k}=${v};`)).join("");
}

/** Rectangle from a drag; with `square` the shorter side follows the longer one. */
export function dragRect(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  square: boolean,
): [number, number, number, number] {
  let w = bx - ax;
  let h = by - ay;
  if (square) {
    const s = Math.max(Math.abs(w), Math.abs(h));
    w = Math.sign(w || 1) * s;
    h = Math.sign(h || 1) * s;
  }
  return [Math.min(ax, ax + w), Math.min(ay, ay + h), Math.abs(w), Math.abs(h)];
}

/** End point of a line, snapped to 45° steps when `snap`. */
export function lineEnd(ax: number, ay: number, bx: number, by: number, snap: boolean): [number, number] {
  if (!snap) return [bx, by];
  const len = Math.hypot(bx - ax, by - ay);
  const angle = Math.round(Math.atan2(by - ay, bx - ax) / (Math.PI / 4)) * (Math.PI / 4);
  return [ax + Math.cos(angle) * len, ay + Math.sin(angle) * len];
}

/** draw.io-like colour palette: none, greys, pastels (draw.io's defaults), strong, vivid. */
export const PALETTE: string[][] = [
  ["none", "#ffffff", "#e6e6e6", "#cccccc", "#999999", "#666666", "#333333", "#000000"],
  ["#dae8fc", "#d5e8d4", "#ffe6cc", "#fff2cc", "#f8cecc", "#e1d5e7", "#f5f5f5", "#ffffff"],
  ["#6c8ebf", "#82b366", "#d79b00", "#d6b656", "#b85450", "#9673a6", "#666666", "#36393d"],
  ["#0050ef", "#008a00", "#fa6800", "#e3c800", "#e51400", "#6a00ff", "#00aba9", "#d80073"],
];

export const WIDTHS = [0.5, 1, 2, 3, 4, 6, 8];
