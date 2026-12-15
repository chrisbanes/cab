import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { type TestContext, test } from "node:test";
import {
  assistantThreadResponseSchema,
  assistantWatchResponseSchema,
} from "../server/contracts.js";
import { createFixture, sessionClient } from "./fixtures.js";

const api = "/api/assistant/v1";
const iso = (at: number | null) => (at === null ? null : new Date(at).toJSON());

/**
 * A signed-in client on a service whose clock the test sets, with no agent configured, so
 * each occurrence commits and no turn starts.
 */
async function setup(t: TestContext, startAt: string) {
  let now = Date.parse(startAt);
  const f = await createFixture(t, {}, () => now);
  const client = await sessionClient(await f.startWeb());
  const post = async (path: string, body: Record<string, unknown>) => {
    const response = await client.post(`${api}${path}`, {
      commandId: randomUUID(),
      ...body,
    });
    assert.ok(response.ok, `${path}: ${response.status}`);
    return response.json();
  };
  const thread = assistantThreadResponseSchema.parse(
    await post("/threads", { text: "Morning digest" }),
  ).thread.id;
  const s = {
    /** Sets the clock to `at` and checks for due watches, as the scheduler's timer does. */
    tickAt(at: string) {
      now = Date.parse(at);
      f.service.watches.tick();
    },
    setClock(at: string) {
      now = Date.parse(at);
    },
    async create(time = "09:00", timeZone = "Europe/London") {
      return assistantWatchResponseSchema.parse(
        await post("/watches", {
          homeThreadId: thread,
          instruction: "Summarise the news",
          daily: { time, timeZone },
        }),
      ).watch;
    },
    async update(id: string, change: Record<string, unknown>) {
      const { revision } = await s.watch(id);
      return assistantWatchResponseSchema.parse(
        await post(`/watches/${id}`, { revision, ...change }),
      ).watch;
    },
    async watch(id: string) {
      return assistantWatchResponseSchema.parse(
        await (await client.get(`${api}/watches/${id}`)).json(),
      ).watch;
    },
    /** The watch's occurrences, oldest first, as slot and missed slots, and its next slot. */
    async schedule(id: string) {
      const watch = await s.watch(id);
      return {
        slots: watch.occurrences
          .map((o) => [iso(o.occurrenceAt), o.missedSlots])
          .reverse(),
        next: iso(watch.nextDueAt),
      };
    },
  };
  return s;
}

test("a daily watch runs once a day at its local time", async (t) => {
  const s = await setup(t, "2026-12-14T10:00:00Z");
  const watch = await s.create();
  assert.equal(iso(watch.nextDueAt), "2026-12-15T09:00:00.000Z");
  s.tickAt("2026-12-15T08:59:59Z");
  s.tickAt("2026-12-15T09:00:00Z");
  s.tickAt("2026-12-15T09:00:00Z");
  s.tickAt("2026-12-15T21:00:00Z");
  s.tickAt("2026-12-16T09:00:30Z");
  assert.deepEqual(await s.schedule(watch.id), {
    slots: [
      ["2026-12-15T09:00:00.000Z", 0],
      ["2026-12-16T09:00:00.000Z", 0],
    ],
    next: "2026-12-17T09:00:00.000Z",
  });
});

test("a daily watch keeps its local time across spring forward and fall back", async (t) => {
  const s = await setup(t, "2027-03-27T00:00:00Z");
  const watch = await s.create();
  s.tickAt("2027-03-27T09:00:00Z");
  s.tickAt("2027-03-28T08:00:00Z");
  assert.deepEqual(await s.schedule(watch.id), {
    slots: [
      ["2027-03-27T09:00:00.000Z", 0],
      // 09:00 BST.
      ["2027-03-28T08:00:00.000Z", 0],
    ],
    next: "2027-03-29T08:00:00.000Z",
  });

  s.setClock("2027-10-30T00:00:00Z");
  const autumn = await s.create();
  assert.equal(iso(autumn.nextDueAt), "2027-10-30T08:00:00.000Z");
  s.tickAt("2027-10-30T08:00:00Z");
  s.tickAt("2027-10-31T09:00:00Z");
  assert.deepEqual(await s.schedule(autumn.id), {
    slots: [
      ["2027-10-30T08:00:00.000Z", 0],
      // 09:00 GMT.
      ["2027-10-31T09:00:00.000Z", 0],
    ],
    next: "2027-11-01T09:00:00.000Z",
  });
});

test("a day that skips the local time runs at the next valid minute, and one that repeats it runs once, at the first", async (t) => {
  const s = await setup(t, "2027-03-27T12:00:00Z");
  const skipped = await s.create("01:30");
  // 01:30 never happens on 28 March: clocks go from 01:00 GMT to 02:00 BST at 01:00Z.
  assert.equal(iso(skipped.nextDueAt), "2027-03-28T01:00:00.000Z");
  s.tickAt("2027-03-28T01:00:00Z");
  assert.deepEqual(await s.schedule(skipped.id), {
    slots: [["2027-03-28T01:00:00.000Z", 0]],
    next: "2027-03-29T00:30:00.000Z",
  });

  s.setClock("2027-10-30T12:00:00Z");
  const repeated = await s.create("01:30");
  // 01:30 happens twice on 31 October: first in BST (00:30Z), then in GMT (01:30Z).
  assert.equal(iso(repeated.nextDueAt), "2027-10-31T00:30:00.000Z");
  s.tickAt("2027-10-31T00:30:00Z");
  s.tickAt("2027-10-31T01:30:00Z");
  s.tickAt("2027-10-31T12:00:00Z");
  assert.deepEqual(await s.schedule(repeated.id), {
    slots: [["2027-10-31T00:30:00.000Z", 0]],
    next: "2027-11-01T01:30:00.000Z",
  });
});

test("after downtime a daily watch runs once, for the latest local slot, and counts the ones missed", async (t) => {
  const s = await setup(t, "2026-12-14T10:00:00Z");
  const watch = await s.create();
  s.tickAt("2026-12-15T09:00:00Z");
  // Stopped for three days: the slots of the 16th and 17th are missed, the 18th's runs.
  s.tickAt("2026-12-18T11:00:00Z");
  assert.deepEqual(await s.schedule(watch.id), {
    slots: [
      ["2026-12-15T09:00:00.000Z", 0],
      ["2026-12-18T09:00:00.000Z", 2],
    ],
    next: "2026-12-19T09:00:00.000Z",
  });
});

test("resuming a daily watch waits for its next local time and runs nothing at once", async (t) => {
  const s = await setup(t, "2026-12-14T10:00:00Z");
  const watch = await s.create();
  await s.update(watch.id, { state: "paused" });
  s.tickAt("2026-12-16T12:00:00Z");
  const resumed = await s.update(watch.id, { state: "active" });
  assert.equal(iso(resumed.nextDueAt), "2026-12-17T09:00:00.000Z");
  s.tickAt("2026-12-16T12:00:01Z");
  assert.deepEqual(await s.schedule(watch.id), {
    slots: [],
    next: "2026-12-17T09:00:00.000Z",
  });
});

test("editing a daily watch's time or zone moves it to the next new slot, and switching kind follows the new kind's rule", async (t) => {
  const s = await setup(t, "2026-12-14T10:00:00Z");
  const watch = await s.create();
  s.tickAt("2026-12-15T09:00:00Z");
  s.setClock("2026-12-15T10:00:00Z");
  const later = await s.update(watch.id, {
    daily: { time: "17:00", timeZone: "Europe/London" },
  });
  assert.equal(iso(later.nextDueAt), "2026-12-15T17:00:00.000Z");
  const tokyo = await s.update(watch.id, {
    daily: { time: "17:00", timeZone: "Asia/Tokyo" },
  });
  // 17:00 in Tokyo (UTC+9) on the 15th has passed; the next is the 16th's.
  assert.equal(iso(tokyo.nextDueAt), "2026-12-16T08:00:00.000Z");
  // As an interval watch: one interval after its latest occurrence, or now if that passed.
  const interval = await s.update(watch.id, { intervalMinutes: 60 });
  assert.deepEqual(
    [interval.daily, interval.intervalMinutes, iso(interval.nextDueAt)],
    [null, 60, "2026-12-15T10:00:00.000Z"],
  );
  const daily = await s.update(watch.id, {
    daily: { time: "09:00", timeZone: "Europe/London" },
  });
  assert.equal(iso(daily.nextDueAt), "2026-12-16T09:00:00.000Z");
  // An instruction edit leaves the schedule as it was.
  const edited = await s.update(watch.id, { instruction: "Summarise it" });
  assert.equal(iso(edited.nextDueAt), "2026-12-16T09:00:00.000Z");
});

test("a daily watch keeps its local time in zones with offsets of part of an hour", async (t) => {
  const s = await setup(t, "2026-12-14T13:00:00Z");
  // Newfoundland is UTC-3:30 in December; India is UTC+5:30 all year.
  const stJohns = await s.create("09:00", "America/St_Johns");
  assert.equal(iso(stJohns.nextDueAt), "2026-12-15T12:30:00.000Z");
  const kolkata = await s.create("09:00", "Asia/Kolkata");
  assert.equal(iso(kolkata.nextDueAt), "2026-12-15T03:30:00.000Z");
  s.tickAt("2026-12-15T12:30:00Z");
  assert.deepEqual(await s.schedule(stJohns.id), {
    slots: [["2026-12-15T12:30:00.000Z", 0]],
    next: "2026-12-16T12:30:00.000Z",
  });
});
