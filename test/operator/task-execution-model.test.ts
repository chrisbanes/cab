import assert from "node:assert/strict";
import { test } from "node:test";
import type { Execution, TaskRead } from "../../src/operator/contracts.js";
import {
  admissionLine,
  allowanceSection,
  evidenceNotice,
  evidenceWarning,
  executionHoldLines,
  executionStatus,
  holdsUnreadable,
  partitionRecoveryRecords,
  recoveryAssignmentFacts,
  recoveryTaskFacts,
  recordLine,
  staleRevisions,
} from "../../web/src/task-execution-model.js";

type Recovery = NonNullable<TaskRead["data"]["executionRecovery"]>;
const none = {
  stop: false,
  writer: false,
  capacity: false,
  uncertainty: false,
  task: false,
};
const execution = (
  state: Execution["state"],
  holds: Partial<Execution["holds"]> = {},
  reasonCodes: Execution["reasonCodes"] = [],
): Execution => ({ state, reasonCodes, holds: { ...none, ...holds } });
const recovery = (
  holds: Partial<Recovery["holds"]> = {},
  records: Recovery["records"] = [],
  omittedCount = 0,
): Recovery => ({
  holds: { ...none, ...holds },
  evidenceAvailable: records.length + omittedCount > 0,
  omittedCount,
  records,
});
const record: Recovery["records"][number] = {
  workId: "work-1",
  generation: { workRevision: 1, requestSequence: 1 },
  binding: null,
  intentState: "held",
  requestState: null,
  holds: { ...none, writer: true },
  observations: [],
  pendingEffectCount: 1,
  receiptRecorded: false,
  workspace: "unknown",
};

test("every execution state has a status, and stopping and uncertain always need recovery", () => {
  const states: Execution["state"][] = [
    "idle",
    "selected",
    "queued",
    "starting",
    "running",
    "waiting",
    "paused",
    "stopping",
    "uncertain",
    "not-started",
    "completed",
    "cancelled",
  ];
  for (const state of states) {
    const status = executionStatus(execution(state), recovery());
    assert.ok(status.label, state);
    assert.equal(
      status.held,
      state === "stopping" || state === "uncertain",
      state,
    );
  }
  assert.equal(
    executionStatus(execution("stopping", { stop: true })).label,
    "Stopping; effects may continue",
  );
  assert.equal(
    executionStatus(execution("uncertain", {}, ["runtime-unconfirmed"])).label,
    "Admitted; runtime state is not confirmed",
  );
  assert.equal(
    executionStatus(execution("waiting", {}, ["admission-blocked"])).label,
    "Waiting; blocked from admission",
  );
  assert.equal(
    executionStatus(execution("waiting", {}, ["allowance-held"])).label,
    "Waiting; held by the execution allowance",
  );
  assert.equal(
    executionStatus(
      execution("uncertain", {}, ["recovery-held", "turn-release-pending"]),
    ).label,
    "Held; cab interrupted the turn and releases it when it ends",
  );
  assert.equal(
    executionStatus(execution("not-started", {}, ["held-turn-released"])).label,
    "Released; the held turn was interrupted",
  );
});

test("a hold only a record keeps marks an idle or paused status as held", () => {
  for (const state of ["idle", "queued", "paused", "not-started"] as const) {
    const status = executionStatus(
      execution(state),
      recovery({ writer: true }),
    );
    assert.equal(status.held, true);
    assert.match(status.note ?? "", /holds are still recorded/);
  }
  // A running execution's own writer and capacity are not leftovers.
  assert.deepEqual(
    executionStatus(
      execution("running", { writer: true, capacity: true }),
      recovery(),
    ),
    { label: "Running", held: false, note: null },
  );
  assert.equal(
    executionStatus(execution("running", { uncertainty: true }), recovery())
      .held,
    true,
  );
  assert.equal(executionStatus(execution("idle"), recovery()).held, false);
});

test("hold lines combine the task read's holds with the records', Stop first", () => {
  assert.deepEqual(
    executionHoldLines(
      execution("stopping", { stop: true }),
      null,
      recovery({ writer: true, capacity: true }),
    ).map((l) => l.kind),
    ["stop", "writer", "capacity"],
  );
  assert.deepEqual(
    executionHoldLines(execution("uncertain", { task: true }), {
      reason: "Held for review",
    }).map((l) => [l.kind, l.clears]),
    [["task", "Held for review. Recovery stays blocked while it remains."]],
  );
  assert.deepEqual(executionHoldLines(execution("idle"), null), []);
});

test("evidence notices distinguish unavailable, none and omitted records", () => {
  assert.match(evidenceNotice(undefined) ?? "", /withheld/);
  assert.match(evidenceNotice(recovery()) ?? "", /not evidence of release/);
  assert.equal(evidenceNotice(recovery({}, [record])), null);
  assert.equal(
    evidenceNotice(recovery({}, Array(20).fill(record), 4)),
    "Showing the newest 20 of 24 recorded recovery records; 4 older records are omitted.",
  );
  assert.match(
    evidenceNotice(recovery({}, Array(20).fill(record), 1)) ?? "",
    /1 older record is omitted/,
  );
  assert.equal(
    recordLine(record),
    "Intent held · request not recorded · holds: writer · no receipt · 1 pending effect",
  );
});

test("only terminal, effect-free, unheld recovery records collapse as settled", () => {
  const done = {
    ...record,
    intentState: "completed" as const,
    requestState: "completed" as const,
    holds: { ...none },
    pendingEffectCount: 0,
  };
  const reconciled = { ...done, intentState: "reconciled" as const };
  const held = { ...done, holds: { ...none, writer: true } };
  const pending = { ...done, pendingEffectCount: 1 };
  const unknown = { ...done, intentState: "unknown" as const };
  const unfinished = { ...done, requestState: "active" as const };
  const records = [held, done, pending, unknown, reconciled, unfinished];
  assert.deepEqual(partitionRecoveryRecords(records), {
    active: [held, pending, unknown, unfinished],
    settled: [done, reconciled],
  });
});

test("admission and revision staleness wording", () => {
  assert.equal(
    admissionLine({ eligible: true, reasons: [] }),
    "Item admission gates are clear",
  );
  assert.equal(
    admissionLine({
      eligible: false,
      reasons: ["project-paused", "local-dependency"],
    }),
    "Item admission blocked: Project paused, Waiting on an item dependency",
  );
  const row = {
    instructionsRevision: 1,
    currentInstructionsRevision: 1,
    profileRevision: 2,
    currentProfileRevision: 2,
  } as TaskRead["data"]["assignments"][number];
  assert.deepEqual(staleRevisions(row), []);
  assert.deepEqual(staleRevisions({ ...row, currentProfileRevision: 3 }), [
    "agent 2 → 3",
  ]);
  assert.deepEqual(staleRevisions({ ...row, currentInstructionsRevision: 2 }), [
    "instructions 1 → 2",
  ]);
  assert.equal(
    staleRevisions({
      ...row,
      currentInstructionsRevision: 2,
      currentProfileRevision: 3,
    }).length,
    2,
  );
});

test("without the task-wide recovery read a quiet status still says older holds are unknown", () => {
  const status = executionStatus(execution("paused", {}, ["project-paused"]));
  assert.equal(status.label, "Paused; no new admission");
  assert.equal(status.held, true);
  assert.equal(
    status.note,
    "Holds from older records can't be read here; open each assignment's recovery.",
  );
  assert.match(evidenceNotice(undefined) ?? "", /withheld for this item/);
  // A leftover hold the task read itself reports keeps both sentences.
  assert.match(
    executionStatus(execution("idle", { writer: true })).note ?? "",
    /still recorded.*can't be read here/,
  );
});

test("a never-started assignment has nothing to apply: its first turn takes the current revisions", () => {
  const row = {
    instructionsRevision: 1,
    currentInstructionsRevision: 2,
    profileRevision: 1,
    currentProfileRevision: 2,
  } as TaskRead["data"]["assignments"][number];
  assert.deepEqual(staleRevisions({ ...row, started: false }), []);
  assert.equal(staleRevisions({ ...row, started: true }).length, 2);
  assert.equal(staleRevisions(row).length, 2);
});

test("recovery presents lifecycle, destination and revisions without implying admission", () => {
  const row = {
    state: "pending",
    resultDestination: null,
    instructionsRevision: 1,
    currentInstructionsRevision: 2,
    profileRevision: 1,
    currentProfileRevision: 2,
    started: true,
  } as TaskRead["data"]["assignments"][number];
  const stale = recoveryAssignmentFacts(row);
  assert.match(stale.lifecycle, /pending.*does not confirm admission/);
  assert.equal(stale.destination, "Unavailable");
  assert.match(stale.revisions, /instructions 1 → 2.*agent 1 → 2.*next turn/);
  assert.equal(stale.canInspectApply, true);
  const current = recoveryAssignmentFacts({
    ...row,
    resultDestination: "Lead",
    currentInstructionsRevision: 1,
    currentProfileRevision: 1,
  });
  assert.equal(current.destination, "Lead");
  assert.equal(current.revisions, "Captured revisions are current.");
  assert.equal(current.canInspectApply, false);
  const first = recoveryAssignmentFacts({ ...row, started: false });
  assert.match(first.revisions, /first turn takes current revisions/);
  assert.equal(first.canInspectApply, false);
  const unknown = recoveryAssignmentFacts({ ...row, started: undefined });
  assert.match(unknown.revisions, /started is unavailable/);
  assert.equal(unknown.canInspectApply, false);
});

test("recovery distinguishes absent and withheld lead and task hold facts", () => {
  assert.deepEqual(recoveryTaskFacts(null, null), {
    lead: "No project lead is configured",
    taskHold: null,
  });
  assert.deepEqual(
    recoveryTaskFacts(
      { profileId: "lead", name: null, avatar: null },
      { reason: null },
    ),
    { lead: "Name unavailable", taskHold: "Reason unavailable" },
  );
  assert.deepEqual(
    recoveryTaskFacts(
      { profileId: "lead", name: "Lead", avatar: null },
      { reason: "Review" },
    ),
    { lead: "Lead", taskHold: "Review" },
  );
});

test("recovery warning preserves the termination and holds limit", () => {
  assert.equal(
    evidenceWarning,
    "Recovery records do not confirm that execution has ended or released its holds.",
  );
});

type Allowance = NonNullable<TaskRead["data"]["executionAllowance"]>;
const allowance = (a: Partial<Allowance>): Allowance => ({
  state: "on",
  total: 3,
  version: 1,
  charged: 1,
  corrected: 0,
  remaining: 2,
  provisional: 0,
  heldWorkIds: [],
  overBy: null,
  ...a,
});

test("the allowance section says its state, held work and exclusions without budget wording", () => {
  const cases: Array<[Partial<Allowance>, string, boolean, boolean]> = [
    [
      { state: "off", total: null, remaining: null, charged: 2 },
      "Off; 2 charged",
      true,
      false,
    ],
    [
      { provisional: 1 },
      "1 of 3 charged, 2 remaining, 1 provisional",
      true,
      true,
    ],
    [
      { charged: 3, remaining: 0, heldWorkIds: ["w"] },
      "3 of 3 charged, 0 remaining; new turns are held, admitted work may continue",
      true,
      true,
    ],
    [
      { total: 1, charged: 3, remaining: 0, overBy: 2 },
      "3 of 1 charged, 0 remaining; 2 over the total",
      true,
      true,
    ],
    [
      { state: "history-unavailable", total: null, remaining: null },
      "Off; it cannot be turned on because this item has admissions from before cab recorded charges",
      false,
      false,
    ],
    [
      { state: "inconsistent", heldWorkIds: ["w"] },
      "On, total 3; accounting unavailable; new turns are held, admitted work may continue",
      true,
      true,
    ],
  ];
  for (const [input, summary, canSet, canRemove] of cases) {
    const section = allowanceSection(allowance(input));
    assert.deepEqual(section, {
      summary,
      excluded:
        "Direct work and project drafting runs are not charged to an item.",
      canSet,
      canRemove,
    });
    for (const line of [section.summary, section.excluded])
      assert.doesNotMatch(line, /\b(budget|spend|token|deadline|cap)\b/i);
  }
});

test("a closed execution with leftovers reads as not settled, never held", () => {
  const leftovers = execution(
    "completed",
    { uncertainty: true, writer: true, task: true },
    ["execution-not-settled"],
  );
  const recorded = recovery({ uncertainty: true, task: true });
  assert.deepEqual(executionStatus(leftovers, recorded), {
    label: "Completed · execution not settled",
    held: false,
    note: null,
  });
  assert.deepEqual(
    executionStatus(
      execution("cancelled", { uncertainty: true }, ["execution-not-settled"]),
      recorded,
    ),
    { label: "Cancelled · execution not settled", held: false, note: null },
  );
  assert.deepEqual(executionStatus(execution("completed"), recorded), {
    label: "Completed",
    held: false,
    note: null,
  });
  const unread = executionStatus(leftovers);
  assert.equal(unread.held, true);
  assert.equal(unread.note, holdsUnreadable);
  const kinds = executionHoldLines(leftovers, null, recorded).map(
    (line) => line.kind,
  );
  for (const kind of ["uncertainty", "writer", "task"])
    assert.ok(kinds.includes(kind as never), kind);
});
