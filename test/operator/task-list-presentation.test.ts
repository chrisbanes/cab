import assert from "node:assert/strict";
import { test } from "node:test";
import { builtInProject } from "../../src/core/project-names.js";
import {
  activeFilterCount,
  defaultTaskFilters,
  sharedTaskReasons,
  sharedTaskReasonText,
  readinessHiddenCounts,
  rowProjectName,
  taskReasonItems,
  taskColumn,
  taskVisibilityText,
} from "../../web/src/tasks.js";
import { agentLabel, avatarFace } from "../../web/src/agent-identity.js";
import { summary } from "../fixtures/task-summary.js";

test("task visibility and shared readiness copy stay concise", () => {
  assert.equal(taskVisibilityText(5, 34), "5 Ready of 34 eligible items");
  assert.equal(activeFilterCount(defaultTaskFilters), 0);
  assert.equal(activeFilterCount({ ...defaultTaskFilters, ready: "no" }), 1);
  assert.equal(activeFilterCount({ ...defaultTaskFilters, ready: "any" }), 1);
  assert.deepEqual(
    readinessHiddenCounts([
      summary({ ready: false }),
      summary({ ready: false, state: "done" }),
      summary({ ready: false, state: "cancelled" }),
    ]),
    { drafts: 1, other: 2 },
  );
  const first = summary({
    ready: false,
    reasons: ["task-unready", "project-paused"],
  });
  const second = summary({ ready: false, reasons: ["task-unready"] });
  assert.deepEqual(sharedTaskReasons([first, second]), [
    ["Draft: not Ready", 2],
  ]);
  assert.equal(
    sharedTaskReasonText(2, "Draft: not Ready"),
    "2 items are not Ready.",
  );
  assert.deepEqual(
    taskReasonItems(first).map((reason) => reason.text),
    ["Draft: not Ready", "Project paused"],
  );
  const unavailable = summary({ reasons: ["imported-blockers-unknown"] });
  assert.deepEqual(
    sharedTaskReasons([
      unavailable,
      summary({ reasons: ["imported-blockers-unknown"] }),
    ]),
    [["Source dependencies unavailable", 2]],
  );
  const readinessRule = {
    kind: "rule",
    mode: "all",
    conditions: [
      { kind: "label", operator: "has", name: "ready" },
      { kind: "label", operator: "has", name: "reviewed" },
    ],
  };
  const unmet = (condition: string) =>
    summary({
      ready: false,
      reasons: ["task-unready"],
      closure: null,
      readiness: {
        rule: readinessRule,
        outcome: "unmet",
        unmet: [{ kind: "label", operator: "has", name: condition }],
      },
    });
  const mixed = [
    unmet("ready"),
    unmet("ready"),
    unmet("reviewed"),
    unmet("reviewed"),
  ];
  assert.deepEqual(sharedTaskReasons(mixed), [
    ["Readiness rule: label `ready` and label `reviewed`", 4],
  ]);
  assert.deepEqual(
    taskReasonItems(mixed[0]!).map((reason) => reason.text),
    ["Not Ready: needs label `ready`"],
  );
  assert.deepEqual(
    taskReasonItems(mixed[2]!).map((reason) => reason.text),
    ["Not Ready: needs label `reviewed`"],
  );
});

test("every item names its agent, with its avatar or the name's initial", () => {
  const profileId = "00000000-0000-4000-8000-000000000001";
  // The default agent is named too, not only one that differs from it.
  assert.equal(agentLabel(summary({ lead: "Mira" }).lead), "Mira");
  assert.equal(agentLabel(null), "No agent configured");
  assert.equal(
    agentLabel({ profileId, name: null, avatar: null }),
    "Name unavailable",
  );
  assert.deepEqual(
    avatarFace({ profileId, name: "Mira", avatar: { emoji: "🦊" } }),
    { emoji: "🦊" },
  );
  assert.deepEqual(
    avatarFace({
      profileId,
      name: "Mira",
      avatar: { initials: "MB", color: "teal" },
    }),
    { initials: "MB", color: "teal" },
  );
  assert.deepEqual(avatarFace({ profileId, name: "mira", avatar: null }), {
    initials: "M",
    color: "gray",
  });
  assert.deepEqual(avatarFace(null), { initials: "?", color: "gray" });
});

test("mixed generic dependency holds remain attributed to their Waiting rows", () => {
  const tasks = [
    summary({ reasons: ["imported-blockers-unknown"] }),
    summary({ reasons: ["imported-blockers-unknown"] }),
    summary({ reasons: ["imported-blockers-blocked"] }),
    summary({ reasons: ["imported-blockers-blocked"] }),
  ];
  assert.deepEqual(tasks.map(taskColumn), Array(4).fill("Waiting"));
  assert.deepEqual(sharedTaskReasons(tasks), []);
  assert.deepEqual(tasks.map(taskReasonItems), [
    [{ text: "Source dependencies unavailable" }],
    [{ text: "Source dependencies unavailable" }],
    [{ text: "Waiting on a source dependency" }],
    [{ text: "Waiting on a source dependency" }],
  ]);
});

test("a repeated dependency hold stays on its rows beside unrelated work", () => {
  for (const reason of ["local-dependency", "imported-blockers-unknown"]) {
    const tasks = [
      summary({ reasons: [reason] }),
      summary({ reasons: [reason] }),
    ];
    assert.deepEqual(sharedTaskReasons([...tasks, summary()]), [], reason);
    assert.equal(taskReasonItems(tasks[0]!).length, 1, reason);
  }
});

test("whole-result dependency holds and identical drafts still reduce 29 repeated reasons", () => {
  for (const reason of [
    "local-dependency",
    "imported-blockers-unknown",
    "task-unready",
  ]) {
    const tasks = Array.from({ length: 29 }, () =>
      summary({ ready: reason !== "task-unready", reasons: [reason] }),
    );
    assert.deepEqual(sharedTaskReasons(tasks), [
      [taskReasonItems(tasks[0]!)[0]!.text, 29],
    ]);
  }
});

test("a row names its project, except the built-in project, which reads as no project", () => {
  assert.equal(rowProjectName(summary({ projectName: "Docs" })), "Docs");
  assert.equal(
    rowProjectName(summary({ projectName: null })),
    "Project name unavailable",
  );
  assert.equal(
    rowProjectName(
      summary({ projectId: builtInProject.id, projectName: "Personal" }),
    ),
    null,
  );
});

test("a closed task's leftover holds give no uncertain-ownership reason", () => {
  for (const state of ["done", "cancelled"] as const) {
    const task = summary({ state, ready: false });
    task.execution = {
      state: state === "done" ? "completed" : "cancelled",
      reasonCodes: ["execution-not-settled"],
      holds: {
        stop: false,
        writer: true,
        capacity: true,
        uncertainty: true,
        task: true,
      },
    };
    assert.ok(
      !taskReasonItems(task).some(
        (reason) => reason.text === "Execution ownership is uncertain",
      ),
      state,
    );
  }
});

test("ownership uncertainty leads only for a closed task with live work, never for an open task's held state", () => {
  const task = summary({ codes: ["approval", "execution-uncertain"] });
  task.execution = {
    state: "uncertain",
    reasonCodes: ["task-held"],
    holds: { ...task.execution.holds, task: true },
  };
  assert.deepEqual(
    taskReasonItems(task).map((reason) => reason.text),
    ["Approval needs a decision", "Execution ownership is uncertain"],
  );
  const live = summary({ state: "done", ready: false });
  live.execution = { ...task.execution, reasonCodes: ["recovery-held"] };
  assert.equal(
    taskReasonItems(live)[0]?.text,
    "Execution ownership is uncertain",
  );
});
