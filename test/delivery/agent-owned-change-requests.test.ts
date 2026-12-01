import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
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

test("on GitLab an agent registers its own merge request, is woken by review feedback, and completes once it merged", async (t) => {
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

    mr.state = "merged";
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
