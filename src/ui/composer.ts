/**
 * The comment box. Opens as soon as the user starts typing on a selection
 * (or draws an area, presses `/`, double-clicks a shape); Tab cycles the
 * action (comment → rename → delete), Enter sends.
 */
import {
  type Action,
  actionsFor,
  type Comment,
  type CommentDraft,
  commit,
  describeTarget,
  nextAction,
} from "../lib/comments";
import type { Screenshot } from "../viewer";
import { autoGrow, byId, h, icon } from "./dom";

const LABELS: Record<Action, string> = { comment: "Comment", relabel: "Rename", delete: "Delete" };
const PLACEHOLDERS: Record<Action, string> = {
  comment: "What should change?",
  relabel: "New label…",
  delete: "Why? (optional) — ↵ to delete",
};

export interface ComposerDeps {
  nextId: () => string;
  submit: (doc: number, comment: Comment) => Promise<void>;
  onClose: () => void;
  onOpen?: () => void;
}

export class Composer {
  private readonly form = byId<HTMLFormElement>("composer");
  private readonly text = byId<HTMLTextAreaElement>("composer-text");
  private readonly target = byId("composer-target");
  private readonly actions = byId("composer-actions");
  private readonly shotImg = byId<HTMLImageElement>("composer-shot");
  private draft: CommentDraft | null = null;
  private doc = 0;
  private action: Action = "comment";
  private shot: Promise<Screenshot | null> | null = null;
  private sending = false;

  constructor(private readonly deps: ComposerDeps) {
    this.form.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.send();
    });
    this.text.addEventListener("input", () => autoGrow(this.text));
    this.text.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        void this.send();
      } else if (e.key === "Tab") {
        e.preventDefault();
        if (this.draft) this.setAction(nextAction(this.action, actionsFor(this.draft), e.shiftKey ? -1 : 1));
      } else if (e.key === "Escape") {
        e.preventDefault();
        this.close();
      }
    });
  }

  get isOpen(): boolean {
    return this.draft !== null;
  }

  /** Open for `draft`; `text` is put in the box (e.g. the first typed key). */
  open(
    doc: number,
    draft: CommentDraft,
    opts: { action?: Action; text?: string; shot?: Promise<Screenshot | null> } = {},
  ): void {
    this.doc = doc;
    this.draft = draft;
    this.shot = opts.shot ?? null;
    this.target.replaceChildren(
      icon(
        draft.sketch
          ? "sketch"
          : draft.kind === "area"
            ? "area"
            : draft.kind === "general"
              ? "message"
              : "select",
        14,
      ),
      h("span", "", describeTarget(draft)),
    );
    this.shotImg.classList.add("hidden");
    this.shotImg.removeAttribute("src");
    void this.shot?.then((s) => {
      if (s && this.draft === draft) {
        this.shotImg.src = `data:image/png;base64,${s.preview}`;
        this.shotImg.classList.remove("hidden");
      }
    });
    this.form.classList.remove("hidden");
    this.text.value = opts.text ?? "";
    this.setAction(opts.action ?? "comment");
    this.text.focus();
    this.deps.onOpen?.();
    const end = this.text.value.length;
    if (opts.action === "relabel") this.text.select();
    else this.text.setSelectionRange(end, end);
    autoGrow(this.text);
  }

  /** The selection changed while open: follow it (or close when it is gone). */
  retarget(draft: CommentDraft | null): void {
    if (this.draft?.kind !== "cells") return;
    if (!draft || draft.cells.length === 0) {
      if (!this.text.value.trim()) this.close();
      return;
    }
    this.draft = draft;
    this.target.replaceChildren(icon("select", 14), h("span", "", describeTarget(draft)));
    if (!actionsFor(draft).includes(this.action)) this.setAction("comment");
    else this.setAction(this.action);
  }

  private setAction(action: Action): void {
    if (!this.draft) return;
    this.action = action;
    const available = actionsFor(this.draft);
    this.actions.replaceChildren(
      ...available.map((a) => {
        const b = h("button", a === action ? "active" : "");
        b.type = "button";
        b.setAttribute("role", "radio");
        b.setAttribute("aria-checked", String(a === action));
        b.append(icon(a === "comment" ? "message" : a, 13), h("span", "", LABELS[a]));
        b.addEventListener("mousedown", (e) => e.preventDefault());
        b.addEventListener("click", () => {
          this.setAction(a);
          this.text.focus();
        });
        return b;
      }),
    );
    this.actions.classList.toggle("hidden", available.length < 2);
    this.form.dataset.action = action;
    this.text.placeholder =
      this.draft.kind === "general"
        ? "Message to the agent…"
        : this.draft.kind === "area"
          ? "What should change here?"
          : PLACEHOLDERS[action];
  }

  close(): void {
    if (!this.draft) return;
    this.draft = null;
    this.shot = null;
    this.form.classList.add("hidden");
    this.text.blur();
    this.deps.onClose();
  }

  private async send(): Promise<void> {
    const draft = this.draft;
    if (!draft || this.sending) return;
    const text = this.text.value;
    const action = this.action;
    if (draft.kind === "area" && this.shot) {
      // area comments are never sent without their screenshot
      this.sending = true;
      this.form.classList.add("busy");
      const s = await this.shot;
      this.form.classList.remove("busy");
      this.sending = false;
      if (this.draft !== draft) return;
      if (s) Object.assign(draft, { image: s.image, preview: s.preview }, s.clean ? { clean: s.clean } : {});
    }
    const c = commit(draft, action, text, this.deps.nextId());
    if (!c) {
      this.form.classList.remove("shake");
      void this.form.offsetWidth;
      this.form.classList.add("shake");
      return;
    }
    const doc = this.doc;
    this.close();
    await this.deps.submit(doc, c);
  }
}
