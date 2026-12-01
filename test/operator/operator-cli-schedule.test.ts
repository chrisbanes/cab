import assert from "node:assert/strict";
import { test } from "node:test";
import { builtInProject } from "../../src/core/project-names.js";
import { harness } from "../fixtures/cli-harness.js";
import { startCliService } from "../fixtures/operator-cli.js";

test("schedule commands create, edit, pause, resume, list and delete a schedule", async (t) => {
  const s = await startCliService(t);
  const h = harness(t);
  const issued = await s.issue("read-write", "schedules");
  const login = await h.run([
    "auth",
    "login",
    "--connection",
    "rw",
    "--url",
    s.origin,
    "--token-file",
    h.tokenFile(issued.token),
  ]);
  assert.equal(login.code, 0, login.err);
  const cli = (args: string[], output = "json") =>
    h.run([...args, "--connection", "rw", "--output", output]);

  // Usage and input errors send nothing.
  const missing = await cli(
    ["schedule", "create", "--name", "Digest"],
    "human",
  );
  assert.equal(missing.code, 2, missing.out);
  assert.match(missing.err, /--at HH:MM is required/);
  for (const [flag, value, message] of [
    ["--at", "7:30", /--at must be a 24-hour time/],
    ["--days", "mon,funday", /--days must be daily, weekdays/],
    ["--time-zone", "Mars/Olympus", /not a known IANA time zone/],
  ] as const) {
    const refused = await cli(
      [
        "schedule",
        "create",
        "--name",
        "Digest",
        "--instructions",
        "Summarise",
        "--at",
        "07:30",
        flag,
        value,
      ],
      "human",
    );
    assert.notEqual(refused.code, 0, flag);
    assert.match(refused.err, message, flag);
  }

  const created = await cli([
    "schedule",
    "create",
    "--name",
    "Digest",
    "--instructions",
    "Summarise the inbox",
    "--at",
    "07:30",
    "--days",
    "weekdays",
    "--time-zone",
    "Europe/London",
  ]);
  assert.equal(created.code, 0, created.err + created.out);
  const { scheduleId, schedule, receipt } = created.json().data;
  assert.equal(receipt.kind, "schedule");
  assert.equal(schedule.projectId, builtInProject.id);
  assert.deepEqual(schedule.timing, {
    time: "07:30",
    days: ["mon", "tue", "wed", "thu", "fri"],
    timeZone: "Europe/London",
  });
  assert.equal(typeof schedule.nextDueAt, "number");

  const human = await cli(["schedule", "list"], "human");
  assert.equal(human.code, 0, human.err);
  assert.match(human.out, /Digest\s+07:30 on weekdays \(Europe\/London\)/);

  const edited = await cli([
    "schedule",
    "edit",
    scheduleId,
    "--at",
    "08:00",
    "--days",
    "mon,thu",
  ]);
  assert.equal(edited.code, 0, edited.err + edited.out);
  assert.deepEqual(edited.json().data.schedule.timing, {
    time: "08:00",
    days: ["mon", "thu"],
    timeZone: "Europe/London",
  });
  // A stale version is a conflict, with the version to retry with.
  const stale = await cli(
    ["schedule", "pause", scheduleId, "--expected-version", "1"],
    "human",
  );
  assert.notEqual(stale.code, 0);
  assert.match(stale.err, /is at version 2, not 1/);

  const paused = await cli(["schedule", "pause", scheduleId], "human");
  assert.equal(paused.code, 0, paused.err);
  assert.match(paused.out, /Paused schedule/);
  assert.match(paused.out, /Next due:\s+paused/);
  const resumed = await cli(["schedule", "resume", scheduleId]);
  assert.equal(resumed.code, 0, resumed.err);
  assert.equal(resumed.json().data.receipt.state, "active");

  const deleted = await cli(["schedule", "delete", scheduleId], "human");
  assert.equal(deleted.code, 0, deleted.err);
  assert.match(deleted.out, /cannot be undone\. The items it created stay/);
  const listed = await cli(["schedule", "list"]);
  assert.deepEqual(listed.json().data.schedules, []);
  const gone = await cli(["schedule", "pause", scheduleId], "human");
  assert.notEqual(gone.code, 0);
  assert.match(gone.err, /was not found/);
});
