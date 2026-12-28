import assert from "node:assert/strict";
import type { Page } from "playwright";
import {
  browserTest as test,
  createFixture,
  signIn,
  until,
} from "./fixtures.js";

/** How light the page's ground and the navigation's are, 0 to 255. */
const grounds = (page: Page) =>
  page.evaluate(() =>
    [document.body, document.querySelector(".shell-nav .shell-menu-button")]
      .filter((element) => element !== null)
      .map((element) => {
        const channels = getComputedStyle(element)
          .backgroundColor.match(/[\d.]+/g)!
          .slice(0, 3)
          .map(Number);
        return channels.reduce((sum, v) => sum + v, 0) / 3;
      }),
  );

test("the page before any script, and Today, are dark in a dark system theme, and Today follows a change while open", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const page = await browser.newPage({ colorScheme: "dark" });
  page.setDefaultTimeout(5000);

  // Before any script runs, the stylesheet alone makes the page dark.
  await page.route("**/*.js", (route) => route.abort());
  await page.goto(web.origin);
  const [bare] = await grounds(page);
  assert.ok(bare !== undefined && bare < 64, `bare page ${bare}`);
  await page.unroute("**/*.js");

  await signIn(page, web, "/today");
  const [dark, nav] = await grounds(page);
  assert.ok(dark !== undefined && dark < 64, `dark page ${dark}`);
  assert.ok(nav !== undefined && nav < 96, `navigation ${nav}`);

  await page.emulateMedia({ colorScheme: "light" });
  await until(async () => (await grounds(page))[0]! > 240);
  // The sidebar follows it; the compact header of a narrower window is ink's own dark.
  const sidebar = () =>
    page
      .locator(".shell-nav")
      .evaluate(
        (e) => getComputedStyle(e).color.match(/\d+/g)!.map(Number)[0]!,
      );
  assert.ok((await sidebar()) < 64);
  await page.setViewportSize({ width: 834, height: 900 });
  assert.ok((await sidebar()) > 200);
  assert.ok((await grounds(page))[1]! < 96);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.emulateMedia({ colorScheme: "dark" });
  await until(async () => (await grounds(page))[0] === dark);
});
