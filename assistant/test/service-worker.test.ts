import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const origin = "https://cab.example";
const decision = `/threads/${"a".repeat(8)}-aaaa-aaaa-aaaa-${"a".repeat(12)}`;
const link = `${decision}?decision=${"b".repeat(8)}-bbbb-bbbb-bbbb-${"b".repeat(12)}`;

type FakeClient = {
  url: string;
  focused?: boolean;
  visibilityState?: string;
  navigate?: ((url: string) => Promise<unknown>) | undefined;
  focus: () => Promise<unknown>;
};

/** Runs the served worker in a fake worker scope and clicks a notification carrying `data`. */
async function click(source: string, clients: FakeClient[], data: unknown) {
  const handlers = new Map<string, (event: unknown) => void>();
  const opened: string[] = [];
  const self = {
    location: { origin },
    addEventListener: (type: string, handler: (event: unknown) => void) =>
      handlers.set(type, handler),
    clients: {
      matchAll: async () => clients,
      openWindow: async (url: string) => void opened.push(url),
    },
  };
  vm.runInNewContext(source, { self, URL });
  let done: Promise<unknown> = Promise.resolve();
  handlers.get("notificationclick")!({
    notification: { close() {}, data },
    waitUntil: (p: Promise<unknown>) => (done = p),
  });
  await done;
  return opened;
}

function client(url: string, extra: Partial<FakeClient> = {}) {
  const calls: string[] = [];
  const c: FakeClient = {
    url,
    navigate: async (to) => void calls.push(`navigate ${to}`),
    focus: async () => void calls.push("focus"),
    ...extra,
  };
  return { c, calls };
}

test("tapping an alert navigates and focuses an open app window, else opens one", async () => {
  const source = readFileSync(
    new URL("../public/service-worker.js", import.meta.url),
    "utf8",
  );
  const target = `${link}&from=alert`;

  // An open same-origin window is navigated, then focused; no second window opens.
  const only = client(`${origin}/today`);
  assert.deepEqual(await click(source, [only.c], { url: link }), []);
  assert.deepEqual(only.calls, [`navigate ${target}`, "focus"]);

  // The focused window wins over others; another origin's window is never touched.
  const foreign = client("https://other.example/today", { focused: true });
  const hidden = client(`${origin}/inbox`, { visibilityState: "hidden" });
  const focused = client(`${origin}/settings`, { focused: true });
  assert.deepEqual(
    await click(source, [foreign.c, hidden.c, focused.c], { url: link }),
    [],
  );
  assert.deepEqual(foreign.calls, []);
  assert.deepEqual(hidden.calls, []);
  assert.deepEqual(focused.calls, [`navigate ${target}`, "focus"]);

  // With no window of ours, or one that can't navigate or fails to, a window opens.
  assert.deepEqual(
    await click(source, [client("https://other.example/").c], { url: link }),
    [target],
  );
  assert.deepEqual(await click(source, [], { url: link }), [target]);
  const unable = client(`${origin}/today`, { navigate: undefined });
  assert.deepEqual(await click(source, [unable.c], { url: link }), [target]);
  const failing = client(`${origin}/today`, {
    navigate: async () => {
      throw new Error("refused");
    },
  });
  assert.deepEqual(await click(source, [failing.c], { url: link }), [target]);

  // A link that is not a decision's opens Today.
  const other = client(`${origin}/today`);
  assert.deepEqual(
    await click(source, [other.c], { url: "https://evil.example/" }),
    [],
  );
  assert.deepEqual(other.calls, ["navigate /today", "focus"]);
  assert.deepEqual(await click(source, [], {}), ["/today"]);
});

test("an alert shows the roof-sign icon, so no browser substitutes its own", async () => {
  const source = readFileSync(
    new URL("../public/service-worker.js", import.meta.url),
    "utf8",
  );
  const handlers = new Map<string, (event: unknown) => void>();
  const shown: { title: string; options: { icon?: string } }[] = [];
  const self = {
    location: { origin },
    addEventListener: (type: string, handler: (event: unknown) => void) =>
      handlers.set(type, handler),
    registration: {
      showNotification: async (title: string, options: { icon?: string }) =>
        void shown.push({ title, options }),
    },
  };
  vm.runInNewContext(source, { self, URL });
  let done: Promise<unknown> = Promise.resolve();
  handlers.get("push")!({
    data: { json: () => ({ url: link }) },
    waitUntil: (p: Promise<unknown>) => (done = p),
  });
  await done;
  assert.equal(shown.length, 1);
  assert.equal(shown[0]?.options.icon, "/icon-192.png");
});
