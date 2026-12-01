import type { DatabaseSync } from "node:sqlite";
import type { RuntimeDeliveryCaller } from "../../src/core/delivery.js";

/**
 * Records an agent action confirmed by a build from before agents delivered themselves, such as
 * cab's own `issue.close`. No grant can authorize it now, so it is written as the history it is.
 */
export function recordLegacyAction(
  db: DatabaseSync,
  operationId: string,
  binding: RuntimeDeliveryCaller,
  action: Record<string, unknown>,
  beforeState: unknown,
  receipt: Record<string, unknown>,
) {
  db.prepare("INSERT INTO delivery_actions VALUES (?,?,?,?)").run(
    operationId,
    binding.taskId,
    "0".repeat(64),
    JSON.stringify({
      operationId,
      request: { operationId, action },
      binding,
      policyVersion: 1,
      state: "confirmed-success",
      attempts: 1,
      beforeState,
      observation: { state: "confirmed-success", reason: null, receipt },
      createdAt: 1,
      updatedAt: 1,
    }),
  );
}
