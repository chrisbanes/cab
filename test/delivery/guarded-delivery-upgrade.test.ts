import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  absentBranchHead,
  type RuntimeDeliveryCaller,
} from "../../src/core/delivery.js";
import { OperatorApi } from "../../src/standalone/operator-api.js";
import {
  createReleaseDeliveryFixture,
  until,
} from "../fixtures/delivery-integration.js";
import {
  recordLegacyAction,
  recordLegacyBinding,
} from "../fixtures/legacy-delivery-action.js";

/** An agent action left in `state` by the build before agents delivered themselves. */
function agentAction(
  caller: RuntimeDeliveryCaller,
  state: "prepared" | "uncertain" | "confirmed-failure",
  retryable = false,
) {
  const operationId = randomUUID();
  return {
    operationId,
    record: {
      operationId,
      request: {
        operationId,
        action: {
          kind: "issue.comment",
          target: { repositoryId: "R1", number: 1, nodeId: "I1" },
          body: "Left over",
        },
      },
      binding: caller,
      policyVersion: 1,
      state,
      attempts: state === "prepared" ? 0 : 1,
      beforeState: state === "prepared" ? null : {},
      observation:
        state === "prepared"
          ? null
          : {
              state,
              reason: "provider-effect-unproved",
              receipt: null,
              ...(retryable ? { retryable } : {}),
            },
      createdAt: 1,
      updatedAt: 1,
    },
  };
}

test("upgrading turns a guarded PR binding into an agent-owned change request cab keeps following, and settles every unfinished agent action", async () => {
  const f = await createReleaseDeliveryFixture();
  try {
    f.linkRepository();
    // The agent registers its PR, which is then left as the guarded path left it: a binding, no request.
    await f.register();
    const store = f.service.delivery();
    const observation = store.changeRequests(f.taskId)[0]?.observation;
    assert.ok(observation);
    const assignment = f.service.domain().assignments(f.taskId)[0];
    assert.ok(assignment);
    const caller: RuntimeDeliveryCaller = {
      projectId: f.projectId,
      taskId: f.taskId,
      taskVersion: Number(f.service.domain().task(f.taskId).version),
      assignmentId: String(assignment.id),
      assignmentVersion: Number(assignment.version),
      workId: "legacy-work",
      workRevision: 1,
      conversationRevision: 1,
    };
    f.seedPersistedState((db) => {
      db.prepare("DELETE FROM delivery_change_requests").run();
      recordLegacyBinding(db, caller, observation, caller.assignmentId);
    });
    // Task branches with a recorded outside head, which nothing could clear after the upgrade: this
    // task's, and another task's that never had a binding.
    const otherTaskId = randomUUID();
    f.service.domain().execute({
      type: "task.create",
      actor: "operator",
      key: randomUUID(),
      projectId: f.projectId,
      taskId: otherTaskId,
      title: "Other",
      outcome: "Other outcome",
      ready: false,
    });
    // Task branches an earlier build assigned, each with a recorded outside head.
    f.seedPersistedState((db) => {
      for (const taskId of [f.taskId, otherTaskId])
        db.prepare(
          "INSERT INTO delivery_task_branches VALUES (?,?,?,NULL,?,1)",
        ).run(taskId, "R1", `cab/${taskId}`, "5".repeat(40));
    });
    const prepared = agentAction(caller, "prepared"),
      uncertain = agentAction(caller, "uncertain"),
      retryable = agentAction(caller, "confirmed-failure", true);
    f.seedPersistedState((db) => {
      for (const a of [prepared, uncertain, retryable])
        db.prepare("INSERT INTO delivery_actions VALUES (?,?,?,?)").run(
          a.operationId,
          f.taskId,
          "0".repeat(64),
          JSON.stringify(a.record),
        );
      // As a database from before the upgrade: the conversion has not run.
      db.prepare(
        "DELETE FROM delivery_migrations WHERE migrationId='guarded-bindings-agent-owned-v1'",
      ).run();
    });
    await f.terminal(1);
    await f.reopen();

    const upgraded = f.service.delivery();
    // The binding is history only the delivery view reads; the request is followed as the agent's own.
    assert.equal(upgraded.delivery(f.taskId), null);
    assert.equal(upgraded.delivery(f.taskId, true)?.converted, true);
    assert.equal(
      upgraded.publicTask(f.taskId).binding?.observation.number,
      observation.number,
    );
    const requests = upgraded.changeRequests(f.taskId);
    assert.deepEqual(
      requests.map((r) => [r.observation.repositoryId, r.observation.number]),
      [["R1", 7]],
    );
    // Every unfinished agent action is settled and never sent.
    for (const a of [prepared, uncertain, retryable]) {
      const record = upgraded.action(a.operationId);
      assert.equal(record.state, "confirmed-failure", a.operationId);
      assert.equal(record.observation?.reason, "agent-delivery-removed");
    }
    assert.deepEqual(upgraded.actionBlockers(f.taskId), []);
    for (const taskId of [f.taskId, otherTaskId])
      assert.equal(
        f.readDb(
          (db) =>
            (
              db
                .prepare(
                  "SELECT outsideHeadSha FROM delivery_task_branches WHERE taskId=?",
                )
                .get(taskId) as { outsideHeadSha: string | null }
            ).outsideHeadSha,
        ),
        null,
      );
    assert.equal(f.scripted.state.commentWrites, 0);
    // cab keeps reading the request: a failed check is a new fact.
    const revision = requests[0]!.revision;
    f.scripted.state.check = "failure";
    await f.service.refreshGitHub();
    await until(
      () =>
        (f.service.delivery().changeRequests(f.taskId)[0]?.revision ?? 0) >
        revision,
      "the converted request is read again",
    );
  } finally {
    await f.close();
  }
});

test("a task reopened after its guarded PR merged stays open after the upgrade, its request kept as merged history", async () => {
  const f = await createReleaseDeliveryFixture();
  try {
    f.linkRepository();
    await f.register();
    const store = f.service.delivery();
    const observation = store.changeRequests(f.taskId)[0]?.observation;
    const assignment = f.service.domain().assignments(f.taskId)[0];
    assert.ok(observation && assignment);
    f.seedPersistedState((db) => {
      db.prepare("DELETE FROM delivery_change_requests").run();
      db.prepare(
        "DELETE FROM delivery_migrations WHERE migrationId='guarded-bindings-agent-owned-v1'",
      ).run();
    });
    // The PR merged and the operator reopened the task: its binding still shows the merge.
    f.seedPersistedState((db) =>
      recordLegacyBinding(
        db,
        {
          projectId: f.projectId,
          taskId: f.taskId,
          taskVersion: Number(f.service.domain().task(f.taskId).version),
          assignmentId: String(assignment.id),
          assignmentVersion: Number(assignment.version),
          workId: "legacy-work",
          workRevision: 1,
          conversationRevision: 1,
        },
        { ...observation, state: "MERGED", merged: true },
        String(assignment.id),
      ),
    );
    f.scripted.state.merged = true;
    await f.terminal(1);
    await f.reopen();
    const [request] = f.service.delivery().changeRequests(f.taskId);
    assert.equal(request?.observation.state, "MERGED");
    assert.equal(request?.settled, true);
    await f.service.refreshGitHub();
    assert.equal(f.service.domain().task(f.taskId).state, "open");
    const view = (await new OperatorApi(f.service).readTask(f.taskId)).data
      .delivery?.changeRequests;
    assert.deepEqual(
      view?.map((r) => [r.number, r.state]),
      [[7, "MERGED"]],
    );
  } finally {
    await f.close();
  }
});

test("an outside head or deleted task branch never holds completion, with or without a change request", async () => {
  const f = await createReleaseDeliveryFixture();
  try {
    f.linkRepository();
    const store = f.service.delivery();
    f.seedPersistedState((db) =>
      db
        .prepare(
          "INSERT INTO delivery_task_branches VALUES (?,?,?,NULL,NULL,1)",
        )
        .run(f.taskId, "R1", `cab/${f.taskId}`),
    );
    const outside = (head: string) =>
      f.seedPersistedState((db) =>
        db
          .prepare(
            "UPDATE delivery_task_branches SET outsideHeadSha=? WHERE taskId=?",
          )
          .run(head, f.taskId),
      );
    const holds = () =>
      store.completionBlockers(f.taskId).includes("task-branch-outside-change");
    // With no change request, nothing at all holds completion.
    for (const head of ["5".repeat(40), absentBranchHead]) {
      outside(head);
      assert.deepEqual(store.completionBlockers(f.taskId), [], head);
    }
    // A merged, then a closed, registered request: the branch still holds nothing.
    await f.register();
    for (const state of ["merged", "closed"] as const) {
      f.scripted.state[state] = true;
      await f.service.refreshGitHub();
      assert.equal(holds(), false, state);
    }
  } finally {
    await f.close();
  }
});

test("a converted task's confirmed pr.create of its bound PR is not reported as unregistered; another PR still is", async () => {
  const f = await createReleaseDeliveryFixture();
  try {
    f.linkRepository();
    await f.register();
    const store = f.service.delivery();
    const observation = store.changeRequests(f.taskId)[0]?.observation;
    const assignment = f.service.domain().assignments(f.taskId)[0];
    assert.ok(observation && assignment);
    const caller: RuntimeDeliveryCaller = {
      projectId: f.projectId,
      taskId: f.taskId,
      taskVersion: Number(f.service.domain().task(f.taskId).version),
      assignmentId: String(assignment.id),
      assignmentVersion: Number(assignment.version),
      workId: "legacy-work",
      workRevision: 1,
      conversationRevision: 1,
    };
    // An earlier build's confirmed create of the PR its binding then held, converted at the upgrade.
    const created = (number: number, nodeId: string) =>
      f.seedPersistedState((db) =>
        recordLegacyAction(
          db,
          randomUUID(),
          caller,
          {
            kind: "pr.create",
            target: {
              repositoryId: observation.repositoryId,
              baseRef: observation.baseRef,
              headRef: observation.headRef,
              expectedHeadSha: observation.headSha,
            },
            title: "Change",
            body: "",
            draft: false,
          },
          null,
          { nodeId, number, headSha: observation.headSha },
        ),
      );
    f.seedPersistedState((db) => {
      db.prepare("DELETE FROM delivery_change_requests").run();
      recordLegacyBinding(db, caller, observation, caller.assignmentId);
      db.prepare(
        "DELETE FROM delivery_migrations WHERE migrationId='guarded-bindings-agent-owned-v1'",
      ).run();
    });
    created(observation.number, observation.nodeId);
    await f.terminal(1);
    await f.reopen();
    const upgraded = f.service.delivery();
    assert.equal(upgraded.delivery(f.taskId), null);
    assert.equal(upgraded.unregisteredPr(f.taskId), null);
    // A create of a PR neither the binding nor a registered request covers is still named.
    created(99, "P99");
    assert.match(
      upgraded.unregisteredPr(f.taskId) ?? "",
      /Created PR #99 .* is not this task's delivery/,
    );
  } finally {
    await f.close();
  }
});
