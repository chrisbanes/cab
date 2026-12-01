import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseScheduleDays,
  scheduleTimingLabel,
} from "../../src/operator/schedule-copy.js";
import {
  scheduleCommandFailure,
  scheduledRunLabel,
} from "../../web/src/schedule-presentation.js";

test("a schedule's times read as every day, weekdays or the named days", () => {
  const timeZone = "Europe/London";
  assert.equal(
    scheduleTimingLabel({
      time: "07:30",
      days: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"],
      timeZone,
    }),
    "07:30 every day (Europe/London)",
  );
  assert.equal(
    scheduleTimingLabel({
      time: "08:00",
      days: ["fri", "thu", "wed", "tue", "mon"],
      timeZone,
    }),
    "08:00 on weekdays (Europe/London)",
  );
  assert.equal(
    scheduleTimingLabel({ time: "09:15", days: ["sun", "mon"], timeZone }),
    "09:15 on Mon, Sun (Europe/London)",
  );
});

test("days are written as daily, weekdays or a list of day names", () => {
  assert.equal(parseScheduleDays("daily")?.length, 7);
  assert.deepEqual(parseScheduleDays("Weekdays"), [
    "mon",
    "tue",
    "wed",
    "thu",
    "fri",
  ]);
  assert.deepEqual(parseScheduleDays("fri, mon"), ["mon", "fri"]);
  for (const bad of ["", "mon,mon", "monday", "mon,,tue"])
    assert.equal(parseScheduleDays(bad), undefined, bad);
});

test("a scheduled item and a refused schedule change read in plain words", () => {
  assert.equal(scheduledRunLabel({ late: false }), "Scheduled");
  assert.equal(scheduledRunLabel({ late: true }), "Scheduled, ran late");
  assert.match(scheduleCommandFailure("conflict"), /changed since this page/);
  assert.match(scheduleCommandFailure("unknown"), /may not have recorded/);
  assert.equal(
    scheduleCommandFailure("rejected", "Exact reason."),
    "Exact reason.",
  );
});
