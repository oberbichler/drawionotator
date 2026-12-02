/** Title bar (tabs, agent chip), connect popover, page bar, problem banner and toasts. */
import type { AppInfo, DocStatus } from "../backend";
import type { State } from "../store";
import { basename, byId, h, icon, isMac } from "./dom";

export function renderTabs(
  state: State,
  onSelect: (id: number) => void,
  onClose: (id: number) => void,
  onMenu: (id: number, x: number, y: number) => void,
): void {
  const tabs = byId("tabs");
  tabs.replaceChildren(
    ...[...state.docs.values()].map((d, i) => {
      const tab = h("div", `tab${d.id === state.active ? " active" : ""}`);
      tab.setAttribute("role", "tab");
      tab.title = `${d.status.path ?? ""}${i < 9 ? `  (${isMac ? "⌘" : "Ctrl+"}${i + 1})` : ""}`;
      const listening = d.status.listeners > 0;
      const dot = h("span", `tab-dot${listening ? " live" : ""}${d.status.error ? " error" : ""}`);
      const name = h("span", "tab-name", basename(d.status.path));
      const pending = d.comments.filter((c) => c.status !== "resolved").length;
      const close = h("button", "tab-close");
      close.type = "button";
      close.setAttribute("aria-label", "Close tab");
      close.append(icon("close", 12));
      close.addEventListener("click", (e) => {
        e.stopPropagation();
        onClose(d.id);
      });
      tab.append(dot, name);
      if (pending) tab.append(h("span", "tab-badge", String(pending)));
      tab.append(close);
      tab.addEventListener("mousedown", (e) => {
        if (e.button === 1) onClose(d.id);
      });
      tab.addEventListener("click", () => onSelect(d.id));
      tab.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        onSelect(d.id);
        onMenu(d.id, e.clientX, e.clientY);
      });
      return tab;
    }),
  );
}

/** The chip says who is listening on the active diagram. */
export function renderAgentChip(doc: DocStatus | null, serverError: string | null): void {
  const chip = byId("agent-chip");
  const label = chip.querySelector(".chip-label");
  if (!label) return;
  chip.classList.remove("live", "error", "idle");
  if (serverError) {
    chip.classList.add("error");
    label.textContent = "MCP server down";
    chip.title = serverError;
    return;
  }
  if (doc && doc.listeners > 0) {
    chip.classList.add("live");
    const who = doc.agents.length ? doc.agents.join(", ") : "Agent";
    label.textContent = `${who} listening`;
    chip.title = "The agent is waiting for your comments";
  } else {
    chip.classList.add("idle");
    label.textContent = doc?.pending ? `${doc.pending} queued · no agent` : "No agent listening";
    chip.title = "Click to connect your agent";
  }
}

function quote(path: string): string {
  return /[\s"']/.test(path) ? `"${path.replace(/"/g, '\\"')}"` : path;
}

export function connectCommands(info: AppInfo | null): Array<{ label: string; cmd: string }> {
  const exe = info?.executable ?? "drawionotator";
  const json = JSON.stringify({ name: "drawionotator", type: "stdio", command: exe, args: ["--mcp"] });
  return [
    { label: "Claude Code", cmd: `claude mcp add --scope user drawionotator -- ${quote(exe)} --mcp` },
    { label: "VS Code / Copilot", cmd: `code --add-mcp '${json}'` },
    { label: "Copilot CLI", cmd: `copilot mcp add drawionotator -- ${quote(exe)} --mcp` },
  ];
}

export function setupConnect(info: () => AppInfo | null, toast: (msg: string) => void): () => void {
  const pop = byId("connect");
  const chip = byId("agent-chip");
  const show = (anchor: HTMLElement) => {
    const cmds = byId("connect-cmds");
    cmds.replaceChildren(
      ...connectCommands(info()).map(({ label, cmd }) => {
        const row = h("div", "cmd");
        const code = h("code", "", cmd);
        const copy = h("button", "icon-btn sm");
        copy.type = "button";
        copy.title = "Copy";
        copy.append(icon("copy", 14));
        copy.addEventListener("click", async () => {
          await navigator.clipboard.writeText(cmd);
          toast(`Copied the ${label} command`);
        });
        row.append(h("span", "cmd-label", label), code, copy);
        return row;
      }),
    );
    pop.classList.remove("hidden");
    const r = anchor.getBoundingClientRect();
    pop.style.top = `${r.bottom + 8}px`;
    pop.style.left = `${Math.max(12, Math.min(window.innerWidth - pop.offsetWidth - 12, r.right - pop.offsetWidth))}px`;
    chip.setAttribute("aria-expanded", "true");
  };
  const hide = () => {
    pop.classList.add("hidden");
    chip.setAttribute("aria-expanded", "false");
  };
  const toggle = (anchor: HTMLElement) => (pop.classList.contains("hidden") ? show(anchor) : hide());
  chip.addEventListener("click", () => toggle(chip));
  byId("btn-connect").addEventListener("click", (e) => toggle(e.currentTarget as HTMLElement));
  document.addEventListener("mousedown", (e) => {
    const t = e.target as Element;
    if (!pop.contains(t) && !t.closest("#agent-chip, #btn-connect")) hide();
  });
  return hide;
}

export interface PageEditing {
  menu: (index: number, x: number, y: number) => void;
  rename: (index: number) => void;
  add: () => void;
}

export function renderPagebar(
  names: string[],
  current: number,
  onSelect: (i: number) => void,
  editing?: PageEditing,
): void {
  const bar = byId("pagebar");
  bar.classList.toggle("hidden", names.length < 2 && !editing);
  const tabs = names.map((n, i) => {
    const b = h("button", i === current ? "active" : "", n);
    b.type = "button";
    b.setAttribute("role", "tab");
    b.setAttribute("aria-selected", String(i === current));
    b.addEventListener("click", () => onSelect(i));
    if (editing) {
      b.addEventListener("dblclick", () => editing.rename(i));
      b.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        editing.menu(i, e.clientX, e.clientY);
      });
    }
    return b;
  });
  if (editing) {
    const add = h("button", "page-add");
    add.type = "button";
    add.title = "Add page";
    add.setAttribute("aria-label", "Add page");
    add.append(icon("plus", 14));
    add.addEventListener("click", editing.add);
    tabs.push(add);
  }
  bar.replaceChildren(...tabs);
}

export function renderProblem(error: string | null): void {
  byId("problem").classList.toggle("hidden", !error);
  byId("problem-text").textContent = error ?? "";
}

export function toast(message: string, kind: "info" | "agent" | "error" = "info", ms = 5000): void {
  const el = h("div", `toast ${kind}`);
  if (kind === "agent") el.append(icon("agent", 15));
  if (kind === "error") el.append(icon("warning", 15));
  el.append(h("span", "", message));
  byId("toasts").append(el);
  window.setTimeout(() => {
    el.classList.add("out");
    window.setTimeout(() => el.remove(), 300);
  }, ms);
}

/** Short hint over the canvas (e.g. what typing does now). */
export function showHint(text: string | null): void {
  const hint = byId("hint");
  hint.classList.toggle("hidden", !text);
  hint.textContent = text ?? "";
}
