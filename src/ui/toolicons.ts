/** Outline icons for the drawing tools (24×24, stroke = currentColor). */
const PATHS: Record<string, string> = {
  "t-select": '<path d="M5 3l14 8-6.5 1.5L10 19z" fill="currentColor" stroke-linejoin="round"/>',
  "t-hand":
    '<path d="M8 13V5.5a1.5 1.5 0 0 1 3 0V12M11 11V4a1.5 1.5 0 0 1 3 0v7M14 11V5.5a1.5 1.5 0 0 1 3 0V13M17 9.5a1.5 1.5 0 0 1 3 0V15a6 6 0 0 1-6 6h-1.5a6 6 0 0 1-4.8-2.4L4.3 14.4a1.5 1.5 0 0 1 2.3-1.9L8 14"/>',
  "t-rect": '<rect x="3" y="6" width="18" height="12"/>',
  "t-rounded": '<rect x="3" y="6" width="18" height="12" rx="3.5"/>',
  "t-ellipse": '<ellipse cx="12" cy="12" rx="9" ry="6.5"/>',
  "t-diamond": '<path d="M12 3l9 9-9 9-9-9z" stroke-linejoin="round"/>',
  "t-triangle": '<path d="M12 4l9 16H3z" stroke-linejoin="round"/>',
  "t-hexagon": '<path d="M7 5h10l4 7-4 7H7l-4-7z" stroke-linejoin="round"/>',
  "t-parallelogram": '<path d="M7 6h14l-4 12H3z" stroke-linejoin="round"/>',
  "t-cylinder":
    '<ellipse cx="12" cy="6" rx="7" ry="2.5"/><path d="M5 6v12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5V6"/>',
  "t-cloud":
    '<path d="M7 18a4 4 0 0 1-.6-8 5.5 5.5 0 0 1 10.6-1.2A4.5 4.5 0 1 1 17.5 18z" stroke-linejoin="round"/>',
  "t-document": '<path d="M4 5h16v12c-3-2-5 2-8 1s-5-2-8 0z" stroke-linejoin="round"/>',
  "t-note": '<path d="M5 3h10l4 4v14H5z M15 3v4h4" stroke-linejoin="round"/>',
  "t-actor": '<circle cx="12" cy="5" r="2.5"/><path d="M12 7.5V15M6 10.5h12M12 15l-4.5 6M12 15l4.5 6"/>',
  "t-container": '<rect x="3" y="4" width="18" height="16" rx="1.5"/><path d="M3 8.5h18"/>',
  "t-text": '<path d="M5 6V4h14v2M12 4v16M9 20h6"/>',
  "t-line": '<path d="M4 20L20 4"/>',
  "t-arrow": '<path d="M4 20L19 5M11 5h8v8"/>',
  "t-double": '<path d="M5 19L19 5M11 5h8v8M5 11v8h8"/>',
  "t-connector": '<path d="M3 19h7V5h8"/><path d="M15 2l3 3-3 3"/>',
  "t-curve": '<path d="M3 19c8 0 4-14 14-14"/><path d="M14 2l3 3-3 3"/>',
  "t-comment": '<path d="M4 5h16v11H9l-5 4z" stroke-linejoin="round"/><path d="M12 8v5M9.5 10.5h5"/>',
  "t-lock": '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
};

export function toolIcon(name: string, size = 18): SVGElement | null {
  const inner = PATHS[name];
  if (!inner) return null;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = inner;
  return svg;
}
