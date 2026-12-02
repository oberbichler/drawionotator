/**
 * The style bar above the canvas (edit mode): line colour, fill, line width,
 * line pattern, arrow heads, corners, opacity, font size and colour. With a
 * selection it changes the selection; without one it sets the style of the
 * next shapes you draw.
 */
import type { EditActions } from "../editor";
import { ARROWS } from "../lib/style";
import { PALETTE, WIDTHS } from "../lib/tools";
import { h, icon, isMac } from "./dom";
import { closePopover, togglePopover } from "./popover";

export interface StyleBarDeps {
  actions: EditActions;
  graph: () => MxGraph | null;
  comment: () => void;
}

const mod = isMac ? "⌘" : "Ctrl+";

export class StyleBar {
  /** Cells selected when rendered (fields commit on blur, after a click may have changed it). */
  private target: MxCell[] = [];

  constructor(
    private readonly root: HTMLElement,
    private readonly deps: StyleBarDeps,
  ) {}

  render(): void {
    const a = this.deps.actions;
    const g = this.deps.graph();
    if (!g) {
      this.root.replaceChildren();
      return;
    }
    const cells = g.getSelectionCells();
    this.target = cells;
    const has = cells.length > 0;
    const edges = cells.some((c) => c.isEdge());
    const vertices = cells.some((c) => c.isVertex());
    const val = (k: string) => a.styleValue(k);
    const items: HTMLElement[] = [];

    items.push(
      this.iconButton("undo", `Undo (${mod}Z)`, () => a.undo(), !a.canUndo()),
      this.iconButton("redo", `Redo (⇧${mod}Z)`, () => a.redo(), !a.canRedo()),
      sep(),
    );
    if (!has) items.push(h("span", "sb-hint", "New shapes:"));

    items.push(
      this.colorButton("line", "Line color", val("strokeColor") ?? "#000000", (c) =>
        this.apply({ strokeColor: c }),
      ),
      this.colorButton(
        "fill",
        "Fill color",
        val("fillColor") ?? (has ? "none" : "#ffffff"),
        (c) => this.apply({ fillColor: c }),
        !has || vertices,
      ),
      this.widthButton(Number(val("strokeWidth") ?? 1)),
      this.dashButton(val("dashed") === "1" ? (val("dashPattern") === "1 2" ? "dotted" : "dashed") : "solid"),
    );
    if (edges) {
      items.push(
        this.arrowButton("Line start", val("startArrow") ?? "none", true, (v) =>
          this.apply({ startArrow: v }),
        ),
        this.arrowButton("Line end", val("endArrow") ?? "classic", false, (v) => this.apply({ endArrow: v })),
      );
    }
    const rounded = val("rounded") === "1";
    const roundedButton = this.iconButton("t-rounded", rounded ? "Sharp corners" : "Rounded corners", () =>
      this.apply({ rounded: rounded ? "0" : "1" }),
    );
    roundedButton.setAttribute("aria-pressed", String(rounded));
    items.push(roundedButton, this.opacityButton(Number(val("opacity") ?? 100)), sep());

    items.push(
      this.fontSize(Number(val("fontSize") ?? 12)),
      this.colorButton(
        "font",
        "Font color",
        val("fontColor") ?? "#000000",
        (c) => this.apply({ fontColor: c === "none" ? null : c }),
        true,
        false,
      ),
    );
    if (has) {
      items.push(
        sep(),
        this.iconButton("front", `To front (⇧${mod}F)`, () => a.toFront()),
        this.iconButton("back", `To back (⇧${mod}B)`, () => a.toBack()),
        this.iconButton("copy", `Duplicate (${mod}D)`, () => a.duplicate()),
        this.iconButton("delete", "Delete (⌫)", () => a.delete()),
      );
    }
    items.push(sep(), this.iconButton("message", "Comment for the agent (⌥C)", this.deps.comment));
    this.root.replaceChildren(...items);
  }

  /** Style the cells selected when rendered (none: the defaults for new shapes). */
  private apply(values: Record<string, string | null>): void {
    this.deps.actions.applyStyle(values, this.target);
  }

  // ---- controls ----

  private iconButton(name: string, title: string, action: () => void, disabled = false): HTMLButtonElement {
    const b = h("button", "icon-btn");
    b.type = "button";
    b.title = title;
    b.setAttribute("aria-label", title);
    b.disabled = disabled;
    b.append(icon(name, 17));
    b.addEventListener("click", action);
    return b;
  }

  private colorButton(
    kind: "line" | "fill" | "font",
    title: string,
    value: string,
    apply: (color: string) => void,
    enabled = true,
    allowNone = true,
  ): HTMLButtonElement {
    const b = h("button", "icon-btn sb-color");
    b.type = "button";
    b.title = title;
    b.setAttribute("aria-label", title);
    b.disabled = !enabled;
    b.append(icon(kind === "line" ? "line" : kind === "fill" ? "fill" : "font", 16));
    const bar = h("span", `sb-bar${value === "none" ? " none" : ""}`);
    if (value !== "none") bar.style.background = value;
    b.append(bar);
    b.addEventListener("click", () =>
      togglePopover(b, (close) =>
        palette(value, allowNone, (c) => {
          apply(c);
          close();
        }),
      ),
    );
    return b;
  }

  private widthButton(width: number): HTMLButtonElement {
    const b = h("button", "text-btn sb-width");
    b.type = "button";
    b.title = "Line width";
    const sample = h("span", "sb-line");
    sample.style.height = `${Math.min(6, Math.max(1, width))}px`;
    b.append(sample, h("span", "", `${width}`));
    b.addEventListener("click", () =>
      togglePopover(b, (close) => {
        const list = h("div", "pop-list");
        for (const w of WIDTHS) {
          const item = h("button", `pop-item${w === width ? " active" : ""}`);
          item.type = "button";
          const line = h("span", "sb-line wide");
          line.style.height = `${Math.max(1, w)}px`;
          item.append(line, h("span", "", `${w} pt`));
          item.addEventListener("click", () => {
            this.apply({ strokeWidth: String(w) });
            close();
          });
          list.append(item);
        }
        const custom = h("input", "field");
        custom.type = "number";
        custom.min = "0";
        custom.step = "0.5";
        custom.value = String(width);
        custom.title = "Custom width";
        custom.addEventListener("change", () => {
          this.apply({ strokeWidth: custom.value });
          close();
        });
        list.append(custom);
        return list;
      }),
    );
    return b;
  }

  private dashButton(current: "solid" | "dashed" | "dotted"): HTMLButtonElement {
    const b = h("button", "icon-btn sb-dash");
    b.type = "button";
    b.title = "Line pattern";
    b.append(dashSample(current));
    b.addEventListener("click", () =>
      togglePopover(b, (close) => {
        const list = h("div", "pop-list");
        for (const p of ["solid", "dashed", "dotted"] as const) {
          const item = h("button", `pop-item${p === current ? " active" : ""}`);
          item.type = "button";
          item.append(dashSample(p), h("span", "", p[0]?.toUpperCase() + p.slice(1)));
          item.addEventListener("click", () => {
            this.apply({ dashed: p === "solid" ? null : "1", dashPattern: p === "dotted" ? "1 2" : null });
            close();
          });
          list.append(item);
        }
        return list;
      }),
    );
    return b;
  }

  private arrowButton(
    title: string,
    current: string,
    start: boolean,
    apply: (v: string) => void,
  ): HTMLButtonElement {
    const b = h("button", "icon-btn sb-arrow");
    b.type = "button";
    b.title = title;
    b.append(arrowSample(current, start));
    b.addEventListener("click", () =>
      togglePopover(b, (close) => {
        const grid = h("div", "pop-arrows");
        for (const kind of ARROWS) {
          const item = h("button", `pop-item${kind === current ? " active" : ""}`);
          item.type = "button";
          item.title = kind;
          item.append(arrowSample(kind, start));
          item.addEventListener("click", () => {
            apply(kind);
            close();
          });
          grid.append(item);
        }
        return grid;
      }),
    );
    return b;
  }

  private opacityButton(opacity: number): HTMLButtonElement {
    const b = h("button", "text-btn sb-opacity");
    b.type = "button";
    b.title = "Opacity";
    b.append(h("span", "", `${Math.round(opacity)}%`));
    b.addEventListener("click", () =>
      togglePopover(b, () => {
        const wrap = h("div", "pop-range");
        const range = h("input");
        range.type = "range";
        range.min = "0";
        range.max = "100";
        range.step = "5";
        range.value = String(opacity);
        const label = h("span", "", `${opacity}%`);
        range.addEventListener("input", () => {
          label.textContent = `${range.value}%`;
        });
        range.addEventListener("change", () =>
          this.apply({ opacity: range.value === "100" ? null : range.value }),
        );
        wrap.append(h("span", "flabel", "Opacity"), range, label);
        return wrap;
      }),
    );
    return b;
  }

  private fontSize(size: number): HTMLElement {
    const input = h("input", "field sb-size");
    input.type = "number";
    input.min = "1";
    input.value = String(size);
    input.title = "Font size";
    input.addEventListener("change", () => {
      this.apply({ fontSize: input.value });
      closePopover();
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") input.blur();
    });
    const wrap = h("label", "sb-font");
    wrap.title = "Font size";
    wrap.append(icon("t-text", 14), input);
    return wrap;
  }
}

function sep(): HTMLElement {
  return h("span", "sep");
}

/** Colour grid with "none" and a custom colour. */
function palette(current: string, allowNone: boolean, pick: (c: string) => void): HTMLElement {
  const wrap = h("div", "pop-palette");
  const grid = h("div", "palette");
  for (const row of PALETTE) {
    for (const c of row) {
      if (c === "none" && !allowNone) {
        grid.append(h("span"));
        continue;
      }
      const sw = h(
        "button",
        `swatch${c === "none" ? " none" : ""}${c.toLowerCase() === current.toLowerCase() ? " active" : ""}`,
      );
      sw.type = "button";
      sw.title = c === "none" ? "None" : c;
      if (c !== "none") sw.style.background = c;
      sw.addEventListener("click", () => pick(c));
      grid.append(sw);
    }
  }
  const custom = h("label", "pop-custom");
  const input = h("input");
  input.type = "color";
  input.value = /^#[0-9a-f]{6}$/i.test(current) ? current : "#000000";
  input.addEventListener("change", () => pick(input.value));
  custom.append(input, h("span", "", "Custom color…"));
  wrap.append(grid, custom);
  return wrap;
}

function svgEl(width: number, height: number, inner: string): SVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = inner;
  return svg;
}

function dashSample(p: "solid" | "dashed" | "dotted"): SVGElement {
  const dash =
    p === "dashed" ? ' stroke-dasharray="5 3"' : p === "dotted" ? ' stroke-dasharray="1.5 2.5"' : "";
  return svgEl(28, 12, `<line x1="2" y1="6" x2="26" y2="6" stroke="currentColor" stroke-width="2"${dash}/>`);
}

/** A line with the arrow head `kind` at its end (or start). */
function arrowSample(kind: string, start: boolean): SVGElement {
  const heads: Record<string, string> = {
    none: "",
    classic: '<path d="M30 8l-9 -4.5 2.5 4.5 -2.5 4.5z" fill="currentColor"/>',
    classicThin: '<path d="M30 8l-9 -3 2 3 -2 3z" fill="currentColor"/>',
    block: '<path d="M30 8l-8 -4.5v9z" fill="currentColor"/>',
    blockThin: '<path d="M30 8l-8 -3v6z" fill="currentColor"/>',
    open: '<path d="M22 3.5l8 4.5-8 4.5" fill="none" stroke="currentColor" stroke-width="1.5"/>',
    openThin: '<path d="M23 5l7 3-7 3" fill="none" stroke="currentColor" stroke-width="1.5"/>',
    oval: '<circle cx="26.5" cy="8" r="3.5" fill="currentColor"/>',
    diamond: '<path d="M30 8l-4.5 -4.5 -4.5 4.5 4.5 4.5z" fill="currentColor"/>',
    diamondThin: '<path d="M30 8l-5 -3 -5 3 5 3z" fill="currentColor"/>',
    dash: '<path d="M27 3l-4 10" stroke="currentColor" stroke-width="1.5"/>',
    cross: '<path d="M22 4l8 8M30 4l-8 8" stroke="currentColor" stroke-width="1.5"/>',
    ERone: '<path d="M25 3v10M28 3v10" stroke="currentColor" stroke-width="1.5"/>',
    ERmany: '<path d="M22 8l8 -5M22 8l8 5" stroke="currentColor" stroke-width="1.5" fill="none"/>',
    ERmandOne: '<path d="M24 3v10M27 3v10" stroke="currentColor" stroke-width="1.5"/>',
    ERzeroToMany:
      '<circle cx="21" cy="8" r="3" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M24 8l6 -5M24 8l6 5" stroke="currentColor" stroke-width="1.5" fill="none"/>',
  };
  const head = heads[kind] ?? "";
  const end = kind === "none" ? 30 : 24;
  const svg = svgEl(
    32,
    16,
    `<line x1="2" y1="8" x2="${end}" y2="8" stroke="currentColor" stroke-width="1.5"/>${head}`,
  );
  if (start) svg.style.transform = "scaleX(-1)";
  return svg;
}
