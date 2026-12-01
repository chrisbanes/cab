import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createReleaseDeliveryFixture } from "../fixtures/delivery-integration.js";

test("upgrading settles a push an earlier build's workspace removal never finished, and keeps finished ones as history", async () => {
  const f = await createReleaseDeliveryFixture();
  try {
    // The lead's first turn ends, so nothing holds the restart.
    await f.terminal(1);
    const policyVersion = 1;
    const seed = (
      state:
        | "prepared"
        | "attempting"
        | "uncertain"
        | "retryable"
        | "confirmed-success",
    ): string => {
      const operationId = randomUUID();
      const receipt =
        state === "confirmed-success"
          ? { nodeId: "R1", ref: "cab/task", headSha: "c".repeat(40) }
          : null;
      const observation =
        state === "confirmed-success"
          ? { state: "confirmed-success", reason: null, receipt }
          : state === "retryable"
            ? {
                state: "confirmed-failure",
                reason: "provider-http-429",
                receipt: null,
                retryable: true,
                resumeAt: Date.now() + 3_600_000,
              }
            : state === "uncertain"
              ? {
                  state: "uncertain",
                  reason: "provider-effect-unproved",
                  receipt: null,
                }
              : null;
      f.seedPersistedState((db) =>
        db.prepare("INSERT INTO delivery_actions VALUES (?,?,?,?)").run(
          operationId,
          f.taskId,
          "0".repeat(64),
          JSON.stringify({
            operationId,
            request: {
              operationId,
              action: {
                kind: "branch.push",
                target: { repositoryId: "R1" },
                commitSha: "c".repeat(40),
              },
            },
            // As an earlier build's removal bound it: one generation, one removal operation.
            binding: {
              actor: "service",
              purpose: "workspace-removal",
              projectId: f.projectId,
              taskId: f.taskId,
              taskVersion: 1,
              workspaceId: randomUUID(),
              removalOperationId: randomUUID(),
              policyVersion,
            },
            policyVersion,
            state: state === "retryable" ? "confirmed-failure" : state,
            attempts: state === "prepared" ? 0 : 1,
            beforeState: null,
            observation,
            createdAt: 1,
            updatedAt: 1,
          }),
        ),
      );
      return operationId;
    };
    const unfinished = (
      ["prepared", "attempting", "uncertain", "retryable"] as const
    ).map(seed);
    const pushed = seed("confirmed-success");
    f.seedPersistedState((db) =>
      db
        .prepare(
          "DELETE FROM delivery_migrations WHERE migrationId='workspace-removal-pushes-settled-v1'",
        )
        .run(),
    );
    // Before the upgrade, the unfinished pushes hold the task's workspace removal.
    assert.notDeepEqual(f.service.delivery().actionBlockers(f.taskId), []);
    await f.reopen();

    const actions = new Map(
      f.service
        .delivery()
        .actions(f.taskId)
        .map((a) => [a.operationId, a]),
    );
    for (const operationId of unfinished) {
      assert.equal(actions.get(operationId)?.state, "confirmed-failure");
      assert.equal(
        actions.get(operationId)?.observation?.reason,
        "push-transport-removed",
      );
    }
    assert.equal(actions.get(pushed)?.state, "confirmed-success");
    // Nothing unsettled is left to hold the task's workspace removal.
    assert.deepEqual(f.service.delivery().actionBlockers(f.taskId), []);
  } finally {
    await f.close();
  }
});
