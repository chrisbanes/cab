import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type DraftTurnFacts,
  draftTurnAvailability,
  draftTurnInstruction,
  draftTurnToolDecision,
} from "../../src/standalone/draft-turn.js";
import { draftTurnUnavailableText } from "../../src/operator/draft-turn-copy.js";

const open: DraftTurnFacts = {
  taskState: "open",
  ready: false,
  lead: { state: "pending", revoked: false, ordinaryWork: false },
  draftTurnActive: false,
};

test("a draft turn is available only on an open, unready task with a waiting lead", () => {
  assert.deepEqual(draftTurnAvailability(open), { available: true });
  const refused: Array<[Partial<DraftTurnFacts>, string]> = [
    [{ taskState: "done" }, "task-not-open"],
    [{ taskState: "cancelled", ready: true }, "task-not-open"],
    [{ ready: true }, "task-ready"],
    [{ lead: null }, "lead-unconfigured"],
    [
      { lead: { state: "pending", revoked: true, ordinaryWork: false } },
      "lead-revoked",
    ],
    [
      { lead: { state: "held", revoked: false, ordinaryWork: false } },
      "lead-unavailable",
    ],
    [
      { lead: { state: "completed", revoked: false, ordinaryWork: false } },
      "lead-unavailable",
    ],
    [
      { lead: { state: "running", revoked: false, ordinaryWork: false } },
      "lead-unavailable",
    ],
    // Queued, held or refused ordinary work means the lead has started.
    [
      { lead: { state: "pending", revoked: false, ordinaryWork: true } },
      "lead-unavailable",
    ],
    [{ draftTurnActive: true }, "draft-turn-active"],
  ];
  for (const [change, reason] of refused)
    assert.deepEqual(draftTurnAvailability({ ...open, ...change }), {
      available: false,
      reason,
    });
  assert.match(
    draftTurnUnavailableText("task-ready"),
    /^Draft turn unavailable: task is Ready$/,
  );
});

test("a draft turn allows only questions and approvals", () => {
  for (const tool of ["cab_ask_question", "cab_request_approval"])
    assert.deepEqual(draftTurnToolDecision(tool), { allowed: true });
  for (const tool of [
    "cab_register_pr",
    "cab_report_result",
    "cab_request_follow_up",
    "cab_request_completion",
    "unknown_tool",
  ]) {
    const decision = draftTurnToolDecision(tool);
    assert.equal(decision.allowed, false, tool);
    if (!decision.allowed) assert.match(decision.text, /^Draft turn: /);
  }
});

test("the draft turn instruction states limits and no triage meaning", () => {
  assert.match(draftTurnInstruction, /not Ready/);
  assert.doesNotMatch(
    draftTurnInstruction,
    /triage|label meaning|readiness proposal/i,
  );
});
