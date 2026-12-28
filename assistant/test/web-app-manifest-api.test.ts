import assert from "node:assert/strict";
import { test } from "node:test";
import { createFixture } from "./fixtures.js";

const CSP =
  "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; manifest-src 'self'; form-action 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'";

test("the web app serves its manifest and Home Screen icons without signing in", async (t) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const manifestType = "application/manifest+json; charset=utf-8";
  for (const method of ["GET", "HEAD"]) {
    for (const [path, type] of [
      ["/manifest.webmanifest", manifestType],
      ["/apple-touch-icon.png", "image/png"],
      ["/icon-192.png", "image/png"],
      ["/icon-512.png", "image/png"],
    ] as const) {
      const response = await fetch(`${web.origin}${path}`, { method });
      assert.equal(response.status, 200, `${method} ${path}`);
      assert.equal(response.headers.get("content-type"), type);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("content-security-policy"), CSP);
      await response.arrayBuffer();
    }
  }

  const manifest = await (
    await fetch(`${web.origin}/manifest.webmanifest`)
  ).json();
  assert.deepEqual(manifest, {
    name: "cab",
    short_name: "cab",
    start_url: "/today",
    scope: "/",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#11131a",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
  });

  for (const [path, size] of [
    ["/apple-touch-icon.png", 180],
    ["/icon-192.png", 192],
    ["/icon-512.png", 512],
  ] as const) {
    const png = Buffer.from(
      await (await fetch(`${web.origin}${path}`)).arrayBuffer(),
    );
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(png.readUInt32BE(16), size, path);
    assert.equal(png.readUInt32BE(20), size, path);
  }
});

test("the page shell links the manifest and the Home Screen icon", async (t) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const html = await (await fetch(`${web.origin}/`)).text();
  assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest"/);
  assert.match(
    html,
    /<link rel="apple-touch-icon" sizes="180x180" href="\/apple-touch-icon\.png"/,
  );
  assert.match(html, /<meta name="apple-mobile-web-app-capable" content="yes"/);
  assert.match(html, /<meta name="apple-mobile-web-app-title" content="cab"/);
});

test("a question's own address, Tasks and a task's are pages, and an unknown address still is not", async (t) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const question = await fetch(`${web.origin}/today/${crypto.randomUUID()}`);
  assert.equal(question.status, 200);
  assert.match(await question.text(), /<link rel="manifest"/);
  for (const [path, status] of [
    ["/tasks", 200],
    [`/tasks/${crypto.randomUUID()}`, 200],
    ["/tasks?repository=octo%2Falpha", 200],
    ["/today/not-a-question", 404],
    ["/tasks/not-a-task", 404],
  ] as const)
    assert.equal((await fetch(web.origin + path)).status, status, path);
});
