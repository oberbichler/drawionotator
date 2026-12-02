/** draw.io style strings: `shape;key=value;key2=value2;`. */

export type Style = Map<string, string>;

/** Parse a style. A leading name without `=` (e.g. `ellipse`) becomes `{ ellipse: "" }`. */
export function parseStyle(style: string | null | undefined): Style {
  const out: Style = new Map();
  for (const part of (style ?? "").split(";")) {
    if (!part) continue;
    const i = part.indexOf("=");
    if (i < 0) out.set(part, "");
    else out.set(part.slice(0, i), part.slice(i + 1));
  }
  return out;
}

export function formatStyle(style: Style): string {
  let out = "";
  for (const [k, v] of style) out += v === "" ? `${k};` : `${k}=${v};`;
  return out;
}

/** Set (or with `null` remove) one key, keeping the order of the others. */
export function withStyle(style: string | null, key: string, value: string | null): string {
  const s = parseStyle(style);
  if (value === null) s.delete(key);
  else s.set(key, value);
  return formatStyle(s);
}

/** Bit flags of `fontStyle`. */
export const FONT = { bold: 1, italic: 2, underline: 4 } as const;

export function hasFlag(value: string | number | undefined, flag: number): boolean {
  return (Number(value ?? 0) & flag) !== 0;
}

/** `#rgb`/`#rrggbb`/names → `#rrggbb` for `<input type=color>`; `null` for none/default. */
export function toHexColor(value: string | undefined | null): string | null {
  if (!value || value === "none" || value === "default") return null;
  const v = value.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(v)) return v;
  if (/^#[0-9a-f]{3}$/.test(v)) return `#${[...v.slice(1)].map((c) => c + c).join("")}`;
  const named: Record<string, string> = { white: "#ffffff", black: "#000000", red: "#ff0000", none: "" };
  return named[v] ?? null;
}

/** Connector styles offered in the format panel (draw.io's "Waypoints"). */
export const WAYPOINTS: Array<{ label: string; edgeStyle: string | null; curved?: boolean; elbow?: string }> =
  [
    { label: "Straight", edgeStyle: null },
    { label: "Orthogonal", edgeStyle: "orthogonalEdgeStyle" },
    { label: "Simple (horizontal)", edgeStyle: "elbowEdgeStyle", elbow: "horizontal" },
    { label: "Simple (vertical)", edgeStyle: "elbowEdgeStyle", elbow: "vertical" },
    { label: "Isometric", edgeStyle: "isometricEdgeStyle" },
    { label: "Curved", edgeStyle: "orthogonalEdgeStyle", curved: true },
    { label: "Entity relation", edgeStyle: "entityRelationEdgeStyle" },
  ];

export function waypointIndex(style: Style): number {
  const edge = style.get("edgeStyle") ?? null;
  const curved = style.get("curved") === "1";
  const i = WAYPOINTS.findIndex(
    (w) =>
      (w.edgeStyle ?? null) === (edge === "none" ? null : edge) &&
      !!w.curved === curved &&
      (w.elbow === undefined || (style.get("elbow") ?? "horizontal") === w.elbow),
  );
  return Math.max(i, 0);
}

export const ARROWS = [
  "none",
  "classic",
  "classicThin",
  "block",
  "blockThin",
  "open",
  "openThin",
  "oval",
  "diamond",
  "diamondThin",
  "dash",
  "cross",
  "ERone",
  "ERmany",
  "ERmandOne",
  "ERzeroToMany",
];

export const FONTS = [
  "Helvetica",
  "Verdana",
  "Times New Roman",
  "Garamond",
  "Comic Sans MS",
  "Courier New",
  "Georgia",
  "Lucida Console",
  "Tahoma",
];

/** draw.io's quick style swatches (fill, stroke). */
export const SWATCHES: Array<[string, string, string?]> = [
  ["#ffffff", "#000000"],
  ["#f5f5f5", "#666666", "#333333"],
  ["#dae8fc", "#6c8ebf"],
  ["#d5e8d4", "#82b366"],
  ["#ffe6cc", "#d79b00"],
  ["#fff2cc", "#d6b656"],
  ["#f8cecc", "#b85450"],
  ["#e1d5e7", "#9673a6"],
];
