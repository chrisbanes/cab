import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { cleanup } from "./fixtures.js";

test("a test's cleanups run last registered first, each even when another fails, and the failure is reported", async () => {
  const hooks: (() => Promise<void>)[] = [];
  const t = {
    after: (hook: () => Promise<void>) => void hooks.push(hook),
  } as unknown as TestContext;
  const ran: string[] = [];
  cleanup(t, async () => ran.push("directory"));
  cleanup(t, async () => {
    ran.push("tools");
    throw new Error("not empty");
  });
  cleanup(t, async () => ran.push("service"));
  assert.equal(hooks.length, 1);
  await assert.rejects(
    hooks[0]!(),
    (error: AggregateError) => error.errors[0].message === "not empty",
  );
  assert.deepEqual(ran, ["service", "tools", "directory"]);
});
