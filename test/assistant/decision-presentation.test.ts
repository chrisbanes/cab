import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantDecision } from "../../src/operator/assistant-contracts.js";
import {
  settledAnnouncement,
  settledElsewhereNote,
} from "../../web/src/decision-presentation.js";
import { choiceForm } from "../fixtures/question-data.js";

const decision = (
  overrides: Partial<AssistantDecision>,
): AssistantDecision => ({
  id: "00000000-0000-4000-8000-000000000001",
  threadId: "00000000-0000-4000-8000-000000000002",
  taskId: "00000000-0000-4000-8000-000000000003",
  revision: 4,
  status: "answered",
  kind: "form",
  question: "Choose the guide's audience",
  form: choiceForm,
  answers: null,
  createdAt: 1_000,
  disposedAt: 2_000,
  ...overrides,
});

test("a decision settled elsewhere names what happened and the answer recorded", () => {
  assert.equal(
    settledElsewhereNote(
      decision({ answers: { choice: { optionIds: ["owners"], text: "" } } }),
    ),
    "Already answered elsewhere: Q1 · Team owners.",
  );
  assert.equal(
    settledElsewhereNote(decision({ answers: null })),
    "Already answered elsewhere.",
  );
  assert.equal(
    settledElsewhereNote(decision({ status: "dismissed" })),
    "Already dismissed elsewhere.",
  );
  // A redacted decision has no form, so nothing it recorded is shown.
  assert.equal(
    settledElsewhereNote(
      decision({
        form: null,
        answers: { choice: { optionIds: ["owners"], text: "" } },
      }),
    ),
    "Already answered elsewhere.",
  );
});

test("Today announces the status the service returned, not the action sent", () => {
  assert.equal(settledAnnouncement("answered"), "Answer recorded.");
  assert.equal(settledAnnouncement("dismissed"), "Decision dismissed.");
  // A replayed dismissal whose item was restored comes back open: no settled wording.
  assert.equal(settledAnnouncement("open"), null);
  assert.equal(settledAnnouncement("withdrawn"), null);
});
