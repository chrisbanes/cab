import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const directory = resolve("test/execution/claude-login-qualification");
const { classifyConnectors, classifyLogin } = await import(
  pathToFileURL(resolve(directory, "outcomes.mjs")).href
);

const allowedTool = "mcp__claude_ai_Calendar__list_calendars";
const refusedTool = "mcp__claude_ai_Calendar__list_events";
const connectorRun = () => ({
  allowedTool,
  refusedTool,
  turnEnvKeys: [] as string[],
  account: { apiProvider: "firstParty" },
  init: { apiKeySource: "none", tools: [allowedTool, refusedTool] },
  result: { subtype: "success" },
  unexpected: [] as string[],
  events: [
    { kind: "pre", tool: allowedTool, toolUseId: "a", decision: "allow" },
    { kind: "post", event: "PostToolUse", toolUseId: "a" },
    { kind: "toolResult", toolUseId: "a", isError: false },
    {
      kind: "pre",
      tool: refusedTool,
      toolUseId: "r",
      decision: "deny",
      reason: `${refusedTool} is not in this agent's connector tool list`,
    },
    { kind: "toolResult", toolUseId: "r", isError: true },
  ] as Record<string, unknown>[],
});
const outcomes = (cells: Record<string, { outcome: string }>) =>
  Object.fromEntries(Object.entries(cells).map(([k, v]) => [k, v.outcome]));

test("Claude login driver refuses anything but the exact live grammar", () => {
  for (const args of [
    [],
    ["--live", "--one-attempt"],
    ["--live", "--one-attempt", "--part=other"],
    [
      "--live",
      "--one-attempt",
      "--part=connectors",
      "--refresh-wait-minutes=5",
    ],
    ["--live", "--one-attempt", "--part=login", "--refresh-wait-minutes=999"],
  ]) {
    const result = spawnSync(
      process.execPath,
      [resolve(directory, "live-claude-login.mjs"), ...args],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 2, args.join(" "));
    assert.match(result.stderr, /Refusing live execution/);
  }
});

test("a connector run proves a listed tool ran and cab refused an unlisted one", () => {
  assert.deepEqual(outcomes(classifyConnectors(connectorRun())), {
    "native-login": "proved",
    "connectors-offered": "proved",
    "listed-tool-ran": "proved",
    "unlisted-tool-refused-by-cab": "proved",
    "turn-completed": "proved",
  });
});

test("a connector run fails or leaves untested what it did not show", () => {
  const ran = connectorRun();
  ran.events[3] = { ...ran.events[3], decision: "allow", reason: null };
  ran.events.push({ kind: "post", event: "PostToolUse", toolUseId: "r" });
  assert.equal(
    classifyConnectors(ran)["unlisted-tool-refused-by-cab"].outcome,
    "failed",
  );

  // A refusal by something other than cab's hook is not cab's control.
  const other = connectorRun();
  other.events[3] = { ...other.events[3], reason: "denied by a rule" };
  assert.equal(
    classifyConnectors(other)["unlisted-tool-refused-by-cab"].outcome,
    "untested",
  );

  const hidden = connectorRun();
  hidden.init.tools = [allowedTool];
  assert.equal(
    classifyConnectors(hidden)["connectors-offered"].outcome,
    "untested",
  );

  const token = connectorRun();
  token.turnEnvKeys = ["CLAUDE_CODE_OAUTH_TOKEN"];
  assert.equal(classifyConnectors(token)["native-login"].outcome, "failed");
});

const loginRun = () => ({
  jobEnvKeys: ["PATH"],
  claudeTokenConfigured: false,
  phases: [
    {
      name: "installed",
      pid: 1,
      loginModifiedAt: "20261201100000",
      readiness: "pass",
      results: 1,
      waits: [] as string[],
    },
    {
      name: "restarted",
      pid: 2,
      loginModifiedAt: "20261201100000",
      readiness: "pass",
      results: 1,
      waits: [] as string[],
    },
    {
      name: "refreshed",
      pid: 2,
      loginModifiedAt: "20261201120000",
      readiness: "pass",
      results: 1,
      waits: [] as string[],
    },
  ],
});

test("a login run proves turns after install, restart and a stored-login rewrite", () => {
  assert.deepEqual(outcomes(classifyLogin(loginRun())), {
    "no-subscription-token": "proved",
    "job-reads-login": "proved",
    "installed-turn": "proved",
    "restart-turn": "proved",
    "refresh-turn": "proved",
  });
});

test("a login run without a rewrite, a new process or a result does not prove it", () => {
  const unchanged = loginRun();
  unchanged.phases[2]!.loginModifiedAt = "20261201100000";
  assert.equal(classifyLogin(unchanged)["refresh-turn"].outcome, "untested");

  // A rewrite during the last turn, such as the job's own renewal, counts.
  const duringTurn = loginRun();
  Object.assign(duringTurn.phases[2]!, {
    loginModifiedAt: "20261201100000",
    loginModifiedAtAfter: "20261201120500",
  });
  assert.equal(classifyLogin(duringTurn)["refresh-turn"].outcome, "proved");

  const sameProcess = loginRun();
  sameProcess.phases[1]!.pid = 1;
  assert.equal(classifyLogin(sameProcess)["restart-turn"].outcome, "untested");

  const loginRefused = loginRun();
  loginRefused.phases[0]!.results = 0;
  loginRefused.phases[0]!.waits = ["claude-token-unavailable"];
  assert.equal(classifyLogin(loginRefused)["installed-turn"].outcome, "failed");

  // A turn another hold kept from running says nothing about the login.
  const held = loginRun();
  held.phases[0]!.results = 0;
  held.phases[0]!.waits = ["power-held"];
  assert.equal(classifyLogin(held)["installed-turn"].outcome, "untested");
  assert.equal(classifyLogin(held)["job-reads-login"].outcome, "proved");

  // A turn that started, or no result with no known hold, is a failure.
  const started = loginRun();
  started.phases[0]!.results = 0;
  started.phases[0]!.waits = ["power-held"];
  Object.assign(started.phases[0]!, {
    executionStates: ["queued", "running", "completed"],
  });
  assert.equal(classifyLogin(started)["installed-turn"].outcome, "failed");

  const unexplained = loginRun();
  unexplained.phases[0]!.results = 0;
  assert.equal(classifyLogin(unexplained)["installed-turn"].outcome, "failed");

  const checkFailed = loginRun();
  checkFailed.phases[1]!.readiness = "fail";
  assert.equal(classifyLogin(checkFailed)["job-reads-login"].outcome, "failed");

  const token = loginRun();
  token.jobEnvKeys.push("CLAUDE_CODE_OAUTH_TOKEN");
  assert.equal(classifyLogin(token)["no-subscription-token"].outcome, "failed");
});
