import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { startCliOperator } from "../fixtures/operator-cli.js";
import { startedOf } from "../fixtures/service-internals.js";

test("task workspace-maintenance-retry validates its task argument", async (t) => {
  const o = await startCliOperator(t);
  for (const args of [[], ["not-a-uuid"]]) {
    const r = await o.cli("rw", [
      "task",
      "workspace-maintenance-retry",
      ...args,
    ]);
    assert.equal(r.code, 2, r.err + r.out);
  }
});

test("task workspace-maintenance-retry sends the task's current workspace and prints the receipt", async (t) => {
  const o = await startCliOperator(t);
  await startedOf(o.s.f.service).workspaces.provision(o.s.taskId);
  const workspaceId = startedOf(o.s.f.service).workspaceBindings.get(
    o.s.taskId,
  )?.workspaceId;
  let r = await o.cli("rw", [
    "task",
    "workspace-maintenance-retry",
    o.s.taskId,
  ]);
  assert.equal(r.code, 0, r.err + r.out);
  const data = r.json().data;
  assert.equal(data.effect, "saved");
  assert.deepEqual(data.receipt, {
    kind: "workspace-maintenance-retry",
    key: data.receipt.key,
    recorded: true,
    taskId: o.s.taskId,
    workspaceId,
  });
  r = await o.h.run([
    "task",
    "workspace-maintenance-retry",
    o.s.taskId,
    "--connection",
    "rw",
  ]);
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(r.out, /Asked automatic maintenance to retry the workspace/);
  assert.match(r.out, /ignoring its backoff once/);
});

test("a lost retry reply is settled by its request ID and the generation it sent, after the workspace is replaced", async (t) => {
  const o = await startCliOperator(t);
  await startedOf(o.s.f.service).workspaces.provision(o.s.taskId);
  const sent = startedOf(o.s.f.service).workspaceBindings.get(
    o.s.taskId,
  )!.workspaceId;
  let r = await o.cli(
    "rw",
    ["task", "workspace-maintenance-retry", o.s.taskId],
    { fetch: o.lostReply },
  );
  assert.equal(r.code, 6, r.err + r.out);
  const retry = new RegExp(
    `--request-id ([0-9a-f-]{36}) --workspace-id ${sent}`,
  ).exec(r.err + r.out);
  assert.ok(retry, r.err + r.out);
  // A replaced generation: the task's current workspace is no longer the one sent.
  o.s.f.seedPersistedState((db) =>
    db
      .prepare(
        "UPDATE task_workspace_bindings SET workspaceId = ? WHERE taskId = ?",
      )
      .run(randomUUID(), o.s.taskId),
  );
  r = await o.cli("rw", [
    "task",
    "workspace-maintenance-retry",
    o.s.taskId,
    "--request-id",
    retry[1]!,
    "--workspace-id",
    sent,
  ]);
  assert.equal(r.code, 0, r.err + r.out);
  assert.equal(r.json().data.reusedRequest, true);
  assert.equal(r.json().data.receipt.workspaceId, sent);
});

test("task workspace-maintenance-retry sends nothing for a task without a workspace, and refuses a read-only credential", async (t) => {
  const o = await startCliOperator(t);
  let r = await o.cli("rw", [
    "task",
    "workspace-maintenance-retry",
    o.s.taskId,
  ]);
  assert.equal(r.code, 4, r.err + r.out);
  assert.match(
    r.err + r.out,
    /This task has no workspace to retry; nothing was sent\./,
  );
  r = await o.cli("ro", ["task", "workspace-maintenance-retry", o.s.taskId]);
  assert.equal(r.code, 3, r.err + r.out);
});
