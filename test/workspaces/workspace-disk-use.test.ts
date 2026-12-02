import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { WorkspaceLifecycleStore } from "../../src/core/workspace-lifecycle.js";
import { workspaceDiskUseSchema } from "../../src/operator/workspace-disk-use.js";
import {
  OperatorApi,
  OperatorApiError,
} from "../../src/standalone/operator-api.js";
import { operatorRouteAuthority } from "../../src/standalone/operator-credentials.js";
import type { StandaloneServiceOptions } from "../../src/standalone/service.js";
import { createOperatorFixture } from "../fixtures/operator-web.js";

type Measure = NonNullable<
  StandaloneServiceOptions["maintenancePass"]
>["measure"];

/** A real service whose maintenance pass runs only on request; `measure` omitted uses the worker. */
async function diskUseWorld(
  t: TestContext,
  options: {
    diskCapGb?: number | "off";
    measure?: Measure;
    diskUseWaitMs?: number;
    now?: () => number;
  } = {},
) {
  const f = await createOperatorFixture(undefined, undefined, {}, undefined, {
    workspaceMaintenance: {
      idleHours: "off",
      deliveredRetentionHours: "off",
      mergedRetentionHours: "off",
      diskCapGb: options.diskCapGb ?? "off",
    },
    maintenancePass: {
      every: () => () => {},
      ...(options.now ? { now: options.now } : {}),
      ...(options.measure ? { measure: options.measure } : {}),
      ...(options.diskUseWaitMs
        ? { diskUseWaitMs: options.diskUseWaitMs }
        : {}),
    },
  });
  t.after(() => f.close());
  const domain = f.service.domain();
  const projectId = randomUUID();
  domain.execute({
    type: "project.create",
    actor: "operator",
    key: randomUUID(),
    projectId,
    name: "Disk use",
    leadProfileId: null,
  });
  const task = async (title: string) => {
    const taskId = randomUUID();
    domain.execute({
      type: "task.create",
      actor: "operator",
      key: randomUUID(),
      projectId,
      taskId,
      title,
      outcome: "O",
    });
    const binding = await f.service.provisionTask(taskId, []);
    assert.equal(binding.state, "ready", binding.reason ?? "");
    return { taskId, binding };
  };
  const turnEnded = (
    binding: { taskId: string; workspaceId: string },
    at: number,
  ) =>
    // biome-ignore lint/complexity/useLiteralKeys: the service's own database
    new WorkspaceLifecycleStore(f.service["cache"]!).observe(binding, {
      kind: "turn-ended",
      eventId: `turn-ended:${randomUUID()}`,
      at,
      workId: randomUUID(),
      turnId: randomUUID(),
    });
  return { f, domain, projectId, task, turnEnded };
}

/** A fake measurer that holds every walk until released and counts its calls. */
function heldMeasurer(sizes: Map<string, number | null> = new Map()) {
  let release!: () => void;
  let held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const state = {
    calls: 0,
    release: () => release(),
    hold: () => {
      held = new Promise<void>((resolve) => {
        release = resolve;
      });
    },
  };
  const measure: Measure = async (roots, signal) => {
    state.calls++;
    await new Promise<void>((resolve, reject) => {
      void held.then(resolve);
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
    });
    return new Map(roots.map((r) => [r.key, sizes.get(r.key) ?? 1_000]));
  };
  return { measure, state };
}

for (const diskCapGb of ["off", 10] as const)
  test(`disk use measures real workspaces on request with the disk cap ${diskCapGb === "off" ? "off" : "set"}`, async (t) => {
    const w = await diskUseWorld(t, { diskCapGb });
    const a = await w.task("Big workspace");
    const b = await w.task("Small workspace");
    writeFileSync(
      join(a.binding.path, "scratch", "big.bin"),
      Buffer.alloc(256_000),
    );
    const endedAt = Date.now() - 60_000;
    w.turnEnded(a.binding, endedAt);
    const use = await w.f.service.workspaceDiskUse();
    assert.ok(use);
    assert.equal(use.capBytes, diskCapGb === "off" ? null : 10_000_000_000);
    const byTask = new Map(use.workspaces.map((e) => [e.taskId, e]));
    const big = byTask.get(a.taskId)!,
      small = byTask.get(b.taskId)!;
    assert.equal(typeof big.bytes, "number");
    assert.equal(typeof small.bytes, "number");
    assert.ok((big.bytes as number) >= 256_000);
    assert.equal(big.lastTurnEndedAt, endedAt);
    assert.equal(small.lastTurnEndedAt, null);
    assert.equal(big.workspaceId, a.binding.workspaceId);
    if (diskCapGb === "off") {
      const report = await w.f.service.runWorkspaceMaintenance();
      assert.equal(report?.usage, null);
      const items = (
        await new OperatorApi(w.f.service, [w.f.directory]).readInbox(
          new URLSearchParams(),
        )
      ).data.items.filter((i) => i.kind === "workspace-maintenance");
      assert.deepEqual(items, []);
    }
  });

test("a workspace that cannot be measured is unknown, not zero", async (t) => {
  const keys: string[] = [];
  const w = await diskUseWorld(t, {
    measure: async (roots) =>
      new Map(roots.map((r) => [r.key, r.key === keys[0] ? null : 5_000])),
  });
  const a = await w.task("Unreadable");
  await w.task("Readable");
  keys.push(a.binding.workspaceId);
  const use = (await w.f.service.workspaceDiskUse())!;
  assert.deepEqual(
    use.workspaces.map((e) => e.bytes).sort(),
    [5_000, null].sort(),
  );
  assert.equal(use.workspaces.find((e) => e.taskId === a.taskId)?.bytes, null);
});

test("a slow measurement answers within the wait, is joined by a second read and fills the cache", async (t) => {
  const held = heldMeasurer();
  const w = await diskUseWorld(t, {
    measure: held.measure,
    diskUseWaitMs: 50,
  });
  await w.task("Slow");
  const started = performance.now();
  const first = (await w.f.service.workspaceDiskUse())!;
  assert.ok(performance.now() - started < 1_000);
  assert.deepEqual(
    first.workspaces.map((e) => e.bytes),
    ["measuring"],
  );
  const second = (await w.f.service.workspaceDiskUse())!;
  assert.deepEqual(
    second.workspaces.map((e) => e.bytes),
    ["measuring"],
  );
  assert.equal(held.state.calls, 1, "the second read joined the first walk");
  held.state.release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const third = (await w.f.service.workspaceDiskUse())!;
  assert.deepEqual(
    third.workspaces.map((e) => e.bytes),
    [1_000],
  );
  assert.equal(held.state.calls, 1, "the cached size was reused");
});

test("closing the service during a disk-use read settles it without an unhandled rejection", async (t) => {
  const unhandled: unknown[] = [];
  const guard = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", guard);
  t.after(() => process.off("unhandledRejection", guard));
  const held = heldMeasurer();
  const w = await diskUseWorld(t, {
    measure: held.measure,
    diskUseWaitMs: 30_000,
  });
  await w.task("Interrupted");
  const read = w.f.service.workspaceDiskUse()!;
  const settled = read.then(
    () => "resolved",
    () => "rejected",
  );
  while (held.state.calls === 0)
    await new Promise((resolve) => setTimeout(resolve, 5));
  await w.f.close();
  assert.equal(await settled, "rejected");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(unhandled, []);
});

test("a read after a pass reuses the pass's measurement", async (t) => {
  let calls = 0;
  const w = await diskUseWorld(t, {
    diskCapGb: 10,
    measure: async (roots) => {
      calls++;
      return new Map(roots.map((r) => [r.key, 2_000]));
    },
  });
  await w.task("Measured by the pass");
  await w.f.service.runWorkspaceMaintenance();
  assert.equal(calls, 1);
  const use = (await w.f.service.workspaceDiskUse())!;
  assert.deepEqual(
    use.workspaces.map((e) => e.bytes),
    [2_000],
  );
  assert.equal(calls, 1);
});

test("the operator read is schema-valid, totals measured bytes only, redacts excluded names and carries no paths", async (t) => {
  const unknown: string[] = [];
  const w = await diskUseWorld(t, {
    measure: async (roots) =>
      new Map(
        roots.map((r) => [r.key, unknown.includes(r.key) ? null : 3_000]),
      ),
  });
  const visible = await w.task("Visible title");
  const secret = await w.task("Canary title");
  const lost = await w.task("Unmeasured");
  unknown.push(lost.binding.workspaceId);
  w.domain.execute({
    type: "project.configure",
    actor: "operator",
    key: randomUUID(),
    projectId: w.projectId,
    expectedVersion: Number(w.domain.project(w.projectId).version),
    instructions: "Canary",
  });
  const api = new OperatorApi(w.f.service, [w.f.directory]);
  const read = await api.readWorkspaceDiskUse();
  workspaceDiskUseSchema.parse(read);
  const byTask = new Map(read.data.workspaces.map((e) => [e.taskId, e]));
  assert.equal(byTask.get(visible.taskId)?.taskTitle, "Visible title");
  assert.equal(byTask.get(visible.taskId)?.projectName, "Disk use");
  assert.match(byTask.get(secret.taskId)?.taskTitle ?? "", /\[redacted\]/);
  assert.deepEqual(byTask.get(visible.taskId)?.size, {
    state: "measured",
    bytes: 3_000,
  });
  assert.deepEqual(byTask.get(lost.taskId)?.size, { state: "unknown" });
  assert.deepEqual(read.data.total, { bytes: 6_000, measuring: 0, unknown: 1 });
  assert.equal(read.data.capBytes, null);
  const json = JSON.stringify(read);
  for (const path of [w.f.directory, visible.binding.path])
    assert.equal(json.includes(path), false, "no filesystem path");
  assert.equal(
    operatorRouteAuthority("GET", "/api/operator/workspace-disk-use"),
    "read",
  );
});

test("the operator read is unavailable once workspace maintenance has stopped", async (t) => {
  const w = await diskUseWorld(t);
  await w.task("Stopped");
  // biome-ignore lint/complexity/useLiteralKeys: stops only maintenance, as shutdown does first
  w.f.service["maintenance"]!.cancel();
  await assert.rejects(
    new OperatorApi(w.f.service, [w.f.directory]).readWorkspaceDiskUse(),
    (error) =>
      error instanceof OperatorApiError &&
      error.status === 503 &&
      error.code === "unavailable",
  );
});

test("a read that drops a cached size during a pass's walk leaves the pass's decisions intact", async (t) => {
  const clock = { at: Date.now() };
  let calls = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const w = await diskUseWorld(t, {
    diskCapGb: 10,
    now: () => clock.at,
    measure: async (roots) => {
      calls++;
      // The second walk is the pass's, held; the read's third reports nothing measurable.
      const call = calls;
      if (call === 2) await held;
      return new Map(roots.map((r) => [r.key, call === 3 ? null : 2_000]));
    },
  });
  const a = await w.task("Walked by the pass");
  const b = await w.task("Reused by the pass");
  const first = await w.f.service.runWorkspaceMaintenance();
  assert.equal(calls, 1);
  assert.equal(first?.usage, null);
  // Only A changes, so the next pass walks A and reuses B's cached size.
  clock.at += 14 * 60_000;
  w.turnEnded(a.binding, clock.at - 1_000);
  const pass = w.f.service.runWorkspaceMaintenance();
  // The read, past B's reuse window, walks B and drops it from the cache.
  while (calls < 2) await new Promise((resolve) => setTimeout(resolve, 5));
  clock.at += 2 * 60_000;
  const read = (await w.f.service.workspaceDiskUse())!;
  assert.equal(read.workspaces.find((e) => e.taskId === b.taskId)?.bytes, null);
  release();
  const report = await pass;
  assert.ok(report, "the pass finished instead of failing");
  assert.equal(report.usage, null);
});

test("an unknown size that finished after the wait is reported by the next read, which still walks again", async (t) => {
  let calls = 0;
  const w = await diskUseWorld(t, {
    diskUseWaitMs: 20,
    measure: async (roots) => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 100));
      return new Map(roots.map((r) => [r.key, null]));
    },
  });
  await w.task("Slow and unreadable");
  const first = (await w.f.service.workspaceDiskUse())!;
  assert.deepEqual(
    first.workspaces.map((e) => e.bytes),
    ["measuring"],
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  const second = (await w.f.service.workspaceDiskUse())!;
  assert.deepEqual(
    second.workspaces.map((e) => e.bytes),
    [null],
  );
  assert.equal(calls, 2, "an unknown size is still walked again");
});
