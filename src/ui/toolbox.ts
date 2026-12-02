/** The tool palette on the left of the canvas: select, drawing tools, comment tools. */
import { SHAPE_NAMES, SHAPE_TYPES, type ShapeType } from "../lib/sketch";
import { LINE_TOOLS, SHAPE_TOOLS } from "../lib/tools";
import { byId, h, icon } from "./dom";

export type ToolId = "select" | "hand" | string;

export interface ToolboxActions {
  select: (id: ToolId) => void;
  lock: () => void;
  message: () => void;
  /** Pick the sketch tool's shape. */
  shape: (shape: ShapeType) => void;
}

export function renderToolbox(active: ToolId, locked: boolean, shape: ShapeType, on: ToolboxActions): void {
  const onSelect = on.select;
  const onLock = on.lock;
  const box = byId("toolbox");
  const button = (id: ToolId, name: string, iconName: string, key?: string) => {
    const b = h("button", `tool${id === active ? " active" : ""}`);
    b.type = "button";
    b.dataset.tool = id;
    b.title = key ? `${name} (${key.length === 1 ? key.toUpperCase() : key})` : name;
    b.setAttribute("aria-label", name);
    b.setAttribute("aria-pressed", String(id === active));
    b.append(icon(iconName, 18));
    b.addEventListener("click", () => onSelect(id));
    // double-click keeps the tool for several shapes (like the lock)
    b.addEventListener("dblclick", () => {
      if (id !== "select" && id !== "hand" && !locked) onLock();
    });
    return b;
  };
  const group = (...items: HTMLElement[]) => {
    const g = h("div", "tool-group");
    g.append(...items);
    return g;
  };
  const message = h("button", "tool");
  message.type = "button";
  message.title = "Message to the agent (/)";
  message.setAttribute("aria-label", "Message to the agent");
  message.append(icon("message", 18));
  message.addEventListener("click", on.message);
  const comments = group(
    button("comment", "Comment on a shape", "t-comment", "c"),
    button("comment-area", "Comment on an area", "area", "⇧C"),
    button("comment-sketch", "Sketch for the agent", "sketch", "p"),
    message,
  );
  if (active === "comment-sketch") {
    // the sketch's shapes (⇥ cycles them)
    const shapes = h("div", "sketch-shapes");
    shapes.setAttribute("role", "radiogroup");
    shapes.setAttribute("aria-label", "Sketch shape");
    for (const s of SHAPE_TYPES) {
      const b = h("button", `tool small${s === shape ? " active" : ""}`);
      b.type = "button";
      b.dataset.shape = s;
      b.title = `${SHAPE_NAMES[s]} (⇥ switches)`;
      b.setAttribute("role", "radio");
      b.setAttribute("aria-label", SHAPE_NAMES[s]);
      b.setAttribute("aria-checked", String(s === shape));
      b.append(icon(`sketch-${s}`, 14));
      b.addEventListener("click", () => on.shape(s));
      shapes.append(b);
    }
    comments.append(shapes);
  }
  comments.classList.add("comment-tools");
  comments.prepend(h("span", "tool-label", "Agent"));
  const lock = h("button", `tool${locked ? " active" : ""}`);
  lock.type = "button";
  lock.title = "Keep the tool after drawing (Q)";
  lock.setAttribute("aria-label", "Keep tool");
  lock.setAttribute("aria-pressed", String(locked));
  lock.append(icon("t-lock", 16));
  lock.addEventListener("click", onLock);
  box.replaceChildren(
    group(button("select", "Select", "t-select", "v"), button("hand", "Hand", "t-hand", "h")),
    group(...SHAPE_TOOLS.map((t) => button(t.id, t.name, t.icon, t.key)), lock),
    group(...LINE_TOOLS.map((t) => button(t.id, t.name, t.icon, t.key))),
    comments,
  );
}
