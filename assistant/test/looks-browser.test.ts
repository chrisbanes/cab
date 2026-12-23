import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { browserTest, createFixture, signIn, until } from "./fixtures.js";

const minute = 60_000;

browserTest(
  "looks at Today and alert taps are recorded quietly and counted in Automations",
  async (t, browser) => {
    // Noon local time, so every look falls on one local day.
    const noon = new Date();
    noon.setHours(12, 0, 0, 0);
    let now = noon.getTime();
    const f = await createFixture(t, undefined, () => now);
    const looks = () =>
      f.db
        .prepare("SELECT page, alert FROM looks ORDER BY firstAt")
        .all()
        .map((row) => ({ ...row }));
    const { response } = await f.service.assistant.start(
      { commandId: randomUUID(), text: "Plan the trip" },
      f.service.access(),
    );
    const web = await f.startWeb();
    const page = await browser.newPage();
    t.after(() => page.close());
    page.setDefaultTimeout(5000);

    await signIn(page, web, "/today");
    await until(() => looks().length === 1);

    now += 6 * minute;
    await page.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    });
    await until(() => looks().length === 2);

    // An alert tap within 5 minutes of a Today look merges into it and marks it.
    now += minute;
    const decisionId = randomUUID();
    await page.goto(
      `${web.origin}/threads/${response.thread.id}?decision=${decisionId}&from=alert`,
    );
    await until(() => looks()[1]?.alert === 1);
    assert.deepEqual(looks(), [
      { page: "today", alert: 0 },
      { page: "today", alert: 1 },
    ]);
    await until(() => !page.url().includes("from="));
    assert.equal(
      page.url(),
      `${web.origin}/threads/${response.thread.id}?decision=${decisionId}`,
    );

    await page.goto(`${web.origin}/automations`);
    const counts = page.getByRole("region", { name: "Looks at Today" });
    const day = `${noon.getFullYear()}-${String(noon.getMonth() + 1).padStart(2, "0")}-${String(noon.getDate()).padStart(2, "0")}`;
    await counts.getByRole("row", { name: `${day} 2 1` }).waitFor();

    // A refused or failing write shows nothing and keeps the operator signed in.
    for (const status of [500, 401]) {
      let refused = 0;
      await page.route("**/api/assistant/v1/looks", (route) => {
        if (route.request().method() !== "POST") return route.continue();
        refused++;
        return route.fulfill({
          status,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "unauthenticated" } }),
        });
      });
      await page.goto(`${web.origin}/today`);
      await until(() => refused >= 1);
      // Waits for the page to receive the refusal, not only for it to be sent.
      await Promise.all([
        page.waitForResponse(
          (r) => r.url().endsWith("/looks") && r.status() === status,
        ),
        page.evaluate(() => window.dispatchEvent(new Event("focus"))),
      ]);
      await page.getByRole("heading", { name: "Today", level: 1 }).waitFor();
      assert.equal(await page.getByLabel("Password").count(), 0);
      assert.equal(await page.getByRole("alert").count(), 0);
      await page.unroute("**/api/assistant/v1/looks");
    }
    assert.equal(looks().length, 2);

    // A question's own address is Today too. This one has left, so it becomes plain Today,
    // which posts a second look the server merges; both land before going on.
    now += 6 * minute;
    let answered = 0;
    const counted = (response: {
      url(): string;
      request(): { method(): string };
    }) => {
      if (
        response.request().method() === "POST" &&
        response.url().endsWith("/looks")
      )
        answered++;
    };
    page.on("response", counted);
    await page.goto(`${web.origin}/today/${randomUUID()}`);
    await until(() => answered === 2);
    page.off("response", counted);
    assert.equal(looks().length, 3);
    assert.equal(looks()[2]?.page, "today");

    // A tab loaded in the background records its look only once it is shown.
    now += 6 * minute;
    await page.addInitScript(() => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () =>
          (window as unknown as { shownForTest?: boolean }).shownForTest
            ? "visible"
            : "hidden",
      });
    });
    let posts = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/looks"))
        posts++;
    });
    await page.goto(`${web.origin}/today`);
    await page.getByRole("heading", { name: "Today", level: 1 }).waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.evaluate(() => {
      (window as unknown as { shownForTest?: boolean }).shownForTest = true;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await until(() => looks().length === 4);
    assert.equal(posts, 1);
  },
);
