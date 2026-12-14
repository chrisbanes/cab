import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { type TestContext, test } from "node:test";
import {
  assistantThreadResponseSchema,
  assistantWatchResponseSchema,
} from "../server/contracts.js";
import { Runner } from "../server/runner.js";
import {
  createFixture,
  runsOf,
  sessionClient,
  until,
  untilTaskWorkSettles,
} from "./fixtures.js";

const api = "/api/assistant/v1";
const hour = 60 * 60_000;
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

/** A signed-in client on a service whose clock the test drives. */
async function setup(t: TestContext) {
  let now = Date.parse("2026-12-14T09:00:00Z");
  const f = await createFixture(t, { agent: { runtime: "claude" } }, () => now);
  const client = await sessionClient(await f.startWeb());
  const post = (path: string, body: Record<string, unknown>) =>
    client.post(`${api}${path}`, { commandId: randomUUID(), ...body });
  return {
    f,
    advance: (ms: number) => {
      now += ms;
    },
    tick: () => f.service.watches.tick(),
    async thread(text: string) {
      const turn = f.runtime.turns + 1;
      const response = await post("/threads", { text });
      const { thread } = assistantThreadResponseSchema.parse(
        await response.json(),
      );
      await until(() => f.runtime.turns === turn);
      f.runtime.reply(turn, `Noted: ${text}`);
      await untilTaskWorkSettles(f, thread.tasks[0]!.id);
      return thread.id;
    },
    async create(homeThreadId: string, instruction: string) {
      const response = await post("/watches", {
        homeThreadId,
        instruction,
        intervalMinutes: 60,
      });
      assert.equal(response.status, 201);
      return assistantWatchResponseSchema.parse(await response.json()).watch;
    },
    async taskIds(watchId: string) {
      const response = await client.get(`${api}/watches/${watchId}`);
      return assistantWatchResponseSchema
        .parse(await response.json())
        .watch.occurrences.map((o) => o.taskId);
    },
  };
}

test("a failed start of one waiting occurrence does not stop the scheduler starting the next", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the queues");
  await s.f.configure({});
  const first = await s.create(home, "Check the build queue");
  const second = await s.create(home, "Check the deploy queue");
  s.advance(hour);
  s.tick();
  const tasks = [
    ...(await s.taskIds(first.id)),
    ...(await s.taskIds(second.id)),
  ];
  assert.equal(tasks.length, 2);
  assert.deepEqual(
    tasks.map((id) => runsOf(s.f, id).length),
    [0, 0],
  );

  await s.f.configure({ agent: { runtime: "claude" } });
  const turns = s.f.runtime.turns;
  t.mock.method(
    Runner.prototype,
    "schedule",
    () => {
      throw new Error("Injected failure");
    },
    { times: 1 },
  );
  const started = () => tasks.filter((id) => runsOf(s.f, id).length > 0).length;
  s.tick();
  await until(() => s.f.runtime.turns === turns + 1);
  assert.equal(started(), 1);

  s.tick();
  await until(() => s.f.runtime.turns === turns + 2);
  assert.equal(started(), 2);

  s.tick();
  await settle();
  assert.equal(s.f.runtime.turns, turns + 2);
  assert.deepEqual(
    tasks.map((id) => runsOf(s.f, id).length),
    [1, 1],
  );
});
