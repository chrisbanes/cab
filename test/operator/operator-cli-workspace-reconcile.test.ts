import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { WorkspaceLifecycleStore } from "../../src/core/workspace-lifecycle.js";
import { startCliOperator } from "../fixtures/operator-cli.js";

type Operator = Awaited<ReturnType<typeof startCliOperator>>;

/**
 * The CLI task, done, with a repository-free workspace whose removal stopped and is held:
 * after it started deleting the root, or before it deleted anything.
 */
async function heldRemoval(o: Operator, started: boolean) {
  const binding = await o.s.f.service.provisionTask(o.s.taskId, []);
  assert.equal(binding.state, "ready", binding.reason ?? "");
  o.d.execute({
    type: "task.configure",
    actor: "operator",
    key: randomUUID(),
    projectId: o.s.projectId,
    taskId: o.s.taskId,
    expectedVersion: Number(o.d.task(o.s.taskId).version),
    state: "done",
  } as never);
  const operationId = randomUUID();
  const owner = { taskId: o.s.taskId, workspaceId: binding.workspaceId };
  o.s.f.seedPersistedState((db) => {
    const lifecycle = new WorkspaceLifecycleStore(db as never);
    lifecycle.beginOperation(owner, {
      operationId,
      kind: "remove",
      trigger: "manual",
      startedAt: Date.now(),
    });
    lifecycle.recordRemovalPlan(owner, operationId, []);
    if (started)
      lifecycle.startEffect(owner, operationId, {
        effectId: randomUUID(),
        target: { kind: "root" },
        startedAt: Date.now(),
      });
    lifecycle.holdOperation(owner, operationId, "Workspace removal stopped");
    db.prepare(
      "UPDATE task_workspace_bindings SET state='held', reason='Workspace removal stopped' WHERE taskId=?",
    ).run(o.s.taskId);
    db.prepare(
      "INSERT INTO task_archival_holds (taskId, reason, ownerToken) VALUES (?, 'Workspace maintenance in progress', ?)",
    ).run(o.s.taskId, operationId);
  });
  return { binding, operationId };
}

/** A fetch that counts command POSTs, optionally losing the reply of the next one. */
function counting(lose = false) {
  const posts: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (String(input).endsWith("/api/operator/commands")) {
      posts.push(String(init?.body));
      if (lose) {
        lose = false;
        throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
      }
    }
    return response;
  };
  return { posts, fetch: fetcher };
}

test("task workspace-reconcile validates its arguments and sends nothing without a held removal", async (t) => {
  const o = await startCliOperator(t);
  for (const args of [
    [],
    ["not-a-uuid"],
    [o.s.taskId, "--force"],
    [o.s.taskId, "--request-id", "nope"],
  ]) {
    const r = await o.cli("rw", ["task", "workspace-reconcile", ...args]);
    assert.equal(r.code, 2, `${args.join(" ")}: ${r.err}${r.out}`);
  }
  const help = await o.h.run(["--help", "--all"]);
  assert.match(
    help.out,
    /task workspace-reconcile TASK_ID \[--request-id UUID\]/,
  );
  assert.match(help.out, /task workspace-reconcile continues a removal/);
  // A ready workspace has no held removal: nothing is sent.
  await o.s.f.service.provisionTask(o.s.taskId, []);
  const sent = counting();
  const r = await o.cli("rw", ["task", "workspace-reconcile", o.s.taskId], {
    fetch: sent.fetch,
  });
  assert.equal(r.code, 4, r.err + r.out);
  assert.match(
    r.json().error.message,
    /no held removal to reconcile; nothing was sent/,
  );
  assert.deepEqual(sent.posts, []);
});

test("task get names a held removal, and task workspace-reconcile finishes it", async (t) => {
  const o = await startCliOperator(t);
  const { binding, operationId } = await heldRemoval(o, true);
  const shown = await o.h.run([
    "task",
    "show",
    o.s.taskId,
    "--connection",
    "ro",
  ]);
  assert.match(
    shown.out,
    new RegExp(
      `\\nWorkspace: removal held part way \\(operation ${operationId}\\); reconcile with cab task workspace-reconcile ${o.s.taskId}\\n`,
    ),
  );
  const key = randomUUID();
  const sent = counting();
  const r = await o.h.run(
    [
      "task",
      "workspace-reconcile",
      o.s.taskId,
      "--request-id",
      key,
      "--connection",
      "rw",
    ],
    { fetch: sent.fetch },
  );
  assert.equal(r.code, 0, r.err + r.out);
  assert.deepEqual(
    sent.posts.map((body) => JSON.parse(body)),
    [
      {
        type: "task.workspace.reconcile",
        key,
        taskId: o.s.taskId,
        workspaceId: binding.workspaceId,
      },
    ],
  );
  assert.match(
    r.out,
    new RegExp(
      `^Finished removing the workspace of task ${o.s.taskId} \\(request ${key}\\)\\.`,
    ),
  );
  assert.match(r.out, /Outcome:\s+completed/);
  assert.match(r.out, new RegExp(`Operation:\\s+${operationId}`));
  assert.equal(r.out.includes(binding.path), false);
  assert.equal(existsSync(binding.path), false);
});

test("task workspace-reconcile releases a removal that deleted nothing", async (t) => {
  const o = await startCliOperator(t);
  const { binding } = await heldRemoval(o, false);
  const r = await o.h.run([
    "task",
    "workspace-reconcile",
    o.s.taskId,
    "--connection",
    "rw",
  ]);
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(
    r.out,
    new RegExp(
      `^Released the held removal of task ${o.s.taskId}; nothing had been deleted`,
    ),
  );
  assert.match(r.out, /Outcome:\s+released/);
  assert.match(r.out, /The workspace is ready again/);
  assert.equal(existsSync(binding.path), true);
});

test("a lost reconcile reply is read back under its key with no second command", async (t) => {
  const o = await startCliOperator(t);
  await heldRemoval(o, true);
  const lost = counting(true);
  let r = await o.cli("rw", ["task", "workspace-reconcile", o.s.taskId], {
    fetch: lost.fetch,
  });
  assert.equal(r.code, 6, r.err + r.out);
  const key = r.json().error.request.key;
  // The removal is no longer held, yet the rerun reuses the key and reads the receipt back.
  const again = counting();
  r = await o.cli("rw", ["task", "workspace-reconcile", o.s.taskId], {
    fetch: again.fetch,
  });
  assert.equal(r.code, 0, r.err + r.out);
  assert.equal(r.json().data.reusedRequest, true);
  assert.equal(r.json().data.receipt.key, key);
  assert.equal(r.json().data.receipt.outcome, "completed");
  assert.deepEqual(again.posts, []);
});
