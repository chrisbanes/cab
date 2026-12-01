import assert from "node:assert/strict";
import { test } from "node:test";
import { attentionNext } from "../../src/operator/attention.js";
import { closureCompletionNote } from "../../src/operator/closed-issue-copy.js";
import {
  allowanceExcludedText,
  allowanceSummary,
} from "../../src/operator/execution-allowance-copy.js";
import { commentAvailability } from "../../src/operator/github-reasons.js";
import { leftoverRetireRefusalText } from "../../src/operator/leftover-retire-copy.js";
import {
  localListeningAppliesNote,
  projectLocalListeningLine,
} from "../../src/operator/local-listening-copy.js";
import {
  archivedProjectNotice,
  projectDeletionWarning,
} from "../../src/operator/project-lifecycle-copy.js";
import { zeroMatchWarning } from "../../src/operator/readiness-text.js";
import {
  escalateApprovalLines,
  escalateAutoReviewLines,
  projectSandboxLevelLine,
  sandboxLevelAppliesNote,
  unsandboxedGrantLines,
  unsandboxedRisk,
} from "../../src/operator/sandbox-level-copy.js";
import { sourceCredentialExplanation } from "../../src/operator/source-credential.js";
import {
  jiraStatusMappingBoundary,
  jiraStatusMappingCaveat,
  statusEventHints,
  statusMappingBoundary,
  statusMappingCaveat,
} from "../../src/operator/status-mapping-copy.js";
import { nextActor } from "../../src/operator/task-presentation.js";
import type { TaskNoun } from "../../src/operator/task-noun.js";
import {
  requestRefusalText,
  resetUnavailable,
  startAgainUnavailable,
  unsavedTurnHoldText,
} from "../../src/operator/task-restart-copy.js";
import { waitLabels } from "../../src/operator/wait-reasons.js";
import { removalEvidenceText } from "../../src/operator/workspace-maintenance-copy.js";

/** Every shared copy that names a task, as the web (item) or the CLI (task) asks for it. */
const sharedCopy = (noun: TaskNoun): string[] => [
  ...Object.values(attentionNext(noun)).flatMap((n) => [
    n.action,
    n.reason,
    n.inboxAction,
  ]),
  nextActor(["creation-cap-reached"], "Ready", noun).text,
  closureCompletionNote(noun),
  allowanceExcludedText(noun),
  allowanceSummary(
    {
      state: "history-unavailable",
    } as Parameters<typeof allowanceSummary>[0],
    noun,
  ),
  ...Object.values(leftoverRetireRefusalText(noun)),
  localListeningAppliesNote(noun),
  archivedProjectNotice(noun),
  projectDeletionWarning(noun),
  zeroMatchWarning(
    noun,
    { observed: 1, open: 1, closedSkipped: 0, matching: 0, complete: true },
    {
      kind: "rule",
      mode: "all",
      conditions: [{ kind: "label", operator: "has", name: "x" }],
    },
  ) ?? "",
  ...escalateApprovalLines(noun),
  ...escalateAutoReviewLines(noun),
  ...unsandboxedGrantLines(noun),
  unsandboxedRisk(noun),
  sandboxLevelAppliesNote(noun),
  sourceCredentialExplanation("missing-credential", noun),
  ...Object.values(startAgainUnavailable(noun)).map((r) => r.text),
  ...Object.values(resetUnavailable(noun)).map((r) => r.text),
  requestRefusalText(
    { reason: null, startAgain: { available: true } } as Parameters<
      typeof requestRefusalText
    >[0],
    noun,
  ),
  unsavedTurnHoldText(
    [{ intentState: "held", threadId: "t", turnId: null }],
    noun,
  ) ?? "",
  ...Object.values(waitLabels(noun)),
  removalEvidenceText(
    { kind: "base", commit: "abc", branch: "main" } as Parameters<
      typeof removalEvidenceText
    >[0],
    "repo",
    noun,
  ),
];

/** Copy only the web shows. */
const webOnlyCopy = [
  projectLocalListeningLine(true),
  projectSandboxLevelLine("unsandboxed"),
  ...Object.values(statusEventHints),
  ...statusMappingBoundary,
  ...jiraStatusMappingBoundary,
  statusMappingCaveat,
  jiraStatusMappingCaveat,
  commentAvailability({
    available: false,
    reason: null,
    reasonCode: "no-source-issue",
  }).sentence ?? "",
  commentAvailability(undefined).sentence ?? "",
];

test("operator copy the web shows says item, never task (ADR-1039)", () => {
  for (const text of [...sharedCopy("item"), ...webOnlyCopy])
    assert.doesNotMatch(text, /\btasks?\b/i, text);
  assert.ok(
    sharedCopy("item").some((t) => /\bitems?\b/.test(t)) &&
      webOnlyCopy.every((t) => t === "" || !/\ba item\b/i.test(t)),
  );
  assert.equal(
    waitLabels("item")["local-dependency"],
    "Blocked by an item dependency",
  );
  assert.equal(
    attentionNext("item")["blocker-cancelled"].reason,
    "An item this item waits on was cancelled, so it would wait for ever",
  );
});

test("the same copy keeps task for the CLI and the API", () => {
  const item = sharedCopy("item");
  const task = sharedCopy("task");
  for (const [i, text] of task.entries()) {
    // Only the noun differs between the two audiences (a source's open item stays an item).
    assert.equal(
      text
        .replace(/\ba task\b/g, "an item")
        .replace(/\bA task\b/g, "An item")
        .replace(/\btasks\b/g, "items")
        .replace(/\bTasks\b/g, "Items")
        .replace(/\btask\b/g, "item")
        .replace(/\bTask\b/g, "Item"),
      item[i],
    );
  }
  assert.equal(
    waitLabels("task")["local-dependency"],
    "Blocked by a task dependency",
  );
});
