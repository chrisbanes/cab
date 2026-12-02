import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { WorkspaceLifecycleStore } from "../../src/core/workspace-lifecycle.js";
import { startCliService } from "../fixtures/operator-cli.js";
import { startedOf } from "../fixtures/service-internals.js";

/**
 * A served service whose CLI task is done, with a repository-free workspace whose removal
 * started deleting its root, then stopped and is held.
 */
async function held(t: test.TestContext) {
  const s = await startCliService(t);
  const { f, taskId, projectId } = s;
  const domain = f.service.domain();
  const binding = await f.service.provisionTask(taskId, []);
  assert.equal(binding.state, "ready", binding.reason ?? "");
  writeFileSync(join(binding.path, "evidence.txt"), "root file\n");
  const configure = (state: "done" | "open") =>
    domain.execute({
      type: "task.configure",
      actor: "operator",
      key: randomUUID(),
      projectId,
      taskId,
      expectedVersion: Number(domain.task(taskId).version),
      state,
    } as never);
  configure("done");
  const operationId = randomUUID();
  const owner = { taskId, workspaceId: binding.workspaceId };
  f.seedPersistedState((db) => {
    const lifecycle = new WorkspaceLifecycleStore(db as never);
    lifecycle.beginOperation(owner, {
      operationId,
      kind: "remove",
      trigger: "manual",
      startedAt: Date.now(),
    });
    lifecycle.recordRemovalPlan(owner, operationId, []);
    lifecycle.startEffect(owner, operationId, {
      effectId: randomUUID(),
      target: { kind: "root" },
      startedAt: Date.now(),
    });
    lifecycle.holdOperation(owner, operationId, "Workspace removal stopped");
    db.prepare(
      "UPDATE task_workspace_bindings SET state='held', reason='Workspace removal stopped' WHERE taskId=?",
    ).run(taskId);
    db.prepare(
      "INSERT INTO task_archival_holds (taskId, reason, ownerToken) VALUES (?, 'Workspace maintenance in progress', ?)",
    ).run(taskId, operationId);
  });
  const rw = (await s.issue("read-write", "reconcile-rw")).token;
  const ro = (await s.issue("read", "reconcile-ro")).token;
  const post = (body: Record<string, unknown>, token = rw) =>
    s.bearer(token, "/api/operator/commands", { method: "POST", body });
  const command = (workspaceId = binding.workspaceId, key = randomUUID()) => ({
    type: "task.workspace.reconcile",
    key,
    taskId,
    workspaceId,
  });
  const operation = (key: string) =>
    s.bearer(
      rw,
      `/api/operator/operations?scope=task:${taskId}&type=task.workspace.reconcile&key=${key}`,
    );
  const receiptRows = () => {
    let rows: { receiptJson: string }[] = [];
    f.seedPersistedState((db) => {
      rows = db
        .prepare(
          "SELECT receiptJson FROM task_control_receipts WHERE taskId = ?",
        )
        .all(taskId) as { receiptJson: string }[];
    });
    return rows;
  };
  const records = async () =>
    (await (await s.bearer(ro, `/api/operator/tasks/${taskId}`)).json()).data
      .workspace;
  const lifecycle = () =>
    // biome-ignore lint/complexity/useLiteralKeys: the service's own database
    new WorkspaceLifecycleStore(f.service["cache"]!);
  return {
    s,
    f,
    taskId,
    binding,
    operationId,
    configure,
    rw,
    ro,
    post,
    command,
    operation,
    receiptRows,
    records,
    lifecycle,
  };
}

const message = async (response: Response) =>
  ((await response.json()) as { error: { code: string; message: string } })
    .error;

test("a reconcile finishes the held removal once, and the same key replays its receipt across a restart", async (t) => {
  const w = await held(t);
  assert.deepEqual((await w.records()).heldRemoval, {
    operationId: w.operationId,
  });
  const body = w.command();
  assert.equal((await w.post(body, w.ro)).status, 403);
  for (const extra of [{ force: true }, { discardUnpushed: [] }]) {
    const response = await w.post({ ...body, ...extra });
    assert.equal(response.status, 400, JSON.stringify(extra));
  }
  const [first, second] = await Promise.all([w.post(body), w.post(body)]);
  assert.equal(first.status, 200);
  const receipt = await first.json();
  assert.deepEqual(await second.json(), receipt);
  assert.deepEqual(
    { ...receipt, at: undefined },
    {
      kind: "workspace-reconcile",
      key: body.key,
      recorded: true,
      taskId: w.taskId,
      workspaceId: w.binding.workspaceId,
      operationId: w.operationId,
      outcome: "completed",
      at: undefined,
      repositories: [],
    },
  );
  assert.equal(existsSync(w.binding.path), false);
  assert.equal(w.lifecycle().removal(w.binding)?.completedAt, receipt.at);
  const after = await w.records();
  assert.equal(after.state, "removed");
  assert.equal(after.heldRemoval, null);
  assert.equal(w.receiptRows().length, 1);

  // A lost reply is read back without resending anything.
  assert.deepEqual((await (await w.operation(body.key)).json()).data, {
    state: "recorded",
    receipt,
  });
  await w.s.restart();
  assert.deepEqual(await (await w.post(body)).json(), receipt);
  // Same key, other content is a conflict.
  assert.equal(
    (await w.post({ ...body, workspaceId: randomUUID() })).status,
    409,
  );

  // A replaced generation is never reconciled through its old workspace ID.
  const again = await w.f.service.provisionTask(w.taskId, []);
  const stale = await w.post(w.command());
  assert.equal(stale.status, 409);
  assert.equal(
    (await message(stale)).message,
    "The task's workspace was replaced; nothing was reconciled.",
  );
  assert.equal(existsSync(again.path), true);
  assert.equal(w.receiptRows().length, 1);
});

test("a refusal is redacted, records nothing, deletes nothing and leaves the key free", async (t) => {
  const w = await held(t);
  w.configure("open");
  const body = w.command();
  const refused = await w.post(body);
  assert.equal(refused.status, 409);
  const { message: text } = await message(refused);
  assert.equal(
    text,
    "Workspace not reconciled: Only a done or cancelled task's workspace can be removed. Nothing more was deleted; the removal stays held.",
  );
  assert.equal(text.includes(w.binding.path), false);
  assert.deepEqual(w.receiptRows(), []);
  assert.deepEqual((await (await w.operation(body.key)).json()).data, {
    state: "not-recorded",
  });
  assert.equal(existsSync(join(w.binding.path, "evidence.txt")), true);
  assert.deepEqual((await w.records()).heldRemoval, {
    operationId: w.operationId,
  });
  // Once the cause is fixed, the same request runs.
  w.configure("done");
  assert.equal((await w.post(body)).status, 200);
  assert.equal(existsSync(w.binding.path), false);
});

test("a reserved reconcile whose removal completed records its receipt on replay", async (t) => {
  const w = await held(t);
  const body = w.command();
  startedOf(w.f.service).state.reserveWorkspaceReconcile(body, w.operationId);
  // The reconcile finished, but the receipt was never written (a crash before it).
  const finished = await w.f.service.reconcileTaskWorkspace(w.taskId, {
    workspaceId: w.binding.workspaceId,
  });
  assert.equal(finished.outcome, "cleaned");
  assert.equal(
    JSON.parse(w.receiptRows()[0]!.receiptJson).kind,
    "workspace-reconcile-pending",
  );
  const response = await w.post(body);
  assert.equal(response.status, 200);
  const receipt = await response.json();
  assert.equal(receipt.operationId, w.operationId);
  assert.equal(receipt.outcome, "completed");
  assert.equal(receipt.at, w.lifecycle().removal(w.binding)?.completedAt);
  assert.deepEqual(JSON.parse(w.receiptRows()[0]!.receiptJson), receipt);
});

test("a workspace without a held removal is refused and sends nothing to delete", async (t) => {
  const w = await held(t);
  assert.equal((await w.post(w.command())).status, 200);
  const none = await w.post(w.command());
  assert.equal(none.status, 409);
  assert.equal(
    (await message(none)).message,
    "This workspace has no held removal to reconcile.",
  );
});
