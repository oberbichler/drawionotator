// Records the feature demo (docs/demo.mp4, docs/demo.gif): the real UI in
// Chromium against the demo backend (src/demo.ts) and examples/platform.drawio.
// A scripted agent stands in for a real one: it edits the .drawio file the way
// an agent would (insert, rewire, rename, delete, restyle), and an overlay
// shows the MCP calls behind it. Needs ffmpeg and a Playwright Chromium.
//
//   npm run demo:record
/* biome-ignore-all lint/suspicious/noConsole: a script reports on the console */
import { execFileSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const W = 1600;
const H = 960;

const server = await createServer({ root, server: { port: 1441, strictPort: true }, logLevel: "error" });
await server.listen();
const videoDir = mkdtempSync(join(tmpdir(), "drawionotator-demo-"));
const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: W, height: H },
  colorScheme: "light",
  recordVideo: { dir: videoDir, size: { width: W, height: H } },
});

// pointer, captions and the agent activity overlay (headless recordings show no cursor)
await context.addInitScript(() => {
  window.addEventListener("DOMContentLoaded", () => {
    const style = document.createElement("style");
    style.textContent = `
      #demo-cursor { position: fixed; z-index: 99999; pointer-events: none; width: 26px; height: 26px;
        transform: translate(-3px, -2px); transition: transform .08s; filter: drop-shadow(0 1px 2px rgba(0,0,0,.35)); }
      #demo-cursor.down { transform: translate(-3px, -2px) scale(.85); }
      #demo-cursor::after { content: ""; position: absolute; left: -9px; top: -9px; width: 22px; height: 22px;
        border-radius: 50%; background: rgba(79,70,229,.35); opacity: 0; transition: opacity .15s; }
      #demo-cursor.down::after { opacity: 1; }
      #demo-caption { position: fixed; z-index: 99998; left: calc(50% - 170px); bottom: 22px; transform: translate(-50%, 12px);
        max-width: 860px; padding: 11px 20px; border-radius: 14px; background: rgba(24,24,27,.9); color: #fff;
        font: 500 17px/1.35 -apple-system, "Inter", "Segoe UI", sans-serif; text-align: center;
        box-shadow: 0 10px 30px rgba(0,0,0,.25); opacity: 0; transition: opacity .3s, transform .3s; pointer-events: none; }
      #demo-caption.on { opacity: 1; transform: translate(-50%, 0); }
      #demo-caption kbd { font: 600 14px ui-monospace, monospace; padding: 1px 6px; border-radius: 5px; background: rgba(255,255,255,.18); }
      #demo-agent { position: fixed; z-index: 99997; right: 356px; top: 112px; width: 540px; padding: 10px 12px 8px;
        border-radius: 12px; background: rgba(17,17,22,.93); color: #d4d4d8; box-shadow: 0 12px 34px rgba(0,0,0,.3);
        font: 12.5px/1.55 ui-monospace, "SF Mono", Menlo, monospace; pointer-events: none; }
      #demo-agent header { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; color: #fff;
        font: 600 12px -apple-system, "Inter", sans-serif; letter-spacing: .02em; }
      #demo-agent header i { width: 8px; height: 8px; border-radius: 50%; background: #4ade80; box-shadow: 0 0 0 3px rgba(74,222,128,.2); }
      #demo-agent header span { margin-left: auto; font-weight: 500; color: #a1a1aa; }
      #demo-agent .l { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; animation: demo-in .25s ease-out; }
      #demo-agent .in { color: #93c5fd; } #demo-agent .edit { color: #fcd34d; } #demo-agent .out { color: #86efac; }
      #demo-agent .note { color: #f0abfc; } #demo-agent .wait { color: #71717a; }
      @keyframes demo-in { from { opacity: 0; transform: translateY(3px); } }
      #hint { display: none !important; }
      #toasts { top: auto !important; bottom: 84px; right: 16px; }
      #composer { bottom: 84px !important; left: 40% !important; }`;
    document.head.append(style);
    const cursor = document.createElement("div");
    cursor.id = "demo-cursor";
    cursor.innerHTML =
      '<svg viewBox="0 0 24 24" width="26" height="26"><path d="M4 2l15 9-6.5 1.6L9 19z" fill="#111" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg>';
    cursor.style.left = "-50px";
    const caption = document.createElement("div");
    caption.id = "demo-caption";
    const agent = document.createElement("div");
    agent.id = "demo-agent";
    agent.innerHTML =
      '<header><i></i>AI agent · MCP<span>platform.drawio</span></header><div class="log"></div>';
    document.body.append(cursor, caption, agent);
    window.addEventListener(
      "mousemove",
      (e) => {
        cursor.style.left = `${e.clientX}px`;
        cursor.style.top = `${e.clientY}px`;
      },
      true,
    );
    window.addEventListener("mousedown", () => cursor.classList.add("down"), true);
    window.addEventListener("mouseup", () => cursor.classList.remove("down"), true);
    window.caption = (html) => {
      caption.classList.remove("on");
      setTimeout(
        () => {
          caption.innerHTML = html ?? "";
          if (html) caption.classList.add("on");
        },
        html && caption.innerHTML ? 250 : 0,
      );
    };
    const icons = { in: "←", edit: "✎", out: "→", note: "!", wait: "…" };
    window.activity = (kind, text) => {
      const log = agent.querySelector(".log");
      if (kind !== "wait") for (const w of log.querySelectorAll(".wait")) w.remove();
      const line = document.createElement("div");
      line.className = `l ${kind}`;
      line.textContent = `${icons[kind] ?? " "} ${text}`;
      log.append(line);
      while (log.children.length > 7) log.firstElementChild.remove();
    };
  });
});

const page = await context.newPage();
let mouse = { x: W / 2, y: H / 2 };
const wait = (ms) => page.waitForTimeout(ms);
const caption = async (html, ms = 0) => {
  await page.evaluate((h) => window.caption(h), html);
  if (ms) await wait(ms);
};
async function moveTo(x, y, ms = 600) {
  const steps = Math.max(12, Math.round(ms / 16));
  const from = mouse;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
    await page.mouse.move(from.x + (x - from.x) * e, from.y + (y - from.y) * e);
    await wait(ms / steps);
  }
  mouse = { x, y };
}
async function click({ x, y }) {
  await moveTo(x, y);
  await wait(110);
  await page.mouse.down();
  await wait(80);
  await page.mouse.up();
  await wait(180);
}
async function drag(a, b, ms = 900) {
  await moveTo(a.x, a.y);
  await page.mouse.down();
  await wait(120);
  await moveTo(b.x, b.y, ms);
  await wait(120);
  await page.mouse.up();
  await wait(250);
}
const type = (text) => page.keyboard.type(text, { delay: 45 });
async function at(label) {
  return page.evaluate((t) => {
    const el = [...document.querySelectorAll(".diagram:not(.inactive) svg *")].find(
      (e) => e.children.length === 0 && e.textContent === t,
    );
    if (!el) throw new Error(`no "${t}" on screen`);
    const b = el.getBoundingClientRect();
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  }, label);
}
async function box(selector) {
  const b = await page.locator(selector).first().boundingBox();
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}
/** Comment with the comment tool: click the shape, (⇥ to an action), type, send. */
async function comment(label, text, tab = 0) {
  await click(await box('.tool[data-tool="comment"]'));
  await click(await at(label));
  await wait(300);
  for (let i = 0; i < tab; i++) {
    await page.keyboard.press("Tab");
    await wait(350);
  }
  await type(text);
  await wait(450);
  await page.keyboard.press("Enter");
}

await page.goto("http://localhost:1441/?demo=platform&agent=AI%20agent");
await page.waitForSelector(".diagram svg");

// ---- the scripted agent: what it does with which comment ----
await page.evaluate(() => {
  const cell = (xml, id, fn) =>
    xml.replace(new RegExp(`<mxCell id="${id}"[\\s\\S]*?</mxCell>`), (m) => fn(m));
  const remove = (xml, ids) =>
    ids.reduce((x, id) => x.replace(new RegExp(`\\n\\s*<mxCell id="${id}"[\\s\\S]*?</mxCell>`), ""), xml);
  const add = (xml, cells) => xml.replace("</root>", `${cells}\n      </root>`);
  const vertex = (id, value, style, x, y, w, h, parent = "1") =>
    `\n        <mxCell id="${id}" value="${value}" style="${style}" vertex="1" parent="${parent}">\n          <mxGeometry x="${x}" y="${y}" width="${w}" height="${h}" as="geometry" />\n        </mxCell>`;
  const edge = (id, source, target, value, style, parent = "1") =>
    `\n        <mxCell id="${id}" value="${value}" style="${style}" edge="1" parent="${parent}" source="${source}" target="${target}">\n          <mxGeometry relative="1" as="geometry" />\n        </mxCell>`;
  const CYL = "shape=cylinder3;whiteSpace=wrap;html=1;boundedLbl=1;backgroundOutline=1;size=10;";
  const DASH = "endArrow=classic;html=1;edgeStyle=orthogonalEdgeStyle;rounded=0;dashed=1;";
  const fill = (fillColor, strokeColor) => (m) =>
    m
      .replace(/fillColor=[^;"]*/, `fillColor=${fillColor}`)
      .replace(/strokeColor=[^;"]*/, `strokeColor=${strokeColor}`);
  const services = ["gateway", "auth", "catalog", "cart", "orders", "payments", "search", "notify"];
  const stores = ["pg", "pg-replica", "redis", "es"];

  const scenarios = [
    {
      match: (c) => c.cells[0]?.id === "pg" && c.action === "comment",
      summary: "+ replica, + replication edge, catalog reads → replica",
      message: "Added a read replica; the Catalog Service reads from it.",
      highlight: ["pg-replica", "e-pg-replica", "e-catalog-pg"],
      edit: (x) =>
        add(
          cell(x, "e-catalog-pg", (m) => m.replace('target="pg"', 'target="pg-replica"')),
          vertex(
            "pg-replica",
            "Read replica",
            `${CYL}fillColor=#e1d5e7;strokeColor=#9673a6;dashed=1;`,
            1250,
            90,
            100,
            90,
          ) + edge("e-pg-replica", "pg", "pg-replica", "replication", DASH),
        ),
    },
    {
      match: (c) => c.kind === "area",
      summary: "+ WAF in the cluster, Load Balancer → WAF → API Gateway",
      message: "Put a WAF with rate limiting in front of the API Gateway.",
      highlight: ["waf", "e-lb-gw", "e-waf-gw"],
      edit: (x) =>
        add(
          cell(x, "e-lb-gw", (m) => m.replace('target="gateway"', 'target="waf"')),
          vertex(
            "waf",
            "WAF + rate limit",
            "shape=hexagon;perimeter=hexagonPerimeter2;whiteSpace=wrap;html=1;fixedSize=1;fillColor=#f8cecc;strokeColor=#b85450;",
            30,
            140,
            130,
            56,
            "cluster",
          ) +
            edge(
              "e-waf-gw",
              "waf",
              "gateway",
              "",
              "endArrow=classic;html=1;edgeStyle=orthogonalEdgeStyle;rounded=0;",
              "cluster",
            ),
        ),
    },
    {
      match: (c) => c.action === "relabel",
      summary: (c) => `notify: value → "${c.replacement}"`,
      message: (c) => `Renamed the Notification Service to ${c.replacement}.`,
      highlight: ["notify"],
      edit: (x, c) => cell(x, "notify", (m) => m.replace(/value="[^"]*"/, `value="${c.replacement}"`)),
    },
    {
      match: (c) => c.action === "delete",
      summary: "− partner, − e-partner-lb",
      message: "Removed the Partner API and its connection.",
      highlight: [],
      edit: (x) => remove(x, ["partner", "e-partner-lb"]),
    },
    {
      match: (c) => c.kind === "general" && /observability/i.test(c.comment),
      summary: "+ Observability: Prometheus, Loki, Tempo, Grafana + 4 edges",
      message: "Added an observability stack: metrics, logs and traces into Grafana.",
      highlight: ["obs", "prom", "loki", "tempo", "grafana", "e-otel"],
      delay: 3400,
      edit: (x) =>
        add(
          x,
          vertex(
            "obs",
            "Observability",
            "swimlane;whiteSpace=wrap;html=1;rounded=1;fillColor=#f5f5f5;strokeColor=#666666;startSize=28;",
            1250,
            250,
            200,
            340,
          ) +
            vertex(
              "prom",
              "Prometheus · metrics",
              "rounded=1;whiteSpace=wrap;html=1;fillColor=#ffffff;strokeColor=#666666;",
              25,
              45,
              150,
              44,
              "obs",
            ) +
            vertex(
              "loki",
              "Loki · logs",
              "rounded=1;whiteSpace=wrap;html=1;fillColor=#ffffff;strokeColor=#666666;",
              25,
              105,
              150,
              44,
              "obs",
            ) +
            vertex(
              "tempo",
              "Tempo · traces",
              "rounded=1;whiteSpace=wrap;html=1;fillColor=#ffffff;strokeColor=#666666;",
              25,
              165,
              150,
              44,
              "obs",
            ) +
            vertex(
              "grafana",
              "Grafana",
              "rounded=1;whiteSpace=wrap;html=1;fillColor=#fff2cc;strokeColor=#d6b656;fontStyle=1;",
              25,
              260,
              150,
              50,
              "obs",
            ) +
            edge("e-prom-g", "prom", "grafana", "", DASH, "obs") +
            edge("e-loki-g", "loki", "grafana", "", DASH, "obs") +
            edge("e-tempo-g", "tempo", "grafana", "", DASH, "obs") +
            edge("e-otel", "cluster", "obs", "OpenTelemetry", `${DASH}strokeWidth=2;strokeColor=#666666;`),
        ),
    },
    {
      match: (c) => c.kind === "general" && /consistent/i.test(c.comment),
      summary: "restyle 8 services and 4 data stores",
      message: "Services are green, data stores purple now — and I kept your cache arrow.",
      highlight: [...services, ...stores],
      delay: 3000,
      edit: (x) => {
        let out = x;
        for (const id of services) out = cell(out, id, fill("#d5e8d4", "#82b366"));
        for (const id of stores) out = cell(out, id, fill("#e1d5e7", "#9673a6"));
        return out;
      },
    },
  ];

  let seenSaves = 0;
  window.demoAgent = (items) => {
    const c = items[0];
    const s = c && scenarios.find((x) => x.match(c));
    if (!s) return undefined;
    const value = (v) => (typeof v === "function" ? v(c) : v);
    const delay = s.delay ?? 2800;
    const what =
      c.kind === "general"
        ? `message "${c.comment}"`
        : c.kind === "area"
          ? `area · ${c.cells.length} cells · screenshot`
          : `${c.action === "comment" ? "" : `${c.action} · `}cell ${c.cells.map((x) => x.id).join(", ")}`;
    const saves = window.saved ?? [];
    const edited = [...new Set(saves.slice(seenSaves).flatMap((x) => x.changed))];
    seenSaves = saves.length;
    const log = window.activity;
    setTimeout(() => log("in", `wait_for_feedback → ${c.id}: ${what}`), 650);
    if (edited.length) {
      const n = edited.length === 1 ? "1 cell" : `${edited.length} cells`;
      setTimeout(
        () => log("note", `the user edited ${n} (${edited.join(", ")}) themselves → re-read the file`),
        1150,
      );
    }
    const id = c.cells[0]?.id;
    const line = id
      ? window
          .demoXml()
          .split("\n")
          .findIndex((l) => l.includes(`id="${id}"`)) + 1
      : 0;
    if (line) setTimeout(() => log("in", `read platform.drawio · ${id} at line ${line}`), 1350);
    if (s.edit) setTimeout(() => log("edit", `edit platform.drawio · ${value(s.summary)}`), 1700);
    setTimeout(() => log("out", `reply "${value(s.message)}" · resolved ${c.id}`), delay + 450);
    setTimeout(() => log("wait", "wait_for_feedback …"), delay + 1300);
    return {
      edit: s.edit ? (x) => s.edit(x, c) : undefined,
      message: value(s.message),
      highlight: value(s.highlight),
      delay,
    };
  };
  window.activity("out", 'open_diagram("platform.drawio") · 40 cells · 2 pages');
  window.activity("wait", "wait_for_feedback …");
});
await click(await box('[data-side="conversation"]'));
await page.keyboard.press(process.platform === "darwin" ? "Meta+0" : "Control+0");
await page.keyboard.press(process.platform === "darwin" ? "Meta+-" : "Control+-");
await moveTo(700, 500);
await wait(900);

// 1 — intro
await caption(
  "<b>drawionotator</b> — your AI agent edits the draw.io file, you point at what to change",
  3600,
);

// 2 — comment on a shape
await caption("Click a shape with <kbd>C</kbd> and say what you want");
await comment("PostgreSQL", "Add a read replica for the catalog reads");
await wait(1200);
await caption("The agent gets the cell, its line in the file, label and style — and edits the XML", 4200);

// 3 — area comment
await caption("Comment on an area with <kbd>⇧C</kbd> — the agent also gets a screenshot");
await click(await box('.tool[data-tool="comment-area"]'));
const lb = await at("Load Balancer");
const gw = await at("API Gateway");
await drag({ x: lb.x - 75, y: lb.y - 45 }, { x: gw.x + 75, y: gw.y + 45 }, 1100);
await wait(600);
await type("Protect the gateway: WAF and rate limiting");
await wait(400);
await page.keyboard.press("Enter");
await wait(5200);

// 4 — rename and delete through comments
await caption("<kbd>⇥</kbd> turns a comment into Rename or Delete — the agent does it");
await comment("Notification Service", "Notifier", 1);
await wait(4300);
await comment("Partner API", "not needed anymore", 2);
await wait(4300);

// 5 — a bigger request
await caption("Bigger requests work too: <kbd>/</kbd> writes a message to the agent");
await page.keyboard.press("/");
await wait(400);
await type("Add observability: metrics, logs and traces for every service");
await wait(400);
await page.keyboard.press("Enter");
await wait(5600);
// the diagram grew: fit it into view again (⌘0)
await page.keyboard.press(process.platform === "darwin" ? "Meta+0" : "Control+0");
await wait(1400);

// 6 — the user edits, the agent notices
await caption("You can draw yourself — the agent is told what you changed and keeps it");
await click(await box('.tool[data-tool="arrow"]'));
const search = await at("Search Service");
const redis = await at("Redis");
await drag(search, { x: redis.x, y: redis.y + 6 }, 1100);
await wait(1500);
await page.keyboard.press("/");
await wait(300);
await type("Make the colours consistent");
await wait(400);
await page.keyboard.press("Enter");
await wait(6200);

// 7 — outro
await caption("Every comment resolved · the .drawio stays plain, diffable XML", 3200);
await caption("<b>drawionotator</b> · MCP server for Claude Code, GitHub Copilot and other agents", 3600);
await caption(null, 600);

const video = page.video();
await context.close();
const webm = await video.path();
await browser.close();
await server.close();

// encode: skip the first frames (page loading), MP4 for the README/release, GIF preview
const docs = join(root, "docs");
const skip = "1.2";
execFileSync("ffmpeg", [
  "-y",
  "-loglevel",
  "error",
  "-ss",
  skip,
  "-i",
  webm,
  "-c:v",
  "libx264",
  "-pix_fmt",
  "yuv420p",
  "-crf",
  "21",
  "-preset",
  "slow",
  "-movflags",
  "+faststart",
  join(docs, "demo.tmp.mp4"),
]);
renameSync(join(docs, "demo.tmp.mp4"), join(docs, "demo.mp4"));
execFileSync("ffmpeg", [
  "-y",
  "-loglevel",
  "error",
  "-ss",
  skip,
  "-i",
  webm,
  "-vf",
  "fps=8,scale=820:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle",
  join(docs, "demo.gif"),
]);
rmSync(videoDir, { recursive: true, force: true });
for (const f of ["demo.mp4", "demo.gif"]) {
  console.log(`docs/${f}: ${(statSync(join(docs, f)).size / 1e6).toFixed(1)} MB`);
}
