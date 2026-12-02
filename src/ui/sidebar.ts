/** The conversation: the user's comments and the agent's replies, in order. */
import { type AgentMessage, type Comment, describeTarget } from "../lib/comments";
import type { DocState } from "../store";
import { byId, formatTime, h, icon } from "./dom";

const STATUS: Record<Comment["status"], string> = {
  sent: "Waiting for the agent",
  delivered: "Agent is working on it",
  resolved: "Done",
};

export function renderSidebar(doc: DocState | null, open: boolean, onFocus: (c: Comment) => void): void {
  byId("sidebar").classList.toggle("hidden", !open);
  byId("btn-sidebar").setAttribute("aria-pressed", String(open));
  const thread = byId("thread");
  const items: Array<{ at: number; el: HTMLElement }> = [];
  for (const c of doc?.comments ?? []) items.push({ at: c.createdAt, el: commentCard(c, onFocus) });
  for (const m of doc?.messages ?? []) items.push({ at: m.createdAt, el: messageCard(m) });
  items.sort((a, b) => a.at - b.at);
  const atBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 40;
  thread.replaceChildren(...items.map((i) => i.el));
  if (atBottom) thread.scrollTop = thread.scrollHeight;
  byId("side-empty").classList.toggle("hidden", items.length > 0);
  const open_ = doc?.comments.filter((c) => c.status !== "resolved").length ?? 0;
  byId("side-count").textContent = open_ ? `${open_} open` : "";
}

function commentCard(c: Comment, onFocus: (c: Comment) => void): HTMLElement {
  const card = h("button", `card comment ${c.status}`);
  card.type = "button";
  card.title = STATUS[c.status];
  const head = h("div", "card-head");
  const status = h("span", `status ${c.status}`);
  status.append(icon(c.status, 13));
  head.append(h("span", "cid", c.id), h("span", "ctarget", describeTarget(c)), status);
  card.append(head);
  if (c.action === "relabel") {
    const p = h("p", "action");
    p.append(icon("relabel", 13), h("span", "", `Rename to “${c.replacement ?? ""}”`));
    card.append(p);
  } else if (c.action === "delete") {
    const p = h("p", "action danger");
    p.append(icon("delete", 13), h("span", "", "Delete"));
    card.append(p);
  }
  if (c.comment) card.append(h("p", "text", c.comment));
  if (c.preview) {
    const img = h("img", "thumb");
    img.src = `data:image/png;base64,${c.preview}`;
    img.alt = "";
    card.append(img);
  }
  card.append(h("time", "", formatTime(c.createdAt)));
  card.addEventListener("click", () => onFocus(c));
  return card;
}

function messageCard(m: AgentMessage): HTMLElement {
  const card = h("div", "card agent");
  const head = h("div", "card-head");
  head.append(icon("agent", 14), h("span", "ctarget", "Agent"));
  card.append(head, h("p", "text", m.message || "(no message)"));
  if (m.resolved.length) card.append(h("p", "meta", `Resolved ${m.resolved.join(", ")}`));
  card.append(h("time", "", formatTime(m.createdAt)));
  return card;
}
