import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  type WorkspaceOperation,
  WorkspaceLifecycleStore,
} from "../../src/core/workspace-lifecycle.js";
import { claudeTemporaryBase } from "../../src/standalone/claude.js";
import type { StandaloneServiceOptions } from "../../src/standalone/service.js";
import type { TaskWorkspaceBinding } from "../../src/standalone/workspaces.js";
import { startedOf } from "../fixtures/service-internals.js";
import {
  commitFile,
  git,
  gone,
  world,
} from "../fixtures/workspace-removal-world.js";

type World = Awaited<ReturnType<typeof world>>;
type Target = "R1" | "R2" | "root" | "claude-base";
type Step = {
  target: Target;
  journal: "unsettled" | "failed" | "succeeded";
  /** Whether the deletion physically happened before the crash or failure. */
  gone: boolean;
};

const targets: Target[] = ["R1", "R2", "root", "claude-base"];
const effectTarget = (target: Target) =>
  target === "R1" || target === "R2"
    ? { kind: "repository" as const, repositoryId: target }
    : { kind: target };

const db = (w: World) =>
  // biome-ignore lint/complexity/useLiteralKeys: the service's own database
  w.f.service["cache"]!;

/**
 * A done task over R1 (committed work its agent registered) and R2 (clean), with a Claude base.
 * Returns its binding and the preservation proofs a removal would journal for it.
 */
async function finishedTask(t: TestContext, w: World) {
  const { taskId, binding, worktree } = await w.task();
  const base = claudeTemporaryBase(binding.path);
  mkdirSync(base, { mode: 0o700 });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  commitFile(worktree(0), "work.txt");
  const pushed = w.register(taskId, worktree(0));
  w.finish(taskId);
  const plan = await startedOf(w.f.service).workspaces.removalPlan(taskId, {
    workspaceId: binding.workspaceId,
    pushedHeads: { R1: [pushed], R2: [] },
    pendingResultWork: [],
    ownership: () => true,
  });
  assert.equal(plan.outcome, "planned", JSON.stringify(plan));
  const proofs =
    plan.outcome === "planned" ? plan.repositories.map((r) => r.proof) : [];
  return { taskId, binding, base, worktree, pushed, proofs };
}

/** Deletes `target` the way removal's effect would. */
function remove(binding: TaskWorkspaceBinding, target: Target) {
  if (target === "root") rmSync(binding.path, { recursive: true });
  else if (target === "claude-base")
    rmSync(claudeTemporaryBase(binding.path), { recursive: true });
  else {
    const repository = binding.repositories.find(
      (r) => r.repositoryId === target,
    )!;
    git(
      repository.gitCommonDir!,
      "worktree",
      "remove",
      repository.workspacePath,
    );
  }
}

/**
 * Seeds a removal held part way: the journal of `steps`, each target's physical state, the
 * held binding and the archival hold the operation owns, as an earlier crash or failure left them.
 */
function seedHeld(
  w: World,
  task: Awaited<ReturnType<typeof finishedTask>>,
  steps: Step[],
  options: { planned?: boolean; gitUncertain?: boolean } = {},
) {
  for (const step of steps) if (step.gone) remove(task.binding, step.target);
  const operationId = randomUUID();
  w.f.seedPersistedState((sqlite) => {
    const lifecycle = new WorkspaceLifecycleStore(sqlite as never);
    const owner = {
      taskId: task.taskId,
      workspaceId: task.binding.workspaceId,
    };
    const at = Date.now();
    lifecycle.beginOperation(owner, {
      operationId,
      kind: "remove",
      trigger: "manual",
      startedAt: at,
    });
    if (options.planned !== false)
      lifecycle.recordRemovalPlan(owner, operationId, task.proofs);
    for (const step of steps) {
      const effectId = randomUUID();
      lifecycle.startEffect(owner, operationId, {
        effectId,
        target: effectTarget(step.target),
        startedAt: at,
      });
      if (step.journal !== "unsettled")
        lifecycle.settleEffect(owner, operationId, effectId, step.journal, at);
    }
    lifecycle.holdOperation(
      owner,
      operationId,
      "Workspace removal stopped: test",
    );
    sqlite
      .prepare(
        "UPDATE task_workspace_bindings SET state='held', reason='Workspace removal stopped: test', gitUncertain=? WHERE taskId=?",
      )
      .run(options.gitUncertain ? 1 : 0, task.taskId);
    sqlite
      .prepare(
        "INSERT INTO task_archival_holds (taskId, reason, ownerToken) VALUES (?, 'Workspace maintenance in progress', ?)",
      )
      .run(task.taskId, operationId);
  });
  return operationId;
}

const reconcile = (
  w: World,
  task: { taskId: string; binding: TaskWorkspaceBinding },
) =>
  w.f.service.reconcileTaskWorkspace(task.taskId, {
    workspaceId: task.binding.workspaceId,
  });

const operation = (
  w: World,
  binding: TaskWorkspaceBinding,
  operationId: string,
) => w.operations(binding).find((o) => o.operationId === operationId)!;

/** A completed removal: every failure retried to success, R1 kept by its push, R2 on its base. */
function assertCompleted(
  w: World,
  task: Awaited<ReturnType<typeof finishedTask>>,
  completed: WorkspaceOperation,
  label: string,
) {
  assert.equal(completed.state, "completed", label);
  for (const [index, effect] of completed.effects.entries())
    if (effect.outcome === "failed")
      assert.ok(
        completed.effects
          .slice(index + 1)
          .some(
            (later) =>
              later.outcome === "succeeded" &&
              JSON.stringify(later.target) === JSON.stringify(effect.target),
          ),
        label,
      );
  assert.deepEqual(
    completed.repositories?.map((p) => [p.repositoryId, p.kind]),
    [
      ["R1", "pushed"],
      ["R2", "base"],
    ],
    label,
  );
  assert.equal(
    w.f.service.taskWorkspaceRecords(task.taskId).binding?.state,
    "archived",
    label,
  );
  gone(task.binding);
  assert.equal(existsSync(task.base), false, label);
  assert.equal(w.archivalHeld(task.taskId), false, label);
}

test("a removal held at any journaled effect is finished from its journal and readback", async (t) => {
  const w = await world(t, 2);
  const cases: Array<{ label: string; steps: Step[] }> = [];
  for (const [index, target] of targets.entries()) {
    const done = targets
      .slice(0, index)
      .map(
        (prior): Step => ({ target: prior, journal: "succeeded", gone: true }),
      );
    // Before R1 starts nothing was deleted: that is the release case, tested on its own.
    if (index > 0) cases.push({ label: `${target} not started`, steps: done });
    for (const [journal, gone] of [
      ["unsettled", true],
      ["unsettled", false],
      ["failed", true],
      ["failed", false],
      ["succeeded", true],
    ] as const)
      cases.push({
        label: `${target} ${journal} ${gone ? "gone" : "present"}`,
        steps: [...done, { target, journal, gone }],
      });
  }
  const seeded = [];
  for (const c of cases) {
    const task = await finishedTask(t, w);
    seeded.push({ ...c, task, operationId: seedHeld(w, task, c.steps) });
  }
  // The held journal survives a restart unchanged.
  await w.f.reopen();
  for (const { label, task, operationId } of seeded) {
    assert.equal(operation(w, task.binding, operationId).state, "held", label);
    assert.equal(w.archivalHeld(task.taskId), true, label);
    const result = await reconcile(w, task);
    assert.equal(
      result.outcome,
      "cleaned",
      `${label}: ${JSON.stringify(result)}`,
    );
    assertCompleted(w, task, operation(w, task.binding, operationId), label);
  }
});

test("a locked worktree holds the reconcile again until it is unlocked, then it finishes", async (t) => {
  const w = await world(t, 2);
  const task = await finishedTask(t, w);
  const locked = task.binding.repositories[1]!;
  // Git refuses to remove a locked worktree without --force, which cab never passes.
  git(locked.gitCommonDir!, "worktree", "lock", locked.workspacePath);
  const held = await w.remove(task.taskId);
  assert.equal(held.outcome, "retained");
  const [first] = w.operations(task.binding);
  assert.equal(first?.state, "held");

  const again = await reconcile(w, task);
  assert.equal(again.outcome, "retained");
  const retried = operation(w, task.binding, first!.operationId);
  assert.equal(retried.state, "held");
  assert.deepEqual(
    retried.effects.map((e) => [e.target.kind, e.outcome]),
    [
      ["repository", "succeeded"],
      ["repository", "failed"],
      ["repository", "failed"],
    ],
  );
  assert.equal(existsSync(locked.workspacePath), true);
  assert.equal(existsSync(task.binding.path), true);
  assert.equal(existsSync(task.base), true);
  assert.equal(w.archivalHeld(task.taskId), true);

  git(locked.gitCommonDir!, "worktree", "unlock", locked.workspacePath);
  const finished = await reconcile(w, task);
  assert.equal(finished.outcome, "cleaned", JSON.stringify(finished));
  assertCompleted(
    w,
    task,
    operation(w, task.binding, first!.operationId),
    "unlocked",
  );
});

test("a reconcile journals the proofs it re-proved, so a later reconcile finishes what it removed", async (t) => {
  const w = await world(t, 2);
  const task = await finishedTask(t, w);
  // A hold from a build that journaled no plan: R1 failed, still present.
  const operationId = seedHeld(
    w,
    task,
    [{ target: "R1", journal: "failed", gone: false }],
    { planned: false },
  );
  const locked = task.binding.repositories[1]!;
  git(locked.gitCommonDir!, "worktree", "lock", locked.workspacePath);
  const again = await reconcile(w, task);
  assert.equal(again.outcome, "retained", JSON.stringify(again));
  const held = operation(w, task.binding, operationId);
  assert.equal(held.state, "held");
  assert.deepEqual(
    held.planned?.map((p) => [p.repositoryId, p.kind]),
    [
      ["R1", "pushed"],
      ["R2", "base"],
    ],
  );
  assert.equal(existsSync(task.binding.repositories[0]!.workspacePath), false);

  git(locked.gitCommonDir!, "worktree", "unlock", locked.workspacePath);
  const finished = await reconcile(w, task);
  assert.equal(finished.outcome, "cleaned", JSON.stringify(finished));
  assertCompleted(
    w,
    task,
    operation(w, task.binding, operationId),
    "unplanned",
  );
});

test("a Claude base that reappeared after its release succeeded is released again, or holds the removal", async (t) => {
  const w = await world(t, 2);
  const steps = targets.map(
    (target): Step => ({ target, journal: "succeeded", gone: true }),
  );
  const task = await finishedTask(t, w);
  const operationId = seedHeld(w, task, steps);
  mkdirSync(task.base, { mode: 0o700 });
  const released = await reconcile(w, task);
  assert.equal(released.outcome, "cleaned", JSON.stringify(released));
  assertCompleted(
    w,
    task,
    operation(w, task.binding, operationId),
    "reappeared",
  );

  // A base cab cannot prove private is not released: the removal holds again.
  const unsafe = await finishedTask(t, w);
  const heldId = seedHeld(w, unsafe, steps);
  mkdirSync(unsafe.base, { mode: 0o755 });
  const held = await reconcile(w, unsafe);
  assert.equal(held.outcome, "retained", JSON.stringify(held));
  assert.equal(operation(w, unsafe.binding, heldId).state, "held");
  assert.equal(existsSync(unsafe.base), true);
  assert.equal(w.archivalHeld(unsafe.taskId), true);
});

test("a held removal that deleted nothing is released and may be removed again", async (t) => {
  const w = await world(t, 2);
  const task = await finishedTask(t, w);
  const operationId = seedHeld(w, task, []);
  const released = await reconcile(w, task);
  assert.equal(released.outcome, "released", JSON.stringify(released));
  const record = operation(w, task.binding, operationId);
  assert.equal(record.state, "refused");
  assert.equal(
    record.reason,
    "Removal reconciled: it stopped before deleting anything",
  );
  assert.equal(
    w.f.service.taskWorkspaceRecords(task.taskId).binding?.state,
    "ready",
  );
  for (const repository of task.binding.repositories)
    assert.equal(existsSync(repository.workspacePath), true);
  assert.equal(w.archivalHeld(task.taskId), false);
  const removed = await w.remove(task.taskId);
  assert.equal(removed.outcome, "cleaned", JSON.stringify(removed));
});

/** The journal, binding and hold rows, which a refused reconcile leaves byte-for-byte unchanged. */
const rows = (w: World, taskId: string, operationId: string) =>
  JSON.stringify([
    db(w)
      .prepare(
        "SELECT data FROM workspace_maintenance_operations WHERE operationId=?",
      )
      .get(operationId),
    db(w)
      .prepare("SELECT * FROM task_workspace_bindings WHERE taskId=?")
      .get(taskId),
    db(w)
      .prepare("SELECT * FROM task_archival_holds WHERE taskId=?")
      .all(taskId),
  ]);

test("a reconcile that cannot prove work preserved or already gone refuses and changes nothing", async (t) => {
  const w = await world(t, 2);
  const r1Done: Step = { target: "R1", journal: "succeeded", gone: true };
  const cases: Array<{
    label: string;
    steps: Step[];
    options?: Parameters<typeof seedHeld>[3];
    /** Changes the workspace after the crash, as an outside actor would. */
    after?: (task: Awaited<ReturnType<typeof finishedTask>>) => void;
    reason: RegExp;
  }> = [
    {
      label: "unpushed commit",
      steps: [r1Done],
      after: (task) => commitFile(task.worktree(1), "late.txt"),
      reason: /Committed work no change request/,
    },
    {
      label: "untracked file",
      steps: [r1Done],
      after: (task) =>
        writeFileSync(join(task.worktree(1), "notes.txt"), "x\n"),
      reason: /^Uncommitted work remains in R2/,
    },
    {
      label: "branch changed outside cab",
      steps: [r1Done],
      after: (task) => {
        git(task.worktree(1), "checkout", "--quiet", "--orphan", "elsewhere");
        git(task.worktree(1), "commit", "--quiet", "-m", "unrelated");
      },
      reason: /does not provably follow/,
    },
    {
      label: "tracked file deleted",
      steps: [r1Done],
      after: (task) => unlinkSync(join(task.worktree(1), "README.md")),
      reason: /^Uncommitted work remains in R2/,
    },
    {
      label: "partial worktree",
      steps: [r1Done],
      after: (task) => unlinkSync(join(task.worktree(1), ".git")),
      reason: /R2 is partly removed/,
    },
    {
      label: "removed outside cab",
      steps: [r1Done],
      after: (task) => remove(task.binding, "R2"),
      reason: /R2 was removed outside cab/,
    },
    {
      label: "worktree reappeared",
      steps: [{ target: "R1", journal: "succeeded", gone: false }],
      reason: /R1 reappeared/,
    },
    {
      label: "Git may still act",
      steps: [{ target: "R1", journal: "unsettled", gone: false }],
      options: { gitUncertain: true },
      reason: /Git may still be acting on R1/,
    },
    {
      label: "no journaled proof",
      steps: [r1Done],
      options: { planned: false },
      reason: /R1 was removed before cab journaled its preservation proof/,
    },
    {
      label: "task reopened",
      steps: [r1Done],
      after: (task) => w.finish(task.taskId, "open" as never),
      reason: /done or cancelled/,
    },
  ];
  for (const c of cases) {
    const task = await finishedTask(t, w);
    const operationId = seedHeld(w, task, c.steps, c.options);
    c.after?.(task);
    const present = [
      task.binding.path,
      task.base,
      ...task.binding.repositories.map((r) => r.workspacePath),
    ].filter((path) => existsSync(path));
    const before = rows(w, task.taskId, operationId);
    const refused = await reconcile(w, task);
    assert.equal(refused.outcome, "retained", c.label);
    assert.match(
      refused.outcome === "retained" ? refused.reason : "",
      c.reason,
      c.label,
    );
    assert.equal(rows(w, task.taskId, operationId), before, c.label);
    for (const path of present)
      assert.equal(existsSync(path), true, `${c.label}: ${path}`);
    assert.equal(w.archivalHeld(task.taskId), true, c.label);
  }
});

test("an uncertain Git deletion whose worktree reads back gone is finished and clears the uncertainty", async (t) => {
  const w = await world(t, 2);
  const task = await finishedTask(t, w);
  const operationId = seedHeld(
    w,
    task,
    [{ target: "R1", journal: "unsettled", gone: true }],
    { gitUncertain: true },
  );
  const result = await reconcile(w, task);
  assert.equal(result.outcome, "cleaned", JSON.stringify(result));
  assert.equal(
    w.f.service.taskWorkspaceRecords(task.taskId).binding?.gitUncertain,
    false,
  );
  assertCompleted(
    w,
    task,
    operation(w, task.binding, operationId),
    "uncertain",
  );
});

const maintained = (clock: { offset: number }): StandaloneServiceOptions => ({
  workspaceMaintenance: { idleHours: "off" },
  maintenancePass: {
    now: () => Date.now() + clock.offset,
    every: () => () => {},
    measure: async (roots) => new Map(roots.map((r) => [r.key, 0])),
  },
});

test("a reconciled removal clears its maintenance hold and its Inbox blocker", async (t) => {
  const clock = { offset: 0 };
  const w = await world(t, 2, maintained(clock));
  const task = await finishedTask(t, w);
  const locked = task.binding.repositories[1]!;
  git(locked.gitCommonDir!, "worktree", "lock", locked.workspacePath);
  assert.equal((await w.remove(task.taskId)).outcome, "retained");
  // Past delivered retention, the pass finds the held removal and lists the task's workspace.
  clock.offset = 25 * 3_600_000;
  const blocked = await w.f.service.runWorkspaceMaintenance();
  assert.deepEqual(
    blocked?.attention?.blockers.map((b) => b.taskId),
    [task.taskId],
  );
  assert.equal(
    w.f.service.nonStopTaskHoldReason(task.taskId),
    "Workspace maintenance in progress",
  );

  git(locked.gitCommonDir!, "worktree", "unlock", locked.workspacePath);
  assert.equal((await reconcile(w, task)).outcome, "cleaned");
  const clear = await w.f.service.runWorkspaceMaintenance();
  assert.equal(
    clear?.attention?.blockers.some((b) => b.taskId === task.taskId) ?? false,
    false,
  );
  assert.equal(w.f.service.nonStopTaskHoldReason(task.taskId), undefined);
});

test("the task read names the held removal only while it is held", async (t) => {
  const w = await world(t, 2);
  const task = await finishedTask(t, w);
  assert.equal(
    w.f.service.taskWorkspaceRecords(task.taskId).heldRemoval,
    undefined,
  );
  const operationId = seedHeld(w, task, [
    { target: "R1", journal: "failed", gone: false },
  ]);
  assert.equal(
    w.f.service.taskWorkspaceRecords(task.taskId).heldRemoval?.operationId,
    operationId,
  );
  assert.equal((await reconcile(w, task)).outcome, "cleaned");
  assert.equal(
    w.f.service.taskWorkspaceRecords(task.taskId).heldRemoval,
    undefined,
  );
});
