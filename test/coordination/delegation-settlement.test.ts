import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  CoordinationStore,
  type CoordinationCall,
} from "../../src/core/coordination.js";
import {
  DelegatesUnfinishedError,
  delegationRemovedReason,
} from "../../src/core/delegate-withdrawal.js";
import { DomainStore, type DomainCommand } from "../../src/core/domain.js";
import { Store } from "../../src/core/store.js";
import { ExecutionState } from "../../src/standalone/state.js";

const projectId = "10000000-0000-4000-8000-000000000001";
const taskA = "20000000-0000-4000-8000-000000000001";
const taskB = "20000000-0000-4000-8000-000000000002";
const leadProfile = "30000000-0000-4000-8000-000000000001";
const workerProfile = "30000000-0000-4000-8000-000000000002";
let sequence = 0;
const nextId = (prefix = "50000000-0000-4000-8000-") =>
  `${prefix}${String(++sequence).padStart(12, "0")}`;
type WithoutKey<T> = T extends unknown ? Omit<T, "key"> : never;

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "cab-withdrawal-"));
  const db = new DatabaseSync(join(directory, "coordination.sqlite"));
  db.exec("PRAGMA foreign_keys = ON");
  new Store(db).ensureHost("test");
  const domain = new DomainStore(db);
  domain.migrate();
  const state = new ExecutionState(db);
  const coordination = new CoordinationStore(
    db,
    domain,
    (workId) => state.isNeverAdmittedRefusedAssignmentWork(workId),
    undefined,
    (workId) => state.refusedBeforeStart(workId),
  );
  coordination.migrate();
  const run = (command: WithoutKey<DomainCommand>) =>
    domain.execute({ ...command, key: nextId() } as DomainCommand);
  for (const [profileId, name] of [
    [leadProfile, "Lead"],
    [workerProfile, "Worker"],
  ] as const)
    run({
      type: "profile.create",
      actor: "operator",
      profileId,
      name,
      instructions: name,
      capabilities: "code",
    });
  run({
    type: "project.create",
    actor: "operator",
    projectId,
    name: "Withdrawal test",
    leadProfileId: leadProfile,
  });
  for (const [index, taskId] of [taskA, taskB].entries()) {
    run({
      type: "task.create",
      actor: "operator",
      projectId,
      taskId,
      title: `Task ${index}`,
      outcome: "Deliver",
      ready: true,
    });
    run({
      type: "project.configure",
      actor: "operator",
      projectId,
      expectedVersion: index + 1,
      paused: false,
    });
  }
  run({
    type: "permitted-agents.configure",
    actor: "operator",
    projectId,
    expectedVersion: 1,
    candidateProfileIds: [workerProfile],
  });
  const leadA = String(domain.ensureLeadAssignment(taskA)?.id);
  const leadB = String(domain.ensureLeadAssignment(taskB)?.id);

  /** A running turn bound to the assignment, as the service records one. */
  function addWork(assignmentId: string, name: string) {
    const assignment = domain.assignment(assignmentId);
    const workId = `work-${name}`;
    db.prepare(
      "INSERT INTO execution_intents (id, workId, prompt, workspace, state, reason, threadId, turnId, accountType, sandbox, approval) " +
        "VALUES (?, ?, 'work', '/tmp/work', 'running', NULL, ?, ?, 'chatgpt', 'workspaceWrite', 'never')",
    ).run(nextId(), workId, `thread-${name}`, `turn-${name}`);
    state.bindTask(workId, {
      taskId: String(assignment.taskId),
      assignmentId,
      assignmentVersion: Number(assignment.version),
      instructionsRevision: Number(assignment.instructionsRevision),
      profileRevision: Number(assignment.profileRevision),
    });
    const binding = db
      .prepare(
        "SELECT conversationRevision FROM task_execution_bindings WHERE workId = ?",
      )
      .get(workId) as { conversationRevision: number };
    db.prepare(
      "INSERT INTO task_work_revisions (workId, assignmentId, conversationRevision, workRevision) SELECT ?, ?, ?, COALESCE(MAX(workRevision),0)+1 FROM task_work_revisions WHERE assignmentId=? AND conversationRevision=?",
    ).run(
      workId,
      assignmentId,
      binding.conversationRevision,
      assignmentId,
      binding.conversationRevision,
    );
    db.prepare(
      "INSERT INTO execution_pending_effects (workId, effectKey, state, reason) VALUES (?, 'assignment-result', 'pending', 'Assignment result has not been committed')",
    ).run(workId);
    db.prepare(
      "UPDATE domain_assignments SET state = 'running' WHERE id = ?",
    ).run(assignmentId);
    return workId;
  }

  function delegate(requesterAssignmentId: string, taskId = taskA) {
    const assignmentId = nextId("40000000-0000-4000-8000-");
    run({
      type: "assignment.create",
      actor: "agent",
      projectId,
      taskId,
      assignmentId,
      profileId: workerProfile,
      brief: "Delegated work",
      resultDestination: "requester",
      requesterAssignmentId,
    });
    return assignmentId;
  }

  /** An interrupted turn that was reconciled with no live execution left. */
  function reconciled(assignmentId: string, name: string) {
    const workId = addWork(assignmentId, name);
    db.prepare(
      "UPDATE execution_intents SET state = 'reconciled' WHERE workId = ?",
    ).run(workId);
    db.prepare(
      "UPDATE execution_pending_effects SET state = 'settled' WHERE workId = ?",
    ).run(workId);
    return workId;
  }

  const leadWork = addWork(leadA, "lead");
  const call = (
    tool: string,
    args: Record<string, unknown>,
    callId = nextId("call-"),
    name = "lead",
  ): CoordinationCall => ({
    threadId: `thread-${name}`,
    turnId: `turn-${name}`,
    callId,
    tool,
    arguments: args,
  });
  const leadReport = (callId = nextId("call-")) =>
    coordination.recordResult(
      call("cab_report_result", { summary: "Lead done" }, callId),
    );
  /** One settlement pass over every task; returns how many delegates remain open. */
  const settle = () => coordination.settleOpenDelegates(() => true);
  return {
    db,
    domain,
    coordination,
    leadA,
    leadB,
    leadWork,
    addWork,
    delegate,
    reconciled,
    call,
    leadReport,
    settle,
    close() {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

const notices = (f: ReturnType<typeof fixture>, recipient: string) =>
  f.coordination
    .pendingEvents(recipient)
    .filter((event) => event.eventType === "delegate-withdrawn")
    .map((event) => JSON.parse(event.payload) as { message: string });

test("cab withdraws an idle delegate and tells its lead, which no longer waits on it", () => {
  const f = fixture();
  try {
    const delegateId = f.delegate(f.leadA);
    assert.throws(() => f.leadReport(), DelegatesUnfinishedError);
    const before = f.domain.assignment(delegateId);
    assert.equal(f.settle(), 0);
    const after = f.domain.assignment(delegateId);
    assert.equal(after.state, "withdrawn");
    assert.equal(after.version, Number(before.version) + 1);
    const record = f.coordination.assignmentWithdrawal(delegateId);
    assert.equal(record?.actor, "cab");
    assert.equal(record?.leadAssignmentId, f.leadA);
    assert.equal(record?.priorState, "pending");
    assert.equal(record?.reason, delegationRemovedReason);
    assert.deepEqual(notices(f, f.leadA), [
      {
        message: `cab withdrew delegate ${delegateId}: ${delegationRemovedReason}`,
        assignmentId: delegateId,
        reason: delegationRemovedReason,
      },
    ]);
    // The lead reads the notice on its next turn; no delegate holds back its report now.
    assert.throws(() => f.leadReport(), /inbox events remain undelivered/);
    assert.equal(f.settle(), 0, "a second pass finds nothing to settle");
  } finally {
    f.close();
  }
});

test("a delegate with live work stays open until its work ends, then cab withdraws it", () => {
  const f = fixture();
  try {
    const delegateId = f.delegate(f.leadA);
    const workId = f.addWork(delegateId, "live");
    assert.equal(f.settle(), 1);
    assert.equal(f.domain.assignment(delegateId).state, "running");
    assert.deepEqual(notices(f, f.leadA), []);
    f.db
      .prepare(
        "UPDATE execution_intents SET state = 'reconciled' WHERE workId = ?",
      )
      .run(workId);
    f.db
      .prepare(
        "UPDATE execution_pending_effects SET state = 'settled' WHERE workId = ?",
      )
      .run(workId);
    assert.equal(f.settle(), 0);
    assert.equal(f.domain.assignment(delegateId).state, "withdrawn");
    assert.equal(
      f.coordination.assignmentWithdrawal(delegateId)?.priorState,
      "running",
    );
  } finally {
    f.close();
  }
});

test("nested delegates are withdrawn deepest first in one pass, and completed ones stay as they are", () => {
  const f = fixture();
  try {
    const parent = f.delegate(f.leadA);
    const child = f.delegate(parent);
    const done = f.delegate(f.leadA);
    f.db
      .prepare("UPDATE domain_assignments SET state = 'completed' WHERE id = ?")
      .run(done);
    assert.equal(f.settle(), 0);
    assert.equal(f.domain.assignment(parent).state, "withdrawn");
    assert.equal(f.domain.assignment(child).state, "withdrawn");
    assert.equal(f.domain.assignment(done).state, "completed");
    assert.equal(f.domain.assignment(f.leadA).state, "running");
    // The child's notice went to its withdrawn parent, so it waits for no one.
    assert.deepEqual(f.coordination.pendingEvents(parent), []);
    assert.deepEqual(
      notices(f, f.leadA).map((notice) => notice.message),
      [`cab withdrew delegate ${parent}: ${delegationRemovedReason}`],
    );
  } finally {
    f.close();
  }
});

test("a task whose project is not writable keeps its delegates until it is", () => {
  const f = fixture();
  try {
    const delegateId = f.delegate(f.leadA);
    assert.equal(
      f.coordination.settleOpenDelegates(() => false),
      1,
    );
    assert.equal(f.domain.assignment(delegateId).state, "pending");
    assert.equal(f.settle(), 0);
    assert.equal(f.domain.assignment(delegateId).state, "withdrawn");
  } finally {
    f.close();
  }
});

test("the report refusal says cab withdraws an idle delegate", () => {
  const f = fixture();
  try {
    const idle = f.delegate(f.leadA);
    const error = (() => {
      try {
        f.leadReport();
      } catch (caught) {
        return caught;
      }
      assert.fail("report was not refused");
    })();
    assert.ok(error instanceof DelegatesUnfinishedError);
    assert.equal(
      (error as Error).message.split("\n")[1],
      `- ${idle.slice(0, 8)} pending; no live execution; cab withdraws it shortly`,
    );
  } finally {
    f.close();
  }
});

function revivedChildOfCompletedParent(f: ReturnType<typeof fixture>) {
  const parent = f.delegate(f.leadA);
  const child = f.delegate(parent);
  f.addWork(child, "revived");
  const { result } = f.coordination.recordResult(
    f.call(
      "cab_report_result",
      { summary: "Child done" },
      undefined,
      "revived",
    ),
  );
  f.db
    .prepare(
      "UPDATE execution_intents SET state = 'completed' WHERE workId = ?",
    )
    .run("work-revived");
  f.db
    .prepare(
      "UPDATE execution_pending_effects SET state = 'settled' WHERE workId = ?",
    )
    .run("work-revived");
  // The child's result reaches its parent's turn before the parent completes.
  const parentWork = f.addWork(parent, "parent");
  assert.ok(f.coordination.bindDeliveryBatch(parent, parentWork));
  f.coordination.completeDeliveryBatch(parentWork);
  f.db
    .prepare(
      "UPDATE execution_intents SET state = 'completed' WHERE workId = ?",
    )
    .run(parentWork);
  f.db
    .prepare(
      "UPDATE execution_pending_effects SET state = 'settled' WHERE workId = ?",
    )
    .run(parentWork);
  f.db
    .prepare(
      "UPDATE domain_assignments SET state = 'completed' WHERE id IN (?, ?)",
    )
    .run(parent, child);
  f.coordination.requestFollowUp(
    f.call("cab_request_follow_up", {
      resultId: result.resultId,
      instructions: "Revise it",
    }),
  );
  assert.equal(f.domain.assignment(child).state, "pending");
  return { parent, child };
}

test("a delegate whose requester completed is withdrawn and the running lead is told instead", () => {
  const f = fixture();
  try {
    const { parent, child } = revivedChildOfCompletedParent(f);
    assert.equal(f.settle(), 0);
    assert.equal(f.domain.assignment(child).state, "withdrawn");
    assert.deepEqual(f.coordination.pendingEvents(parent), []);
    const [notice] = notices(f, f.leadA);
    assert.match(
      String(notice?.message),
      new RegExp(`withdrew delegate ${child} \\(requested by ${parent}\\)`),
    );
  } finally {
    f.close();
  }
});
