// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { type EditContext, editKey } from "./editmode";
import type { EditActions } from "./editor";
import type { DiagramView } from "./viewer";

function context(selected: number) {
  const calls: string[] = [];
  const record =
    (name: string) =>
    (...args: unknown[]) =>
      calls.push(args.length ? `${name}(${args.join(",")})` : name);
  const actions = new Proxy({}, { get: (_t, p: string) => record(p) }) as unknown as EditActions;
  const graph = {
    getSelectionCells: () => Array.from({ length: selected }, (_, i) => ({ id: `c${i}` })),
    clearSelection: record("clearSelection"),
  };
  const ctx: EditContext = {
    actions,
    view: { graph } as unknown as DiagramView,
    save: record("save"),
    editStyle: record("editStyle"),
    comment: record("comment"),
    commentArea: record("commentArea"),
    message: record("message"),
  };
  const press = (key: string, opts: Partial<KeyboardEvent> = {}) => {
    const used = editKey(
      {
        key,
        code: "",
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        ...opts,
      } as KeyboardEvent,
      ctx,
    );
    return used ? calls.splice(0) : [];
  };
  return { press };
}

describe("draw.io keyboard shortcuts", () => {
  it("maps ⌘ shortcuts", () => {
    const { press } = context(1);
    const cmd = (key: string, more: Partial<KeyboardEvent> = {}) => press(key, { metaKey: true, ...more });
    expect(cmd("z")).toEqual(["undo"]);
    expect(cmd("z", { shiftKey: true })).toEqual(["redo"]);
    expect(cmd("y")).toEqual(["redo"]);
    expect(cmd("c")).toEqual(["copy"]);
    expect(cmd("x")).toEqual(["copy(true)"]);
    expect(cmd("v")).toEqual(["paste"]);
    expect(cmd("d")).toEqual(["duplicate"]);
    expect(cmd("g")).toEqual(["group"]);
    expect(cmd("u", { shiftKey: true })).toEqual(["ungroup"]);
    expect(cmd("f", { shiftKey: true })).toEqual(["toFront"]);
    expect(cmd("b", { shiftKey: true })).toEqual(["toBack"]);
    expect(cmd("b")).toEqual(["toggleFontFlag(1)"]);
    expect(cmd("i")).toEqual(["toggleFontFlag(2)"]);
    expect(cmd("u")).toEqual(["toggleFontFlag(4)"]);
    expect(cmd("e")).toEqual(["editStyle"]);
    expect(cmd("s")).toEqual(["save"]);
    expect(cmd("Backspace")).toEqual(["delete(true)"]);
    expect(cmd("a")).toEqual(["selectAll"]);
    // Ctrl works like ⌘ (Windows, Linux)
    expect(press("z", { ctrlKey: true })).toEqual(["undo"]);
  });

  it("maps plain keys that need a selection", () => {
    const { press } = context(2);
    expect(press("Backspace")).toEqual(["delete(false)"]);
    expect(press("Delete")).toEqual(["delete(false)"]);
    expect(press("Enter")).toEqual(["editText"]);
    expect(press("F2")).toEqual(["editText"]);
    expect(press("ArrowLeft")).toEqual(["nudge(-1,0,false)"]);
    expect(press("ArrowDown", { shiftKey: true })).toEqual(["nudge(0,1,true)"]);
    expect(press("Escape")).toEqual(["clearSelection"]);
    expect(press("L", { altKey: true, shiftKey: true, code: "KeyL" })).toEqual(["align(left)"]);
    expect(press("c", { altKey: true, code: "KeyC" })).toEqual(["comment"]);
  });

  it("ignores selection keys without a selection and leaves letters alone", () => {
    const { press } = context(0);
    expect(press("Backspace")).toEqual([]);
    expect(press("Enter")).toEqual([]);
    expect(press("ArrowLeft")).toEqual([]);
    expect(press("e", { metaKey: true })).toEqual([]);
    expect(press("c", { metaKey: true })).toEqual([]); // ⌘C without a selection is the browser's
    expect(press("r")).toEqual([]);
  });
});
