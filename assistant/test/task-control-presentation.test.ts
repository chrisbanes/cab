import assert from "node:assert/strict";
import { test } from "node:test";
import type { MayReason } from "../server/contracts.js";
import {
  controlNote,
  newTaskFrom,
  reasonWords,
  refusalNote,
  refusedNote,
  stopWords,
  taskButtons,
} from "../web/src/task-control-presentation.js";

const id = "00000000-0000-4000-8000-000000000000";
const reason = (code: MayReason["code"], ...titles: string[]): MayReason => ({
  code,
  tasks: titles.map((title) => ({ id, title })),
});

test("each refusal reason is said in plain words", () => {
  assert.deepEqual(
    [
      reason("stopped"),
      reason("held"),
      reason("finished"),
      reason("slots-full"),
      reason("waiting-for", "Sign"),
      reason("files-clash", "Sign", "Light"),
      reason("no-files"),
      reason("needs-approval"),
    ].map(reasonWords),
    [
      "it is stopped",
      "it is held",
      "it is already finished",
      "all its repository's slots are full",
      "it waits for “Sign”",
      "its files overlap with “Sign”, “Light”",
      "it lists no files yet",
      "merging it needs your approval",
    ],
  );
  assert.equal(
    refusedNote("start", [reason("slots-full"), reason("held")]),
    "Not started: all its repository's slots are full; it is held.",
  );
  assert.match(refusedNote("resume", [reason("held")]), /^Not resumed: /);
  assert.equal(
    refusalNote({ blockers: [reason("no-files")], mergeRefused: null }),
    "Can't start yet: it lists no files yet.",
  );
  assert.equal(
    refusalNote({
      blockers: [],
      mergeRefused: { at: 0, reasons: [reason("needs-approval")] },
    }),
    "cab refused to merge it: merging it needs your approval.",
  );
});

test("a task offers the buttons of its stage, and Start anyway only when full slots stand alone", () => {
  const buttons = (
    stage: Parameters<typeof taskButtons>[0]["stage"],
    control: "stopped" | "held" | null = null,
    ...blockers: MayReason[]
  ) => taskButtons({ stage, control, blockers });
  assert.deepEqual(buttons("queued"), ["start", "hold"]);
  for (const blockers of [
    [reason("slots-full")],
    [reason("slots-full"), reason("no-files")],
  ])
    assert.deepEqual(buttons("queued", null, ...blockers), [
      "start",
      "start-anyway",
      "hold",
    ]);
  for (const other of ["files-clash", "waiting-for"] as const)
    assert.deepEqual(
      buttons("queued", null, reason("slots-full"), reason(other)),
      ["start", "hold"],
    );
  assert.deepEqual(buttons("held", "held"), ["release"]);
  assert.deepEqual(buttons("working"), ["stop"]);
  assert.deepEqual(buttons("stopped", "stopped"), ["resume"]);
  assert.deepEqual(buttons("stopped"), []);
  assert.deepEqual(buttons("done"), []);
});

test("Stop says what is kept and names the tasks waiting behind", () => {
  const waiting = { id, title: "Light", stage: "working" as const };
  const [kept, behind] = stopWords({ id }, [
    { title: "Paint", stage: "queued", waitsFor: [waiting] },
    { title: "Old", stage: "done", waitsFor: [waiting] },
  ]);
  assert.match(kept!, /branch, worktree and pull request are kept/);
  assert.equal(behind, "Waiting behind it: “Paint”.");
  assert.equal(stopWords({ id }, [])[1], "No task waits behind it.");
});

test("a task says it is stopping, or that its agent hasn't reacted", () => {
  const base = {
    stage: "stopped" as const,
    stoppingSince: null,
    startApprovedAt: null,
    wake: null,
  };
  assert.equal(controlNote(base), null);
  assert.equal(controlNote({ ...base, stoppingSince: 1 }), "Stopping…");
  assert.equal(
    controlNote({
      ...base,
      stage: "queued",
      startApprovedAt: 1,
      wake: {
        reason: "start",
        at: 1,
        status: "delivered",
        deliveredAt: 2,
        silent: true,
        links: null,
      },
    }),
    "You approved its start. The agent hasn't reacted for 10 minutes.",
  );
});

test("Start a task reads an issue number or a description", () => {
  assert.deepEqual(newTaskFrom(" #12 "), { issue: 12 });
  assert.deepEqual(newTaskFrom("12"), { issue: 12 });
  assert.deepEqual(newTaskFrom("#2147483647"), { issue: 2147483647 });
  assert.deepEqual(newTaskFrom("#2147483648"), { title: "#2147483648" });
  assert.deepEqual(newTaskFrom("Fix 12 lights"), { title: "Fix 12 lights" });
  assert.equal(newTaskFrom("  "), null);
});
