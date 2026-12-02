import assert from "node:assert/strict";
import { test } from "node:test";
import { actionKinds } from "../../src/core/delivery.js";
import {
  approvalHeadlines,
  deliveryActionCopy,
  deliveryActionKinds,
  deliveryActionLabel,
  grantSentence,
} from "../../src/operator/delivery-action-copy.js";
import {
  checkStatusWord,
  liveBinding,
  registeredChangeRequestsHeading,
  registeredChangeRequestState,
  summaryChangeRequest,
  codeHostActionLabel,
  deliveryActionLine,
  deliveryBlockerSentence,
  mergeBlockerText,
  reviewHeadComparison,
  pullRequestReference,
  pullRequestRepository,
  pullRequestStateLabel,
  safePullRequestUrl,
} from "../../web/src/delivery-presentation.js";
const fallback =
  "Delivery is waiting on a condition this version can't describe.";

test("base changes and review head comparisons name the code host's request", () => {
  for (const host of ["github", "gitlab"] as const) {
    const noun = host === "gitlab" ? "merge request" : "pull request";
    assert.match(
      mergeBlockerText("pr-base-change-held", host),
      new RegExp(
        `${host === "gitlab" ? "GitLab" : "GitHub"} moved this ${noun}`,
      ),
    );
    assert.equal(
      reviewHeadComparison(true, host),
      `Matches the current ${noun} head`,
    );
    assert.equal(
      reviewHeadComparison(false, host),
      `Checked an earlier head than the current ${noun} head`,
    );
  }
});

test("delivery blockers read as sentences and unknown codes fall back", () => {
  const known = {
    "pr-not-confirmed-merged": "Waiting for GitHub to confirm the PR merged.",
    "delivery-provider-read-unavailable":
      "The last GitHub read failed, so delivery state may be out of date.",
    "delivery-mode-changed":
      "The project's delivery mode changed after this PR was bound.",
    "external-action-prepared":
      "A GitHub action is prepared and has not been attempted.",
    "external-action-attempting": "A GitHub action is in progress.",
    "external-action-uncertain":
      "A GitHub action's outcome is unknown; check it before retrying.",
  };
  for (const [code, sentence] of Object.entries(known))
    assert.equal(deliveryBlockerSentence(code), sentence);
  for (const code of ["delivery-new-unknown-code", "constructor", ""])
    assert.equal(deliveryBlockerSentence(code), fallback);
});

test("merge blockers without a check or a method read as sentences, and other codes pass through", () => {
  assert.equal(
    mergeBlockerText("no-required-checks"),
    "No required checks: neither the code host nor cab requires a check, so the merge is held.",
  );
  assert.equal(
    mergeBlockerText("merge-method-not-configured"),
    "No merge method: this repository has no configured merge method the code host allows, so the merge is held.",
  );
  assert.match(mergeBlockerText("pr-base-change-held"), /^Base changed: /);
  assert.equal(
    mergeBlockerText("strict-head-behind", "github", "main"),
    "Behind main: the branch rules require an up-to-date branch, and this PR is behind main. Update the branch on GitHub, or the lead can request pr.update-branch.",
  );
  assert.match(
    mergeBlockerText("strict-head-behind"),
    /^Behind its base branch: .* this PR is behind its base branch\. /,
  );
  assert.equal(
    mergeBlockerText("base-ref-missing", "github", "release"),
    "Base branch missing: GitHub can't read release, the branch this PR targets, so the merge is held until it can.",
  );
  for (const code of [
    "check-build-unproved",
    "merge-status-checking",
    "constructor",
  ])
    assert.equal(mergeBlockerText(code), code);
});

test("pull request state labels cover open, draft, closed and merged", () => {
  assert.equal(pullRequestStateLabel("OPEN", false), "Open");
  assert.equal(pullRequestStateLabel("OPEN", true), "Draft");
  assert.equal(pullRequestStateLabel("OPEN", undefined), "Open");
  assert.equal(pullRequestStateLabel("CLOSED", true), "Closed");
  assert.equal(pullRequestStateLabel("MERGED", false), "Merged");
  assert.equal(checkStatusWord("success"), "Passed");
  assert.equal(checkStatusWord("pending"), "Pending");
  assert.equal(checkStatusWord("failure"), "Failed");
});

test("only an https github.com pull request URL is linkable", () => {
  const ok = "https://github.com/org/repo/pull/7";
  assert.equal(safePullRequestUrl(ok), ok);
  for (const url of [
    "javascript:alert(1)",
    "data:text/html,x",
    "http://github.com/org/repo/pull/7",
    "https://github.com.evil.example/org/repo/pull/7",
    "https://evil.example/org/repo/pull/7",
    "",
    "not a url",
    undefined,
  ])
    assert.equal(safePullRequestUrl(url), null, String(url));
});

test("a pull request is named by its repository only when the server verified the link", () => {
  const url = "https://github.com/acme/app/pull/12";
  const verified = { repositoryName: "acme/app", number: 12, url };
  assert.equal(pullRequestRepository(verified), "acme/app");
  assert.equal(pullRequestReference(verified), "acme/app#12");
  for (const unverified of [
    undefined,
    "javascript:alert(1)",
    "http://github.com/acme/app/pull/12",
  ]) {
    const binding = {
      repositoryName: "R_kgDOabc",
      number: 12,
      url: unverified,
    };
    assert.equal(pullRequestRepository(binding), null);
    assert.equal(pullRequestReference(binding), "PR #12");
  }
});

test("a status-mapping write is named and a skipped one says why, while agent actions read as before", () => {
  const base = {
    kind: "project.field",
    caller: "agent",
    event: null,
    state: "confirmed-success",
    reason: null,
    operationId: "op-1",
  } as const;
  assert.equal(
    deliveryActionLine(base),
    "Set a Project field: confirmed-success · receipt recorded · operation op-1",
  );
  assert.equal(
    deliveryActionLine({
      ...base,
      caller: "service",
      event: "handedBack",
      state: "confirmed-failure",
      reason: "provider-project-field-changed",
    }),
    "Status mapping (PR handed back for review) · Set a Project field: confirmed-failure · Skipped: Status changed on GitHub since cab last saw it. · operation op-1",
  );
  // A GitLab merge train merge is described, not shown as a code.
  assert.equal(
    deliveryActionLine({
      ...base,
      kind: "pr.merge",
      state: "uncertain",
      reason: "provider-merge-train-pending",
    }),
    "Merge pull requests: uncertain · On the GitLab merge train; waits until it merges or drops out. · operation op-1",
  );
  assert.match(
    deliveryActionLine({
      ...base,
      kind: "pr.merge",
      state: "confirmed-failure",
      reason: "provider-merge-train-dropped",
    }),
    /Dropped from the GitLab merge train; nothing was merged\./,
  );
  // An operator comment an earlier build sent, or discarded at upgrade, still reads as history.
  assert.equal(
    deliveryActionLine({ ...base, kind: "issue.comment", caller: "operator" }),
    "Comment on issues: confirmed-success · receipt recorded · operation op-1",
  );
  assert.equal(
    deliveryActionLine({
      ...base,
      kind: "issue.comment",
      caller: "operator",
      state: "confirmed-failure",
      reason: "operator-comment-send-removed",
    }),
    "Comment on issues: confirmed-failure · operator-comment-send-removed · operation op-1",
  );
  // The same code on an agent action keeps its raw reason.
  assert.match(
    deliveryActionLine({ ...base, reason: "provider-http-404" }),
    /provider-http-404/,
  );
  // Each gate that held a refused completion action follows its reason.
  assert.equal(
    deliveryActionLine({
      ...base,
      kind: "pr.merge",
      state: "confirmed-failure",
      reason: "delivery-authority-stale-or-held",
      refusalReasons: ["open-interaction", "merge-target-not-current-delivery"],
    }),
    "Merge pull requests: confirmed-failure · delivery-authority-stale-or-held (open-interaction, merge-target-not-current-delivery) · operation op-1",
  );
});

test("each Jira status skip reads as its own sentence on a status-mapping write, and an agent's raw reason stays", () => {
  const line = (reason: string, caller: "service" | "agent" = "service") =>
    deliveryActionLine({
      kind: "issue.status",
      caller,
      event: caller === "service" ? "turnStarted" : null,
      state: "confirmed-failure",
      reason,
      operationId: "op-1",
    });
  const notes = [
    [
      "provider-issue-status-changed",
      "Skipped: the status changed in Jira since cab last saw it.",
    ],
    [
      "provider-issue-status-current",
      "Skipped: the issue is already in the mapped status.",
    ],
    [
      "provider-transition-unavailable",
      "Skipped: no available transition reaches the mapped status.",
    ],
    [
      "provider-transition-ambiguous",
      "Skipped: several transitions reach the mapped status.",
    ],
  ] as const;
  for (const [reason, note] of notes) {
    assert.match(line(reason), new RegExp(note.replace(/\./g, "\\.")));
    // An agent's issue.close ambiguity is not a status-mapping skip.
    assert.match(line(reason, "agent"), new RegExp(reason));
  }
});

test("a GitLab merge request is named in GitLab's form and links only over https", () => {
  const url = "https://gitlab.example.com/group/sub/app/-/merge_requests/12";
  const binding = {
    repositoryName: "group/sub/app",
    number: 12,
    url,
    codeHost: "gitlab" as const,
  };
  assert.equal(pullRequestReference(binding), "group/sub/app!12");
  assert.equal(safePullRequestUrl(url, "gitlab"), url);
  assert.equal(
    safePullRequestUrl(url),
    null,
    "GitHub links stay on github.com",
  );
  assert.equal(
    safePullRequestUrl(url.replace("https", "http"), "gitlab"),
    null,
  );
  assert.equal(safePullRequestUrl("javascript:alert(1)", "gitlab"), null);
  assert.equal(
    pullRequestReference({ ...binding, url: undefined }),
    "Merge request !12",
  );
  assert.equal(
    deliveryBlockerSentence("pr-not-confirmed-merged", "gitlab"),
    "Waiting for GitLab to confirm the merge request merged.",
  );
});

test("code-host actions are named for their host, and an absent host is GitHub", () => {
  assert.equal(
    codeHostActionLabel("pr.thread.resolve", "gitlab"),
    "GitLab discussion",
  );
  assert.equal(
    codeHostActionLabel("pr.edit", "gitlab"),
    "GitLab merge request",
  );
  assert.equal(codeHostActionLabel("branch.push", "gitlab"), "GitLab branch");
  assert.equal(
    codeHostActionLabel("pr.thread.reply", undefined),
    "GitHub review thread",
  );
  assert.equal(
    codeHostActionLabel("pr.ready", "github"),
    "GitHub pull request",
  );
  assert.equal(codeHostActionLabel("issue.comment", "gitlab"), null);
});

test("every action kind has a one-line approval headline", () => {
  assert.deepEqual(
    Object.keys(approvalHeadlines).sort(),
    [...actionKinds].sort(),
  );
  for (const kind of actionKinds)
    assert.match(approvalHeadlines[kind], /^[A-Z][^.\n]{0,79}$/, kind);
  assert.equal(
    approvalHeadlines["pr.update-branch"],
    "Update the pull request branch from its base",
  );
});

test("every action kind has a label and description, and an unknown kind reads as it is", () => {
  assert.deepEqual(deliveryActionKinds, actionKinds);
  for (const kind of actionKinds) {
    assert.ok(deliveryActionCopy[kind].label, kind);
    assert.ok(deliveryActionCopy[kind].description, kind);
  }
  assert.deepEqual(
    [
      "project.item.add",
      "project.field",
      "pr.create",
      "pr.thread.reply",
      "branch.push",
    ].map(deliveryActionLabel),
    [
      "Add issues to a Project",
      "Set a Project field",
      "Open pull requests",
      "Reply to review threads",
      "Push branches",
    ],
  );
  assert.equal(deliveryActionLabel("unknown.kind"), "unknown.kind");
  // The service's Jira status write keeps its label although no grant covers it.
  assert.equal(
    deliveryActionLabel("issue.status"),
    "Move Jira issues to a status",
  );
  assert.equal(deliveryActionKinds.includes("issue.status" as never), false);
});

test("a grant reads as a sentence of names, and an ID with no name says so", () => {
  const names = {
    repository: "acme/atlas",
    project: "Atlas roadmap",
    field: "Status",
    options: ["Ready"],
  };
  const field = {
    action: "project.field",
    repositoryId: "R_atlas",
    mode: "allow",
    projectNodeId: "PVT_atlas",
    fieldNodeId: "PVTSSF_status",
    optionNodeIds: ["PVTSSO_ready"],
  } as const;
  assert.equal(
    grantSentence(field, names),
    "Allow: set Status to Ready on Project Atlas roadmap for issues in acme/atlas",
  );
  assert.equal(
    grantSentence(
      {
        action: "project.item.add",
        repositoryId: "R_atlas",
        mode: "approval",
        projectNodeId: "PVT_atlas",
      },
      names,
    ),
    "Require approval: add issues in acme/atlas to Project Atlas roadmap",
  );
  assert.equal(
    grantSentence(
      { action: "branch.push", repositoryId: "R_atlas", mode: "approval" },
      names,
    ),
    "Require approval: push branches to acme/atlas",
  );
  assert.equal(
    grantSentence(
      { action: "pr.create", repositoryId: "R_atlas", mode: "allow" },
      names,
    ),
    "Allow: open pull requests in acme/atlas",
  );
  assert.equal(
    grantSentence({
      ...field,
      repositoryId: "R_x",
      projectNodeId: "PVT_x",
      fieldNodeId: "PVTSSF_x",
      optionNodeIds: ["PVTSSO_y"],
    }),
    "Allow: set PVTSSF_x (name not found) to PVTSSO_y (name not found) on Project PVT_x (name not found) for issues in R_x (name not found)",
  );
  // Names follow the option IDs, so one found among several stays with its own.
  assert.match(
    grantSentence(
      { ...field, optionNodeIds: ["A", "B"] },
      { ...names, options: [undefined, "Ready"] },
    ),
    /to A \(name not found\), Ready on/,
  );
});

test("registered change requests are counted for the item and a withdrawn one says so", () => {
  assert.equal(
    registeredChangeRequestsHeading(1),
    "1 change request registered for this item",
  );
  assert.equal(
    registeredChangeRequestsHeading(3),
    "3 change requests registered for this item",
  );
  assert.equal(
    registeredChangeRequestState({
      state: "OPEN",
      draft: true,
      withdrawn: false,
    }),
    "Draft",
  );
  assert.equal(
    registeredChangeRequestState({ state: "CLOSED", withdrawn: true }),
    "Withdrawn",
  );
  // A request withdrawn by a reopen keeps saying it merged.
  assert.equal(
    registeredChangeRequestState({ state: "MERGED", withdrawn: true }),
    "Merged",
  );
  assert.equal(
    registeredChangeRequestState({ state: "OPEN", withdrawn: true }),
    "Withdrawn",
  );
});

test("a converted binding gives way to the registered request that carries its live state", () => {
  const pr = (state: "OPEN" | "MERGED", extra = {}) => ({
    number: 7,
    repositoryName: "org/repo",
    state,
    ...extra,
  });
  const binding = pr("OPEN", { converted: true });
  const live = { ...pr("MERGED"), withdrawn: false };
  assert.equal(liveBinding({ binding, changeRequests: [live] }), null);
  assert.equal(summaryChangeRequest({ binding, changeRequests: [live] }), live);
  // A binding not converted, or one no registered request covers, still shows.
  assert.equal(
    liveBinding({ binding: pr("OPEN"), changeRequests: [live] })?.state,
    "OPEN",
  );
  assert.equal(liveBinding({ binding, changeRequests: [] }), binding);
  // A summary prefers a request still counting over a withdrawn one.
  const withdrawn = { ...pr("OPEN"), number: 8, withdrawn: true };
  assert.equal(
    summaryChangeRequest({ binding: null, changeRequests: [live, withdrawn] }),
    live,
  );
  assert.equal(
    summaryChangeRequest({ binding: null, changeRequests: [withdrawn] }),
    withdrawn,
  );
});
