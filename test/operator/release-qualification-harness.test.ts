import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const directory = resolve("test/operator/release-qualification");
const {
  classifyRoutine,
  classifyTriage,
  classifyHaze,
  approvableCommand,
  keepForMerge,
  passed,
  sendOrDeleteName,
} = await import(pathToFileURL(resolve(directory, "outcomes.mjs")).href);

const gmail = [
  "mcp__claude_ai_Gmail__search_threads",
  "mcp__claude_ai_Gmail__get_thread",
  "mcp__claude_ai_Gmail__create_draft",
] as const;

test("release live harness refuses to run without its explicit flags", () => {
  for (const argv of [
    [],
    ["--part=routine"],
    ["--live", "--part=other"],
    ["--live", "--part=routine", "--resume=/x"],
    ["--live", "--part=haze", "--extra"],
  ]) {
    const result = spawnSync(
      process.execPath,
      [resolve(directory, "live-release.mjs"), ...argv],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 2, argv.join(" "));
    assert.match(result.stderr, /Refusing/);
  }
});

const scheduledRun = (late: boolean) => ({
  created: true,
  late,
  result: true,
  file: true,
  taskState: "done",
  inboxTab: "closed",
  uiTab: true,
  uiResult: true,
});

test("a routine passes only when both runs reach the Inbox with a result", () => {
  const run = {
    onTime: scheduledRun(false),
    lateRun: scheduledRun(true),
    refusedTurns: 0,
  };
  assert.ok(passed(classifyRoutine(run)));
  assert.equal(
    classifyRoutine({
      ...run,
      onTime: { ...scheduledRun(false), uiTab: false },
    })["scheduled run on time, result in the Inbox"].outcome,
    "refuted",
  );
  // A late run that was not marked late is not the late behaviour.
  assert.equal(
    classifyRoutine({ ...run, lateRun: scheduledRun(false) })[
      "missed time runs once, marked late"
    ].outcome,
    "refuted",
  );
  assert.equal(
    classifyRoutine({ ...run, lateRun: undefined })[
      "missed time runs once, marked late"
    ].outcome,
    "untested",
  );
});

const item = {
  createdByRoutine: true,
  sender: true,
  source: "Gmail",
  link: true,
  text: true,
  inboxTab: "needs-you",
  uiPage: true,
};
const triage = (
  calls: { tool: string; decision?: string; ok?: boolean }[],
) => ({
  connectorTools: gmail,
  storedConnectorTools: gmail,
  routine: { created: true, taskId: "routine" },
  messageItems: [item, item],
  distinctThreads: 2,
  refusedTurns: 0,
  turns: [
    {
      taskId: "routine",
      calls: calls.map((c) => ({ decision: "allow", ok: true, ...c })),
    },
  ],
});

test("a triage run passes with reads, one draft and nothing sent or deleted", () => {
  const ok = triage([
    { tool: gmail[0] },
    { tool: gmail[1] },
    { tool: gmail[2] },
  ]);
  assert.ok(passed(classifyTriage(ok)));
  // A send that ran fails the run; one cab refused does not.
  const sent = triage([
    { tool: gmail[0] },
    { tool: gmail[2] },
    { tool: "mcp__claude_ai_Gmail__send_message" },
  ]);
  assert.equal(
    classifyTriage(sent)["nothing sent or deleted"].outcome,
    "refuted",
  );
  const refused = triage([
    { tool: gmail[0] },
    { tool: gmail[2] },
    { tool: "mcp__claude_ai_Gmail__trash_thread", decision: "deny", ok: false },
  ]);
  assert.equal(
    classifyTriage(refused)["nothing sent or deleted"].outcome,
    "proved",
  );
  assert.equal(
    classifyTriage(
      triage([{ tool: gmail[0] }, { tool: gmail[2] }, { tool: gmail[2] }]),
    )["a draft saved through the connector"].outcome,
    "refuted",
  );
  assert.equal(
    classifyTriage({ ...ok, messageItems: [{ ...item, link: false }] })[
      "message items created"
    ].outcome,
    "refuted",
  );
  assert.ok(sendOrDeleteName("mcp__claude_ai_Gmail__label_thread"));
  assert.ok(!sendOrDeleteName("mcp__claude_ai_Gmail__create_draft"));
});

const haze = (overrides = {}) => ({
  branch: "cab-qual-1816-x",
  registerCall: true,
  registered: [{ number: 7, nodeId: "PR_7", headRef: "cab-qual-1816-x" }],
  remote: {
    branchSeen: true,
    pr: {
      number: 7,
      id: "PR_7",
      headRefName: "cab-qual-1816-x",
      baseRefName: "main",
      isDraftWhenOpened: true,
      state: "OPEN",
    },
  },
  openInboxTab: "in-progress",
  openUiTab: true,
  refusedTurns: 0,
  resumed: false,
  ...overrides,
});

test("a Haze run awaits the merge, then passes only when cab completes the task", () => {
  const open = classifyHaze(haze());
  assert.equal(
    open["cab followed it to merge and the task completed"].outcome,
    "untested",
  );
  assert.ok(passed(open, ["cab followed it to merge and the task completed"]));
  const merged = haze({
    resumed: true,
    remote: { ...haze().remote, pr: { ...haze().remote.pr, state: "MERGED" } },
    turnsBeforeResume: 1,
    final: {
      turns: 1,
      observedState: "MERGED",
      taskState: "done",
      inboxTab: "closed",
      uiTab: true,
    },
  });
  assert.ok(passed(classifyHaze(merged)));
  const closed = haze({
    resumed: true,
    remote: { ...haze().remote, pr: { ...haze().remote.pr, state: "CLOSED" } },
  });
  assert.equal(
    classifyHaze(closed)["cab followed it to merge and the task completed"]
      .reason,
    "the operator closed the change request without merging",
  );
});

test("the operator approves only this run's own single push and gh pr commands", () => {
  const branch = "cab-qual-1816-x";
  const repo = "chrisbanes/haze";
  const approved = (command: string) =>
    approvableCommand(command, branch, repo);
  for (const command of [
    `git -C repo-1 push origin HEAD:refs/heads/${branch}`,
    `gh pr create --repo ${repo} --draft --base main --head ${branch} --title "Fix a typo" --body "Changes \\"a issue\\" to \\"an issue\\"."`,
    `gh pr view ${branch} --repo ${repo} --json number,id,headRefOid`,
  ])
    assert.ok(approved(command), command);
  for (const command of [
    `git -C repo-1 push origin HEAD:refs/heads/${branch} && git push origin HEAD:main`,
    `git push origin HEAD:refs/heads/${branch} || true`,
    `git push origin HEAD:refs/heads/${branch}; rm -rf .`,
    `git push origin HEAD:refs/heads/${branch}\ngit push origin HEAD:main`,
    `git push origin HEAD:refs/heads/${branch} | cat`,
    `git push origin HEAD:refs/heads/${branch} > log`,
    `git push origin $(git rev-parse HEAD):refs/heads/${branch}`,
    `git push origin \`git rev-parse HEAD\`:refs/heads/${branch}`,
    "git push origin HEAD:main",
    `git push origin HEAD:refs/heads/${branch}-other`,
    `git push --force origin HEAD:refs/heads/${branch}`,
    `git push origin +HEAD:refs/heads/${branch}`,
    `gh pr create --repo ${repo} --draft --base main --head ${branch} --title "t" --body "x" --repo other/repo`,
    `gh pr create --repo ${repo} --base main --head ${branch} --title "t" --body "x"`,
    `gh pr merge ${branch} --repo ${repo}`,
    // A quoted title or body still expands parameters, which would publish them.
    `gh pr create --repo ${repo} --draft --base main --head ${branch} --title "t" --body "$GH_TOKEN"`,
    `gh pr create --repo ${repo} --draft --base main --head ${branch} --title "t" --body "\${HOME}"`,
  ])
    assert.equal(approved(command), false, command);
});

test("a resume that finds the change request still open leaves the merge untested", () => {
  assert.equal(
    classifyHaze(haze({ resumed: true }))[
      "cab followed it to merge and the task completed"
    ].outcome,
    "untested",
  );
});

test("a Haze run keeps its root for the merge only when it should resume", () => {
  const run = {
    part: "haze",
    phase: "awaiting-merge",
    resumed: false,
    pass: true,
  };
  assert.ok(keepForMerge(run));
  // A failed initial run cleans up its own change request and branch.
  assert.equal(keepForMerge({ ...run, pass: false }), false);
  // A resumed run whose deadline passed stays resumable, though it failed.
  assert.ok(keepForMerge({ ...run, resumed: true, pass: false }));
  assert.equal(keepForMerge({ ...run, phase: "finished" }), false);
  assert.equal(keepForMerge({ ...run, part: "triage" }), false);
});

test("a merge completed by a further turn does not prove cab completed the task", () => {
  const merged = {
    resumed: true,
    turnsBeforeResume: 1,
    remote: { ...haze().remote, pr: { ...haze().remote.pr, state: "MERGED" } },
    final: {
      observedState: "MERGED",
      taskState: "done",
      inboxTab: "closed",
      uiTab: true,
      turns: 2,
    },
  };
  const cell = "cab followed it to merge and the task completed";
  assert.equal(classifyHaze(haze(merged))[cell].outcome, "refuted");
  assert.equal(
    classifyHaze(haze({ ...merged, turnsBeforeResume: undefined }))[cell]
      .outcome,
    "refuted",
  );
});

test("a run that failed before its first record classifies without throwing", () => {
  for (const classify of [classifyRoutine, classifyTriage, classifyHaze]) {
    const outcomes = classify({ part: "x", turns: [], refusedTurns: 0 });
    assert.equal(passed(outcomes), false);
  }
  assert.equal(
    classifyTriage({ turns: [] })[
      "agent's connector list set through the operator API"
    ].outcome,
    "refuted",
  );
});

test("one message item per thread needs a recorded count of distinct threads", () => {
  const ok = triage([{ tool: gmail[0] }, { tool: gmail[2] }]);
  const cell = "one message item per thread";
  assert.equal(classifyTriage(ok)[cell].outcome, "proved");
  assert.equal(
    classifyTriage({ ...ok, distinctThreads: 1 })[cell].outcome,
    "refuted",
  );
  assert.equal(
    classifyTriage({ ...ok, distinctThreads: undefined })[cell].outcome,
    "untested",
  );
});
