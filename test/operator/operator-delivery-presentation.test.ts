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
  repositoryCredentialState,
  repositoryDeliveryNeeds,
  repositoryAuthorityGroups,
  codeHostActionLabel,
  codeHostChecksSummary,
  codeHostMergeMethods,
  defaultBranchMethodsNote,
  mergeMethodNotAllowedWarning,
  noRequiredChecksWarning,
  deliveryActionLine,
  deliveryBlockerSentence,
  mergeBlockerText,
  reviewHeadComparison,
  pullRequestReference,
  pullRequestRepository,
  pullRequestStateLabel,
  safePullRequestUrl,
} from "../../web/src/delivery-presentation.js";
import type {
  DeliveryPolicyValues,
  RepositoryDeliveryRead,
} from "../../web/src/delivery-policy-draft.js";

const deliveryRead: RepositoryDeliveryRead = {
  repositoryId: "R",
  mergeMethod: "squash",
  additionalChecks: [],
  suggestions: [],
  noRequiredChecks: false,
  codeHost: {
    status: "live",
    checks: [{ name: "check" }],
    allowedMethods: ["squash"],
  },
};
const levelPolicy = (
  level: "open-prs" | "merge-with-approval" | "merge-when-ready",
): DeliveryPolicyValues => ({
  mode: level === "open-prs" ? "reviewable-pr" : "through-merge",
  grants: repositoryLevelGrants("R", level),
  requiredChecks: [],
  repositories: [deliveryRead],
});

test("each preset summarises approval and merge authority, with met needs and no grants on other repositories", () => {
  for (const level of [
    "open-prs",
    "merge-with-approval",
    "merge-when-ready",
  ] as const) {
    const policy = levelPolicy(level);
    const groups = repositoryAuthorityGroups(policy.grants, "R", "usable");
    assert.deepEqual(
      groups.map((g) => g.group),
      ["Branch", "PR", "Merge", "Project/status"],
    );
    assert.match(groups[0]!.lines.join(), /Require approval: force-push/);
    assert.match(
      groups[2]!.lines.join(),
      level === "open-prs"
        ? /No grants/
        : level === "merge-with-approval"
          ? /Require approval: merge/
          : /Allow: merge/,
    );
    assert.equal(
      repositoryDeliveryNeeds(
        policy,
        "R",
        "github",
        "usable",
        deliveryRead,
      ).every((n) => n.met),
      true,
    );
    assert.equal(
      repositoryDeliveryNeeds(
        policy,
        "other",
        "github",
        "usable",
        deliveryRead,
      ).filter((n) => !n.met).length,
      2,
    );
  }
});

test("delivery needs explain missing credentials, host reads, grants, checks, method and mode without assuming unknown facts", () => {
  const policy = levelPolicy("merge-when-ready");
  policy.mode = "reviewable-pr";
  policy.repositories = [{ ...deliveryRead, mergeMethod: "rebase" }];
  const read = {
    ...deliveryRead,
    codeHost: {
      status: "live" as const,
      checks: [],
      allowedMethods: ["squash" as const],
    },
  };
  const text = repositoryDeliveryNeeds(policy, "R", "github", "unusable", read)
    .filter((n) => !n.met)
    .map((n) => n.text)
    .join(" ");
  assert.match(text, /Set a usable credential/);
  assert.match(text, /Change Completion mode/);
  assert.match(text, /Choose an allowed method/);
  assert.match(text, /Add an additional required check/);
  policy.repositories[0]!.additionalChecks = [{ name: "build" }];
  assert.ok(
    repositoryDeliveryNeeds(policy, "R", "github", "unknown", undefined).some(
      (n) => n.met && /Required checks/.test(n.text),
    ),
  );
  for (const reason of [
    "credential-missing",
    "provider-error",
    "timeout",
    "unsupported",
  ] as const) {
    const unavailable = {
      ...deliveryRead,
      codeHost: { status: "unavailable" as const, reason },
    };
    assert.match(
      repositoryDeliveryNeeds(policy, "R", "gitlab", "unknown", unavailable)
        .map((n) => n.text)
        .join(),
      /Check the credential, repository link and host access, then Refresh/,
    );
  }
});

test("preserved opaque required checks satisfy repository and legacy readiness without naming them", () => {
  const opaque = {
    kind: "unavailable",
    label: "Unavailable saved row",
    savedRow: {
      projectId: "project",
      section: "delivery-checks",
      version: 1,
      index: 0,
    },
  } satisfies DeliveryPolicyValues["requiredChecks"][number];
  const read: RepositoryDeliveryRead = {
    ...deliveryRead,
    codeHost: { status: "live", checks: [], allowedMethods: ["squash"] },
  };
  for (const repository of [true, false]) {
    const policy = levelPolicy("merge-when-ready");
    if (repository) policy.repositories = [{ ...read, additionalChecks: [] }];
    else delete policy.repositories;
    const settings = repository
      ? policy.repositories![0]!.additionalChecks
      : policy.requiredChecks;
    settings.push(opaque);
    const needs = () =>
      repositoryDeliveryNeeds(policy, "R", "github", "usable", read);
    assert.ok(
      needs().some(
        (n) =>
          n.met &&
          n.text ===
            "Required checks are configured; each merge must pass its actual gate.",
      ),
    );
    assert.doesNotMatch(
      needs()
        .map((n) => n.text)
        .join(" "),
      /No required checks/,
    );
    if (repository) assert.ok(needs().every((n) => n.met));
    settings.pop();
    assert.ok(needs().some((n) => !n.met && /No required checks/.test(n.text)));
  }
});

test("credential draft intents cannot claim usability, and GitLab uses its own host read", () => {
  const saved = { credentialConfigured: true, credential: { usable: true } };
  assert.equal(
    repositoryCredentialState(saved, "github", deliveryRead),
    "usable",
  );
  assert.equal(
    repositoryCredentialState(saved, "github", deliveryRead, "set"),
    "unknown",
  );
  assert.equal(
    repositoryCredentialState(saved, "github", deliveryRead, "clear"),
    "unusable",
  );
  assert.equal(
    repositoryCredentialState(
      { credentialConfigured: true },
      "github",
      deliveryRead,
    ),
    "unknown",
  );
  assert.equal(
    repositoryCredentialState(
      { credentialConfigured: false },
      "gitlab",
      deliveryRead,
    ),
    "usable",
  );
});

test("custom authority retains Project scopes, first matching action and credential limitations", () => {
  const grants: DeliveryPolicyValues["grants"] = [
    { action: "branch.push", repositoryId: "R", mode: "approval" },
    { action: "branch.push", repositoryId: "R", mode: "allow" },
    {
      action: "project.field",
      repositoryId: "R",
      mode: "approval",
      projectNodeId: "P",
      fieldNodeId: "F",
      optionNodeIds: ["ready"],
    },
  ];
  const groups = repositoryAuthorityGroups(grants, "R", "unknown");
  assert.equal(groups[0]!.lines.length, 1);
  assert.match(
    groups[0]!.lines[0]!,
    /Credential unconfirmed.*Require approval/,
  );
  assert.match(groups[3]!.lines[0]!, /ready.*Project P/);
  assert.match(
    repositoryAuthorityGroups(grants, "R", "unusable")[0]!.lines[0]!,
    /Unavailable until credential is fixed/,
  );
});

test("custom allow grants show mandatory adoption and recovery approval without losing names", () => {
  const grants = [
    { action: "pr.edit", repositoryId: "R", mode: "allow" },
    { action: "branch.adopt", repositoryId: "R", mode: "allow" },
    { action: "branch.force-push", repositoryId: "R", mode: "allow" },
  ] satisfies DeliveryPolicyValues["grants"];
  const sentences = grants.map((g) =>
    grantSentence(g, { repository: "acme/atlas" }),
  );
  for (const credential of ["usable", "unknown", "unusable"] as const) {
    const groups = repositoryAuthorityGroups(
      grants,
      "R",
      credential,
      sentences,
    );
    assert.match(
      groups[1]!.lines[0]!,
      /Allow: edit pull requests in acme\/atlas\.?$/,
    );
    assert.match(
      groups[0]!.lines[0]!,
      /Require approval: adopt existing branches to acme\/atlas \(always requires approval\)/,
    );
    assert.match(
      groups[0]!.lines[1]!,
      /Allow: force-push branches to acme\/atlas \(recovery from an outside change always requires approval\)/,
    );
    for (const line of [...groups[0]!.lines, ...groups[1]!.lines]) {
      if (credential === "unknown")
        assert.match(line, /^Credential unconfirmed/);
      if (credential === "unusable")
        assert.match(line, /^Unavailable until credential is fixed/);
    }
  }
});

test("unmet delivery needs point to existing repair controls", () => {
  const policy = levelPolicy("merge-when-ready");
  policy.mode = "reviewable-pr";
  policy.grants = policy.grants.filter(
    (g) => !("action" in g) || g.action !== "branch.push",
  );
  policy.repositories = [{ ...deliveryRead, mergeMethod: null }];
  const read = {
    ...deliveryRead,
    codeHost: {
      status: "live" as const,
      allowedMethods: ["squash" as const],
      checks: [],
    },
  };
  assert.deepEqual(
    repositoryDeliveryNeeds(policy, "R", "github", "unusable", read)
      .filter((n) => !n.met)
      .map((n) => n.fix),
    ["credential", "grants", "mode", "method", "checks"],
  );
  const unavailable = {
    ...deliveryRead,
    codeHost: {
      status: "unavailable" as const,
      reason: "credential-missing" as const,
    },
  };
  assert.deepEqual(
    repositoryDeliveryNeeds(policy, "R", "gitlab", "unusable", unavailable)
      .slice(0, 2)
      .map((n) => n.fix),
    ["settings", "refresh"],
  );
  assert.doesNotMatch(
    repositoryDeliveryNeeds(policy, "R", "github", "unusable", read)[0]!.text,
    /Delivery credentials/,
  );
});

test("opaque grants cannot let later visible Project or branch grants claim effective authority", () => {
  const opaque = {
    kind: "unavailable",
    label: "Unavailable saved row",
    savedRow: {
      projectId: "project",
      section: "delivery-grants",
      version: 1,
      index: 0,
    },
  } satisfies DeliveryPolicyValues["grants"][number];
  // An earlier approval grant can be withheld for one excluded option or supplemental scope.
  for (const visible of [
    {
      action: "project.field",
      repositoryId: "R",
      mode: "allow",
      projectNodeId: "P",
      fieldNodeId: "F",
      optionNodeIds: ["ready"],
    },
    { action: "branch.push", repositoryId: "R", mode: "allow" },
  ] satisfies DeliveryPolicyValues["grants"]) {
    assert.match(
      repositoryAuthorityGroups([visible], "R", "usable")
        .flatMap((g) => g.lines)
        .join(" "),
      /Allow:/,
    );
    for (const credential of ["usable", "unknown", "unusable"] as const) {
      const groups = repositoryAuthorityGroups(
        [opaque, visible],
        "R",
        credential,
      );
      assert.equal(groups.length, 4);
      assert.doesNotMatch(groups.flatMap((g) => g.lines).join(" "), /Allow:/);
      for (const { lines } of groups) {
        assert.match(
          lines.join(" "),
          /Effective authority is unconfirmed.*Refresh/,
        );
        assert.doesNotMatch(
          lines.join(" "),
          /Allow:|No grants|No Project grants/,
        );
      }
    }
  }
});

test("later overlapping Project options and supplemental branch scopes cannot overstate effective authority", () => {
  const grants: DeliveryPolicyValues["grants"] = [
    {
      action: "branch.push",
      repositoryId: "R",
      mode: "approval",
      projectNodeId: "ignored",
    },
    { action: "branch.push", repositoryId: "R", mode: "allow" },
    {
      action: "project.field",
      repositoryId: "R",
      mode: "approval",
      projectNodeId: "P",
      fieldNodeId: "F",
      optionNodeIds: ["ready"],
    },
    {
      action: "project.field",
      repositoryId: "R",
      mode: "allow",
      projectNodeId: "P",
      fieldNodeId: "F",
      optionNodeIds: ["ready", "done"],
    },
  ];
  const groups = repositoryAuthorityGroups(grants, "R", "usable");
  assert.equal(groups[0]!.lines.length, 1);
  assert.match(groups[0]!.lines[0]!, /^Require approval/);
  assert.match(groups[3]!.lines[0]!, /^Require approval.*ready/);
  assert.match(groups[3]!.lines[1]!, /^Allow.*done/);
  assert.doesNotMatch(groups[3]!.lines[1]!, /ready/);
});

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

import {
  repositoryDeliveryLevel,
  repositoryLevelGrants,
} from "../../src/core/delivery-levels.js";
import {
  deliveryLevelLabels,
  deliveryMergeWarning,
} from "../../web/src/delivery-presentation.js";

test("repository levels describe exact authority without crossing repository or tracker scopes", () => {
  for (const level of [
    "open-prs",
    "merge-with-approval",
    "merge-when-ready",
  ] as const) {
    const rows = repositoryLevelGrants("R", level);
    assert.equal(repositoryDeliveryLevel(rows, "R"), level);
    assert.equal(repositoryDeliveryLevel(rows, "42"), "not-set-up");
    assert.equal(
      repositoryDeliveryLevel(
        [
          ...rows,
          { action: "branch.adopt", repositoryId: "R", mode: "approval" },
        ],
        "R",
      ),
      level,
    );
    assert.equal(repositoryDeliveryLevel(rows.slice(1), "R"), "custom");
    for (const extra of [
      { ...rows[0]!, mode: "approval" as const },
      { ...rows[0]!, projectNodeId: "P" },
    ]) {
      assert.equal(
        repositoryDeliveryLevel([extra, ...rows.slice(1)], "R"),
        "custom",
      );
    }
    for (const duplicate of [
      [...rows, rows[0]!],
      [rows[0]!, ...rows],
    ])
      assert.equal(repositoryDeliveryLevel(duplicate, "R"), "custom");
    assert.equal(
      repositoryDeliveryLevel(
        [...rows, ...repositoryLevelGrants("42", "merge-when-ready")],
        "42",
      ),
      "merge-when-ready",
    );
  }
  assert.equal(repositoryDeliveryLevel([], "R"), "not-set-up");
  assert.equal(
    repositoryDeliveryLevel(
      [{ action: "issue.comment", repositoryId: "R", mode: "allow" }],
      "R",
    ),
    "not-set-up",
  );
  assert.equal(
    repositoryDeliveryLevel(
      [{ action: "branch.adopt", repositoryId: "R", mode: "approval" }],
      "R",
    ),
    "custom",
  );
  assert.equal(deliveryLevelLabels["open-prs"], "Open PRs");
  assert.equal(
    deliveryMergeWarning,
    "The lead will merge without asking once the merge gate reports no blockers. cab can't unmerge or revert a merge.",
  );
});

test("a repository's code-host checks read live, absent or unavailable, and no checks at all is a warning", () => {
  assert.equal(
    codeHostChecksSummary("github", { status: "live", checks: [{}] }),
    "GitHub requires these checks before merging:",
  );
  assert.equal(
    codeHostChecksSummary("gitlab", { status: "live", checks: [] }),
    "GitLab requires no checks before merging.",
  );
  for (const [reason, text] of [
    ["credential-missing", "no credential can read them"],
    ["provider-error", "the last read failed"],
    ["timeout", "the read took too long"],
    ["unsupported", "cab can't read them for this repository"],
  ] as const)
    assert.equal(
      codeHostChecksSummary(undefined, { status: "unavailable", reason }),
      `GitHub's required checks are unavailable: ${text}.`,
    );
  assert.equal(
    noRequiredChecksWarning("gitlab"),
    "No required checks: neither GitLab nor cab requires a check, so cab holds every merge for this repository. Add an additional required check or a code-host rule.",
  );
});

test("the default branch's merge methods are guidance, and a method it doesn't allow is a warning", () => {
  assert.deepEqual(codeHostMergeMethods.github, ["merge", "squash", "rebase"]);
  assert.deepEqual(codeHostMergeMethods.gitlab, ["merge", "squash"]);
  assert.equal(
    defaultBranchMethodsNote(["squash"]),
    "The default branch allows: squash. Merges into other branches follow their own rules.",
  );
  assert.equal(
    defaultBranchMethodsNote([]),
    "The default branch allows: no method cab can use. Merges into other branches follow their own rules.",
  );
  assert.equal(
    mergeMethodNotAllowedWarning("merge"),
    "The default branch doesn't allow merge commit, so cab holds merges into it until the method or the branch's rules change.",
  );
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
