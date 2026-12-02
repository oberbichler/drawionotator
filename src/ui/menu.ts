/** Context menus (draw.io style): a list of commands with shortcuts. */
import { h } from "./dom";

export type MenuItem =
  | { label: string; shortcut?: string; action: () => void; disabled?: boolean; danger?: boolean }
  | "-";

let open: HTMLElement | null = null;

export function closeMenu(): void {
  open?.remove();
  open = null;
}

export function showMenu(x: number, y: number, items: MenuItem[]): void {
  closeMenu();
  const menu = h("div", "menu");
  menu.setAttribute("role", "menu");
  // drop leading/trailing/double separators
  const clean = items.filter(
    (it, i, all) => it !== "-" || (i > 0 && i < all.length - 1 && all[i - 1] !== "-"),
  );
  for (const item of clean) {
    if (item === "-") {
      menu.append(h("div", "menu-sep"));
      continue;
    }
    const b = h("button", `menu-item${item.danger ? " danger" : ""}`);
    b.type = "button";
    b.setAttribute("role", "menuitem");
    b.disabled = !!item.disabled;
    b.append(h("span", "", item.label));
    if (item.shortcut) b.append(h("kbd", "", item.shortcut));
    b.addEventListener("click", () => {
      closeMenu();
      item.action();
    });
    menu.append(b);
  }
  document.body.append(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, window.innerWidth - r.width - 8)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - r.height - 8)}px`;
  open = menu;
}

document.addEventListener(
  "pointerdown",
  (e) => {
    if (open && !open.contains(e.target as Node)) closeMenu();
  },
  true,
);
document.addEventListener("keydown", (e) => {
  if (open && e.key === "Escape") {
    e.stopPropagation();
    closeMenu();
  }
});
window.addEventListener("blur", closeMenu);
