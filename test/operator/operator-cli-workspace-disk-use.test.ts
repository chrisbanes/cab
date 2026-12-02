import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { workspaceDiskUseSchema } from "../../src/operator/workspace-disk-use.js";
import { startCliOperator } from "../fixtures/operator-cli.js";

test("workspace list prints each workspace's size and age and a total that names unknown sizes", async (t) => {
  const unknown: string[] = [];
  const o = await startCliOperator(t, {
    service: {
      supervisor: { observationMs: 50 },
      maintenancePass: {
        every: () => () => {},
        measure: async (roots) =>
          new Map(
            roots.map((r) => [
              r.key,
              unknown.includes(r.key) ? null : 1_500_000_000,
            ]),
          ),
      },
    },
  });
  const { s } = o;
  const measured = await s.f.service.provisionTask(s.taskId, []);
  const otherId = randomUUID();
  o.d.execute({
    type: "task.create",
    actor: "operator",
    key: randomUUID(),
    projectId: s.projectId,
    taskId: otherId,
    title: "Unmeasurable",
    outcome: "O",
  });
  unknown.push((await s.f.service.provisionTask(otherId, [])).workspaceId);

  let r = await o.h.run(["workspace", "list", "--connection", "ro"]);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /TASK\s+TITLE\s+SIZE\s+LAST TURN/);
  assert.match(
    r.out,
    new RegExp(`${s.taskId}\\s+Inspect me\\s+1\\.5 GB\\s+No ended turn`),
  );
  assert.match(r.out, new RegExp(`${otherId}\\s+Unmeasurable\\s+Unknown`));
  assert.match(
    r.out,
    /Total 1\.5 GB, excluding 1 workspace that could not be measured/,
  );

  r = await o.h.run([
    "workspace",
    "list",
    "--connection",
    "ro",
    "--output",
    "json",
  ]);
  assert.equal(r.code, 0, r.out + r.err);
  const data = workspaceDiskUseSchema.shape.data.parse(r.json().data);
  const byTask = new Map(data.workspaces.map((w) => [w.taskId, w]));
  assert.deepEqual(byTask.get(s.taskId)?.size, {
    state: "measured",
    bytes: 1_500_000_000,
  });
  assert.equal(byTask.get(s.taskId)?.workspaceId, measured.workspaceId);
  assert.deepEqual(byTask.get(otherId)?.size, { state: "unknown" });
  assert.deepEqual(data.total, {
    bytes: 1_500_000_000,
    measuring: 0,
    unknown: 1,
  });

  // The route takes no query, and a read credential may call it.
  assert.equal(
    (await s.sessionGet("/api/operator/workspace-disk-use?x=1")).status,
    400,
  );
  const { token } = await s.issue("read", "disk-use-read");
  assert.equal(
    (await s.bearer(token, "/api/operator/workspace-disk-use")).status,
    200,
  );
});

test("workspace list shows workspaces still measuring and leaves them out of the total", async (t) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  const o = await startCliOperator(t, {
    service: {
      supervisor: { observationMs: 50 },
      maintenancePass: {
        every: () => () => {},
        diskUseWaitMs: 50,
        measure: async (roots) => {
          await held;
          return new Map(roots.map((r) => [r.key, 1_000]));
        },
      },
    },
  });
  await o.s.f.service.provisionTask(o.s.taskId, []);
  const r = await o.h.run(["workspace", "list", "--connection", "ro"]);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, new RegExp(`${o.s.taskId}\\s+Inspect me\\s+Measuring…`));
  assert.match(r.out, /Total 0\.0 KB, excluding 1 workspace still measuring/);
  assert.match(r.out, /run `workspace list` again/);
});
