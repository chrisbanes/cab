import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { OperatorApi } from "../../src/standalone/operator-api.js";
import { createReleaseDeliveryFixture } from "../fixtures/delivery-integration.js";

const comment = { action: "issue.comment", repositoryId: "R1", mode: "allow" };
const push = { action: "branch.push", repositoryId: "R1", mode: "allow" };

/** A policy saved by the build before agents delivered themselves, with everything it could hold. */
const legacyPolicy = {
  mode: "through-merge",
  credentialRef: "env:LEGACY_DELIVERY",
  branchPrefix: "cab/",
  grants: [
    { action: "pr.create", repositoryId: "R1", mode: "allow" },
    comment,
    { action: "pr.merge", repositoryId: "R1", mode: "approval" },
    { action: "issue.labels", repositoryId: "R1", mode: "allow" },
    push,
    { action: "issue.close", repositoryId: "R1", mode: "allow" },
    { action: "pr.thread.reply", repositoryId: "R1", mode: "allow" },
  ],
  requiredChecks: [{ name: "build", appId: 17 }],
  repositories: [
    {
      repositoryId: "R1",
      mergeMethod: "squash",
      requiredChecks: [{ name: "ci" }],
    },
  ],
};

test("upgrading keeps a policy's credential, branch prefix and the grants a project still configures, at its version", async () => {
  const f = await createReleaseDeliveryFixture();
  try {
    const receiptKey = randomUUID();
    f.seedPersistedState((db) => {
      db.prepare(
        "UPDATE delivery_policies SET version=7, policyJson=? WHERE projectId=?",
      ).run(JSON.stringify(legacyPolicy), f.projectId);
      // A receipt the old build recorded for a save, with the fields it returned then.
      db.prepare("INSERT INTO command_receipts VALUES (?, ?, ?, ?)").run(
        f.projectId,
        receiptKey,
        "0".repeat(64),
        JSON.stringify({
          mode: "through-merge",
          grants: legacyPolicy.grants,
          requiredChecks: legacyPolicy.requiredChecks,
          repositories: legacyPolicy.repositories,
          version: 7,
          credentialConfigured: true,
        }),
      );
      // As a database from before the upgrade: the settlement has not run.
      db.prepare(
        "DELETE FROM delivery_migrations WHERE migrationId='agent-policy-removed-v1'",
      ).run();
    });
    // The lead's first turn ends, so nothing holds the restart.
    await f.terminal(1);
    await f.reopen();

    // Only what a project still configures is kept, and the version does not move.
    assert.deepEqual(f.service.delivery().configuration(f.projectId), {
      version: 7,
      credentialRef: "env:LEGACY_DELIVERY",
      branchPrefix: "cab/",
      grants: [comment, push],
    });
    const api = new OperatorApi(f.service);
    const read = (await api.readProjectConfiguration(f.projectId)).data
      .delivery!;
    for (const removed of ["mode", "requiredChecks", "repositories"])
      assert.equal(Object.hasOwn(read, removed), false, removed);
    // History stays readable: the old receipt still answers its operation lookup.
    const lookup = await api.readOperation(
      new URLSearchParams({
        scope: `project:${f.projectId}`,
        type: "delivery.configure",
        key: receiptKey,
      }),
    );
    assert.equal(lookup.data.state, "recorded");
    // The settled policy saves again as an ordinary one.
    await api.execute({
      type: "delivery.configure",
      key: randomUUID(),
      projectId: f.projectId,
      expectedVersion: 7,
      branchPrefix: "work/",
      grants: [comment],
    });
    assert.equal(f.service.delivery().configuration(f.projectId).version, 8);

    // Once settled, a restart leaves the policy as it is.
    const settled = f.service.delivery().configuration(f.projectId);
    await f.reopen();
    assert.deepEqual(f.service.delivery().configuration(f.projectId), settled);
  } finally {
    await f.close();
  }
});
