/**
 * XML output for files written by the editor: one element per line, so diffs
 * stay small and the agent can address cells by line number.
 */

/** Escape an attribute value (newlines must survive a round trip). */
export function escapeAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/\n/g, "&#xa;")
    .replace(/\r/g, "&#xd;")
    .replace(/\t/g, "&#x9;");
}

function escapeText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Serialize `el` with two-space indentation (text-only elements stay on one line). */
export function prettyXml(el: Element, depth = 0): string {
  const pad = "  ".repeat(depth);
  const attrs = Array.from(el.attributes)
    .map((a) => ` ${a.name}="${escapeAttr(a.value)}"`)
    .join("");
  const children = Array.from(el.childNodes).filter(
    (n) => n.nodeType === 1 || (n.nodeType === 3 && (n.nodeValue ?? "").trim() !== ""),
  );
  if (children.length === 0) return `${pad}<${el.nodeName}${attrs} />`;
  if (children.every((n) => n.nodeType === 3)) {
    const text = children.map((n) => escapeText((n.nodeValue ?? "").trim())).join("");
    return `${pad}<${el.nodeName}${attrs}>${text}</${el.nodeName}>`;
  }
  const inner = children
    .filter((n) => n.nodeType === 1)
    .map((n) => prettyXml(n as Element, depth + 1))
    .join("\n");
  return `${pad}<${el.nodeName}${attrs}>\n${inner}\n${pad}</${el.nodeName}>`;
}

/** A random id like draw.io's (for new pages). */
export function randomId(length = 20): string {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_";
  let id = "";
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  for (const b of bytes) id += chars[b % chars.length];
  return id;
}
