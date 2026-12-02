/**
 * Keyboard shortcuts and context menus of the canvas, following draw.io's
 * (Help → Keyboard shortcuts in draw.io).
 */
import type { EditActions } from "./editor";
import { FONT } from "./lib/style";
import { isMac } from "./ui/dom";
import { type MenuItem, showMenu } from "./ui/menu";
import type { DiagramView } from "./viewer";

export interface EditContext {
  actions: EditActions;
  view: DiagramView;
  save: () => void;
  editStyle: () => void;
  comment: () => void;
  commentArea: () => void;
  message: () => void;
}

const mod = isMac ? "⌘" : "Ctrl+";
const shift = isMac ? "⇧" : "Shift+";

/** Handle an editing key. Returns whether it was used. */
export function editKey(e: KeyboardEvent, c: EditContext): boolean {
  const a = c.actions;
  const g = c.view.graph;
  const m = e.metaKey || e.ctrlKey;
  const k = e.key.toLowerCase();
  const has = g.getSelectionCells().length > 0;
  // text selected elsewhere (a reply in the sidebar, a command): ⌘C/⌘X/⌘A are the browser's
  const textSelected = !!window.getSelection()?.toString();
  if (m && textSelected && ["c", "x", "a"].includes(k)) return false;
  if (m) {
    if (k === "z" && e.shiftKey) a.redo();
    else if (k === "z") a.undo();
    else if (k === "y") a.redo();
    else if (k === "c" && has) void a.copy();
    else if (k === "x" && has) void a.copy(true);
    else if (k === "v") void a.paste();
    else if (k === "d" || k === "enter") a.duplicate();
    else if (k === "a" && e.shiftKey) g.clearSelection();
    else if (k === "a") a.selectAll();
    else if (k === "g" && !e.shiftKey) a.group();
    else if (k === "u" && e.shiftKey) a.ungroup();
    else if (k === "f" && e.shiftKey) a.toFront();
    else if (k === "b" && e.shiftKey) a.toBack();
    else if (k === "b") a.toggleFontFlag(FONT.bold);
    else if (k === "i") a.toggleFontFlag(FONT.italic);
    else if (k === "u") a.toggleFontFlag(FONT.underline);
    else if (k === "e" && !e.shiftKey && has) c.editStyle();
    else if (k === "s") c.save();
    else if ((k === "backspace" || k === "delete") && has) a.delete(true);
    else return false;
    return true;
  }
  if (e.altKey && e.shiftKey) {
    const align: Record<string, Parameters<EditActions["align"]>[0]> = {
      KeyL: "left",
      KeyC: "center",
      KeyR: "right",
      KeyT: "top",
      KeyM: "middle",
      KeyB: "bottom",
    };
    const how = align[e.code];
    if (how) {
      a.align(how);
      return true;
    }
  }
  if (e.altKey && e.code === "KeyC") {
    c.comment();
    return true;
  }
  const arrows: Record<string, [number, number]> = {
    ArrowLeft: [-1, 0],
    ArrowRight: [1, 0],
    ArrowUp: [0, -1],
    ArrowDown: [0, 1],
  };
  const arrow = arrows[e.key];
  if (arrow && has) {
    a.nudge(arrow[0], arrow[1], e.shiftKey);
    return true;
  }
  if ((e.key === "Backspace" || e.key === "Delete") && has) a.delete(false);
  else if ((e.key === "F2" || e.key === "Enter") && has) a.editText();
  else if (e.key === "Escape" && has) g.clearSelection();
  else return false;
  return true;
}

/** Right-click on the canvas. */
export function editMenu(x: number, y: number, c: EditContext): void {
  const a = c.actions;
  const g = c.view.graph;
  const cells = g.getSelectionCells();
  const has = cells.length > 0;
  const items: MenuItem[] = [
    { label: "Undo", shortcut: `${mod}Z`, action: () => a.undo(), disabled: !a.canUndo() },
    { label: "Redo", shortcut: `${shift}${mod}Z`, action: () => a.redo(), disabled: !a.canRedo() },
    "-",
  ];
  if (has) {
    items.push(
      { label: "Comment for the agent…", shortcut: "C", action: c.comment },
      "-",
      { label: "Cut", shortcut: `${mod}X`, action: () => void a.copy(true) },
      { label: "Copy", shortcut: `${mod}C`, action: () => void a.copy() },
      { label: "Paste", shortcut: `${mod}V`, action: () => void a.paste() },
      { label: "Duplicate", shortcut: `${mod}D`, action: () => a.duplicate() },
      { label: "Delete", shortcut: "⌫", action: () => a.delete(), danger: true },
      "-",
      { label: "Edit text", shortcut: "F2", action: () => a.editText(), disabled: cells.length !== 1 },
      { label: "Edit style…", shortcut: `${mod}E`, action: c.editStyle },
      "-",
      { label: "To front", shortcut: `${shift}${mod}F`, action: () => a.toFront() },
      { label: "To back", shortcut: `${shift}${mod}B`, action: () => a.toBack() },
    );
    if (cells.length > 1) items.push({ label: "Group", shortcut: `${mod}G`, action: () => a.group() });
    if (cells.some((cell) => cell.getChildCount() > 0)) {
      items.push({ label: "Ungroup", shortcut: `${shift}${mod}U`, action: () => a.ungroup() });
    }
  } else {
    items.push(
      { label: "Paste", shortcut: `${mod}V`, action: () => void a.paste() },
      "-",
      { label: "Select vertices", action: () => a.selectAll("vertices") },
      { label: "Select edges", action: () => a.selectAll("edges") },
      { label: "Select all", shortcut: `${mod}A`, action: () => a.selectAll() },
      "-",
      { label: "Comment on an area", shortcut: "⇧C", action: c.commentArea },
      { label: "Message to the agent…", shortcut: "/", action: c.message },
    );
  }
  showMenu(x, y, items);
}

/** Right-click on a page tab. */
export function pageMenu(x: number, y: number, view: DiagramView, index: number, rename: () => void): void {
  showMenu(x, y, [
    { label: "Rename…", action: rename },
    { label: "Duplicate", action: () => view.duplicatePage(index) },
    { label: "Move left", action: () => view.movePage(index, index - 1), disabled: index === 0 },
    {
      label: "Move right",
      action: () => view.movePage(index, index + 1),
      disabled: index >= view.pageCount - 1,
    },
    "-",
    { label: "Add page", action: () => view.addPage() },
    "-",
    { label: "Delete", action: () => view.deletePage(index), disabled: view.pageCount < 2, danger: true },
  ]);
}
