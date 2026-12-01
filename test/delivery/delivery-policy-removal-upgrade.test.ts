import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { DeliveryStore } from "../../src/core/delivery.js";
import { DomainStore } from "../../src/core/domain.js";
import { Store } from "../../src/core/store.js";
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

test("a policy the upgrade cannot settle, or cannot read, is left as it is and the rest are settled", () => {
  const db = new DatabaseSync(":memory:");
  try {
    new Store(db).ensureHost("test");
    const domain = new DomainStore(db);
    domain.migrate();
    const delivery = new DeliveryStore(db);
    const [settled, unsettled, unreadable] = [0, 1, 2].map(() => {
      const projectId = randomUUID();
      domain.execute({
        type: "project.create",
        actor: "operator",
        key: randomUUID(),
        projectId,
        name: `P-${projectId}`,
        leadProfileId: null,
      });
      return projectId;
    });
    const seed = (projectId: string, json: string) =>
      db
        .prepare(
          "INSERT INTO delivery_policies VALUES (?, 3, ?) ON CONFLICT(projectId) DO UPDATE SET version=excluded.version, policyJson=excluded.policyJson",
        )
        .run(projectId, json);
    seed(settled!, JSON.stringify(legacyPolicy));
    // Branch adoption is only grantable with approval, so this kept grant fits no current policy.
    const adoptAllowed = JSON.stringify({
      ...legacyPolicy,
      grants: [{ action: "branch.adopt", repositoryId: "R1", mode: "allow" }],
    });
    seed(unsettled!, adoptAllowed);
    seed(unreadable!, "{not json");
    // As a database from before the upgrade: the settlement has not run.
    db.prepare(
      "DELETE FROM delivery_migrations WHERE migrationId='agent-policy-removed-v1'",
    ).run();

    delivery.migrate();
    assert.deepEqual(delivery.configuration(settled!).grants, [comment, push]);
    const raw = (projectId: string) =>
      (
        db
          .prepare("SELECT policyJson FROM delivery_policies WHERE projectId=?")
          .get(projectId) as { policyJson: string }
      ).policyJson;
    assert.equal(raw(unsettled!), adoptAllowed);
    assert.equal(raw(unreadable!), "{not json");
    assert.throws(
      () => delivery.configuration(unsettled!),
      /Invalid persisted delivery policy/,
    );
  } finally {
    db.close();
  }
});
