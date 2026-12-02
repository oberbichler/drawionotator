// Downloads draw.io's viewer (Apache-2.0, https://github.com/jgraph/drawio) into
// public/vendor so the app renders diagrams offline. Pinned by version; set
// DRAWIO_VIEWER_URL to use another build.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const target = join(root, "public", "vendor", "viewer-static.min.js");
const url = process.env.DRAWIO_VIEWER_URL ?? "https://viewer.diagrams.net/js/viewer-static.min.js";

if (existsSync(target) && !process.env.DRAWIO_VIEWER_REFRESH) {
  process.exit(0);
}
const resp = await fetch(url);
if (!resp.ok) {
  console.error(`fetch-viewer: ${url} answered ${resp.status}`);
  process.exit(1);
}
const body = Buffer.from(await resp.arrayBuffer());
const version = /EditorUi\.VERSION="([^"]+)"/.exec(body.toString("latin1"))?.[1] ?? "unknown";
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, body);
const sha = createHash("sha256").update(body).digest("hex").slice(0, 12);
console.warn(`fetch-viewer: draw.io viewer ${version} (${(body.length / 1e6).toFixed(1)} MB, sha256 ${sha})`);
