/**
 * Typed bridge to the Rust backend (`src-tauri/src/commands.rs` and
 * `src-tauri/src/events.rs`).
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { FeedbackPayload } from "./lib/comments";

/** Mirrors `document::DocStatus`. */
export interface DocStatus {
  id: number;
  path: string | null;
  error: string | null;
  version: number;
  listeners: number;
  /** Names of the agents waiting for feedback (as far as they told us). */
  agents: string[];
  pending: number;
  currentPage: number;
  pages: string[];
  compressed: boolean;
}

/** Mirrors `session::Status`. */
export interface ServerStatus {
  port: number;
  serverError: string | null;
  documents: DocStatus[];
}

/** Event payloads, keyed by event name. */
export interface BackendEvents {
  "diagram-opened": { doc: number; path: string; version: number };
  "diagram-changed": { doc: number; path: string; version: number };
  "doc-closed": { doc: number };
  focus: { doc: number };
  validated: { doc: number; ok: boolean; error: string | null };
  status: ServerStatus;
  "feedback-delivered": { doc: number; ids: string[] };
  "agent-message": { doc: number; message: string; resolved: string[]; highlight: string[] };
}

export interface AppInfo {
  version: string;
  /** Path of the running executable (for `<exe> --mcp`). */
  executable: string | null;
}

export const isDesktop = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export const backend = {
  appInfo: () => invoke<AppInfo>("app_info"),
  openDocument: (path: string) => invoke<number>("open_document", { path }),
  closeDocument: (doc: number) => invoke<void>("close_document", { doc }),
  readDiagram: (doc: number) => invoke<{ xml: string; version: number }>("read_diagram", { doc }),
  saveDiagram: (doc: number, xml: string, base: number, changed: string[], force: boolean) =>
    invoke<number>("save_diagram", { doc, xml, base, changed, force }),
  getStatus: () => invoke<ServerStatus>("get_status"),
  submitFeedback: (doc: number, items: FeedbackPayload[]) => invoke<void>("submit_feedback", { doc, items }),
  setView: (doc: number, page: number) => invoke<void>("set_view", { doc, page }),
  /** Show the file in Finder / Explorer (`folder`) or open it with its default app (`app`). */
  revealDocument: (doc: number, how: "folder" | "app") => invoke<void>("reveal_document", { doc, how }),
};

/** In a plain browser (`npm run dev` without Tauri, see `demo.ts`) events are dispatched locally. */
const local = new EventTarget();

export function on<E extends keyof BackendEvents>(
  event: E,
  handler: (payload: BackendEvents[E]) => void,
): Promise<UnlistenFn> {
  if (isDesktop) return listen<BackendEvents[E]>(event, (e) => handler(e.payload));
  const fn = (e: Event) => handler((e as CustomEvent<BackendEvents[E]>).detail);
  local.addEventListener(event, fn);
  return Promise.resolve(() => local.removeEventListener(event, fn));
}

export function dispatchLocal<E extends keyof BackendEvents>(event: E, payload: BackendEvents[E]): void {
  local.dispatchEvent(new CustomEvent(event, { detail: payload }));
}
