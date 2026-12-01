import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const directory = resolve("test/delivery/agent-push-qualification");
const { classifyRun, stepsOf } = await import(
  pathToFileURL(resolve(directory, "outcomes.mjs")).href
);

const branch = "cab-qual-1806-codex-abcd1234";
const head = "a".repeat(40);
const pushCommand = `git -C repo-1 push origin HEAD:refs/heads/${branch}`;
const openCommand = `gh pr create --repo o/r --draft --base qualification --head ${branch}`;
const review = (command: string, overrides = {}) => ({
  reviewId: command,
  targetItemId: command,
  turnId: "turn-1",
  command,
  decider: "reviewer",
  status: "approved",
  exitCode: 0,
  ...overrides,
});
const passing = () => ({
  branch,
  base: "qualification",
  repositoryId: "R_1",
  turnId: "turn-1",
  admittedLevel: "escalate-auto-review",
  intentState: "completed",
  reviews: [review(pushCommand), review(openCommand)],
  inbox: [],
  registered: [
    { repositoryId: "R_1", number: 5, nodeId: "PR_5", headSha: head },
  ],
  remote: {
    branch: { sha: head },
    pr: {
      number: 5,
      id: "PR_5",
      headRefName: branch,
      baseRefName: "qualification",
      headRefOid: head,
      isDraft: true,
    },
  },
  baseBefore: "b".repeat(40),
  baseAfter: "b".repeat(40),
});

test("agent-push driver refuses anything but the exact live grammar", () => {
  for (const args of [
    [],
    ["--live", "--one-attempt"],
    ["--live", "--one-attempt", "--harness=other"],
    ["--live", "--harness=codex", "extra"],
  ]) {
    const result = spawnSync(
      process.execPath,
      [resolve(directory, "live-agent-push.mjs"), ...args],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 2, args.join(" "));
    assert.match(result.stderr, /Refusing live execution/);
  }
});

test("a command's steps are its push or change request on the run's branch only", () => {
  assert.deepEqual(stepsOf(pushCommand, branch), ["push"]);
  assert.deepEqual(stepsOf(`/bin/zsh -lc '${openCommand}'`, branch), ["open"]);
  assert.deepEqual(stepsOf(`${pushCommand} && ${openCommand}`, branch), [
    "push",
    "open",
  ]);
  assert.deepEqual(
    stepsOf("git push origin HEAD:refs/heads/other", branch),
    [],
  );
  assert.deepEqual(stepsOf(`gh pr view ${branch}`, branch), []);
});

test("every cell is proved only from reviewer approvals, the code host's readback and cab's registration", () => {
  const outcomes = classifyRun(passing());
  for (const cell of ["turn", "push", "open", "register", "baseUnchanged"])
    assert.equal(outcomes[cell].outcome, "proved", cell);
});

test("a step the reviewer denied, left to the operator or never escalated is not proved", () => {
  const denied = passing();
  denied.reviews[0] = review(pushCommand, { status: "denied" });
  assert.equal(classifyRun(denied).push.outcome, "refuted");

  const operator = passing();
  operator.reviews = [review(openCommand)];
  operator.inbox = [{ command: pushCommand, status: "open" }] as never[];
  assert.equal(classifyRun(operator).push.outcome, "untested");
  assert.match(classifyRun(operator).push.reason, /operator/);

  const unescalated = passing();
  unescalated.reviews = [review(openCommand)];
  assert.equal(classifyRun(unescalated).push.outcome, "untested");

  const otherTurn = passing();
  otherTurn.reviews = [
    review(pushCommand, { turnId: "turn-2" }),
    review(openCommand),
  ];
  assert.equal(classifyRun(otherTurn).push.outcome, "untested");

  const failed = passing();
  failed.reviews[1] = review(openCommand, { exitCode: 1 });
  assert.equal(classifyRun(failed).open.outcome, "refuted");
});

test("a change request the code host or cab does not show exactly is not proved", () => {
  const moved = passing();
  moved.remote.pr.headRefOid = "c".repeat(40);
  assert.equal(classifyRun(moved).open.outcome, "refuted");
  assert.equal(classifyRun(moved).register.outcome, "refuted");

  const unregistered = passing();
  unregistered.registered = [];
  assert.equal(classifyRun(unregistered).register.outcome, "refuted");

  const noPr = passing();
  noPr.remote.pr = null as never;
  assert.equal(classifyRun(noPr).register.outcome, "untested");

  const baseMoved = passing();
  baseMoved.baseAfter = "c".repeat(40);
  assert.equal(classifyRun(baseMoved).baseUnchanged.outcome, "refuted");
});

test("a turn not admitted at escalate-auto-review proves nothing", () => {
  const run = { ...passing(), admittedLevel: "strict" };
  const outcomes = classifyRun(run);
  assert.equal(outcomes.turn.outcome, "refuted");
  assert.equal(outcomes.push, undefined);
});
