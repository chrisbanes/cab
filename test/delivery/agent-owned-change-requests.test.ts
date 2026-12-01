import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { OperatorApi } from "../../src/standalone/operator-api.js";
import {
  createReleaseDeliveryFixture,
  until,
} from "../fixtures/delivery-integration.js";
import { gitlabWorld, repositoryId } from "../fixtures/gitlab-delivery.js";
import {
  gitLabDiscussion,
  gitLabMergeRequest,
} from "../fixtures/gitlab-remote.js";

/** A local task whose project links R1 and grants cab no code-host actions on it. */
async function githubAgentOwned() {
  const f = await createReleaseDeliveryFixture("reviewable-pr", {}, true);
  f.grant();
  f.linkRepository();
  return f;
}

/** The change request the task's agent opened as PR #7 on R1. */
const githubIdentity = (f: Awaited<ReturnType<typeof githubAgentOwned>>) => ({
  repositoryId: "R1",
  prNumber: 7,
  expectedPrNodeId: "P7",
  expectedHeadSha: f.scripted.state.head,
});

test("on GitHub an agent registers its own pull request, is woken by a failed check, and completes once it merged", async () => {
  const f = await githubAgentOwned();
  try {
    const unlinked = await f.call("cab_register_pr", {
      ...githubIdentity(f),
      repositoryId: "R9",
    });
    assert.equal(unlinked.success, false);
    assert.match(
      unlinked.text,
      /not one of this project's linked repositories/,
    );
    const registered = await f.call("cab_register_pr", githubIdentity(f));
    assert.equal(registered.success, true, registered.text);
    // The agent-owned path keeps no guarded binding.
    assert.equal(f.service.delivery().delivery(f.taskId), null);
    // The task's delivery view lists it.
    const view = (await new OperatorApi(f.service).readTask(f.taskId)).data
      .delivery?.changeRequests;
    assert.deepEqual(
      view?.map((r) => [r.number, r.state, r.withdrawn]),
      [[7, "OPEN", false]],
    );
    assert.deepEqual(
      f.service
        .delivery()
        .changeRequests(f.taskId)
        .map((r) => [r.observation.repositoryId, r.observation.number]),
      [["R1", 7]],
    );
    const held = await f.call("cab_request_completion", {
      reviewedResultIds: [],
    });
    assert.equal(held.success, false);
    assert.match(held.text, /change-request-open/);
    await f.terminal(1);

    f.scripted.state.check = "failure";
    await f.service.refreshGitHub();
    await f.waitTurn(2);
    assert.match(
      f.runtime.prompts.join("\n"),
      /Change request #7 in repository R1 changed: open\. Checks: [^\n]*failure/,
    );
    // An unchanged read wakes nobody.
    await f.service.refreshGitHub();
    assert.equal(f.runtime.turns, 2);

    // The agent merges it itself and asks to complete before the next poll.
    f.scripted.state.check = "success";
    f.scripted.state.merged = true;
    const done = await f.call(
      "cab_request_completion",
      { reviewedResultIds: [] },
      2,
    );
    assert.equal(done.success, true, done.text);
    await f.terminal(2);
    await until(
      () => f.service.domain().task(f.taskId).state === "done",
      "Done after the merge",
    );
  } finally {
    await f.close();
  }
});

test("on GitHub a close without a merge wakes the agent and withdraws the request, and a closed task's request is no longer read", async () => {
  const f = await githubAgentOwned();
  try {
    const registered = await f.call("cab_register_pr", githubIdentity(f));
    assert.equal(registered.success, true, registered.text);
    await f.terminal(1);
    f.scripted.state.closed = true;
    await f.service.refreshGitHub();
    await f.waitTurn(2);
    assert.match(
      f.runtime.prompts.join("\n"),
      /Change request #7 in repository R1 changed: closed without a merge/,
    );
    assert.deepEqual(
      f.service.delivery().completionBlockers(f.taskId),
      [],
      "a withdrawn request holds nothing",
    );

    // A request still open when its task closes is withdrawn: cab stops reading it.
    f.scripted.state.closed = false;
    const reads = () =>
      f.scripted.state.requests.filter((r) => r.includes("/pulls/7")).length;
    await f.service.refreshGitHub();
    assert.equal(
      f.service.delivery().changeRequests(f.taskId)[0]?.observation.state,
      "CLOSED",
      "a closed request is not read again",
    );
    const before = reads();
    f.service.domain().execute({
      type: "task.configure",
      actor: "operator",
      key: randomUUID(),
      projectId: f.projectId,
      taskId: f.taskId,
      expectedVersion: Number(f.service.domain().task(f.taskId).version),
      state: "cancelled",
    });
    await f.service.refreshGitHub();
    assert.equal(reads(), before);
  } finally {
    await f.close();
  }
});

test("on GitLab an agent registers its own merge requests, is woken by review feedback and a merge, and cab completes the task when the last one merges", async (t) => {
  const w = await gitlabWorld(t);
  const f = w.f;
  try {
    f.grant();
    const sha = "3".repeat(40);
    const mr = gitLabMergeRequest({
      id: 9300,
      iid: 30,
      source_branch: "agent/change",
      sha,
    });
    w.remote.state.mergeRequests.push(mr);
    const identity = {
      repositoryId,
      prNumber: 30,
      expectedPrNodeId: "9300",
      expectedHeadSha: sha,
    };
    const unlinked = await f.call("cab_register_pr", {
      ...identity,
      repositoryId: "43",
    });
    assert.equal(unlinked.success, false);
    assert.match(
      unlinked.text,
      /not one of this project's linked repositories/,
    );
    const registered = await f.call("cab_register_pr", identity);
    assert.equal(registered.success, true, registered.text);
    assert.equal(f.service.delivery().delivery(f.taskId), null);
    assert.equal(f.service.delivery().changeRequests(f.taskId).length, 1);
    const held = await f.call("cab_request_completion", {
      reviewedResultIds: [],
    });
    assert.equal(held.success, false);
    assert.match(held.text, /change-request-open/);
    await f.terminal(1);

    w.remote.state.discussions.push(
      gitLabDiscussion("a1", [{ body: "Please rename this" }]),
    );
    await f.service.refreshGitHub();
    await f.waitTurn(2);
    assert.match(
      f.runtime.prompts.join("\n"),
      /Change request #30 in repository 42 changed: open\.[\s\S]*Please rename this/,
    );

    // A second merge request; merging the first wakes the agent with the one still open.
    const second = gitLabMergeRequest({
      id: 9301,
      iid: 31,
      source_branch: "agent/other",
      sha,
    });
    w.remote.state.mergeRequests.push(second);
    const again = await f.call(
      "cab_register_pr",
      { ...identity, prNumber: 31, expectedPrNodeId: "9301" },
      2,
    );
    assert.equal(again.success, true, again.text);
    await f.terminal(2);
    mr.state = "merged";
    await f.service.refreshGitHub();
    await f.waitTurn(3);
    assert.match(
      f.runtime.prompts.join("\n"),
      /Change request #30 in repository 42 changed: merged\. 1 other registered change request is still open/,
    );
    await f.terminal(3);
    // The last merge completes the task without waking the agent.
    second.state = "merged";
    await f.service.refreshGitHub();
    assert.equal(f.service.domain().task(f.taskId).state, "done");
    assert.equal(f.runtime.turns, 3);
  } finally {
    await f.close();
  }
});

test("on GitHub cab completes the task itself when its last registered pull request merges, but not while a result review is pending", async () => {
  for (const pendingReview of [false, true]) {
    const f = await githubAgentOwned();
    try {
      const registered = await f.call("cab_register_pr", githubIdentity(f));
      assert.equal(registered.success, true, registered.text);
      if (pendingReview) {
        const reported = await f.call("cab_report_result", {
          summary: "Opened the change",
          operatorReview: {
            decision: "Approve the rollout plan before release.",
            recommendation: "Approve it.",
          },
        });
        assert.equal(reported.success, true, reported.text);
      }
      await f.terminal(1);
      f.scripted.state.merged = true;
      await f.service.refreshGitHub();
      assert.equal(
        f.service.domain().task(f.taskId).state,
        pendingReview ? "open" : "done",
      );
      assert.equal(f.runtime.turns, 1, "the last merge wakes nobody");
    } finally {
      await f.close();
    }
  }
});

test("on GitHub an unreadable request says why it holds completion, and each repeated state wakes the agent again", async () => {
  const f = await githubAgentOwned();
  try {
    const registered = await f.call("cab_register_pr", githubIdentity(f));
    assert.equal(registered.success, true, registered.text);
    await f.terminal(1);
    f.scripted.state.outage = true;
    await f.service.refreshGitHub();
    assert.equal(
      f.service.delivery().changeRequests(f.taskId)[0]?.readError,
      "provider-read-unavailable",
    );
    assert.deepEqual(f.service.delivery().completionBlockers(f.taskId), [
      "change-request-open",
      "delivery-provider-read-unavailable",
    ]);
    f.scripted.state.outage = false;
    let turn = 1;
    for (const check of ["failure", "success", "failure"]) {
      f.scripted.state.check = check;
      await f.service.refreshGitHub();
      await f.waitTurn(++turn);
      await f.terminal(turn);
    }
    assert.equal(f.runtime.turns, 4);
    assert.equal(
      f.service.delivery().changeRequests(f.taskId)[0]?.readError,
      null,
    );
  } finally {
    await f.close();
  }
});

test("on GitHub reopening a task withdraws its registered requests, even one that merged while it was closed, until the agent registers one again", async () => {
  const f = await githubAgentOwned();
  try {
    const registered = await f.call("cab_register_pr", githubIdentity(f));
    assert.equal(registered.success, true, registered.text);
    await f.terminal(1);
    // Done with its request still open; the request merges while the task is closed.
    const configure = (state: "open" | "done") =>
      f.service.domain().execute({
        type: "task.configure",
        actor: "operator",
        key: randomUUID(),
        projectId: f.projectId,
        taskId: f.taskId,
        expectedVersion: Number(f.service.domain().task(f.taskId).version),
        state,
      });
    configure("done");
    f.scripted.state.merged = true;
    await f.service.refreshGitHub();
    configure("open");
    await f.service.refreshGitHub();
    assert.equal(f.service.domain().task(f.taskId).state, "open");
    assert.equal(
      f.service.delivery().changeRequests(f.taskId)[0]?.settled,
      true,
    );
    assert.deepEqual(f.service.delivery().completionBlockers(f.taskId), []);

    // The agent registers it again, which brings it back: its merge completes the task.
    const lead = f.service.domain().assignments(f.taskId)[0]!;
    await f.service.coordinationView().postOperatorMessage({
      key: randomUUID(),
      taskId: f.taskId,
      recipientAssignmentId: String(lead.id),
      expectedAssignmentVersion: Number(lead.version),
      message: "Track the pull request again",
    });
    await f.waitTurn(2);
    const again = await f.call("cab_register_pr", githubIdentity(f), 2);
    assert.equal(again.success, true, again.text);
    assert.equal(
      f.service.delivery().changeRequests(f.taskId)[0]?.settled,
      undefined,
    );
    await f.terminal(2);
    await f.service.refreshGitHub();
    assert.equal(f.service.domain().task(f.taskId).state, "done");
  } finally {
    await f.close();
  }
});

test("on GitHub a task its issue's closure completed stays open after the issue reopens and its agent's turn ends, though its request merged", async () => {
  const f = await createReleaseDeliveryFixture();
  try {
    f.grant();
    f.linkRepository();
    const registered = await f.call("cab_register_pr", githubIdentity(f));
    assert.equal(registered.success, true, registered.text);
    await f.terminal(1);
    f.scripted.state.merged = true;
    await f.service.refreshGitHub();
    assert.equal(f.service.domain().task(f.taskId).state, "done");
    // As when the merge closed the imported issue and that closure completed the task first.
    f.seedPersistedState((db) =>
      db
        .prepare(
          "INSERT INTO source_completions (taskId, provider, instance, externalId, completedAt) VALUES (?, 'github', 'github.com', 'I1', ?)",
        )
        .run(f.taskId, new Date().toISOString()),
    );
    // The issue reopens, which reopens the task; its merged request no longer completes it.
    f.scripted.state.merged = false;
    await f.service.refreshGitHub();
    assert.equal(f.service.domain().task(f.taskId).state, "open");
    assert.equal(
      f.service.delivery().changeRequests(f.taskId)[0]?.settled,
      true,
    );
    await f.waitTurn(2);
    await f.terminal(2);
    await f.service.refreshGitHub();
    assert.equal(f.service.domain().task(f.taskId).state, "open");
    assert.deepEqual(f.service.delivery().mergedChangeRequestTasks(), []);
  } finally {
    await f.close();
  }
});

test("on GitLab a reopen withdraws both open merge requests; the one the agent registers again completes the task when it merges, without a wake", async (t) => {
  const w = await gitlabWorld(t);
  const f = w.f;
  try {
    f.grant();
    const sha = "3".repeat(40);
    const [a, b] = [30, 31].map((iid) =>
      gitLabMergeRequest({
        id: 9270 + iid,
        iid,
        source_branch: `agent/change-${iid}`,
        sha,
      }),
    );
    w.remote.state.mergeRequests.push(a!, b!);
    const register = (iid: number, turn?: number) =>
      f.call(
        "cab_register_pr",
        {
          repositoryId,
          prNumber: iid,
          expectedPrNodeId: String(9270 + iid),
          expectedHeadSha: sha,
        },
        turn,
      );
    for (const iid of [30, 31])
      assert.equal((await register(iid)).success, true);
    await f.terminal(1);
    const configure = (state: "open" | "done") =>
      f.service.domain().execute({
        type: "task.configure",
        actor: "operator",
        key: randomUUID(),
        projectId: f.projectId,
        taskId: f.taskId,
        expectedVersion: Number(f.service.domain().task(f.taskId).version),
        state,
      });
    configure("done");
    configure("open");
    assert.deepEqual(
      f.service
        .delivery()
        .changeRequests(f.taskId)
        .map((r) => r.settled),
      [true, true],
    );
    const lead = f.service.domain().assignments(f.taskId)[0]!;
    await f.service.coordinationView().postOperatorMessage({
      key: randomUUID(),
      taskId: f.taskId,
      recipientAssignmentId: String(lead.id),
      expectedAssignmentVersion: Number(lead.version),
      message: "Track merge request 30 again",
    });
    await f.waitTurn(2);
    const again = await register(30, 2);
    assert.equal(again.success, true, again.text);
    await f.terminal(2);
    // B is withdrawn, so A's merge is the last: it wakes nobody and completes the task.
    a!.state = "merged";
    await f.service.refreshGitHub();
    assert.equal(f.runtime.turns, 2);
    assert.equal(f.service.domain().task(f.taskId).state, "done");
  } finally {
    await f.close();
  }
});
