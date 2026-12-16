// Renders assistant/web/public/favicon.svg onto white Home Screen PNG icons; run by hand: node scripts/render-icons.mjs
import { readFile, writeFile } from "node:fs/promises";
import { chromium } from "playwright";

const publicDir = new URL("../assistant/web/public/", import.meta.url);
const svg = (await readFile(new URL("favicon.svg", publicDir), "utf8")).replace(
  /<title>.*?<\/title>/,
  "",
);
const browser = await chromium.launch();
try {
  for (const [name, size] of [
    ["apple-touch-icon.png", 180],
    ["icon-192.png", 192],
    ["icon-512.png", 512],
  ]) {
    const page = await browser.newPage({
      viewport: { width: size, height: size },
      deviceScaleFactor: 1,
    });
    const mark = Math.round(size * 0.72);
    const sized = svg.replace(
      'width="16" height="16"',
      `width="${mark}" height="${mark}"`,
    );
    await page.setContent(
      `<html><body style="margin:0;background:#fff;display:grid;place-items:center;width:${size}px;height:${size}px">${sized}</body></html>`,
    );
    await writeFile(
      new URL(name, publicDir),
      await page.screenshot({ type: "png" }),
    );
    await page.close();
  }
} finally {
  await browser.close();
}
