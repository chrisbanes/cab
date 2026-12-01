import assert from "node:assert/strict";
import { test } from "node:test";
import type { PrDeliveryObservation } from "../../src/core/delivery.js";
import { unresolvedThreadSummary } from "../../src/standalone/delivery.js";

test("the lead sees unresolved review threads with their latest comment, capped at twenty", () => {
  const thread = (i: number, isResolved = false) => ({
    nodeId: `T${i}`,
    isResolved,
    firstCommentNodeId: `F${i}`,
    latestCommentNodeId: i === 0 ? null : `L${i}`,
  });
  const summary = (reviewThreads?: ReturnType<typeof thread>[]) =>
    unresolvedThreadSummary({ reviewThreads } as PrDeliveryObservation);
  assert.equal(summary(), "");
  assert.equal(summary([thread(1, true)]), "");
  assert.equal(
    summary([thread(0), thread(1), thread(2, true)]),
    "review-thread T0 latest none\nreview-thread T1 latest L1",
  );
  const lines = summary(
    Array.from({ length: 23 }, (_, i) => thread(i + 1)),
  ).split("\n");
  assert.equal(lines.length, 21);
  assert.equal(lines[20], "3 more unresolved review threads omitted");
});
