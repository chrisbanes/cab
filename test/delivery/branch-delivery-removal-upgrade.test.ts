import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { DomainStore } from "../../src/core/domain.js";
import { InboxLifecycle } from "../../src/core/inbox-lifecycle.js";
import { Store } from "../../src/core/store.js";
import { OperatorApi } from "../../src/standalone/operator-api.js";
import { createReleaseDeliveryFixture } from "../fixtures/delivery-integration.js";

const comment = { action: "issue.comment", repositoryId: "R1", mode: "allow" };
const create = { action: "issue.create", repositoryId: "R1", mode: "approval" };
const item = {
  action: "project.item.add",
  repositoryId: "R1",
  mode: "allow",
  projectNodeId: "PVT_1",
};

test("upgrading drops a policy's branch grants and branch prefix at its version, and keeps every other grant", async () => {
  const f = await createReleaseDeliveryFixture();
  try {
    f.seedPersistedState((db) => {
      db.prepare(
        "UPDATE delivery_policies SET version=5, policyJson=? WHERE projectId=?",
      ).run(
        JSON.stringify({
          credentialRef: "env:LEGACY_DELIVERY",
          branchPrefix: "team/",
          grants: [
            { action: "branch.push", repositoryId: "R1", mode: "allow" },
            comment,
            { action: "branch.force-push", repositoryId: "R1", mode: "allow" },
            create,
            { action: "branch.adopt", repositoryId: "R1", mode: "approval" },
            item,
          ],
        }),
        f.projectId,
      );
      // As a database from before the upgrade: the settlement has not run.
      db.prepare(
        "DELETE FROM delivery_migrations WHERE migrationId='branch-delivery-removed-v1'",
      ).run();
    });
    // The lead's first turn ends, so nothing holds the restart.
    await f.terminal(1);
    await f.reopen();

    // The version does not move, so publication and status-mapping settlements bound to it stay valid.
    assert.deepEqual(f.service.delivery().configuration(f.projectId), {
      version: 5,
      credentialRef: "env:LEGACY_DELIVERY",
      grants: [comment, create, item],
    });
    const read = (
      await new OperatorApi(f.service).readProjectConfiguration(f.projectId)
    ).data.delivery!;
    assert.equal(Object.hasOwn(read, "branchPrefix"), false);
    assert.deepEqual(read.grants, [comment, create, item]);

    // Once settled, a restart leaves the policy as it is.
    const settled = f.service.delivery().configuration(f.projectId);
    await f.reopen();
    assert.deepEqual(f.service.delivery().configuration(f.projectId), settled);
  } finally {
    await f.close();
  }
});

test("upgrading reads a workspace removal's refused push on the maintenance Inbox item as unpushed work", () => {
  const db = new DatabaseSync(":memory:");
  try {
    new Store(db).ensureHost("test");
    new DomainStore(db).migrate();
    const inbox = new InboxLifecycle(db);
    inbox.migrate();
    const taskId = randomUUID(),
      workspaceId = randomUUID();
    // As an earlier build recorded it: a removal refused because cab's own push was refused.
    db.prepare(
      `INSERT INTO inbox_lifecycle (id,taskId,kind,sourceKey,dataJson,status,revision,createdAt)
       VALUES ('workspace-maintenance',NULL,'workspace-maintenance','workspace-maintenance',?,'actionable',3,1)`,
    ).run(
      JSON.stringify({
        usage: null,
        blockers: [
          {
            taskId,
            workspaceId,
            condition: "retention",
            reason: "push-refused",
          },
        ],
      }),
    );
    inbox.migrate();
    const current = inbox.workspaceMaintenance();
    assert.deepEqual(current?.attention.blockers, [
      { taskId, workspaceId, condition: "retention", reason: "unpushed" },
    ]);
    // Data only: the item keeps its revision.
    assert.equal(current?.row.revision, 3);
  } finally {
    db.close();
  }
});
