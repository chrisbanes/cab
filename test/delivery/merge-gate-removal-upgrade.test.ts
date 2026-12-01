import assert from "node:assert/strict";
import { test } from "node:test";
import { materialDigest } from "../../src/core/delivery.js";
import { createReleaseDeliveryFixture } from "../fixtures/delivery-integration.js";

test("upgrading drops the merge gate's fields from a change request's observation, and the next read is not a new fact", async () => {
  const f = await createReleaseDeliveryFixture();
  try {
    f.linkRepository();
    await f.register();
    const [registered] = f.service.delivery().changeRequests(f.taskId);
    assert.ok(registered);
    // As an earlier build recorded it: the merge gate's fields, and the digest taken over them.
    const legacy = {
      ...registered.observation,
      mergeBlockers: ["no-required-checks"],
      requiredChecks: [],
      closedIssueNodeIds: [],
      allowedMethods: ["merge", "squash"],
    };
    f.seedPersistedState((db) => {
      db.prepare(
        "UPDATE delivery_change_requests SET recordJson=json_set(recordJson,'$.observation',json(?),'$.observationDigest',?) WHERE taskId=?",
      ).run(JSON.stringify(legacy), materialDigest(legacy), f.taskId);
      db.prepare(
        "DELETE FROM delivery_migrations WHERE migrationId='merge-gate-fields-removed-v1'",
      ).run();
    });
    await f.terminal(1);
    await f.reopen();

    const [settled] = f.service.delivery().changeRequests(f.taskId);
    assert.ok(settled);
    for (const field of [
      "mergeBlockers",
      "requiredChecks",
      "closedIssueNodeIds",
      "allowedMethods",
    ])
      assert.equal(Object.hasOwn(settled.observation, field), false, field);
    assert.equal(settled.revision, registered.revision);
    assert.equal(
      settled.observationDigest,
      materialDigest(settled.observation),
    );
    // The first read after the upgrade sees the same facts: no new revision, so no wake.
    await f.service.refreshGitHub();
    const [read] = f.service.delivery().changeRequests(f.taskId);
    assert.equal(read?.revision, registered.revision);
    assert.equal(read?.observationDigest, settled.observationDigest);
  } finally {
    await f.close();
  }
});
