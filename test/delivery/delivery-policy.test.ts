import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { DeliveryStore, grantKinds } from "../../src/core/delivery.js";
import { defaultGrantModes } from "../../src/core/grant-modes.js";
import { DomainStore } from "../../src/core/domain.js";
import { Store } from "../../src/core/store.js";

test("delivery defaults deny and only the operator can configure versioned grants", () => {
  const db = new DatabaseSync(":memory:");
  try {
    new Store(db).ensureHost("test");
    const domain = new DomainStore(db);
    domain.migrate();
    const projectId = randomUUID();
    domain.execute({
      type: "project.create",
      actor: "operator",
      key: randomUUID(),
      projectId,
      name: "A",
      leadProfileId: null,
    });
    const delivery = new DeliveryStore(db);
    delivery.migrate();
    assert.deepEqual(delivery.configuration(projectId).grants, []);
    const command = {
      type: "delivery.configure" as const,
      actor: "operator" as const,
      key: randomUUID(),
      projectId,
      expectedVersion: 1,
      credentialRef: "env:TEST_DELIVERY",
      grants: [
        {
          action: "issue.edit" as const,
          repositoryId: "R1",
          mode: "allow" as const,
        },
      ],
    };
    assert.throws(
      () => domain.execute({ ...command, actor: "agent" }),
      /operator/i,
    );
    const result = domain.execute(command);
    assert.deepEqual(domain.execute(command), result);
    assert.equal(delivery.configuration(projectId).version, 2);
    assert.throws(
      () => domain.execute({ ...command, key: randomUUID() }),
      /Version conflict/,
    );
    assert.doesNotMatch(JSON.stringify(result), /TEST_DELIVERY/);
  } finally {
    db.close();
  }
});

test("a project item grant names its Project, like a project field grant", () => {
  const db = new DatabaseSync(":memory:");
  try {
    new Store(db).ensureHost("test");
    const domain = new DomainStore(db);
    domain.migrate();
    const projectId = randomUUID();
    domain.execute({
      type: "project.create",
      actor: "operator",
      key: randomUUID(),
      projectId,
      name: "A",
      leadProfileId: null,
    });
    const configure = (grant: Record<string, unknown>, expectedVersion = 1) =>
      domain.execute({
        type: "delivery.configure",
        actor: "operator",
        key: randomUUID(),
        projectId,
        expectedVersion,
        credentialRef: null,
        grants: [grant],
      } as never);
    assert.throws(
      () =>
        configure({
          action: "project.item.add",
          repositoryId: "R1",
          mode: "allow",
        }),
      /exact Project/,
    );
    configure({
      action: "project.item.add",
      repositoryId: "R1",
      mode: "allow",
      projectNodeId: "P1",
    });
    assert.equal(
      new DeliveryStore(db).configuration(projectId).grants[0]?.action,
      "project.item.add",
    );
  } finally {
    db.close();
  }
});

test("each grantable kind's new-grant default follows ADR-1032, and an agent's change request action is not grantable", () => {
  const allow = ["project.item.add", "project.field"];
  assert.deepEqual(
    Object.keys(defaultGrantModes).sort(),
    [...grantKinds].sort(),
  );
  for (const kind of grantKinds)
    assert.equal(
      defaultGrantModes[kind],
      allow.includes(kind) ? "allow" : "approval",
      kind,
    );
  for (const action of [
    "issue.comment",
    "pr.create",
    "pr.merge",
    "issue.labels",
    "issue.close",
    "branch.push",
    "branch.force-push",
    "branch.adopt",
  ])
    assert.equal((grantKinds as readonly string[]).includes(action), false);
});
