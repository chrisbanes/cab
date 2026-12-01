import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type {
  DeliveryActionRecord,
  DeliveryPolicy,
  ExternalAction,
} from "../../src/core/delivery.js";
import { DomainPolicyError } from "../../src/core/domain.js";
import type { AdoptOutcome } from "../../src/standalone/git-fetch.js";
import type { PushOutcome } from "../../src/standalone/git-push.js";
import {
  PublicationRefusal,
  type AdoptionContext,
  type PublicationContext,
} from "../../src/standalone/github-delivery.js";
import {
  gitLabDiscussion,
  gitLabMergeRequest,
  scriptedGitLabRemote,
  type ScriptedMergeRequest,
} from "../fixtures/gitlab-remote.js";
import { GitLabHttpDeliveryProvider } from "../../src/standalone/gitlab-delivery.js";

const host = "gitlab.example.com";
const token = "glpat-synthetic-delivery-token";
const projectPath = "group/sub/app";
const repositoryId = "42";
const branch = "cab/abcd1234-task";
const old = "1".repeat(40);
const commit = "2".repeat(40);
const outside = "3".repeat(40);
// The fake fetch reports the target at the proposed commit itself, which merges trivially.
const target = {
  branch: "main",
  commonDirectory: "/work/.git",
  managed: false,
};
const policy = { requiredChecks: [] } as unknown as DeliveryPolicy;

function world(options: { token?: string | null } = {}) {
  const credential = {
    value: options.token === undefined ? token : options.token,
  };
  const remote = scriptedGitLabRemote({ repositoryId });
  const { state, requests, merges } = remote;
  state.head = old;
  state.project = { id: 42, path_with_namespace: "Group/Sub/App" };
  const pushes: Array<Record<string, unknown>> = [];
  const adopts: Array<Record<string, unknown>> = [];
  const outcomes = {
    push: "pushed" as PushOutcome,
    adopt: "adopted" as AdoptOutcome,
    /** What a successful push does to the remote. */
    onPush: () => {
      state.head = commit;
    },
  };
  const provider = new GitLabHttpDeliveryProvider({
    host,
    link: (id) => (id === repositoryId ? { projectPath } : null),
    token: async () => credential.value,
    fetcher: remote.fetcher,
    push: async (request) => {
      // The real transport starts nothing without a token.
      if (!request.token) return "not-attempted";
      pushes.push({ ...request });
      if (outcomes.push === "pushed") outcomes.onPush();
      return outcomes.push;
    },
    adopt: async (request) => {
      if (!request.token) return "not-attempted";
      adopts.push({ ...request });
      return outcomes.adopt;
    },
    fetchBranch: async (request) => ({
      kind: "fetched",
      branch: request.branch ?? "main",
      commit: request.have ?? "",
    }),
  });
  return {
    state,
    requests,
    merges,
    pushes,
    adopts,
    outcomes,
    provider,
    credential,
    fetchThrough: remote.fetcher,
  };
}

const publication = (
  extra: Partial<PublicationContext> = {},
): PublicationContext => ({
  workspacePath: "/work/tree",
  uncommittedEntries: 0,
  descendsFromLastPushed: true,
  branch,
  lastPushedSha: old,
  retry: false,
  target,
  ...extra,
});

const push = (kind: "branch.push" | "branch.force-push" = "branch.push") =>
  ({
    kind,
    target: { repositoryId },
    commitSha: commit,
  }) as ExternalAction;

function record(
  action: ExternalAction,
  beforeState: DeliveryActionRecord["beforeState"],
  extra: Partial<DeliveryActionRecord> = {},
): DeliveryActionRecord {
  const operationId = randomUUID();
  return {
    operationId,
    request: { operationId, action },
    binding: {
      projectId: randomUUID(),
      taskId: randomUUID(),
      assignmentId: randomUUID(),
      taskVersion: 1,
      assignmentVersion: 1,
      workId: "w",
      workRevision: 1,
      conversationRevision: 1,
    },
    policyVersion: 1,
    state: "attempting",
    attempts: 1,
    beforeState,
    observation: null,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

test("a push settles confirmed only when the branch read shows the commit", async () => {
  const w = world();
  const action = push();
  const before = await w.provider.preflight(action, policy, publication());
  assert.equal(before.beforeHead, old);
  assert.equal(before.repositoryPath, "/projects/42");
  // Git uses the path the API reports, not the link's spelling.
  assert.equal(before.projectPath, "Group/Sub/App");
  const observation = await w.provider.performAction(record(action, before));
  assert.equal(observation.state, "confirmed-success");
  assert.deepEqual(w.pushes, [
    {
      workspacePath: "/work/tree",
      commitSha: commit,
      branch,
      lease: old,
      host,
      codeHost: "gitlab",
      nameWithOwner: "Group/Sub/App",
      token,
    },
  ]);

  // Git reports success but the read still shows the old head: unproved, never "not applied".
  const lagging = world();
  lagging.outcomes.onPush = () => {};
  const unproved = await lagging.provider.performAction(
    record(
      action,
      await lagging.provider.preflight(action, policy, publication()),
    ),
  );
  assert.equal(unproved.state, "uncertain");
  assert.equal(unproved.pushed, true);
});

test("a lost push response stays uncertain and settles by the ref read without a second push", async () => {
  const w = world();
  w.outcomes.push = "uncertain";
  const action = push();
  const before = await w.provider.preflight(action, policy, publication());
  const first = await w.provider.performAction(record(action, before));
  assert.equal(first.state, "uncertain");
  assert.equal(w.pushes.length, 1);

  const attempting = record(action, before, { observation: first });
  // The ref still shows the old head: nothing proves the push either way.
  const still = await w.provider.inspectAction(attempting);
  assert.equal(still.state, "confirmed-failure");
  assert.equal(still.reason, "branch-push-not-applied");
  w.state.head = commit;
  const landed = await w.provider.inspectAction(attempting);
  assert.equal(landed.state, "confirmed-success");
  assert.equal(landed.receipt?.headSha, commit);
  assert.equal(w.pushes.length, 1);
});

test("a head cab did not push is an outside change at preflight and during the push", async () => {
  const w = world();
  w.state.head = outside;
  await assert.rejects(
    w.provider.preflight(push(), policy, publication()),
    (error) =>
      error instanceof PublicationRefusal &&
      error.reason === "branch-outside-change" &&
      error.outsideHeadSha === outside,
  );
  assert.equal(w.pushes.length, 0);

  const racing = world();
  const action = push();
  const before = await racing.provider.preflight(action, policy, publication());
  racing.state.head = outside;
  racing.outcomes.push = "rejected-lease";
  const observation = await racing.provider.performAction(
    record(action, before),
  );
  assert.equal(observation.state, "confirmed-failure");
  assert.equal(observation.reason, "branch-outside-change");
  assert.deepEqual(observation.receipt, {
    nodeId: repositoryId,
    ref: branch,
    headSha: outside,
  });
});

test("an overwrite leases on the approved outside head and a branch back at the last push is cleared", async () => {
  const w = world();
  w.state.head = outside;
  const action = push("branch.force-push");
  const before = await w.provider.preflight(
    action,
    policy,
    publication({ outsideHeadSha: outside }),
  );
  const done = await w.provider.performAction(record(action, before));
  assert.equal(done.state, "confirmed-success");
  assert.equal(w.pushes[0]?.lease, outside);

  const cleared = world();
  await assert.rejects(
    cleared.provider.preflight(
      action,
      policy,
      publication({ outsideHeadSha: outside }),
    ),
    (error) =>
      error instanceof PublicationRefusal &&
      error.reason === "branch-outside-cleared",
  );
  assert.equal(cleared.pushes.length, 0);
});

test("adoption re-reads the branch around the fetch and maps its failures", async () => {
  const adoption: AdoptionContext = {
    branch,
    lastPushedSha: old,
    workspacePath: "/work/tree",
    baseCommit: "4".repeat(40),
  };
  const action = {
    kind: "branch.adopt",
    target: { repositoryId },
    outsideHeadSha: outside,
  } as ExternalAction;
  const w = world();
  w.state.head = outside;
  const before = await w.provider.preflight(
    action,
    policy,
    undefined,
    adoption,
  );
  const adopted = await w.provider.performAction(record(action, before));
  assert.equal(adopted.state, "confirmed-success");
  assert.deepEqual(w.adopts, [
    {
      workspacePath: "/work/tree",
      baseCommit: "4".repeat(40),
      commitSha: outside,
      branch,
      host,
      codeHost: "gitlab",
      nameWithOwner: "Group/Sub/App",
      token,
    },
  ]);

  w.outcomes.adopt = "too-large";
  const large = await w.provider.performAction(record(action, before));
  assert.equal(large.reason, "branch-adopt-too-large");

  // A head that moves during the fetch is another outside change.
  const moving = world();
  moving.state.head = outside;
  moving.outcomes.adopt = "adopted";
  const moved = moving.provider.performAction(record(action, before));
  moving.state.head = "5".repeat(40);
  assert.equal((await moved).reason, "branch-outside-change");
});

test("a project that is not the linked one stops delivery before any Git transport", async () => {
  for (const project of [
    { id: 43, path_with_namespace: projectPath },
    { id: 42, path_with_namespace: "group/other" },
  ]) {
    const w = world();
    w.state.project = project;
    await assert.rejects(
      w.provider.preflight(push(), policy, publication()),
      /provider-repository-mismatch/,
    );
    const branchAction = {
      kind: "branch.adopt",
      target: { repositoryId },
      outsideHeadSha: outside,
    } as ExternalAction;
    await assert.rejects(
      w.provider.preflight(branchAction, policy, undefined, {
        branch,
        lastPushedSha: null,
        workspacePath: "/work/tree",
        baseCommit: old,
      }),
    );
    assert.deepEqual([w.pushes, w.adopts], [[], []]);
  }
  const unlinked = world();
  await assert.rejects(
    unlinked.provider.preflight(
      { ...push(), target: { repositoryId: "99" } } as ExternalAction,
      policy,
      publication(),
    ),
    /provider-repository-mismatch/,
  );
  assert.equal(unlinked.requests.length, 0);
});

test("every request stays on the host with a bearer token and refuses a redirect", async () => {
  const w = world();
  const action = push();
  const before = await w.provider.preflight(action, policy, publication());
  await w.provider.performAction(record(action, before));
  assert.ok(w.requests.length > 0);
  for (const { url, init } of w.requests) {
    assert.equal(new URL(url).origin, `https://${host}`);
    assert.equal(init.redirect, "manual");
    assert.equal(init.method, "GET");
    const headers = init.headers as Record<string, string>;
    assert.equal(headers.authorization, `Bearer ${token}`);
    assert.equal(url.includes(token), false);
  }
  assert.ok(
    w.requests.some((r) =>
      r.url.endsWith(`/branches/${encodeURIComponent(branch)}`),
    ),
    "a branch containing / is addressed as one encoded segment",
  );

  const redirected = world();
  redirected.state.redirect = true;
  await assert.rejects(
    redirected.provider.preflight(action, policy, publication()),
    /provider-origin-mismatch/,
  );
  assert.equal(redirected.requests.length, 1);
});

test("a missing credential stops preflight without a request, and errors never carry the token", async () => {
  const w = world({ token: null });
  await assert.rejects(
    w.provider.preflight(push(), policy, publication()),
    /^Error: provider-credential-unavailable$/,
  );
  assert.equal(w.requests.length, 0);

  const failing = world();
  failing.state.project = { id: 42 };
  await assert.rejects(
    failing.provider.preflight(push(), policy, publication()),
    (error: Error) => !String(error.stack).includes(token),
  );
});

test("an absent branch reads as absent only while the project still reads", async () => {
  const action = {
    kind: "branch.adopt",
    target: { repositoryId },
    outsideHeadSha: outside,
  } as ExternalAction;
  const recorded = {
    repositoryPath: "/projects/42",
    projectPath,
    branch,
    workspacePath: "/work/tree",
    baseCommit: "4".repeat(40),
    lastPushedSha: old,
  };
  const deleted = world();
  deleted.state.head = null;
  const absent = await deleted.provider.performAction(record(action, recorded));
  assert.equal(absent.reason, "branch-outside-change");
  assert.equal(absent.receipt, null);

  const unreadable = world();
  unreadable.state.head = null;
  unreadable.state.project = { id: 42 };
  const unproved = await unreadable.provider.performAction(
    record(action, recorded),
  );
  assert.equal(unproved.reason, "branch-adopt-fetch-failed");
  assert.deepEqual(unreadable.adopts, []);
});

test("the provider delivers branch actions only: no merge request action and no issue", async () => {
  const w = world();
  for (const kind of [
    "branch.push",
    "branch.force-push",
    "branch.adopt",
  ] as const)
    assert.equal(w.provider.supportsAction(kind), true, kind);
  for (const kind of [
    "pr.create",
    "pr.merge",
    "issue.comment",
    "issue.create",
    "project.field",
  ] as const)
    assert.equal(w.provider.supportsAction(kind), false, kind);
  const comment = record(
    {
      kind: "issue.comment",
      target: { repositoryId, number: 1, nodeId: "I" },
      body: "B",
    } as ExternalAction,
    null,
  );
  await assert.rejects(
    w.provider.performAction(comment),
    (error) => error instanceof DomainPolicyError,
  );
  assert.equal(w.requests.length, 0);
});

test("the credential is resolved on every use, and one that vanished after preflight means nothing was attempted", async () => {
  const w = world();
  const action = push();
  const before = await w.provider.preflight(action, policy, publication());
  // Rotated after preflight: the push and the readback use the new value.
  w.credential.value = `${token}-rotated`;
  const seen = w.requests.length;
  const done = await w.provider.performAction(record(action, before));
  assert.equal(done.state, "confirmed-success");
  assert.equal(w.pushes[0]?.token, `${token}-rotated`);
  assert.ok(
    w.requests
      .slice(seen)
      .every(
        (r) =>
          (r.init.headers as Record<string, string>).authorization ===
          `Bearer ${token}-rotated`,
      ),
  );

  const gone = world();
  const planned = await gone.provider.preflight(action, policy, publication());
  gone.credential.value = null;
  const failed = await gone.provider.performAction(record(action, planned));
  assert.equal(failed.state, "confirmed-failure");
  assert.equal(failed.reason, "push-not-attempted");
  assert.equal(failed.retryable, true);
  assert.equal(gone.pushes.length, 0);

  const adopting = world();
  adopting.state.head = outside;
  const adoption = {
    kind: "branch.adopt",
    target: { repositoryId },
    outsideHeadSha: outside,
  } as ExternalAction;
  const adoptState = await adopting.provider.preflight(
    adoption,
    policy,
    undefined,
    {
      branch,
      lastPushedSha: old,
      workspacePath: "/work/tree",
      baseCommit: "4".repeat(40),
    },
  );
  adopting.credential.value = null;
  // The ref read needs the credential too, so the adoption fails without fetching.
  const refused = await adopting.provider.performAction(
    record(adoption, adoptState),
  );
  assert.equal(refused.state, "confirmed-failure");
  assert.equal(adopting.adopts.length, 0);
});

test("a token that is not printable ASCII is unusable and never reaches a request or an error", async () => {
  for (const bad of ["glpat-a\r\nX-Evil: 1", "glpat-\0", "glpat-é", ""]) {
    const w = world({ token: bad });
    await assert.rejects(
      w.provider.preflight(push(), policy, publication()),
      (error: Error) =>
        error.message === "provider-credential-unavailable" &&
        !error.message.includes("glpat"),
    );
    assert.equal(w.requests.length, 0);
  }
});

test("a response that was redirected or came from another origin is refused", async () => {
  for (const tamper of [
    (r: Response) => Object.defineProperty(r, "redirected", { value: true }),
    (r: Response) =>
      Object.defineProperty(r, "url", { value: "https://evil.example/x" }),
  ]) {
    const w = world();
    const provider = new GitLabHttpDeliveryProvider({
      host,
      link: () => ({ projectPath }),
      token: async () => token,
      fetcher: (async (url: string, init: RequestInit) => {
        const response = await w.fetchThrough(url, init);
        tamper(response);
        return response;
      }) as typeof fetch,
    });
    await assert.rejects(
      provider.preflight(push(), policy, publication()),
      /provider-origin-mismatch/,
    );
  }
});

const iid = 12;
const identity = {
  repositoryId,
  prNumber: iid,
  expectedPrNodeId: "9001",
  expectedHeadSha: commit,
};

/** A world with one merge request in the linked project and the branch at its head. */
function mergeRequestWorld(mr: Partial<ScriptedMergeRequest> = {}) {
  const w = world();
  w.state.head = commit;
  w.state.mergeRequests.push(gitLabMergeRequest(mr));
  return w;
}

test("a merge request is observed as the same facts on every unchanged read", async () => {
  const w = mergeRequestWorld({
    head_pipeline: {
      id: 55,
      sha: commit,
      status: "failed",
      started_at: "2026-01-01T00:00:00Z",
      finished_at: "2026-01-01T00:05:00Z",
    },
  });
  w.state.discussions.push(
    gitLabDiscussion("abc", [
      {
        type: "DiffNote",
        body: "x".repeat(3000),
        position: { head_sha: commit },
      },
      { author: { id: 7 }, resolved: true, resolved_by: { id: 7 } },
    ]),
    gitLabDiscussion("def", [
      { system: true, resolvable: false, body: "pushed" },
    ]),
    gitLabDiscussion("fed", [{ resolvable: false }], { individual_note: true }),
  );
  const first = await w.provider.inspectPr(identity);
  assert.deepEqual(
    { ...first, feedback: undefined, reviewThreads: undefined },
    {
      repositoryId,
      nodeId: "9001",
      number: iid,
      baseRef: "main",
      headRef: branch,
      headSha: commit,
      baseSha: "b".repeat(40),
      state: "OPEN",
      draft: false,
      merged: false,
      reviewDecision: null,
      checks: [
        {
          name: "pipeline",
          appId: null,
          sha: commit,
          status: "failure",
          nodeId: "55",
          updatedAt: "2026-01-01T00:05:00Z",
        },
      ],
      feedback: undefined,
      reviewThreads: undefined,
      mergeBlockers: ["no-required-checks"],
      requiredChecks: [],
      closedIssueNodeIds: [],
      allowedMethods: ["merge", "squash"],
    },
  );
  // System notes are not feedback; a diff note is a review comment and the body is bounded.
  assert.deepEqual(
    first.feedback?.map((f) => [f.kind, f.state, f.commitSha, f.body.length]),
    [
      ["comment", "COMMENTED", null, 4],
      ["comment", "COMMENTED", null, 4],
      ["review-comment", "COMMENTED", commit, 2000],
    ],
  );
  // The thread's first and latest notes are its first and last, and only resolvable threads count.
  assert.deepEqual(first.reviewThreads, [
    {
      nodeId: "abc",
      isResolved: false,
      firstCommentNodeId: String(0xabc * 10),
      latestCommentNodeId: String(0xabc * 10 + 1),
    },
  ]);
  w.state.pageSize = 1;
  const again = await w.provider.inspectPr(identity);
  assert.deepEqual(again, first);
  assert.ok(
    w.requests.some((r) => r.url.includes("page=3")),
    "lists are paged",
  );
  for (const { url, init } of w.requests) {
    assert.equal(new URL(url).origin, `https://${host}`);
    assert.equal(init.redirect, "manual");
    assert.equal(
      (init.headers as Record<string, string>).authorization,
      `Bearer ${token}`,
    );
  }
  assert.equal(JSON.stringify(first).includes(token), false);
});

test("a pipeline for another commit is not the head check, and statuses map to the three outcomes", async () => {
  const pipeline = (status: string, sha = commit) => ({
    id: 5,
    sha,
    status,
    started_at: null,
    finished_at: null,
  });
  const w = mergeRequestWorld({ head_pipeline: pipeline("running", old) });
  assert.deepEqual((await w.provider.inspectPr(identity)).checks, []);
  for (const [status, expected] of [
    ["success", "success"],
    ["skipped", "success"],
    ["failed", "failure"],
    ["canceled", "failure"],
    ["running", "pending"],
    ["manual", "pending"],
  ] as const) {
    w.state.mergeRequests[0] = gitLabMergeRequest({
      head_pipeline: pipeline(status),
    });
    const [check] = (await w.provider.inspectPr(identity)).checks;
    assert.equal(check?.status, expected, status);
    assert.equal(check?.updatedAt, "unproved");
  }
});

test("a merge request from a fork, another ID or without a base is never observed", async () => {
  for (const [mr, id] of [
    [{ source_project_id: 43 }, identity],
    [{ target_project_id: 43 }, identity],
    [{}, { ...identity, expectedPrNodeId: "1" }],
    [{ diff_refs: { base_sha: null } }, identity],
  ] as const) {
    const w = mergeRequestWorld(mr);
    await assert.rejects(w.provider.inspectPr(id));
  }
  const merged = mergeRequestWorld({ state: "merged" });
  const observed = await merged.provider.inspectPr(identity);
  assert.deepEqual([observed.state, observed.merged], ["MERGED", true]);
});

test("a redirect on a merge request route is refused and nothing carries the token", async () => {
  const w = mergeRequestWorld();
  w.state.discussions.push(gitLabDiscussion("abc", [{}]));
  w.state.intercept = (_m, path) =>
    path.endsWith("/discussions")
      ? new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/" },
        })
      : undefined;
  await assert.rejects(
    w.provider.inspectPr(identity),
    /provider-origin-mismatch/,
  );
  for (const { url } of w.requests)
    assert.equal(new URL(url).origin, `https://${host}`);
  const w2 = mergeRequestWorld();
  w2.credential.value = null;
  await assert.rejects(
    w2.provider.inspectPr(identity),
    /provider-credential-unavailable/,
  );
  assert.equal(w2.requests.length, 0);
});

const pipelineOf = (status: string) => ({
  id: 5,
  sha: commit,
  status,
  started_at: null,
  finished_at: null,
});
/** "Pipelines must succeed": the project requires the head pipeline before a merge. */
const pipelineRequired = {
  id: 42,
  path_with_namespace: "Group/Sub/App",
  only_allow_merge_if_pipeline_succeeds: true,
};
/** A merge request whose required head pipeline passed, so nothing holds its merge. */
const passing = () => {
  const w = mergeRequestWorld({ head_pipeline: pipelineOf("success") });
  w.state.project = pipelineRequired;
  return w;
};

test("a merge request is mergeable only when GitLab says so and its required pipeline passed", async () => {
  const w = passing();
  const blockers = async (change: Partial<ScriptedMergeRequest>) => {
    Object.assign(w.state.mergeRequests[0]!, change);
    return (await w.provider.inspectPr(identity)).mergeBlockers;
  };
  assert.deepEqual(await blockers({}), []);
  for (const status of [
    "ci_still_running",
    "not_approved",
    "discussions_not_resolved",
    "need_rebase",
    "checking",
  ])
    assert.deepEqual(await blockers({ detailed_merge_status: status }), [
      `merge-status-${status}`,
    ]);
  assert.deepEqual(await blockers({ detailed_merge_status: null }), [
    "merge-status-unproved",
  ]);
  assert.deepEqual(
    await blockers({ detailed_merge_status: "mergeable", draft: true }),
    ["pr-draft"],
  );
  assert.deepEqual(await blockers({ draft: false, state: "closed" }), [
    "pr-not-open",
  ]);
  // GitLab may call a request mergeable while the required pipeline has not passed.
  assert.deepEqual(
    await blockers({ state: "opened", head_pipeline: pipelineOf("running") }),
    ["check-pipeline-unproved"],
  );
  assert.deepEqual(await blockers({ head_pipeline: pipelineOf("failed") }), [
    "check-pipeline-unproved",
  ]);
  w.state.project = { id: 42, path_with_namespace: "Group/Sub/App" };
  assert.deepEqual(await blockers({ head_pipeline: null }), [
    "no-required-checks",
  ]);
});

test("the project's squash setting decides the allowed merge methods, and rebase is never allowed", async () => {
  const w = mergeRequestWorld();
  for (const [squash, methods] of [
    [undefined, ["merge", "squash"]],
    [null, ["merge", "squash"]],
    ["default_off", ["merge", "squash"]],
    ["always", ["squash"]],
    ["never", ["merge"]],
  ] as const) {
    w.state.project = {
      id: 42,
      path_with_namespace: "Group/Sub/App",
      squash_option: squash,
    };
    assert.deepEqual(
      (await w.provider.inspectPr(identity)).allowedMethods,
      methods,
      String(squash),
    );
  }
});

test('"Pipelines must succeed" makes the pipeline a code-host check; without it the merge is held', async () => {
  const w = passing();
  const required = await w.provider.inspectPr(identity);
  assert.deepEqual(required.mergeBlockers, []);
  assert.deepEqual(required.requiredChecks, [
    { name: "pipeline", source: "code-host" },
  ]);
  // The setting turned off between reads: the next read holds the merge.
  w.state.project = {
    id: 42,
    path_with_namespace: "Group/Sub/App",
    only_allow_merge_if_pipeline_succeeds: false,
  };
  assert.deepEqual((await w.provider.inspectPr(identity)).mergeBlockers, [
    "no-required-checks",
  ]);
  assert.equal(w.requests.filter((r) => r.init.method !== "GET").length, 0);
});
