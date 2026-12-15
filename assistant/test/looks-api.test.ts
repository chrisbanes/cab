import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { assistantApiPrefix } from "../server/contracts.js";
import { createFixture, sessionClient } from "./fixtures.js";

const LOOKS = `${assistantApiPrefix}/looks`;
const minute = 60_000;

/** A service on a clock the test moves, with a signed-in session that records looks. */
async function looking(t: TestContext, start = Date.UTC(2026, 11, 15, 12)) {
  let now = start;
  const fixture = await createFixture(t, undefined, () => now);
  const web = await fixture.startWeb();
  const session = await sessionClient(web);
  const look = async (
    page: "today" | "thread" = "today",
    alert = false,
    commandId: string = randomUUID(),
  ) => {
    const response = await session.post(LOOKS, { commandId, page, alert });
    assert.equal(response.status, 200);
    return ((await response.json()) as { lookId: string }).lookId;
  };
  const rows = () =>
    fixture.db
      .prepare(
        "SELECT firstAt, lastAt, page, alert FROM looks ORDER BY firstAt",
      )
      .all()
      .map((row) => ({ ...row }));
  return {
    fixture,
    web,
    session,
    look,
    rows,
    at: (ms: number) => (now = ms),
    advance: (ms: number) => (now += ms),
    get now() {
      return now;
    },
  };
}

/** The local calendar day of `ms`, as the service counts it. */
function localDay(ms: number) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

test("a look is stored with its time, page and alert flag", async (t) => {
  const l = await looking(t);
  await l.look("thread", true);
  assert.deepEqual(l.rows(), [
    { firstAt: l.now, lastAt: l.now, page: "thread", alert: 1 },
  ]);
});

test("looks within 5 minutes of the previous one merge, and the window slides", async (t) => {
  const l = await looking(t);
  const start = l.now;
  const first = await l.look();
  l.advance(4 * minute);
  assert.equal(await l.look(), first);
  l.advance(4 * minute);
  assert.equal(await l.look(), first);
  assert.deepEqual(l.rows(), [
    { firstAt: start, lastAt: start + 8 * minute, page: "today", alert: 0 },
  ]);
});

test("a look exactly 5 minutes after the previous one merges into it", async (t) => {
  const l = await looking(t);
  const first = await l.look();
  l.advance(5 * minute);
  assert.equal(await l.look(), first);
  assert.equal(l.rows().length, 1);
});

test("a look after the clock steps back never moves the last look time earlier", async (t) => {
  const l = await looking(t);
  await l.look();
  const seen = l.now;
  l.advance(-2 * minute);
  await l.look();
  assert.equal(l.rows()[0]!.lastAt, seen);
});

test("a look more than 5 minutes after the previous one is a new look", async (t) => {
  const l = await looking(t);
  const first = await l.look();
  l.advance(5 * minute + 1);
  assert.notEqual(await l.look(), first);
  assert.equal(l.rows().length, 2);
});

test("a merged alert look sets the alert flag and keeps the first page", async (t) => {
  const l = await looking(t);
  await l.look("today", false);
  l.advance(minute);
  await l.look("thread", true);
  l.advance(minute);
  await l.look("today", false);
  assert.deepEqual(
    l.rows().map(({ page, alert }) => ({ page, alert })),
    [{ page: "today", alert: 1 }],
  );
});

test("a replayed look is recorded once, also after a later look", async (t) => {
  const l = await looking(t);
  const commandId = randomUUID();
  const first = await l.look("today", false, commandId);
  l.advance(10 * minute);
  assert.equal(await l.look("today", false, commandId), first);
  assert.equal(l.rows().length, 1);
  const second = await l.look();
  l.advance(10 * minute);
  assert.equal(await l.look("today", false, commandId), first);
  assert.notEqual(second, first);
  assert.equal(l.rows().length, 2);
  assert.equal(l.rows()[1]!.lastAt, l.now - 10 * minute);
});

test("a look's commandId with another body conflicts", async (t) => {
  const l = await looking(t);
  const commandId = randomUUID();
  await l.look("today", false, commandId);
  const response = await l.session.post(LOOKS, {
    commandId,
    page: "today",
    alert: true,
  });
  assert.equal(response.status, 409);
  assert.equal(l.rows()[0]!.alert, 0);
});

test("invalid looks are refused", async (t) => {
  const l = await looking(t);
  for (const body of [
    { commandId: "not-a-uuid", page: "today", alert: false },
    { commandId: randomUUID(), page: "inbox", alert: false },
    { commandId: randomUUID(), page: "today", alert: "yes" },
    { commandId: randomUUID(), page: "today" },
    { commandId: randomUUID(), page: "today", alert: false, extra: 1 },
  ]) {
    const response = await l.session.post(LOOKS, body);
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  assert.deepEqual(l.rows(), []);
});

test("daily counts leave out a later day after the clock steps back across midnight", async (t) => {
  const midnight = new Date();
  midnight.setHours(24, 0, 0, 0);
  const l = await looking(t, midnight.getTime() - 10 * minute);
  await l.look();
  l.at(midnight.getTime() + minute);
  await l.look();
  l.at(midnight.getTime() - minute);
  const response = await l.session.get(LOOKS);
  assert.deepEqual(await response.json(), {
    apiVersion: 1,
    days: [
      { day: localDay(midnight.getTime() - minute), looks: 1, alertLooks: 0 },
    ],
  });
});

test("daily counts group looks by the local day they began, newest first", async (t) => {
  // Noon local time, two days apart from the clock's start, keeps each look inside its day.
  const today = new Date();
  today.setHours(12, 0, 0, 0);
  const yesterday = today.getTime() - 24 * 60 * minute;
  const l = await looking(t, today.getTime() - 31 * 24 * 60 * minute);
  await l.look();
  l.at(yesterday);
  await l.look();
  l.advance(10 * minute);
  await l.look("thread", true);
  l.at(today.getTime());
  await l.look();
  l.advance(2 * minute);
  await l.look("thread", true);
  l.advance(10 * minute);
  const response = await l.session.get(LOOKS);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    apiVersion: 1,
    days: [
      { day: localDay(today.getTime()), looks: 1, alertLooks: 1 },
      { day: localDay(yesterday), looks: 2, alertLooks: 1 },
    ],
  });
});

test("a bearer client may read looks but not record one", async (t) => {
  const l = await looking(t);
  await l.look();
  const credentials = l.fixture.service.credentials;
  for (const scope of ["read", "read-write"] as const) {
    const { token } = credentials.issue({ name: scope, scope });
    const authorization = `Bearer ${token}`;
    const read = await fetch(`${l.web.origin}${LOOKS}`, {
      headers: { authorization },
    });
    assert.equal(read.status, 200);
    assert.equal(((await read.json()) as { days: unknown[] }).days.length, 1);
    const write = await fetch(`${l.web.origin}${LOOKS}`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({
        commandId: randomUUID(),
        page: "today",
        alert: false,
      }),
    });
    assert.equal(write.status, 403);
  }
  assert.equal(l.rows().length, 1);
});
