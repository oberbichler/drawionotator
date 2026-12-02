/** Small popovers anchored to a button (colour palettes, line widths, …). */
import { h } from "./dom";

let current: { el: HTMLElement; anchor: HTMLElement } | null = null;

export function closePopover(): void {
  current?.el.remove();
  current?.anchor.setAttribute("aria-expanded", "false");
  current = null;
}

/** Toggle a popover below `anchor`. */
export function togglePopover(anchor: HTMLElement, build: (close: () => void) => HTMLElement): void {
  if (current?.anchor === anchor) {
    closePopover();
    return;
  }
  closePopover();
  const el = h("div", "pop");
  el.append(build(closePopover));
  document.body.append(el);
  const r = anchor.getBoundingClientRect();
  const w = el.offsetWidth;
  el.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2))}px`;
  el.style.top = `${r.bottom + 6}px`;
  anchor.setAttribute("aria-expanded", "true");
  current = { el, anchor };
}

document.addEventListener(
  "pointerdown",
  (e) => {
    const t = e.target as Node;
    if (current && !current.el.contains(t) && !current.anchor.contains(t)) closePopover();
  },
  true,
);
document.addEventListener("keydown", (e) => {
  if (current && e.key === "Escape") {
    e.stopPropagation();
    closePopover();
  }
});
