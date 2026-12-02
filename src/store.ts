/**
 * Application state. Backend events and user actions change it through the
 * functions here; renderers subscribe and re-render once per microtask.
 */
import type { DocStatus, ServerStatus } from "./backend";
import { type AgentMessage, advance, type Comment, type CommentStatus } from "./lib/comments";

/** Autosave state of a diagram edited in the viewer. */
export type SaveStatus = "saved" | "dirty" | "saving" | "conflict" | "error";

export interface DocState {
  id: number;
  status: DocStatus;
  comments: Comment[];
  messages: AgentMessage[];
  /** File version the viewer's diagram is based on (for conflict detection). */
  version: number;
  save: SaveStatus;
}

export type SideTab = "format" | "conversation";

export interface State {
  docs: Map<number, DocState>;
  active: number | null;
  server: ServerStatus | null;
  sidebar: boolean;
  sideTab: SideTab;
}

export const state: State = {
  docs: new Map(),
  active: null,
  server: null,
  sidebar: true,
  sideTab: "format",
};

type Listener = () => void;
const listeners = new Set<Listener>();
let scheduled = false;

export function subscribe(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function changed(): void {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    for (const fn of listeners) fn();
  });
}

export function activeDoc(): DocState | null {
  return state.active === null ? null : (state.docs.get(state.active) ?? null);
}

/** Apply a server status: adds new tabs, updates existing ones, drops closed ones. */
export function applyStatus(server: ServerStatus): void {
  state.server = server;
  const seen = new Set<number>();
  for (const status of server.documents) {
    seen.add(status.id);
    const doc = state.docs.get(status.id);
    if (doc) doc.status = status;
    else
      state.docs.set(status.id, {
        id: status.id,
        status,
        comments: [],
        messages: [],
        version: 0,
        save: "saved",
      });
  }
  for (const id of state.docs.keys()) if (!seen.has(id)) state.docs.delete(id);
  if (state.active === null || !state.docs.has(state.active)) {
    state.active = server.documents[0]?.id ?? null;
  }
  changed();
}

export function setActive(id: number): void {
  if (state.docs.has(id) && state.active !== id) {
    state.active = id;
    changed();
  }
}

/** Ids are unique for the app's lifetime, so an agent never mixes up two comments. */
let counter = 0;
export function nextCommentId(): string {
  counter += 1;
  return `c${counter}`;
}

export function addComment(doc: number, c: Comment): void {
  state.docs.get(doc)?.comments.push(c);
  changed();
}

export function markComments(doc: number, ids: string[], status: CommentStatus): void {
  const d = state.docs.get(doc);
  if (!d) return;
  for (const c of d.comments) if (ids.includes(c.id)) c.status = advance(c.status, status);
  changed();
}

export function addMessage(doc: number, m: AgentMessage): void {
  const d = state.docs.get(doc);
  if (!d) return;
  d.messages.push(m);
  markComments(doc, m.resolved, "resolved");
}

export function toggleSidebar(): void {
  state.sidebar = !state.sidebar;
  changed();
}

export function setSideTab(tab: SideTab): void {
  state.sideTab = tab;
  state.sidebar = true;
  changed();
}

export function setSave(doc: number, save: SaveStatus, version?: number): void {
  const d = state.docs.get(doc);
  if (!d) return;
  d.save = save;
  if (version !== undefined) d.version = version;
  changed();
}
