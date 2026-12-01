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
      "message items created, one per thread"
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
    final: {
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
