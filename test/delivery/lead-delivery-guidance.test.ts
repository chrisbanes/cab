import assert from "node:assert/strict";
import { test } from "node:test";
import { leadDeliveryGuidance } from "../../src/core/delivery-guidance.js";

test("lead guidance tells the agent to push, open and register its own change requests", () => {
  const text = leadDeliveryGuidance(["R1", "R2"]);
  assert.match(text, /Linked repositories: R1, R2\./);
  assert.match(text, /git push origin/);
  assert.match(text, /cab_register_pr/);
  assert.doesNotMatch(text, /cab_external_action|pr\.merge|branch\.push/);
  assert.match(leadDeliveryGuidance([]), /^No linked repositories\./);
});
