// UI tests in real browsers against the demo backend (src/demo.ts): WebKit
// (the engine of the macOS app) and Chromium (Windows/Linux WebView2-like).
/* biome-ignore-all lint/suspicious/noConsole: a test runner reports on the console */
// Run: npm run test:ui — needs `npx playwright-core install chromium webkit`.
// UI_BROWSERS=webkit npm run test:ui runs one engine only.
import assert from "node:assert/strict";
import { chromium, webkit } from "playwright-core";

// COVERAGE=1: collect V8 coverage in Chromium and report it for src/**/*.ts
const coverage = process.env.COVERAGE === "1";
const covered = [];

import { createServer } from "vite";

const server = await createServer({ server: { port: 1431, strictPort: true }, logLevel: "error" });
await server.listen();
const engines = { chromium, webkit };
const tests = [];
let failed = 0;
let browser;

/** Register a test; all tests run once per browser engine. */
function test(name, fn) {
  tests.push([name, fn]);
}

async function run(name, fn) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const measure = coverage && browser.browserType().name() === "chromium";
  if (measure) await page.coverage.startJSCoverage({ resetOnNavigation: false });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  try {
    await page.goto("http://localhost:1431/");
    await page.waitForSelector(".diagram svg text, .diagram svg div", { timeout: 15000 });
    await page.waitForTimeout(500);
    await fn(page);
    assert.deepEqual(errors, [], "no page errors");
    console.log(`ok   ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${e.message.split("\n").join("\n     ")}`);
  } finally {
    if (measure) covered.push(...(await page.coverage.stopJSCoverage()));
    await ctx.close();
  }
}

const at = (page, label) =>
  page.evaluate((t) => {
    const el = [...document.querySelectorAll(".diagram:not(.inactive) svg *")].find(
      (e) => e.children.length === 0 && e.textContent === t,
    );
    if (!el) throw new Error(`no shape "${t}" on screen`);
    const b = el.getBoundingClientRect();
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  }, label);
const saved = (page) => page.evaluate(() => window.saved?.at(-1)?.xml ?? "");
const settle = (page) => page.waitForTimeout(1100); // autosave delay
const pageXml = (xml, name) => {
  const m = xml.match(new RegExp(`<diagram[^>]*name="${name}"[^>]*>([\\s\\S]*?)</diagram>`));
  assert.ok(m, `page ${name} exists`);
  return m[1];
};
/** Editing needs no mode switch any more. */
const edit = async () => {};
const sent = (page) => page.evaluate(() => window.lastFeedback?.[0] ?? null);

test("switching pages while editing keeps every page's own content", async (page) => {
  await edit(page);
  await page.mouse.click(...Object.values(await at(page, "CDN")));
  await page.keyboard.press("ArrowRight");
  await page.click('#pagebar button:has-text("Checkout flow")');
  await page.mouse.click(...Object.values(await at(page, "Review cart")));
  await page.keyboard.press("ArrowDown");
  await page.click('#pagebar button:has-text("Overview")');
  await settle(page);
  const xml = await saved(page);
  assert.match(pageXml(xml, "Overview"), /CDN/);
  assert.doesNotMatch(pageXml(xml, "Overview"), /Review cart/);
  assert.match(pageXml(xml, "Checkout flow"), /Review cart/);
  assert.doesNotMatch(pageXml(xml, "Checkout flow"), /CDN/);
});

test("added and duplicated pages start from the right content", async (page) => {
  await edit(page);
  await page.click("#pagebar .page-add");
  await page.click('#pagebar button:has-text("Checkout flow")');
  await page.click('#pagebar button:has-text("Checkout flow")', { button: "right" });
  await page.click('.menu-item:has-text("Duplicate")');
  await settle(page);
  const xml = await saved(page);
  assert.doesNotMatch(pageXml(xml, "Page-3"), /CDN|Review cart/);
  assert.match(pageXml(xml, "Checkout flow \\(copy\\)"), /Review cart/);
  assert.match(pageXml(xml, "Overview"), /CDN/);
});

test("a reload from disk on another page never overwrites pages", async (page) => {
  await edit(page);
  await page.click('#pagebar button:has-text("Checkout flow")');
  await page.evaluate(() => window.demoAgentEdit((x) => x.replace("Send confirmation", "Send e-mail")));
  await page.waitForTimeout(500);
  await page.mouse.click(...Object.values(await at(page, "Send e-mail")));
  await page.keyboard.press("ArrowRight");
  await settle(page);
  const xml = await saved(page);
  assert.match(pageXml(xml, "Overview"), /CDN/);
  assert.match(pageXml(xml, "Checkout flow"), /Send e-mail/);
});

test("a reload after an agent edit keeps zoom and position", async (page) => {
  const before = await at(page, "Customer");
  await page.evaluate(() => window.demoAgentEdit((x) => x.replace('value="CDN"', 'value="CloudFront"')));
  await page.waitForTimeout(600);
  await at(page, "CloudFront");
  assert.deepEqual(await at(page, "Customer"), before);
});

test("draw shapes and lines with the style defaults", async (page) => {
  await edit(page);
  await page.click('.sb-color[title="Line color"]');
  await page.click('.palette .swatch[title="#e51400"]');
  await page.click(".sb-width");
  await page.click('.pop-item:has-text("3 pt")');
  await page.keyboard.press("r");
  await page.mouse.move(300, 760);
  await page.mouse.down();
  await page.mouse.move(460, 840, { steps: 5 });
  await page.mouse.up();
  const cdn = await at(page, "CDN");
  const gw = await at(page, "API Gateway");
  await page.keyboard.press("a");
  await page.mouse.move(cdn.x, cdn.y + 10);
  await page.mouse.down();
  await page.mouse.move(gw.x, gw.y + 10, { steps: 6 });
  await page.mouse.up();
  await settle(page);
  const cells = (await saved(page)).split("\n").filter((l) => l.includes("<mxCell"));
  assert.ok(
    cells.some(
      (l) =>
        l.includes('style="rounded=0;') && l.includes("strokeColor=#e51400;") && l.includes("strokeWidth=3;"),
    ),
  );
  assert.ok(
    cells.some(
      (l) =>
        l.includes('edge="1"') &&
        l.includes('source="cdn"') &&
        l.includes('target="gateway"') &&
        l.includes("strokeColor=#e51400"),
    ),
  );
});

test("Enter edits the label; typed text is not lost", async (page) => {
  await edit(page);
  await page.mouse.click(...Object.values(await at(page, "CDN")));
  await page.waitForTimeout(100);
  await page.keyboard.press("Enter");
  await page.keyboard.type("Edge cache", { delay: 20 });
  await page.waitForTimeout(100);
  await page.mouse.click(900, 170);
  await settle(page);
  assert.match(await saved(page), /value="Edge cache"/);
});

test("an agent edit during unsaved changes asks; keep mine wins", async (page) => {
  await edit(page);
  await page.mouse.click(...Object.values(await at(page, "CDN")));
  await page.keyboard.press("ArrowRight");
  await page.evaluate(() => window.demoAgentEdit((x) => x.replace("Payments", "Billing")));
  await page.waitForSelector("#conflict:not(.hidden)");
  await page.click("#conflict-keep");
  await page.waitForTimeout(500);
  assert.equal(await page.textContent("#save-state"), "Saved");
  assert.match(await saved(page), /Payments/);
});

test("comment tool: click a shape, type, send", async (page) => {
  await page.click('.tool[data-tool="comment"]');
  await page.mouse.click(...Object.values(await at(page, "CDN")));
  await page.waitForSelector("#composer:not(.hidden)");
  await page.keyboard.type("Use CloudFront");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  const c = await sent(page);
  assert.equal(c.kind, "cells");
  assert.deepEqual(
    c.cells.map((x) => x.id),
    ["cdn"],
  );
  assert.equal(c.comment, "Use CloudFront");
  assert.ok(await page.isVisible('.tool.active[data-tool="select"]'), "back to select");
});

test("C on a selection comments on it; ⇧C comments on an area with a screenshot", async (page) => {
  await page.mouse.click(...Object.values(await at(page, "API Gateway")));
  await page.keyboard.press("c");
  await page.waitForSelector("#composer:not(.hidden)");
  await page.keyboard.type("Rate limit?");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  assert.deepEqual(
    (await sent(page)).cells.map((x) => x.id),
    ["gateway"],
  );

  await page.keyboard.press("Shift+C");
  const gw = await at(page, "API Gateway");
  await page.mouse.move(gw.x - 80, gw.y - 60);
  await page.mouse.down();
  await page.mouse.move(gw.x + 80, gw.y + 60, { steps: 5 });
  await page.mouse.up();
  await page.waitForSelector("#composer:not(.hidden)");
  await page.keyboard.type("Group these");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(800);
  const area = await sent(page);
  assert.equal(area.kind, "area");
  assert.ok(area.cells.some((x) => x.id === "gateway"));
  assert.ok(area.image && area.image.length > 1000, "screenshot attached");
});

test("P sketches for the agent: loop, arrow and note, then typing comments", async (page) => {
  await page.keyboard.press("p");
  assert.ok(await page.isVisible('.tool.active[data-tool="comment-sketch"]'));
  const gw = await at(page, "API Gateway");
  // a loop around the gateway
  await page.mouse.move(gw.x + 110, gw.y);
  await page.mouse.down();
  for (let i = 1; i <= 36; i++) {
    const t = (i / 36) * 2 * Math.PI;
    await page.mouse.move(gw.x + 110 * Math.cos(t), gw.y + 60 * Math.sin(t));
  }
  await page.mouse.up();
  await page.waitForSelector(".sketch-hint:not([hidden])");

  // an arrow from the CDN to the gateway; undo and redo it
  await page.keyboard.press("Tab");
  assert.ok(await page.isVisible('.sketch-shapes [data-shape="arrow"].active'), "Tab switches to the arrow");
  const cdn = await at(page, "CDN");
  await page.mouse.move(cdn.x, cdn.y);
  await page.mouse.down();
  await page.mouse.move(gw.x, gw.y, { steps: 6 });
  await page.mouse.up();
  const strokes = () => page.locator(".sketch-live path").count();
  assert.equal(await strokes(), 2);
  await page.keyboard.press("Control+z");
  assert.equal(await strokes(), 1, "undo takes back the arrow, not a diagram edit");
  await page.keyboard.press("Control+Shift+z");
  assert.equal(await strokes(), 2);

  // a typed note
  await page.click('.sketch-shapes [data-shape="text"]');
  await page.mouse.click(gw.x + 220, gw.y - 120);
  await page.waitForSelector(".sketch-note");
  await page.keyboard.type("cache?");
  await page.keyboard.press("Enter");
  assert.equal(await page.locator(".sketch-live text").count(), 1);

  // typing starts the comment with that key
  await page.keyboard.type("Sp");
  await page.waitForSelector("#composer:not(.hidden)");
  assert.equal(await page.inputValue("#composer-text"), "Sp");
  await page.keyboard.type("lit this");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(800);
  const c = await sent(page);
  assert.equal(c.kind, "area");
  assert.equal(c.comment, "Split this");
  assert.deepEqual(
    c.shapes.map((s) => s.type),
    ["pen", "arrow", "text"],
  );
  assert.equal(c.shapes[0].closed, true);
  assert.ok(
    c.shapes[0].cells.some((n) => n.includes("API Gateway")),
    JSON.stringify(c.shapes[0]),
  );
  assert.ok(c.shapes[1].fromCell?.includes("CDN"), JSON.stringify(c.shapes[1]));
  assert.ok(c.shapes[1].toCell?.includes("API Gateway"), JSON.stringify(c.shapes[1]));
  assert.equal(c.shapes[2].label, "cache?");
  assert.ok(c.cells.some((x) => x.id === "gateway"));
  assert.ok(c.image && c.clean && c.image !== c.clean, "screenshot with and without the sketch");
  assert.equal(c.sketch, undefined, "the UI's stroke points stay in the UI");
  // the sketch stays as the comment's mark; the tool stays for the next sketch
  assert.equal(await strokes(), 0);
  assert.equal(await page.locator(".sketch-mark path").count(), 2);
  assert.ok(await page.isVisible('.tool.active[data-tool="comment-sketch"]'));
});

test("Esc discards a sketch; a second Esc leaves the tool", async (page) => {
  await page.keyboard.press("p");
  const gw = await at(page, "API Gateway");
  await page.mouse.move(gw.x, gw.y);
  await page.mouse.down();
  await page.mouse.move(gw.x + 80, gw.y + 30, { steps: 5 });
  await page.mouse.up();
  assert.equal(await page.locator(".sketch-live path").count(), 1);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".sketch-live path").count(), 0);
  assert.ok(await page.isVisible('.tool.active[data-tool="comment-sketch"]'));
  await page.keyboard.press("Escape");
  assert.ok(await page.isVisible('.tool.active[data-tool="select"]'));
  assert.equal(await page.evaluate(() => window.lastFeedback ?? null), null, "nothing was sent");
});

test("the comment tool never moves or edits shapes", async (page) => {
  await page.keyboard.press("c");
  const cdn = await at(page, "CDN");
  await page.mouse.move(cdn.x, cdn.y);
  await page.mouse.down();
  await page.mouse.move(cdn.x + 120, cdn.y + 80, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(1100);
  assert.equal(await saved(page), "", "nothing was saved");
});

test("shadows render (SVG filter; WebKit ignores draw.io's CSS drop-shadow)", async (page) => {
  await page.mouse.click(...Object.values(await at(page, "API Gateway")));
  await page.click('label.frow:has-text("Shadow") input');
  await page.waitForTimeout(300);
  const filter = await page.evaluate(() => {
    const ref = [...document.querySelectorAll(".diagram svg [filter]")].map((e) =>
      e.getAttribute("filter"),
    )[0];
    const id = ref?.match(/#([^)]+)/)?.[1];
    return { ref, defined: !!(id && document.getElementById(id)?.querySelector("feDropShadow")) };
  });
  assert.ok(filter.ref, "a shape has a filter");
  assert.ok(filter.defined, "the filter exists");
});

// ---- editing commands ----

const cell = (xml, id) => xml.split("<mxCell").find((c) => c.includes(`id="${id}"`)) ?? "";
const geo = (xml, id) => {
  const g = cell(xml, id).match(/<mxGeometry ([^>]*)>/)?.[1] ?? "";
  return Object.fromEntries([...g.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
};
const mod = process.platform === "darwin" ? "Meta" : "Control";

test("undo and redo", async (page) => {
  await page.mouse.click(...Object.values(await at(page, "CDN")));
  await page.keyboard.press("Backspace");
  await settle(page);
  assert.equal(cell(await saved(page), "cdn"), "");
  await page.keyboard.press(`${mod}+z`);
  await settle(page);
  assert.notEqual(cell(await saved(page), "cdn"), "", "undo brings it back");
  await page.keyboard.press(`${mod}+Shift+z`);
  await settle(page);
  assert.equal(cell(await saved(page), "cdn"), "", "redo deletes again");
});

test("arrow keys move by 1, with Shift by the grid", async (page) => {
  await page.mouse.click(...Object.values(await at(page, "CDN")));
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Shift+ArrowDown");
  await settle(page);
  const g = geo(await saved(page), "cdn");
  assert.equal(g.x, "161");
  assert.equal(g.y, "200");
});

test("copy and paste, also in draw.io's compressed clipboard format", async (page) => {
  await page.mouse.click(...Object.values(await at(page, "CDN")));
  await page.keyboard.press(`${mod}+c`);
  await page.keyboard.press(`${mod}+v`);
  await settle(page);
  assert.equal((await saved(page)).match(/shape=cloud/g)?.length, 2, "a copy");
  // what draw.io puts on the clipboard: compressed XML
  await page.evaluate(() => {
    const xml =
      '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="from-drawio" value="Pasted" style="rounded=1;" vertex="1" parent="1"><mxGeometry x="10" y="10" width="80" height="40" as="geometry"/></mxCell></root></mxGraphModel>';
    navigator.clipboard.writeText = navigator.clipboard.writeText.bind(navigator.clipboard);
    window.__clip = Graph.compress(xml);
    navigator.clipboard.readText = async () => window.__clip;
  });
  await page.keyboard.press(`${mod}+v`);
  await settle(page);
  assert.match(await saved(page), /value="Pasted"/);
});

test("group, ungroup, align and distribute", async (page) => {
  for (const [i, label] of ["Order Service", "Catalog Service", "Payments"].entries()) {
    const p = await at(page, label);
    if (i) await page.keyboard.down("Shift");
    await page.mouse.click(p.x, p.y);
    if (i) await page.keyboard.up("Shift");
  }
  await page.click('.format-tabs button:has-text("Arrange")');
  await page.click('.fseg button[title="left"]');
  await settle(page);
  let xml = await saved(page);
  assert.equal(
    new Set(["orders", "catalog", "payments"].map((id) => geo(xml, id).x)).size,
    1,
    "aligned left",
  );
  await page.keyboard.press(`${mod}+g`);
  await settle(page);
  xml = await saved(page);
  const group = cell(xml, "orders").match(/parent="([^"]+)"/)?.[1];
  assert.ok(group && group !== "cluster", "grouped");
  await page.keyboard.press(`${mod}+Shift+u`);
  await settle(page);
  assert.match(cell(await saved(page), "orders"), /parent="cluster"/, "ungrouped");
});

test("groups: unique id, click selects the group then the shape, the agent sees what is inside", async (page) => {
  const shift = async (label) => {
    const p = await at(page, label);
    await page.keyboard.down("Shift");
    await page.mouse.click(p.x, p.y);
    await page.keyboard.up("Shift");
  };
  // shapes in different containers are not grouped together, and the user is told
  await page.mouse.click(...Object.values(await at(page, "CDN")));
  await shift("API Gateway");
  await page.keyboard.press(`${mod}+g`);
  await page.waitForSelector('.toast:has-text("same container")');

  const o = await at(page, "Order Service");
  await page.mouse.click(o.x, o.y);
  await shift("Catalog Service");
  await page.keyboard.press(`${mod}+g`);
  await settle(page);
  const group = cell(await saved(page), "orders").match(/parent="([^"]+)"/)?.[1] ?? "";
  assert.match(group, /^[A-Za-z0-9_-]{8,}$/, `random id, not a counter: ${group}`);
  assert.match(cell(await saved(page), group), /style="group"/);

  // first click: the group; second click: the shape in it (draw.io)
  await page.mouse.click(1000, 800);
  await page.mouse.click(o.x, o.y);
  await page.keyboard.press("c");
  await page.waitForSelector("#composer:not(.hidden)");
  await page.keyboard.type("Merge these");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  const c = await sent(page);
  assert.equal(c.cells[0].id, group);
  assert.equal(c.cells[0].kind, "group");
  assert.deepEqual(
    c.cells[0].children.map((n) => n.split(" ")[0]),
    ["orders", "catalog"],
  );
  await page.mouse.click(o.x, o.y);
  await page.mouse.click(o.x, o.y);
  await page.keyboard.press("c");
  await page.waitForSelector("#composer:not(.hidden)");
  await page.keyboard.type("Only this one");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  assert.equal((await sent(page)).cells[0].id, "orders");
});

test("right-click on a tab: copy path, reveal, open, close", async (page) => {
  const menu = async () => {
    await page.click(".tab", { button: "right" });
    await page.waitForSelector(".menu");
  };
  await menu();
  const labels = await page.locator(".menu .menu-item span").allTextContents();
  for (const l of [
    "Copy path",
    "Copy file name",
    "Copy prompt for the agent",
    "Open in default app",
    "Close all",
  ]) {
    assert.ok(labels.includes(l), `${l} in ${labels}`);
  }
  assert.ok(labels.some((l) => /^Reveal in|Open containing folder/.test(l)));
  assert.ok(await page.isDisabled('.menu-item:has-text("Close others")'), "only one tab");
  await page.evaluate(() => {
    navigator.clipboard.writeText = async (t) => {
      window.__copied = t;
    };
  });
  await page.click('.menu-item:has-text("Copy path")');
  await page.waitForSelector('.toast:has-text("Path copied")');
  assert.match(await page.evaluate(() => window.__copied), /architecture\.drawio$/);
  await page.evaluate(() => {
    window.__copied = "";
  });
  await page.keyboard.press(`Alt+${mod}+KeyC`);
  await page.waitForTimeout(100);
  assert.match(await page.evaluate(() => window.__copied), /architecture\.drawio$/, "⌥⌘C copies the path");
  await menu();
  await page.click('.menu-item:has-text("Copy prompt for the agent")');
  assert.match(await page.evaluate(() => window.__copied), /^Open .*architecture\.drawio in drawionotator$/);
  await menu();
  await page.click(".menu-item >> text=/^Reveal in|Open containing folder/");
  await menu();
  await page.click('.menu-item:has-text("Open in default app")');
  assert.deepEqual(await page.evaluate(() => window.revealed), ["folder", "app"]);
});

test("edit style dialog and format panel style controls", async (page) => {
  await page.mouse.click(...Object.values(await at(page, "Kafka")));
  await page.keyboard.press(`${mod}+e`);
  await page.waitForSelector(".dialog textarea");
  await page.fill(".dialog textarea", "rounded=1\nfillColor=#ff0000");
  await page.click('.dialog button:has-text("Apply")');
  await settle(page);
  assert.match(cell(await saved(page), "queue"), /style="rounded=1;fillColor=#ff0000;"/);
  await page.click('.format-tabs button:has-text("Text")');
  await page.click('.fseg button[title^="Bold"]');
  await settle(page);
  assert.match(cell(await saved(page), "queue"), /fontStyle=1/);
});

test("page menu: rename, move, delete", async (page) => {
  await page.click('#pagebar button:has-text("Checkout flow")', { button: "right" });
  await page.click('.menu-item:has-text("Rename")');
  await page.fill(".dialog input", "Checkout");
  await page.keyboard.press("Enter");
  await page.click('#pagebar button:has-text("Checkout")', { button: "right" });
  await page.click('.menu-item:has-text("Move left")');
  await settle(page);
  let xml = await saved(page);
  assert.ok(xml.indexOf('name="Checkout"') < xml.indexOf('name="Overview"'), "moved first");
  await page.click('#pagebar button:has-text("Checkout")', { button: "right" });
  await page.click('.menu-item:has-text("Delete")');
  await settle(page);
  xml = await saved(page);
  assert.doesNotMatch(xml, /name="Checkout"/);
  assert.match(pageXml(xml, "Overview"), /CDN/, "the remaining page is intact");
});

test("context menu on a shape offers the edit commands", async (page) => {
  const p = await at(page, "CDN");
  await page.mouse.click(p.x, p.y, { button: "right" });
  const items = await page.locator(".menu-item").allTextContents();
  for (const label of ["Undo", "Comment for the agent", "Copy", "Delete", "Edit style", "To front"]) {
    assert.ok(
      items.some((t) => t.includes(label)),
      label,
    );
  }
  await page.click('.menu-item:has-text("Duplicate")');
  await settle(page);
  assert.equal((await saved(page)).match(/shape=cloud/g)?.length, 2);
});

test("grid: major lines lie on the minor grid and match the shapes at any zoom", async (page) => {
  await page.mouse.move(500, 400);
  for (let i = 0; i < 3; i++) {
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, -7);
    await page.keyboard.up("Control");
  }
  await page.waitForTimeout(200);
  const r = await page.evaluate(() => {
    const xs = (cls) =>
      [
        ...document
          .querySelector(`.diagram:not(.inactive) .${cls}`)
          .getAttribute("d")
          .matchAll(/M([\d.-]+) 0V/g),
      ].map((m) => Number(m[1]));
    const minor = xs("grid-minor");
    const major = xs("grid-major");
    const all = [...minor, ...major].sort((a, b) => a - b);
    const gaps = all.slice(1).map((x, i) => x - all[i]);
    // CDN sits at x = 160, a multiple of the 10 px grid: its left edge must be on a line
    const cdn = [...document.querySelectorAll(".diagram:not(.inactive) .diagram-canvas svg path")].find((p) =>
      p.parentElement?.parentElement?.textContent?.includes("CDN"),
    );
    const box = document.querySelector(".diagram:not(.inactive)").getBoundingClientRect();
    const left = cdn ? cdn.getBoundingClientRect().left - box.left : null;
    return {
      gaps: [Math.min(...gaps), Math.max(...gaps)],
      majors: major.length,
      minors: minor.length,
      left,
      all,
    };
  });
  assert.ok(r.gaps[1] - r.gaps[0] <= 1, `even spacing: ${r.gaps}`);
  assert.ok(Math.abs(r.minors / r.majors - 3) < 0.5, "every fourth line is a major one");
  if (r.left !== null)
    assert.ok(
      r.all.some((x) => Math.abs(x - r.left) < 3),
      "the grid matches the diagram",
    );
});

// ---- regressions found in review ----

test("clicking the page that is shown keeps unsaved edits", async (page) => {
  await page.mouse.click(...Object.values(await at(page, "CDN")));
  await page.keyboard.press("Backspace");
  await page.click('#pagebar button:has-text("Overview")');
  await settle(page);
  assert.doesNotMatch(pageXml(await saved(page), "Overview"), /id="cdn"/);
});

test("the text tool lets you type right away (and letters are not shortcuts then)", async (page) => {
  await page.keyboard.press("t");
  await page.mouse.click(900, 170);
  await page.waitForTimeout(100);
  await page.keyboard.type("Hello world", { delay: 20 });
  await page.mouse.click(1000, 120);
  await settle(page);
  assert.match(await saved(page), /value="Hello world"/);
  assert.ok(await page.isVisible('.tool.active[data-tool="select"]'));
});

test("a field in the format panel changes the shape it was opened for", async (page) => {
  await page.mouse.click(...Object.values(await at(page, "CDN")));
  await page.click('.format-tabs button:has-text("Arrange")');
  const width = page.locator('.frow:has-text("Width") input').first();
  await width.fill("333");
  await page.mouse.click(...Object.values(await at(page, "Kafka")));
  await settle(page);
  const cells = (await saved(page)).split("<mxCell");
  assert.match(cells.find((c) => c.includes('id="cdn"')) ?? "", /width="333"/);
  assert.doesNotMatch(cells.find((c) => c.includes('id="queue"')) ?? "", /width="333"/);
});

test("keys in a select box never edit the diagram", async (page) => {
  await page.mouse.click(...Object.values(await at(page, "CDN")));
  await page.click('.format-tabs button:has-text("Text")');
  await page.focus('.frow:has-text("Family") select');
  // WebKit does not give a <select> keyboard focus from script; test where it does
  const focused = await page.evaluate(() => document.activeElement?.tagName === "SELECT");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("r");
  await settle(page);
  if (focused) {
    assert.equal(await saved(page), "", "nothing deleted or drawn");
    assert.ok(await page.isVisible('.tool.active[data-tool="select"]'));
  }
});

test("⌘C on selected text in the sidebar copies the text, not shapes", async (page) => {
  await page.click('[data-side="conversation"]');
  await page.evaluate(() => {
    const p = document.createElement("p");
    p.id = "probe";
    p.textContent = "some agent reply";
    document.getElementById("thread")?.append(p);
    const range = document.createRange();
    range.selectNodeContents(p);
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(range);
  });
  const prevented = await page.evaluate(() => {
    const e = new KeyboardEvent("keydown", { key: "c", metaKey: true, bubbles: true, cancelable: true });
    document.body.dispatchEvent(e);
    return e.defaultPrevented;
  });
  assert.equal(prevented, false);
});

test("after a failed save an agent edit is a conflict, not a silent reload", async (page) => {
  await page.evaluate(() => {
    window.demoFailSaves = 1;
  });
  await page.mouse.click(...Object.values(await at(page, "CDN")));
  await page.keyboard.press("Backspace");
  await settle(page);
  assert.equal(await page.textContent("#save-state"), "Not saved");
  await page.evaluate(() => window.demoAgentEdit((x) => x.replace("Payments", "Billing")));
  await page.waitForSelector("#conflict:not(.hidden)");
  await page.click("#conflict-keep");
  await page.waitForTimeout(500);
  assert.doesNotMatch(await saved(page), /id="cdn"/, "the user's deletion survived");
});

test("a failed save is retried by itself", async (page) => {
  await page.evaluate(() => {
    window.demoFailSaves = 1;
  });
  await page.mouse.click(...Object.values(await at(page, "CDN")));
  await page.keyboard.press("Backspace");
  await page.waitForTimeout(3500);
  assert.equal(await page.textContent("#save-state"), "Saved");
  assert.doesNotMatch(await saved(page), /id="cdn"/);
});

for (const name of (process.env.UI_BROWSERS ?? "webkit,chromium").split(",")) {
  browser = await engines[name].launch();
  console.log(`# ${name}`);
  for (const [n, fn] of tests) await run(n, fn);
  await browser.close();
}
await server.close();
if (coverage) {
  const { CoverageReport } = await import("monocart-coverage-reports");
  const report = new CoverageReport({
    name: "UI coverage",
    outputDir: "coverage/ui",
    // Vite's source maps name only the file (e.g. "viewer.ts"), which is unique in src/
    reports: ["console-details", "lcovonly"],
    entryFilter: (e) => e.url.includes("/src/") && !e.url.endsWith(".css"),
    sourceFilter: (path) => path.endsWith(".ts") && !path.endsWith(".d.ts"),
  });
  await report.add(covered);
  await report.generate();
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
