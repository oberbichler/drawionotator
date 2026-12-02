/** Small DOM helpers and icons. */
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  AlignVerticalJustifyCenter,
  AlignVerticalJustifyEnd,
  AlignVerticalJustifyStart,
  Baseline,
  Bot,
  BringToFront,
  Brush,
  Check,
  CheckCheck,
  Clock,
  Code,
  Copy,
  createElement,
  FolderOpen,
  Group,
  type IconNode,
  Layers,
  LoaderCircle,
  MessageSquare,
  MessageSquareText,
  Minus,
  MousePointer2,
  MoveUpRight,
  PaintBucket,
  PanelRight,
  Pencil,
  PencilLine,
  PenLine,
  Plug,
  Plus,
  Redo2,
  SendHorizontal,
  SendToBack,
  Shapes,
  Square,
  SquareDashedMousePointer,
  Trash2,
  TriangleAlert,
  Type,
  Undo2,
  Ungroup,
  Workflow,
  X,
} from "lucide";

import { toolIcon } from "./toolicons";

export const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

const ICONS: Record<string, IconNode> = {
  "align-left": AlignLeft,
  "align-center": AlignCenter,
  "align-right": AlignRight,
  "valign-top": AlignVerticalJustifyStart,
  "valign-middle": AlignVerticalJustifyCenter,
  "valign-bottom": AlignVerticalJustifyEnd,
  annotate: MessageSquare,
  back: SendToBack,
  code: Code,
  edit: Pencil,
  fill: PaintBucket,
  font: Baseline,
  front: BringToFront,
  group: Group,
  layers: Layers,
  line: PencilLine,
  redo: Redo2,
  shadow: Layers,
  shapes: Shapes,
  undo: Undo2,
  ungroup: Ungroup,
  agent: Bot,
  area: SquareDashedMousePointer,
  check: Check,
  close: X,
  copy: Copy,
  delete: Trash2,
  delivered: CheckCheck,
  diagram: Workflow,
  message: MessageSquareText,
  minus: Minus,
  open: FolderOpen,
  panel: PanelRight,
  plug: Plug,
  plus: Plus,
  relabel: PenLine,
  resolved: Check,
  select: MousePointer2,
  sketch: Brush,
  "sketch-pen": Pencil,
  "sketch-arrow": MoveUpRight,
  "sketch-rect": Square,
  "sketch-text": Type,
  send: SendHorizontal,
  sending: LoaderCircle,
  sent: Clock,
  warning: TriangleAlert,
};

export function icon(name: string, size = 16): SVGElement {
  const custom = toolIcon(name, size);
  if (custom) return custom;
  const node = ICONS[name];
  if (!node) throw new Error(`unknown icon ${name}`);
  const el = createElement(node);
  el.setAttribute("width", String(size));
  el.setAttribute("height", String(size));
  el.setAttribute("aria-hidden", "true");
  return el;
}

/** Replace `<i data-icon="…">` placeholders. */
export function renderIcons(root: ParentNode = document): void {
  for (const i of Array.from(root.querySelectorAll<HTMLElement>("i[data-icon]"))) {
    i.replaceWith(icon(i.dataset.icon ?? "", Number(i.dataset.size ?? 16)));
  }
}

/** Element by id (throws early when the markup and code disagree). */
export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} missing in index.html`);
  return el as T;
}

/** Create an element with optional class and text. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

/** Resize a textarea to its content (up to `max` px). */
export function autoGrow(t: HTMLTextAreaElement, max = 180): void {
  t.style.height = "auto";
  t.style.height = `${Math.min(t.scrollHeight, max)}px`;
}

/** True while focus is in an editable field. */
export function isEditing(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest("textarea, input, select, [contenteditable=true]");
}

export const formatTime = (ts: number): string =>
  new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function basename(path: string | null): string {
  return (path ?? "").split(/[\\/]/).pop() ?? "";
}
