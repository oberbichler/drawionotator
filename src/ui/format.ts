/**
 * The format panel, modelled on draw.io's: Style / Text / Arrange for the
 * selection, Diagram when nothing is selected. Every control writes styles
 * through `EditActions`, so changes are undoable and get saved.
 */
import type { EditActions } from "../editor";
import {
  ARROWS,
  FONT,
  FONTS,
  hasFlag,
  parseStyle,
  SWATCHES,
  toHexColor,
  WAYPOINTS,
  waypointIndex,
} from "../lib/style";
import type { DiagramView } from "../viewer";
import { h, icon } from "./dom";

type Tab = "style" | "text" | "arrange" | "diagram";

export interface FormatDeps {
  view: () => DiagramView | undefined;
  actions: EditActions;
  editStyle: () => void;
}

type StyleObj = Record<string, string | number | undefined>;

/**
 * The actions the panel uses, bound to the cells that were selected when it
 * was rendered: a field commits on blur, and by then a click may already have
 * selected another shape.
 */
type BoundActions = Pick<EditActions, "toFront" | "toBack" | "group" | "ungroup" | "align" | "distribute"> & {
  setStyle(key: string, value: string | null, cells?: MxCell[]): void;
  setStyles(values: Record<string, string | null>): void;
  setGeometry(field: "x" | "y" | "width" | "height", value: number): void;
  toggleFontFlag(flag: number): void;
};

export class FormatPanel {
  private tab: Tab = "style";
  private act: BoundActions;

  constructor(
    private readonly root: HTMLElement,
    private readonly deps: FormatDeps,
  ) {
    this.act = this.bind([]);
  }

  private bind(cells: MxCell[]): BoundActions {
    const a = this.deps.actions;
    return {
      setStyle: (key, value, only = cells) => a.setStyle(key, value, only),
      setStyles: (values) => a.setStyles(values, cells),
      setGeometry: (field, value) => a.setGeometry(field, value, cells),
      toggleFontFlag: (flag) => a.toggleFontFlag(flag, cells),
      toFront: () => a.toFront(),
      toBack: () => a.toBack(),
      group: () => a.group(),
      ungroup: () => a.ungroup(),
      align: (how) => a.align(how),
      distribute: (horizontal) => a.distribute(horizontal),
    };
  }

  /** Re-render; skipped while the user types in one of the panel's fields. */
  render(force = false): void {
    const active = document.activeElement;
    // the selection changed while a field had focus: commit the field (to the
    // shapes it belongs to) before the panel shows the new selection
    if (force && active instanceof HTMLInputElement && this.root.contains(active)) active.blur();
    if (
      !force &&
      active instanceof HTMLInputElement &&
      this.root.contains(active) &&
      active.type !== "checkbox"
    ) {
      return;
    }
    const view = this.deps.view();
    if (!view) {
      this.root.replaceChildren();
      return;
    }
    const g = view.graph;
    const cells = g.getSelectionCells();
    this.act = this.bind(cells);
    const tabs: Tab[] = cells.length === 0 ? ["diagram"] : ["style", "text", "arrange"];
    if (!tabs.includes(this.tab)) this.tab = tabs[0] ?? "diagram";
    if (cells.length === 0) this.tab = "diagram";

    const bar = h("div", "format-tabs");
    for (const t of tabs) {
      const b = h("button", t === this.tab ? "active" : "", t[0]?.toUpperCase() + t.slice(1));
      b.type = "button";
      b.addEventListener("click", () => {
        this.tab = t;
        this.render(true);
      });
      bar.append(b);
    }
    const body = h("div", "format-body");
    const vertices = cells.filter((c) => c.isVertex());
    const edges = cells.filter((c) => c.isEdge());
    const first = cells[0];
    const st: StyleObj = first ? (g.getCurrentCellStyle(first) as StyleObj) : {};
    if (this.tab === "diagram") body.append(...this.diagram(view));
    else if (this.tab === "style") {
      if (vertices.length) body.append(...this.vertexStyle(st));
      if (edges.length) {
        const est = g.getCurrentCellStyle(edges[0] as MxCell) as StyleObj;
        body.append(...this.edgeStyle(est, parseStyle((edges[0] as MxCell).style)));
      }
      body.append(this.editStyleButton());
    } else if (this.tab === "text") body.append(...this.text(st));
    else body.append(...this.arrange(view, cells, vertices));
    this.root.replaceChildren(bar, body);
  }

  // ---- building blocks ----

  private section(title: string, ...rows: HTMLElement[]): HTMLElement {
    const s = h("section", "fsec");
    s.append(h("h4", "", title), ...rows);
    return s;
  }

  private row(label: string, ...controls: HTMLElement[]): HTMLElement {
    const r = h("div", "frow");
    r.append(h("span", "flabel", label), ...controls);
    return r;
  }

  /** Checkbox + colour, e.g. Fill: off writes `none`. */
  private color(label: string, key: string, st: StyleObj, fallback: string, offValue = "none"): HTMLElement {
    const value = String(st[key] ?? "");
    const on = value !== "" && value !== "none";
    const box = h("input");
    box.type = "checkbox";
    box.checked = on;
    const pick = h("input", "swatch-input");
    pick.type = "color";
    pick.value = toHexColor(value) ?? fallback;
    pick.disabled = !on;
    box.addEventListener("change", () => this.act.setStyle(key, box.checked ? pick.value : offValue));
    pick.addEventListener("change", () => this.act.setStyle(key, pick.value));
    const r = h("label", "frow");
    r.append(box, h("span", "flabel grow", label), pick);
    return r;
  }

  private check(label: string, key: string, st: StyleObj, on = "1", off: string | null = null): HTMLElement {
    const box = h("input");
    box.type = "checkbox";
    box.checked = String(st[key] ?? "") === on || (on === "1" && st[key] === 1);
    box.addEventListener("change", () => this.act.setStyle(key, box.checked ? on : off));
    const r = h("label", "frow");
    r.append(box, h("span", "flabel grow", label));
    return r;
  }

  private number(
    value: number,
    onChange: (n: number) => void,
    opts: { min?: number; max?: number; step?: number; unit?: string } = {},
  ): HTMLElement {
    const wrap = h("span", "num");
    const input = h("input", "field");
    input.type = "number";
    input.value = String(Math.round(value * 100) / 100);
    if (opts.min !== undefined) input.min = String(opts.min);
    if (opts.max !== undefined) input.max = String(opts.max);
    input.step = String(opts.step ?? 1);
    input.addEventListener("change", () => onChange(Number(input.value)));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") input.blur();
    });
    wrap.append(input);
    if (opts.unit) wrap.append(h("span", "unit", opts.unit));
    return wrap;
  }

  private select(
    options: Array<[string, string]>,
    value: string,
    onChange: (v: string) => void,
  ): HTMLSelectElement {
    const s = h("select", "field");
    for (const [v, label] of options) {
      const o = h("option", "", label);
      o.value = v;
      o.selected = v === value;
      s.append(o);
    }
    if (!options.some(([v]) => v === value) && value) {
      const o = h("option", "", value);
      o.value = value;
      o.selected = true;
      s.prepend(o);
    }
    s.addEventListener("change", () => onChange(s.value));
    return s;
  }

  private buttons(
    items: Array<{ icon?: string; label: string; title?: string; active?: boolean; action: () => void }>,
  ): HTMLElement {
    const seg = h("div", "seg fseg");
    for (const it of items) {
      const b = h("button", it.active ? "active" : "");
      b.type = "button";
      b.title = it.title ?? it.label;
      if (it.icon) b.append(icon(it.icon, 14));
      else b.append(h("span", "", it.label));
      b.addEventListener("click", () => {
        it.action();
        this.render(true);
      });
      seg.append(b);
    }
    return seg;
  }

  private button(label: string, action: () => void, iconName?: string): HTMLButtonElement {
    const b = h("button", "btn sm fbtn");
    b.type = "button";
    if (iconName) b.append(icon(iconName, 14));
    b.append(h("span", "", label));
    b.addEventListener("click", action);
    return b;
  }

  private editStyleButton(): HTMLElement {
    const r = h("div", "frow end");
    r.append(this.button("Edit style", () => this.deps.editStyle(), "code"));
    return r;
  }

  // ---- tabs ----

  private vertexStyle(st: StyleObj): HTMLElement[] {
    const a = this.act;
    const swatches = h("div", "swatches");
    for (const [fill, stroke, font] of SWATCHES) {
      const b = h("button", "qswatch");
      b.type = "button";
      b.title = `${fill} / ${stroke}`;
      b.style.background = fill;
      b.style.borderColor = stroke;
      b.addEventListener("click", () =>
        a.setStyles({ fillColor: fill, strokeColor: stroke, fontColor: font ?? null }),
      );
      swatches.append(b);
    }
    const dashed = String(st.dashed ?? "0") === "1";
    const pattern = !dashed ? "solid" : String(st.dashPattern ?? "") === "1 2" ? "dotted" : "dashed";
    return [
      this.section("Quick style", swatches),
      this.section(
        "Shape",
        this.color("Fill", "fillColor", st, "#ffffff"),
        this.color("Line", "strokeColor", st, "#000000"),
        this.row(
          "Line width",
          this.number(Number(st.strokeWidth ?? 1), (n) => a.setStyle("strokeWidth", String(n)), {
            min: 0,
            step: 0.5,
            unit: "pt",
          }),
        ),
        this.row("Pattern", this.patternSelect(pattern)),
        this.row(
          "Opacity",
          this.number(Number(st.opacity ?? 100), (n) => a.setStyle("opacity", n >= 100 ? null : String(n)), {
            min: 0,
            max: 100,
            unit: "%",
          }),
        ),
        this.check("Rounded", "rounded", st, "1", "0"),
        this.check("Shadow", "shadow", st),
        this.check("Glass", "glass", st),
        this.check("Dashed outline", "dashed", st),
      ),
    ];
  }

  private patternSelect(value: string): HTMLSelectElement {
    const a = this.act;
    return this.select(
      [
        ["solid", "Solid"],
        ["dashed", "Dashed"],
        ["dotted", "Dotted"],
      ],
      value,
      (v) =>
        a.setStyles({
          dashed: v === "solid" ? null : "1",
          dashPattern: v === "dotted" ? "1 2" : null,
        }),
    );
  }

  private edgeStyle(st: StyleObj, raw: Map<string, string>): HTMLElement[] {
    const a = this.act;
    const dashed = String(st.dashed ?? "0") === "1";
    const pattern = !dashed ? "solid" : String(st.dashPattern ?? "") === "1 2" ? "dotted" : "dashed";
    const arrows: Array<[string, string]> = ARROWS.map((x) => [x, x === "none" ? "None" : x]);
    return [
      this.section(
        "Connector",
        this.color("Line", "strokeColor", st, "#000000"),
        this.row(
          "Width",
          this.number(Number(st.strokeWidth ?? 1), (n) => a.setStyle("strokeWidth", String(n)), {
            min: 0,
            step: 0.5,
            unit: "pt",
          }),
        ),
        this.row("Pattern", this.patternSelect(pattern)),
        this.row(
          "Waypoints",
          this.select(
            WAYPOINTS.map((w, i) => [String(i), w.label]),
            String(waypointIndex(raw)),
            (v) => {
              const w = WAYPOINTS[Number(v)];
              if (!w) return;
              a.setStyles({ edgeStyle: w.edgeStyle, curved: w.curved ? "1" : null, elbow: w.elbow ?? null });
            },
          ),
        ),
        this.row(
          "Line start",
          this.select(arrows, String(st.startArrow ?? "none"), (v) => a.setStyle("startArrow", v)),
        ),
        this.row(
          "Line end",
          this.select(arrows, String(st.endArrow ?? "classic"), (v) => a.setStyle("endArrow", v)),
        ),
        this.check("Rounded", "rounded", st, "1", "0"),
        this.check("Shadow", "shadow", st),
      ),
    ];
  }

  private text(st: StyleObj): HTMLElement[] {
    const a = this.act;
    const fs = st.fontStyle;
    const align = String(st.align ?? "center");
    const valign = String(st.verticalAlign ?? "middle");
    return [
      this.section(
        "Font",
        this.row(
          "Family",
          this.select(
            FONTS.map((f) => [f, f]),
            String(st.fontFamily ?? "Helvetica"),
            (v) => a.setStyle("fontFamily", v),
          ),
        ),
        this.row(
          "Size",
          this.number(Number(st.fontSize ?? 12), (n) => a.setStyle("fontSize", String(n)), {
            min: 1,
            unit: "pt",
          }),
        ),
        this.row(
          "Style",
          this.buttons([
            {
              label: "B",
              title: "Bold (⌘B)",
              active: hasFlag(fs, FONT.bold),
              action: () => a.toggleFontFlag(FONT.bold),
            },
            {
              label: "I",
              title: "Italic (⌘I)",
              active: hasFlag(fs, FONT.italic),
              action: () => a.toggleFontFlag(FONT.italic),
            },
            {
              label: "U",
              title: "Underline (⌘U)",
              active: hasFlag(fs, FONT.underline),
              action: () => a.toggleFontFlag(FONT.underline),
            },
          ]),
        ),
        this.color("Font color", "fontColor", st, "#000000", "default"),
      ),
      this.section(
        "Alignment",
        this.row(
          "Horizontal",
          this.buttons(
            (["left", "center", "right"] as const).map((v) => ({
              icon: `align-${v}`,
              label: v,
              active: align === v,
              action: () => a.setStyle("align", v),
            })),
          ),
        ),
        this.row(
          "Vertical",
          this.buttons(
            (["top", "middle", "bottom"] as const).map((v) => ({
              icon: `valign-${v}`,
              label: v,
              active: valign === v,
              action: () => a.setStyle("verticalAlign", v),
            })),
          ),
        ),
        this.check("Word wrap", "whiteSpace", st, "wrap"),
        this.check("Formatted text", "html", st),
        this.color("Label background", "labelBackgroundColor", st, "#ffffff"),
      ),
    ];
  }

  private arrange(view: DiagramView, cells: MxCell[], vertices: MxCell[]): HTMLElement[] {
    const a = this.act;
    const out: HTMLElement[] = [];
    const order = h("div", "frow gap");
    order.append(
      this.button("To front", () => a.toFront(), "front"),
      this.button("To back", () => a.toBack(), "back"),
    );
    const groupRow = h("div", "frow gap");
    if (cells.length > 1) groupRow.append(this.button("Group", () => a.group(), "group"));
    if (cells.some((c) => c.getChildCount() > 0))
      groupRow.append(this.button("Ungroup", () => a.ungroup(), "ungroup"));
    out.push(this.section("Order", order, ...(groupRow.childElementCount ? [groupRow] : [])));

    const first = vertices[0];
    const geo = first ? view.graph.getModel().getGeometry(first) : null;
    if (geo && !geo.relative) {
      const st = view.graph.getCurrentCellStyle(first as MxCell) as StyleObj;
      out.push(
        this.section(
          "Size & position",
          this.row(
            "Width",
            this.number(geo.width, (n) => a.setGeometry("width", n), { min: 1, unit: "pt" }),
            h("span", "flabel small", "Height"),
            this.number(geo.height, (n) => a.setGeometry("height", n), { min: 1, unit: "pt" }),
          ),
          this.row(
            "Left",
            this.number(geo.x, (n) => a.setGeometry("x", n), { unit: "pt" }),
            h("span", "flabel small", "Top"),
            this.number(geo.y, (n) => a.setGeometry("y", n), { unit: "pt" }),
          ),
          this.row(
            "Angle",
            this.number(
              Number(st.rotation ?? 0),
              (n) => a.setStyle("rotation", n % 360 === 0 ? null : String(n % 360), vertices),
              {
                unit: "°",
              },
            ),
          ),
        ),
      );
    }
    if (vertices.length > 1) {
      out.push(
        this.section(
          "Align",
          this.buttons(
            (["left", "center", "right"] as const).map((v) => ({
              icon: `align-${v}`,
              label: v,
              action: () => a.align(v),
            })),
          ),
          this.buttons(
            (["top", "middle", "bottom"] as const).map((v) => ({
              icon: `valign-${v}`,
              label: v,
              action: () => a.align(v),
            })),
          ),
          ...(vertices.length > 2
            ? [
                this.buttons([
                  { label: "Distribute horizontally", action: () => a.distribute(true) },
                  { label: "Vertically", action: () => a.distribute(false) },
                ]),
              ]
            : []),
        ),
      );
    }
    out.push(this.editStyleButton());
    return out;
  }

  private diagram(view: DiagramView): HTMLElement[] {
    const grid = h("input");
    grid.type = "checkbox";
    grid.checked = view.graph.isGridEnabled();
    grid.addEventListener("change", () => view.setGridEnabled(grid.checked));
    const gridRow = h("label", "frow");
    gridRow.append(
      grid,
      h("span", "flabel grow", "Grid"),
      this.number(view.graph.gridSize, (n) => view.setGridSize(n), { min: 1, unit: "pt" }),
    );
    const bg = view.background;
    const bgBox = h("input");
    bgBox.type = "checkbox";
    bgBox.checked = bg !== null;
    const bgPick = h("input", "swatch-input");
    bgPick.type = "color";
    bgPick.value = toHexColor(bg) ?? "#ffffff";
    bgPick.disabled = bg === null;
    bgBox.addEventListener("change", () => {
      view.setBackground(bgBox.checked ? bgPick.value : null);
      this.render(true);
    });
    bgPick.addEventListener("change", () => view.setBackground(bgPick.value));
    const bgRow = h("label", "frow");
    bgRow.append(bgBox, h("span", "flabel grow", "Background"), bgPick);

    const name = h("input", "field");
    name.value = view.pageName ?? "";
    name.addEventListener("change", () => view.renamePage(view.page, name.value));
    name.addEventListener("keydown", (e) => {
      if (e.key === "Enter") name.blur();
    });
    const pageButtons = h("div", "frow gap");
    pageButtons.append(
      this.button("Add page", () => view.addPage(), "plus"),
      this.button("Duplicate", () => view.duplicatePage(view.page), "copy"),
    );
    if (view.pageCount > 1) {
      const del = this.button("Delete", () => view.deletePage(view.page), "delete");
      del.classList.add("danger");
      pageButtons.append(del);
    }
    return [
      this.section("View", gridRow, bgRow),
      this.section("Page", this.row("Name", name), pageButtons),
      h(
        "p",
        "fhint",
        "Draw with the tools on the left (R rectangle, O ellipse, D diamond, T text, L line, A arrow, E connector) and comment for the agent with C (shape), ⇧C (area) or P (sketch). With nothing selected, the style bar sets the look of new shapes.",
      ),
    ];
  }
}
