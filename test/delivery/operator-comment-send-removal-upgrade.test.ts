import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createReleaseDeliveryFixture } from "../fixtures/delivery-integration.js";

const comment = { action: "issue.comment", repositoryId: "R1", mode: "allow" };
const create = { action: "issue.create", repositoryId: "R1", mode: "approval" };

test("upgrading discards unsent issue comments with a notice on the task, and keeps sent ones as history", async () => {
  const f = await createReleaseDeliveryFixture();
  try {
    // The lead's first turn ends, so nothing holds the restart.
    await f.terminal(1);
    const unledTaskId = randomUUID();
    f.service.domain().execute({
      type: "task.create",
      actor: "operator",
      key: randomUUID(),
      projectId: f.projectId,
      taskId: unledTaskId,
      title: "No lead",
      outcome: "Deliver O",
      ready: false,
    });
    // A closed task keeps its lead but is told nothing, as delivery feedback tells it nothing.
    const closedTaskId = randomUUID();
    f.service.domain().execute({
      type: "task.create",
      actor: "operator",
      key: randomUUID(),
      projectId: f.projectId,
      taskId: closedTaskId,
      title: "Closed",
      outcome: "Deliver O",
      ready: false,
    });
    assert.ok(f.service.domain().ensureLeadAssignment(closedTaskId));
    f.seedPersistedState((db) =>
      db
        .prepare("UPDATE domain_tasks SET state='cancelled' WHERE id=?")
        .run(closedTaskId),
    );
    const caller = (taskId: string) => ({
      actor: "operator",
      principal: "installation-operator",
      projectId: f.projectId,
      taskId,
      taskVersion: 1,
      sourceId: randomUUID(),
      sourceRevision: 1,
      sourceDigest: "d".repeat(64),
      sourceNodeId: "I1",
      sourceRepositoryId: "R1",
      policyVersion: 1,
    });
    const action = {
      kind: "issue.comment",
      target: { repositoryId: "R1", number: 1, nodeId: "I1" },
      body: "From the operator",
    };
    const receipt = { nodeId: "IC_1" };
    const observations = {
      prepared: null,
      attempting: null,
      uncertain: {
        state: "uncertain",
        reason: "provider-effect-unproved",
        receipt: null,
      },
      retryable: {
        state: "confirmed-failure",
        reason: "provider-http-429",
        receipt,
        retryable: true,
        resumeAt: Date.now() + 3_600_000,
      },
      failed: {
        state: "confirmed-failure",
        reason: "provider-http-404",
        receipt: null,
      },
      sent: { state: "confirmed-success", reason: null, receipt },
    };
    const seedAction = (
      state: keyof typeof observations,
      taskId = f.taskId,
    ): string => {
      const operationId = randomUUID();
      f.seedPersistedState((db) =>
        db.prepare("INSERT INTO delivery_actions VALUES (?,?,?,?)").run(
          operationId,
          taskId,
          "0".repeat(64),
          JSON.stringify({
            operationId,
            request: { operationId, action },
            binding: caller(taskId),
            policyVersion: 1,
            state:
              state === "retryable" || state === "failed"
                ? "confirmed-failure"
                : state === "sent"
                  ? "confirmed-success"
                  : state,
            attempts: state === "prepared" ? 0 : 1,
            beforeState: null,
            observation: observations[state],
            createdAt: 1,
            updatedAt: 1,
          }),
        ),
      );
      return operationId;
    };
    const seedReview = (
      decision: "pending" | "approved" | "denied",
      operationId: string = randomUUID(),
    ): string => {
      const reviewId = randomUUID();
      f.seedPersistedState((db) =>
        db
          .prepare(
            "INSERT INTO delivery_operator_comment_reviews VALUES(?,?,?,?,?)",
          )
          .run(
            reviewId,
            reviewId,
            operationId,
            f.taskId,
            JSON.stringify({
              reviewId,
              taskId: f.taskId,
              key: reviewId,
              commandHash: "c".repeat(64),
              operationId,
              caller: caller(f.taskId),
              action,
              materialHash: "m".repeat(64),
              revision: decision === "pending" ? 1 : 2,
              decision,
              createdAt: 1,
              updatedAt: 1,
            }),
          ),
      );
      return operationId;
    };
    const prepared = seedAction("prepared"),
      attempting = seedAction("attempting"),
      uncertain = seedAction("uncertain"),
      retryable = seedAction("retryable"),
      sent = seedAction("sent"),
      failed = seedAction("failed"),
      unled = seedAction("prepared", unledTaskId),
      closed = seedAction("prepared", closedTaskId);
    const underReview = seedReview("pending"),
      confirmedUnsent = seedReview("approved"),
      denied = seedReview("denied");
    // Approved reviews whose send was recorded: one sent, one finally failed.
    seedReview("approved", sent);
    seedReview("approved", failed);
    f.seedPersistedState((db) => {
      db.prepare(
        "UPDATE delivery_policies SET version=4, policyJson=? WHERE projectId=?",
      ).run(
        JSON.stringify({ credentialRef: null, grants: [comment, create] }),
        f.projectId,
      );
      // As a database from before the upgrade: neither settlement has run.
      db.prepare(
        "DELETE FROM delivery_migrations WHERE migrationId IN ('operator-comment-sends-discarded-v1','comment-grants-removed-v1')",
      ).run();
    });
    const commentRequests = () =>
      f.scripted.state.requests.filter((r) => r.includes("/comments")).length;
    const before = commentRequests();
    await f.reopen();

    const actions = new Map(
      f.service
        .delivery()
        .actions(f.taskId)
        .map((a) => [a.operationId, a]),
    );
    for (const operationId of [prepared, attempting, uncertain, retryable]) {
      const a = actions.get(operationId);
      assert.equal(a?.state, "confirmed-failure");
      assert.equal(a?.observation?.reason, "operator-comment-send-removed");
      assert.equal(a?.observation?.retryable, undefined);
    }
    assert.deepEqual(actions.get(retryable)?.observation?.receipt, receipt);
    assert.equal(actions.get(sent)?.state, "confirmed-success");
    assert.deepEqual(actions.get(sent)?.observation, observations.sent);
    assert.deepEqual(actions.get(failed)?.observation, observations.failed);
    const unledAction = f.service
      .delivery()
      .actions(unledTaskId)
      .find((a) => a.operationId === unled);
    assert.equal(
      unledAction?.observation?.reason,
      "operator-comment-send-removed",
    );
    assert.equal(
      f.service
        .delivery()
        .actions(closedTaskId)
        .find((a) => a.operationId === closed)?.observation?.reason,
      "operator-comment-send-removed",
    );
    // Nothing discarded is sent or read back.
    assert.equal(commentRequests(), before);

    const reviewOperations = (db: DatabaseSync) =>
      (
        db
          .prepare(
            "SELECT operationId FROM delivery_operator_comment_reviews ORDER BY operationId",
          )
          .all() as { operationId: string }[]
      ).map((r) => r.operationId);
    assert.deepEqual(f.readDb(reviewOperations), [denied, sent, failed].sort());

    const notices = (db: DatabaseSync) =>
      (
        db
          .prepare(
            "SELECT taskId, payload FROM coordination_inbox_events WHERE eventType='pr-delivery' ORDER BY rowid",
          )
          .all() as { taskId: string; payload: string }[]
      ).map((e) => ({ taskId: e.taskId, ...JSON.parse(e.payload) }));
    const notPosted =
      "cab no longer posts comments to the issue, so your comment was not posted and has been discarded.";
    const unknown =
      "cab stopped posting comments to the issue before it learned whether your comment was posted. Check the issue; cab has discarded its copy.";
    const expected = [
      [prepared, notPosted],
      [attempting, unknown],
      [uncertain, unknown],
      [retryable, notPosted],
      [
        underReview,
        "cab no longer posts comments to the issue, so your comment was never posted and its review has been discarded.",
      ],
      [
        confirmedUnsent,
        "cab no longer posts comments to the issue, so your confirmed comment was never posted and has been discarded.",
      ],
    ].map(([operationId, reason]) => ({
      taskId: f.taskId,
      reason,
      identity: `operator-comment-discarded:${operationId}`,
    }));
    // One notice per discarded item, only on the open task with a lead.
    assert.deepEqual(f.readDb(notices), expected);

    // The policy drops its comment grant at its version and keeps the rest.
    assert.deepEqual(f.service.delivery().configuration(f.projectId), {
      version: 4,
      credentialRef: null,
      grants: [create],
    });

    // Once settled, a restart changes nothing.
    const settled = f.service.delivery().actions(f.taskId);
    await f.reopen();
    assert.deepEqual(f.service.delivery().actions(f.taskId), settled);
    assert.deepEqual(f.readDb(notices), expected);
    assert.deepEqual(f.readDb(reviewOperations), [denied, sent, failed].sort());
    assert.deepEqual(f.service.delivery().configuration(f.projectId), {
      version: 4,
      credentialRef: null,
      grants: [create],
    });
  } finally {
    await f.close();
  }
});
