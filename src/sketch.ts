/**
 * The sketch layer of a diagram view (PDFnotator's draw tool): the sketch
 * being drawn with its own undo, typed notes, the "type to comment" hint, and
 * the sketches of comments that are not resolved yet. Shapes live in diagram
 * units; one SVG transform follows zoom and pan.
 */
import type { Rect, View } from "./lib/geometry";
import {
  extendShape,
  isAccidental,
  NOTE_FONT,
  NOTE_SIZE,
  type Point,
  type Shape,
  type ShapeType,
  SKETCH_COLOR,
  STROKE_PX,
  shapePath,
  sketchBounds,
  textOrigin,
  textShape,
} from "./lib/sketch";

const SVG_NS = "http://www.w3.org/2000/svg";

/** A sent sketch shown until its comment is resolved. */
export interface SketchMark {
  shapes: readonly Shape[];
  status: string;
}

/** Fill an SVG group with one element per shape (diagram units). */
function fill(g: SVGGElement, shapes: readonly Shape[]): void {
  g.replaceChildren(
    ...shapes.map((s) => {
      if (s.type === "text") {
        const text = document.createElementNS(SVG_NS, "text");
        const [x, y] = textOrigin(s);
        text.setAttribute("x", String(x));
        text.setAttribute("y", String(y));
        text.style.font = NOTE_FONT;
        text.textContent = s.label ?? "";
        return text;
      }
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", shapePath(s));
      path.setAttribute("vector-effect", "non-scaling-stroke");
      path.setAttribute("stroke-width", String(STROKE_PX));
      return path;
    }),
  );
}

/**
 * Paint shapes on a canvas whose transform maps diagram units; `lineWidth`
 * in diagram units (the caller knows the image scale).
 */
export function paintShapes(
  ctx: CanvasRenderingContext2D,
  shapes: readonly Shape[],
  lineWidth: number,
): void {
  ctx.save();
  ctx.strokeStyle = SKETCH_COLOR;
  ctx.fillStyle = SKETCH_COLOR;
  ctx.lineWidth = lineWidth;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.font = NOTE_FONT;
  for (const s of shapes) {
    if (s.type === "text") ctx.fillText(s.label ?? "", ...textOrigin(s));
    else ctx.stroke(new Path2D(shapePath(s)));
  }
  ctx.restore();
}

/** Width of a note in diagram units. */
function measure(label: string): number {
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) return label.length * NOTE_SIZE * 0.6;
  ctx.font = NOTE_FONT;
  return ctx.measureText(label).width;
}

export class SketchLayer {
  private readonly svg: SVGSVGElement;
  private readonly root: SVGGElement;
  private readonly marksGroup: SVGGElement;
  private readonly live: SVGGElement;
  private readonly hint: HTMLButtonElement;
  private shapesValue: Shape[] = [];
  private current: Shape | null = null;
  /** Shapes taken back with undo, newest last. */
  private undone: Shape[] = [];
  private note: { input: HTMLInputElement; at: Point } | null = null;
  private hintAllowed = true;
  /** The shape the next stroke draws. */
  shape: ShapeType = "pen";
  /** The sketch changed (a shape was added or removed). */
  onChange: () => void = () => {};
  /** The hint below the sketch was clicked. */
  onComment: () => void = () => {};

  constructor(
    private readonly overlay: HTMLElement,
    private readonly view: () => View,
  ) {
    this.svg = document.createElementNS(SVG_NS, "svg");
    this.svg.setAttribute("class", "sketch-layer");
    this.svg.setAttribute("aria-hidden", "true");
    this.root = document.createElementNS(SVG_NS, "g");
    this.marksGroup = document.createElementNS(SVG_NS, "g");
    this.live = document.createElementNS(SVG_NS, "g");
    this.live.setAttribute("class", "sketch-live");
    this.root.append(this.marksGroup, this.live);
    this.svg.append(this.root);
    this.hint = document.createElement("button");
    this.hint.type = "button";
    this.hint.className = "sketch-hint";
    this.hint.textContent = "Type to comment · Esc discards";
    this.hint.hidden = true;
    this.hint.addEventListener("click", (e) => {
      e.stopPropagation();
      this.onComment();
    });
    overlay.append(this.svg, this.hint);
  }

  /** The finished shapes of the pending sketch. */
  get shapes(): readonly Shape[] {
    return this.shapesValue.filter((s) => s !== this.current);
  }

  /** A sketch is waiting for its comment (and no stroke is in progress). */
  get pending(): boolean {
    return this.shapesValue.length > 0 && this.current === null;
  }

  get typingNote(): boolean {
    return this.note !== null;
  }

  get canUndo(): boolean {
    return this.pending;
  }

  get canRedo(): boolean {
    return this.undone.length > 0 && this.current === null;
  }

  /** Show the hint (hidden while the composer is open). */
  set hintVisible(v: boolean) {
    this.hintAllowed = v;
    this.layout();
  }

  begin(p: Point): void {
    this.commitNote();
    this.current = { type: this.shape, points: [p] };
    this.shapesValue.push(this.current);
    this.render();
  }

  extend(p: Point): void {
    if (!this.current) return;
    extendShape(this.current, p, 1 / this.view().scale);
    this.render();
  }

  /** Finish the shape being drawn; `cancel` drops it. */
  end(cancel = false): void {
    const shape = this.current;
    if (!shape) return;
    this.current = null;
    if (cancel || isAccidental(shape, this.view().scale)) this.shapesValue.pop();
    else this.undone = []; // a new shape starts a new history
    this.render();
    this.onChange();
  }

  undo(): void {
    if (!this.canUndo) return;
    const shape = this.shapesValue.pop();
    if (shape) this.undone.push(shape);
    this.render();
    this.onChange();
  }

  redo(): void {
    if (!this.canRedo) return;
    const shape = this.undone.pop();
    if (shape) this.shapesValue.push(shape);
    this.render();
    this.onChange();
  }

  /** Discard the sketch (sent, Esc, other tool or page), including what redo could bring back. */
  clear(): void {
    if (!this.shapesValue.length && !this.undone.length && !this.note) return;
    this.dropNote();
    this.shapesValue = [];
    this.current = null;
    this.undone = [];
    this.render();
    this.onChange();
  }

  /** Place a note at `p` (diagram units) and focus its input. */
  placeNote(p: Point): void {
    this.commitNote();
    const input = document.createElement("input");
    input.className = "sketch-note";
    input.type = "text";
    input.spellcheck = false;
    input.setAttribute("aria-label", "Note on the sketch");
    input.addEventListener("input", () => (input.style.width = `${input.value.length + 1}ch`));
    input.addEventListener("keydown", (e) => {
      e.stopPropagation(); // the app's shortcuts must not see the note's keys
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        this.commitNote();
      } else if (e.key === "Escape") {
        e.preventDefault();
        this.dropNote();
      }
    });
    input.addEventListener("blur", () => {
      if (this.note?.input === input) this.commitNote();
    });
    this.overlay.append(input);
    this.note = { input, at: p };
    this.layout();
    input.focus({ preventScroll: true });
  }

  /** Add the note being typed to the sketch (or drop it when empty). */
  commitNote(): void {
    const note = this.note;
    if (!note) return;
    const label = note.input.value.trim();
    this.dropNote();
    if (!label) return;
    this.shapesValue.push(textShape(note.at, label, measure(label)));
    this.undone = [];
    this.render();
    this.onChange();
  }

  private dropNote(): void {
    const input = this.note?.input;
    this.note = null;
    input?.remove();
    this.layout();
  }

  /** Sketches of sent comments on this page. */
  setMarks(marks: SketchMark[]): void {
    this.marksGroup.replaceChildren(
      ...marks.map((m) => {
        const g = document.createElementNS(SVG_NS, "g");
        g.setAttribute("class", `sketch-mark ${m.status}`);
        fill(g, m.shapes);
        return g;
      }),
    );
  }

  /** Area of the pending sketch for its screenshot (diagram units). */
  bounds(pad = 24): Rect | null {
    const shapes = this.shapes;
    return shapes.length ? sketchBounds(shapes, pad) : null;
  }

  private render(): void {
    fill(this.live, this.shapesValue);
    this.layout();
  }

  /** Follow the view (zoom, pan). */
  layout(): void {
    const { scale: s, tx, ty } = this.view();
    this.root.setAttribute("transform", `matrix(${s} 0 0 ${s} ${tx * s} ${ty * s})`);
    const toScreen = ([x, y]: Point): Point => [(x + tx) * s, (y + ty) * s];
    if (this.note) {
      const [x, y] = toScreen(this.note.at);
      const size = NOTE_SIZE * s;
      Object.assign(this.note.input.style, {
        left: `${x}px`,
        top: `${y - size * 0.75}px`,
        fontSize: `${size}px`,
      });
    }
    const done = this.shapes;
    this.hint.hidden = !this.hintAllowed || !done.length || this.current !== null || this.note !== null;
    if (!this.hint.hidden) {
      const [x, y, , h] = sketchBounds(done, 6);
      const [sx, sy] = toScreen([x, y + h]);
      this.hint.style.left = `${sx}px`;
      this.hint.style.top = `${sy}px`;
    }
  }
}
