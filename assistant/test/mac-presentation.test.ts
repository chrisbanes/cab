import assert from "node:assert/strict";
import { test } from "node:test";
import {
  afterRead,
  alertCursor,
  alertPath,
  badgeCount,
  isLit,
  noCheckIn,
} from "../web/src/mac-presentation.js";

const calm = [{ atRisk: false }];
const read = { waiting: 1, nextCheckInAt: 100, now: 50, shown: false };

test("the menu bar light is on while a question is at risk, whatever the check-ins", () => {
  assert.equal(isLit(calm, noCheckIn), false);
  assert.equal(isLit([...calm, { atRisk: true }], noCheckIn), true);
});

test("a check-in that opens with questions waiting lights it until the popover is opened", () => {
  let memory = afterRead(noCheckIn, read);
  assert.equal(isLit(calm, memory), false);
  memory = afterRead(memory, { ...read, now: 100, nextCheckInAt: 200 });
  assert.equal(isLit(calm, memory), true);
  // Later reads name the next check-in; this one still waits to be seen.
  memory = afterRead(memory, { ...read, now: 150, nextCheckInAt: 200 });
  assert.equal(isLit(calm, memory), true);
  memory = afterRead(memory, { ...read, now: 160, shown: true });
  assert.equal(isLit(calm, memory), false);
});

test("a check-in that opens with nothing waiting lights nothing, even for a later question", () => {
  let memory = afterRead(noCheckIn, { ...read, waiting: 0 });
  memory = afterRead(memory, {
    ...read,
    waiting: 0,
    now: 100,
    nextCheckInAt: 200,
  });
  memory = afterRead(memory, { ...read, now: 120, nextCheckInAt: 200 });
  assert.equal(isLit(calm, memory), false);
});

test("answering the last question puts out a check-in's light", () => {
  let memory = afterRead(noCheckIn, read);
  memory = afterRead(memory, { ...read, now: 100, nextCheckInAt: 200 });
  assert.equal(isLit([], memory), false);
  memory = afterRead(memory, { ...read, waiting: 0, now: 110 });
  assert.equal(memory.due, false);
});

test("a check-in seen in the popover stays out when it closes before the next read lands", () => {
  let memory = afterRead(noCheckIn, read);
  memory = afterRead(memory, { ...read, now: 110, shown: true });
  // Closed, the page still holds the read that named the check-in just seen.
  memory = afterRead(memory, { ...read, now: 112 });
  assert.equal(isLit(calm, memory), false);
  memory = afterRead(memory, { ...read, now: 115, nextCheckInAt: 200 });
  assert.equal(isLit(calm, memory), false);
  memory = afterRead(memory, { ...read, now: 200, nextCheckInAt: 300 });
  assert.equal(isLit(calm, memory), true);
});

test("the Dock badge counts only the questions at risk", () => {
  assert.equal(badgeCount([]), 0);
  assert.equal(badgeCount([...calm, { atRisk: true }, ...calm]), 1);
});

test("a stored alert cursor is taken as it was, and anything else as none", () => {
  assert.equal(alertCursor("0"), 0);
  assert.equal(alertCursor("42"), 42);
  for (const stored of [null, "", "-1", "1.5", "x", "9".repeat(20)])
    assert.equal(alertCursor(stored), undefined);
});

test("an alert opens its question's page marked as opened from an alert", () => {
  assert.equal(
    alertPath("/threads/a?decision=b"),
    "/threads/a?decision=b&from=alert",
  );
});
