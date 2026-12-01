import assert from "node:assert/strict";
import { test } from "node:test";
import { notStartedReasons } from "../../src/operator/attention.js";
import {
  issueEditReasonSentences,
  publicationReasonSentences,
  publicationTargetReasonSentences,
  reasonFromCode,
} from "../../src/operator/github-reasons.js";
import {
  leftoverItemText,
  leftoverRetireRefusalText,
  retireConflictText,
} from "../../src/operator/leftover-retire-copy.js";
import { policyDisclosureAgain } from "../../src/operator/policy-disclosure.js";
import { readinessTaskFixes } from "../../src/operator/runtime-restart-copy.js";
import { sayAgain, type TaskNoun } from "../../src/operator/task-noun.js";
import { holdLines, taskHoldReasons } from "../../src/operator/wait-reasons.js";
import {
  maintenanceInboxReason,
  maintenanceReasonLabels,
} from "../../src/operator/workspace-maintenance-copy.js";
import {
  claudePolicyDisclosure,
  codexPolicyDisclosure,
} from "../../src/standalone/execution-policy.js";
import { claudePolicyLimits } from "../../src/standalone/claude.js";

const task = /\btasks?\b/i;
type Table = (noun: TaskNoun) => Record<string, string>;

test("the web says item for server-written text it renders from a code", () => {
  for (const sentences of [
    issueEditReasonSentences,
    publicationReasonSentences,
    publicationTargetReasonSentences,
    maintenanceReasonLabels,
  ] as Table[])
    for (const [code, text] of Object.entries(sentences("item"))) {
      assert.doesNotMatch(text, task, code);
      // The service writes the task sentence; the web replaces it by its code.
      assert.equal(
        reasonFromCode(sentences("item"), code, sentences("task")[code]),
        text,
      );
    }
  // Without a code, or with one this version doesn't know, the service's text is kept.
  assert.equal(
    reasonFromCode(publicationReasonSentences("item"), null, "As written"),
    "As written",
  );
  assert.equal(
    maintenanceInboxReason(
      { measuredBytes: 2e9, capBytes: 1e9 },
      [{ condition: "retention", reason: "task-open" }],
      "item",
    ),
    "Item workspaces use 2.0 GB, over the 1.0 GB disk limit; a workspace past its retention was not removed.",
  );
  assert.equal(
    retireConflictText(
      `task-not-closed: ${leftoverRetireRefusalText("task")["task-not-closed"]}`,
      "item",
    ),
    "Only a done or cancelled item's leftovers can be retired.",
  );
  assert.equal(
    retireConflictText("digest-changed: the leftovers changed", "item"),
    "digest-changed: the leftovers changed",
  );
});

test("the web says cab's fixed task sentences again with item and keeps any other text", () => {
  for (const table of [
    notStartedReasons,
    taskHoldReasons,
    readinessTaskFixes,
  ] as Table[])
    for (const [key, text] of Object.entries(table("task")))
      assert.doesNotMatch(sayAgain(table, text, "item"), task, key);
  assert.equal(
    sayAgain(taskHoldReasons, "the agent's task is stuck", "item"),
    "the agent's task is stuck",
  );
  assert.equal(
    holdLines(
      { stop: false, writer: false, capacity: false, uncertainty: false },
      { reason: "Task held" },
    )[0]?.clears,
    "Item held. Recovery stays blocked while it remains.",
  );
  assert.equal(
    leftoverItemText(
      {
        kind: "hold",
        hold: "writer",
        reason: "Task held",
        workspaceEffects: false,
      } as Parameters<typeof leftoverItemText>[0],
      "item",
    ),
    "Writer hold: Item held",
  );
});

test("the web says the service's policy disclosure with item, line by line", () => {
  const workspace = "/cab-task-workspace";
  for (const written of [
    codexPolicyDisclosure(),
    claudePolicyDisclosure(
      {
        writableRoots: [workspace, "/tmp/x"],
        sharedWriteRoots: ["/tmp/y"],
        network: "denied",
        fileToolConfinement: "hook",
        limits: [...claudePolicyLimits],
      },
      workspace,
    ),
  ]) {
    assert.ok([...written.lines, ...written.limits].some((t) => task.test(t)));
    const shown = policyDisclosureAgain(written, "item");
    for (const text of [...shown.lines, ...shown.limits])
      assert.doesNotMatch(text, /\btasks?\b|\btask's\b|per-task/i, text);
    assert.equal(shown.lines.length, written.lines.length);
  }
  // A line a runtime added is kept as written.
  assert.deepEqual(
    policyDisclosureAgain(
      { lines: ["A runtime task note"], limits: [] },
      "item",
    ),
    { lines: ["A runtime task note"], limits: [] },
  );
});
