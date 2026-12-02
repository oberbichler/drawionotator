/** Comment model and the rules that turn user input into agent instructions. */
import type { Rect } from "./geometry";
import type { Shape, ShapePayload } from "./sketch";

export type CommentKind = "cells" | "area" | "general";
export type CommentStatus = "sent" | "delivered" | "resolved";
/** What the user wants done with selected cells (`feedback::Action` in Rust). */
export type Action = "comment" | "relabel" | "delete";

/** A cell as the viewer describes it to the agent (`feedback::CellRef`). */
export interface CellRef {
  id: string;
  kind: "vertex" | "edge" | "group";
  label: string;
  style: string | null;
  /** `[x, y, w, h]` in diagram units. */
  bounds: Rect | null;
  /** Edge ends and containers as `id "label"`. */
  source: string | null;
  target: string | null;
  container: string | null;
  /** Groups and containers: the cells directly inside, as `id "label"`. */
  children?: string[];
}

export interface Comment {
  /** Stable id shared with the agent, e.g. `c3`. */
  id: string;
  kind: CommentKind;
  /** 1-based page, 0 for general comments. */
  page: number;
  pageName: string | null;
  /** The page's stable id (the index changes when pages move); UI only. */
  pageId: string | null;
  action: Action;
  replacement: string | null;
  cells: CellRef[];
  comment: string;
  /** Area in diagram units. */
  rect: Rect | null;
  /** PNG screenshot, base64 without prefix (full resolution). */
  image: string | null;
  /** Downscaled screenshot sent to the agent by default (saves tokens). */
  preview: string | null;
  /** Sketch drawn over the diagram (area comments; `rect` is its padded bounds). UI only. */
  sketch?: Shape[];
  /** The sketch described for the agent. */
  shapes?: ShapePayload[];
  /** Full-resolution screenshot of a sketch's area without the sketch. */
  clean?: string;
  status: CommentStatus;
  createdAt: number;
}

/** What the composer is about to send. */
export type CommentDraft = Omit<
  Comment,
  "id" | "comment" | "status" | "createdAt" | "replacement" | "action"
>;

export interface AgentMessage {
  message: string;
  resolved: string[];
  highlight: string[];
  createdAt: number;
}

/** Wire format expected by the backend (`FeedbackItem` in Rust). */
export type FeedbackPayload = Omit<Comment, "status" | "createdAt" | "pageId" | "sketch">;

export function toPayload(c: Comment): FeedbackPayload {
  const { status: _s, createdAt: _c, pageId: _p, sketch: _k, ...payload } = c;
  return payload;
}

/** Actions the composer cycles through with Tab, depending on what is selected. */
export function actionsFor(draft: Pick<CommentDraft, "kind" | "cells">): Action[] {
  if (draft.kind !== "cells" || draft.cells.length === 0) return ["comment"];
  return draft.cells.length === 1 ? ["comment", "relabel", "delete"] : ["comment", "delete"];
}

export function nextAction(current: Action, available: Action[], step = 1): Action {
  const i = available.indexOf(current);
  return available[(i + step + available.length) % available.length] ?? "comment";
}

/**
 * Build the comment for a draft. `text` is what the user typed: the new label
 * for `relabel`, an optional reason for `delete`, the comment otherwise.
 * Returns `null` when there is nothing to send.
 */
export function commit(
  draft: CommentDraft,
  action: Action,
  text: string,
  id: string,
  now = Date.now(),
): Comment | null {
  const trimmed = text.trim();
  if (action === "comment" && !trimmed && draft.kind !== "area") return null;
  if (action === "relabel" && draft.cells.length !== 1) return null;
  return {
    ...draft,
    id,
    action,
    replacement: action === "relabel" ? text.trim() : null,
    comment: action === "relabel" ? "" : trimmed,
    status: "sent",
    createdAt: now,
  };
}

/** Short human description of what a comment points at. */
export function describeTarget(c: Pick<Comment, "kind" | "cells" | "pageName" | "page" | "sketch">): string {
  if (c.kind === "general") return "Message";
  if (c.sketch?.length) return c.cells.length ? `Sketch · ${plural(c.cells.length, "cell")}` : "Sketch";
  if (c.kind === "area") {
    return c.cells.length ? `Area · ${plural(c.cells.length, "cell")}` : "Area";
  }
  const names = c.cells.map(cellName);
  if (names.length <= 2) return names.join(", ");
  return `${names.slice(0, 2).join(", ")} +${names.length - 2}`;
}

export function cellName(c: Pick<CellRef, "label" | "id" | "kind">): string {
  const label = c.label.replace(/\s+/g, " ").trim();
  if (label) return label.length > 32 ? `${label.slice(0, 31)}…` : label;
  return c.kind === "edge" ? `connector ${c.id}` : `#${c.id}`;
}

/** Advance statuses only forward (sent → delivered → resolved). */
export function advance(current: CommentStatus, next: CommentStatus): CommentStatus {
  const order: CommentStatus[] = ["sent", "delivered", "resolved"];
  return order.indexOf(next) > order.indexOf(current) ? next : current;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}
