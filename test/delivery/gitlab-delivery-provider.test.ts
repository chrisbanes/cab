import assert from "node:assert/strict";
import { test } from "node:test";
import type { BranchFetch } from "../../src/standalone/git-fetch.js";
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

function world(options: { token?: string | null } = {}) {
  const credential = {
    value: options.token === undefined ? token : options.token,
  };
  const remote = scriptedGitLabRemote({ repositoryId });
  const { state, requests, merges } = remote;
  state.head = old;
  state.project = { id: 42, path_with_namespace: "Group/Sub/App" };
  const fetches: Array<Record<string, unknown>> = [];
  const provider = new GitLabHttpDeliveryProvider({
    host,
    link: (id) => (id === repositoryId ? { projectPath } : null),
    token: async () => credential.value,
    fetcher: remote.fetcher,
    fetchBranch: async (request) => {
      // The real transport starts nothing without a token.
      if (!request.token) return { kind: "not-attempted" };
      fetches.push({ ...request });
      return {
        kind: "fetched",
        branch: request.branch ?? "main",
        commit: request.have ?? "",
      };
    },
  });
  return {
    state,
    requests,
    merges,
    fetches,
    provider,
    credential,
    fetchThrough: remote.fetcher,
  };
}

/** A read of one merge request, which every provider request shares the transport rules with. */
const read = (w: ReturnType<typeof world>, repository = repositoryId) =>
  w.provider.inspectPr({
    repositoryId: repository,
    prNumber: 12,
    expectedPrNodeId: "9001",
    expectedHeadSha: commit,
  });
const fetchRequest: BranchFetch = {
  commonDirectory: "/work/.git",
  branch,
  retainPrefix: "refs/cab/remote",
  have: commit,
};

test("a project that is not the linked one stops a read or fetch before any Git transport", async () => {
  for (const project of [
    { id: 43, path_with_namespace: projectPath },
    { id: 42, path_with_namespace: "group/other" },
  ]) {
    const w = world();
    w.state.project = project;
    await assert.rejects(read(w), /provider-repository-mismatch/);
    await assert.rejects(
      w.provider.fetchBranch(repositoryId, fetchRequest),
      /provider-repository-mismatch/,
    );
    assert.deepEqual(w.fetches, []);
  }
  const unlinked = world();
  await assert.rejects(read(unlinked, "99"), /provider-repository-mismatch/);
  assert.equal(unlinked.requests.length, 0);
});

test("a branch fetch uses the project path the API reports and the GitLab transport", async () => {
  const w = world();
  assert.deepEqual(await w.provider.fetchBranch(repositoryId, fetchRequest), {
    kind: "fetched",
    branch,
    commit,
  });
  assert.equal(w.fetches.length, 1);
  assert.equal(w.fetches[0]?.nameWithOwner, "Group/Sub/App");
  assert.equal(w.fetches[0]?.codeHost, "gitlab");
  assert.equal(w.fetches[0]?.host, host);
  assert.equal(w.fetches[0]?.token, token);
});

test("every request stays on the host with a bearer token and refuses a redirect", async () => {
  const w = mergeRequestWorld({ id: 9001, iid: 12, sha: commit });
  await read(w);
  assert.ok(w.requests.length > 0);
  for (const { url, init } of w.requests) {
    assert.equal(new URL(url).origin, `https://${host}`);
    assert.equal(init.redirect, "manual");
    assert.equal(init.method, "GET");
    const headers = init.headers as Record<string, string>;
    assert.equal(headers.authorization, `Bearer ${token}`);
    assert.equal(url.includes(token), false);
  }

  const redirected = world();
  redirected.state.redirect = true;
  await assert.rejects(read(redirected), /provider-origin-mismatch/);
  assert.equal(redirected.requests.length, 1);
});

test("a missing credential stops a read without a request, and errors never carry the token", async () => {
  const w = world({ token: null });
  await assert.rejects(read(w), /^Error: provider-credential-unavailable$/);
  assert.equal(w.requests.length, 0);

  const failing = world();
  failing.state.project = { id: 42 };
  await assert.rejects(
    read(failing),
    (error: Error) => !String(error.stack).includes(token),
  );
});

test("the provider takes no delivery action: agents deliver on GitLab themselves", () => {
  const w = world();
  for (const method of [
    "supportsAction",
    "preflight",
    "performAction",
    "inspectAction",
  ])
    assert.equal(method in w.provider, false, method);
  assert.equal(w.requests.length, 0);
});

test("the credential is resolved on every use, and a fetch without one is not attempted", async () => {
  const w = mergeRequestWorld({ id: 9001, iid: 12, sha: commit });
  await read(w);
  w.credential.value = `${token}-rotated`;
  const seen = w.requests.length;
  await read(w);
  assert.ok(
    w.requests
      .slice(seen)
      .every(
        (r) =>
          (r.init.headers as Record<string, string>).authorization ===
          `Bearer ${token}-rotated`,
      ),
  );
  // A credential that vanished after the project read reaches Git as an empty token.
  const gone = world();
  let reads = 0;
  const vanishing = new GitLabHttpDeliveryProvider({
    host,
    link: () => ({ projectPath }),
    token: async () => (reads++ === 0 ? token : null),
    fetcher: gone.fetchThrough,
    fetchBranch: async (request) =>
      request.token
        ? { kind: "fetched", branch, commit }
        : { kind: "not-attempted" },
  });
  assert.deepEqual(await vanishing.fetchBranch(repositoryId, fetchRequest), {
    kind: "not-attempted",
  });
});

test("a token that is not printable ASCII is unusable and never reaches a request or an error", async () => {
  for (const bad of ["glpat-a\r\nX-Evil: 1", "glpat-\0", "glpat-é", ""]) {
    const w = world({ token: bad });
    await assert.rejects(
      read(w),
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
      provider.inspectPr({
        repositoryId,
        prNumber: 12,
        expectedPrNodeId: "9001",
        expectedHeadSha: commit,
      }),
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
