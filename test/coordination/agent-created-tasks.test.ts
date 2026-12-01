import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { rootTaskCap } from "../../src/core/domain.js";
import { OperatorApi } from "../../src/standalone/operator-api.js";
import { createOperatorFixture } from "../fixtures/operator-web.js";
import { until } from "../fixtures/until.js";

type Fixture = Awaited<ReturnType<typeof createOperatorFixture>>;

async function project(f: Fixture, globalLimit: number) {
  const domain = f.service.domain();
  const run = (body: Record<string, unknown>) =>
    domain.execute({ key: randomUUID(), actor: "operator", ...body } as never);
  const lead = randomUUID(),
    worker = randomUUID(),
    projectId = randomUUID(),
    rootTaskId = randomUUID();
  for (const [profileId, name] of [
    [lead, "Lead"],
    [worker, "Worker"],
  ])
    run({
      type: "profile.create",
      profileId,
      name,
      instructions: "Work",
      capabilities: "work",
    });
  run({
    type: "project.create",
    projectId,
    name: `Agent-created ${projectId}`,
    leadProfileId: lead,
  });
  run({
    type: "permitted-agents.configure",
    projectId,
    expectedVersion: 1,
    candidateProfileIds: [worker],
  });
  run({
    type: "project.configure",
    projectId,
    expectedVersion: 1,
    paused: false,
  });
  await f.service.configureCapacity({
    key: randomUUID(),
    minimumLeadSlots: 0,
    globalLimit,
  });
  run({
    type: "task.create",
    projectId,
    taskId: rootTaskId,
    title: "Root",
    outcome: "ROOT_BRIEF",
    ready: true,
  });
  return { domain, projectId, worker, rootTaskId };
}

/** The identity of the task's running turn, once its agent is in one. */
async function runningTurn(f: Fixture, taskId: string) {
  let found: { threadId: string; turnId: string } | undefined;
  await until(() => {
    const lead = f.service
      .domain()
      .leadBindings()
      .find((binding) => binding.taskId === taskId);
    const work = f.service
      .list()
      .find(
        (w) =>
          w.state === "running" &&
          lead &&
          w.workId.includes(String(lead.assignmentId)),
      );
    if (work?.threadId && work.turnId)
      found = { threadId: work.threadId, turnId: work.turnId };
    return found;
  }, `running turn of ${taskId}`);
  return found!;
}

test("an agent splits its task into a Ready task for a permitted agent and resumes with its result", async () => {
  const f = await createOperatorFixture();
  try {
    const { domain, worker, rootTaskId } = await project(f, 2);
    await until(() => f.runtime.hasPending(1));
    const root = await runningTurn(f, rootTaskId);
    const call = (callId: string, tool: string, args: unknown) =>
      f.runtime.callTool({ ...root, callId, tool, arguments: args as never });

    const unknown = await call("unknown-agent", "cab_create_task", {
      title: "Part",
      outcome: "Do part",
      agent: "Nobody",
    });
    assert.equal(unknown.success, false);
    assert.match(unknown.text, /Name one of: Lead, Worker/);

    const created = await call("create", "cab_create_task", {
      title: "Part",
      outcome: "PART_BRIEF",
      agent: "worker",
    });
    assert.equal(created.success, true, created.text);
    const partId = /Created task ([0-9a-f-]{36})/.exec(created.text)![1]!;
    assert.deepEqual(
      await call("create", "cab_create_task", {
        title: "Part",
        outcome: "PART_BRIEF",
        agent: "worker",
      }),
      created,
      "a replayed call creates nothing more",
    );
    assert.equal(Number(domain.task(partId).ready), 1);
    assert.equal(domain.taskAgentId(partId), worker);
    assert.equal(domain.rootTaskOf(partId), rootTaskId);
    assert.equal(domain.createdBeneath(rootTaskId), 1);

    const added = await call("block", "cab_add_dependency", {
      taskId: rootTaskId,
      blockerTaskId: partId,
    });
    assert.equal(added.success, true, added.text);
    const lift = await call("unblock", "cab_remove_dependency", {
      taskId: rootTaskId,
      blockerTaskId: partId,
    });
    assert.equal(lift.success, false);
    assert.match(lift.text, /cannot remove a blocker from its own task/);
    assert.deepEqual(domain.dependencies(rootTaskId), [partId]);
    f.runtime.complete(1);

    // The created task is admitted like any other; the blocked root waits.
    await until(() => f.runtime.hasPending(2), "the part's turn");
    assert.match(f.runtime.prompts[1]!, /PART_BRIEF/);
    const part = await runningTurn(f, partId);
    const report = await f.runtime.callTool({
      ...part,
      callId: "part-result",
      tool: "cab_report_result",
      arguments: { summary: "PART_RESULT_SENTINEL" },
    });
    assert.equal(report.success, true, report.text);
    const complete = await f.runtime.callTool({
      ...part,
      callId: "part-complete",
      tool: "cab_request_completion",
      arguments: {
        reviewedResultIds: f.service
          .coordinationView()
          .readTask(partId)
          .results.map((r) => r.resultId),
      },
    });
    assert.equal(complete.success, true, complete.text);
    assert.equal(f.runtime.hasPending(3), false);
    f.runtime.complete(2);
    await until(() => domain.task(partId).state === "done", "part done");

    await until(() => f.runtime.hasPending(3), "the root resumes");
    const resumed = f.runtime.prompts[2]!;
    assert.match(resumed, /blockers-done/);
    assert.match(resumed, /PART_RESULT_SENTINEL/);
    assert.ok(resumed.includes(partId));
    f.runtime.complete(3);
  } finally {
    await f.close();
  }
});

test("creation beneath a root task stops at the cap and asks the operator on the root", async () => {
  const f = await createOperatorFixture();
  try {
    const { domain, projectId, rootTaskId } = await project(f, 1);
    await until(() => f.runtime.hasPending(1));
    const root = await runningTurn(f, rootTaskId);
    const create = (callId: string) =>
      f.runtime.callTool({
        ...root,
        callId,
        tool: "cab_create_task",
        arguments: { title: callId, outcome: "Do it" },
      });
    const first = await create("first");
    assert.equal(first.success, true, first.text);
    const childId = /Created task ([0-9a-f-]{36})/.exec(first.text)![1]!;
    // The child's own agent creates the rest; they count toward the same root.
    for (let n = 1; n < rootTaskCap; n++)
      domain.execute({
        type: "task.create",
        key: randomUUID(),
        actor: "agent",
        agentTaskId: childId,
        projectId,
        taskId: randomUUID(),
        title: `Grandchild ${n}`,
        outcome: "Do it",
        ready: true,
      });
    assert.equal(domain.createdBeneath(rootTaskId), rootTaskCap);
    assert.equal(domain.createdBeneath(childId), 0);

    const refused = await create("over-cap");
    assert.equal(refused.success, false);
    assert.match(refused.text, /Creation cap reached/);
    assert.equal(domain.createdBeneath(rootTaskId), rootTaskCap);
    assert.ok(
      f.service
        .inboxConditions(rootTaskId)
        .some((c) => c.code === "creation-cap-reached"),
    );
    f.service.reconcileInbox();
    assert.ok(
      f.service
        .inboxLifecycle()
        .rows(rootTaskId)
        .some(
          (row) =>
            row.kind === "intervention" &&
            row.status === "actionable" &&
            JSON.parse(row.dataJson).code === "creation-cap-reached",
        ),
    );
    // The root's Needs you row leads with the request; dismissing it takes the root out.
    const api = new OperatorApi(f.service, [f.directory]);
    const tabOf = async () =>
      (await api.readTaskListPage()).data.tasks.find((t) => t.id === rootTaskId)
        ?.inboxTab;
    assert.equal(await tabOf(), "needs-you");
    const request = (await api.readInbox()).data.items.find(
      (i) => "taskId" in i && i.taskId === rootTaskId,
    );
    assert.ok(request && request.kind === "intervention");
    assert.equal(request.attentionCode, "creation-cap-reached");
    assert.match(request.reason ?? "", /most items allowed/);
    assert.equal(request.dismissible, true);
    await api.execute({
      type: "inbox.dismiss",
      key: randomUUID(),
      itemId: request.id,
      expectedRevision: request.lifecycle!.revision,
    });
    assert.equal(await tabOf(), "in-progress");
    f.runtime.complete(1);
  } finally {
    await f.close();
  }
});
