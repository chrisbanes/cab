import type { DatabaseSync } from "node:sqlite";
import {
  materialDigest,
  type PrDeliveryObservation,
  type RuntimeDeliveryCaller,
} from "../../src/core/delivery.js";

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

/**
 * Records the guarded PR binding an earlier build registered for the task's lead, unconverted, as
 * `registerPr` wrote it then. The upgrade's conversion, or history reads, take it from here.
 */
export function recordLegacyBinding(
  db: DatabaseSync,
  binding: RuntimeDeliveryCaller,
  observation: PrDeliveryObservation,
  leadAssignmentId: string,
) {
  const digest = materialDigest(observation);
  db.prepare(
    "INSERT INTO delivery_pr_bindings VALUES (?,?) ON CONFLICT(taskId) DO UPDATE SET recordJson=excluded.recordJson",
  ).run(
    binding.taskId,
    JSON.stringify({
      taskId: binding.taskId,
      projectId: binding.projectId,
      leadAssignmentId,
      registeredWorkId: binding.workId,
      revision: 1,
      mode: "reviewable-pr",
      observation,
      acceptedBaseRef: observation.baseRef,
      baseChange: null,
      observationDigest: digest,
      observedAt: Date.now(),
      readError: null,
      settlement: null,
    }),
  );
  db.prepare(
    "INSERT OR IGNORE INTO delivery_observations VALUES (?,?,?,?)",
  ).run(binding.taskId, digest, JSON.stringify(observation), Date.now());
}
