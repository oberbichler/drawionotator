/** Modal dialogs (native `prompt()` is not available in the app's web view). */
import { h } from "./dom";

export interface DialogOptions {
  title: string;
  body: HTMLElement;
  ok?: string;
  /** Return `false` to keep the dialog open. */
  onOk: () => boolean | undefined;
  /** Element focused when the dialog opens. */
  focus?: HTMLElement;
}

export function openDialog(o: DialogOptions): () => void {
  const backdrop = h("div", "dialog-backdrop");
  const box = h("form", "dialog");
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-modal", "true");
  const foot = h("div", "dialog-foot");
  const cancel = h("button", "btn ghost sm", "Cancel");
  cancel.type = "button";
  const ok = h("button", "btn primary sm", o.ok ?? "Apply");
  ok.type = "submit";
  foot.append(cancel, ok);
  box.append(h("h3", "", o.title), o.body, foot);
  backdrop.append(box);
  document.body.append(backdrop);
  const close = () => backdrop.remove();
  cancel.addEventListener("click", close);
  backdrop.addEventListener("pointerdown", (e) => {
    if (e.target === backdrop) close();
  });
  box.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      close();
    } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      box.requestSubmit();
    }
  });
  box.addEventListener("submit", (e) => {
    e.preventDefault();
    if (o.onOk() !== false) close();
  });
  (o.focus ?? ok).focus();
  return close;
}

/** Ask for one line of text. Resolves `null` when cancelled. */
export function promptText(title: string, value: string, label?: string): Promise<string | null> {
  return new Promise((resolve) => {
    const input = h("input", "field");
    input.value = value;
    const body = h("label", "dialog-field");
    if (label) body.append(h("span", "", label));
    body.append(input);
    let done = false;
    const close = openDialog({
      title,
      body,
      ok: "OK",
      focus: input,
      onOk: () => {
        done = true;
        resolve(input.value);
        return true;
      },
    });
    input.select();
    // resolve null when closed another way
    const observer = new MutationObserver(() => {
      if (!document.body.contains(body)) {
        observer.disconnect();
        if (!done) resolve(null);
      }
    });
    observer.observe(document.body, { childList: true });
    void close;
  });
}

/** draw.io's "Edit Style" (raw style string of the selected cells). */
export function editStyleDialog(style: string, onApply: (style: string) => void): void {
  const area = h("textarea", "field mono");
  area.rows = 8;
  area.spellcheck = false;
  area.value = style.split(";").filter(Boolean).join(";\n");
  const body = h("div", "dialog-field");
  body.append(area, h("p", "dialog-hint", "One key=value per line · ⌘↵ to apply"));
  openDialog({
    title: "Edit style",
    body,
    focus: area,
    onOk: () => {
      const value = area.value
        .split(/[;\n]/)
        .map((s) => s.trim())
        .filter(Boolean)
        .join(";");
      onApply(value ? `${value};` : "");
      return true;
    },
  });
}

/**
 * Ask a question with several answers. Resolves the chosen index; Escape or a
 * click outside chooses the last option (by convention "Cancel").
 */
export function choose(title: string, message: string, options: string[]): Promise<number> {
  return new Promise((resolve) => {
    const backdrop = h("div", "dialog-backdrop");
    const box = h("div", "dialog");
    box.setAttribute("role", "alertdialog");
    box.setAttribute("aria-modal", "true");
    const foot = h("div", "dialog-foot");
    const done = (i: number) => {
      backdrop.remove();
      document.removeEventListener("keydown", onKey, true);
      resolve(i);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        done(options.length - 1);
      }
    };
    options.forEach((label, i) => {
      const b = h("button", `btn sm ${i === 0 ? "primary" : "ghost"}`, label);
      b.type = "button";
      b.addEventListener("click", () => done(i));
      foot.append(b);
    });
    box.append(h("h3", "", title), h("p", "dialog-hint", message), foot);
    backdrop.append(box);
    backdrop.addEventListener("pointerdown", (e) => {
      if (e.target === backdrop) done(options.length - 1);
    });
    document.body.append(backdrop);
    document.addEventListener("keydown", onKey, true);
    (foot.firstElementChild as HTMLElement | null)?.focus();
  });
}
