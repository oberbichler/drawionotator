/**
 * Render the app icon (assets/icon.svg) to a 1024 px PNG for `tauri icon`:
 *   node scripts/render-icon.mjs assets/icon.svg icon.png && npx tauri icon icon.png
 */
import { readFileSync } from "node:fs";
import { chromium } from "playwright-core";

const [svg = "assets/icon.svg", out = "icon.png"] = process.argv.slice(2);
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1024, height: 1024 } });
await page.setContent(
  `<style>html,body{margin:0;background:transparent}</style>${readFileSync(svg, "utf8")}`,
);
await page.screenshot({ path: out, omitBackground: true });
await browser.close();
