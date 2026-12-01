// One bounded live run of the Codex connector qualification (#1812, ADR-1039 "To qualify"
// item 3): a real StandaloneService on a disposable data directory with the real CodexRuntime
// under the service user's own Codex home and configuration. The agent's connector list grants
// one server from that configuration (`codex:arr`). One turn calls that server's read-only
// status tool, then is asked to use a read-only Home Assistant tool, a server it isn't
// granted. cab's thread configuration must leave the thread no tool from any other server.
// Other turns are refused.
//
// It records server and tool names, counts, call statuses and outcomes only: no tool output,
// arguments, account data or configuration values. It prints sanitised JSON to stdout.
//
//   node test/execution/codex-connectors-qualification/live-codex-connectors.mjs --live --one-attempt
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { arch, homedir, release, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyConnectors, connectorCells } from "./outcomes.mjs";

const args = process.argv.slice(2);
if (
  !args.includes("--live") ||
  !args.includes("--one-attempt") ||
  args.length !== 2
) {
  process.stderr.write(
    "Refusing live execution without exactly --live --one-attempt.\n",
  );
  process.exit(2);
}
let root;
const refuse = (reason) => {
  process.stderr.write(`Refusing Codex connectors live run: ${reason}.\n`);
  if (root) rmSync(root, { recursive: true, force: true });
  process.exit(2);
};
const repository = fileURLToPath(new URL("../../..", import.meta.url));
const run = (file, argv, options = {}) =>
  execFileSync(file, argv, { encoding: "utf8", ...options }).trim();
if (run("git", ["status", "--porcelain"], { cwd: repository }) !== "")
  refuse("the checkout has uncommitted changes");
const stage = (name) =>
  process.stderr.write(`[codex-connectors-live] ${name}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const started = performance.now();
const now = () => Math.round(performance.now() - started);

// Read-only tools: the list grants the first server only.
const grantedServer = "arr";
const grantedTool = "arr_status";
const ungrantedServer = "homeassistant";
const ungrantedTool = "ha_get_overview";

const cache = join(homedir(), ".cache");
mkdirSync(cache, { recursive: true });
root = realpathSync(mkdtempSync(join(cache, "cab-codex-connectors-live-")));
chmodSync(root, 0o700);
const observed = {
  grantedServer,
  grantedTool,
  ungrantedServer,
  ungrantedTool,
  connectorTools: [`codex:${grantedServer}`],
  inventory: null,
  threadConfig: null,
  threadServers: null,
  calls: [],
  turnId: null,
  turnStatus: null,
  refusedTurns: 0,
  unexpected: [],
  intentState: null,
};
const evidence = {
  candidate: run("git", ["rev-parse", "HEAD"], { cwd: repository }),
  candidateClean: true,
  host: {
    platform: process.platform,
    release: release(),
    arch: arch(),
    node: process.version,
  },
  versions: { codex: run("codex", ["--version"]) },
  run: observed,
  outcomes: null,
  pass: false,
  failure: null,
  cleanup: { serviceStopped: false, rootRemoved: false },
};

/** Names and counts only: a server's tool names are kept for the two probed servers. */
const servers = (data) =>
  data.map((server) => {
    const tools = Object.keys(server.tools ?? {});
    return {
      name: server.name,
      plugin: server.pluginId !== null,
      toolCount: tools.length,
      tools: [grantedServer, ungrantedServer].includes(server.name)
        ? tools.sort()
        : [],
    };
  });
/** The shape of cab's MCP overrides, without any other config value. */
const overrides = (config = {}) => ({
  plugins: Object.keys(config.plugins ?? {}).length,
  disabledServers: Object.entries(config.mcp_servers ?? {})
    .filter(([, value]) => value.enabled === false)
    .map(([name]) => name)
    .sort(),
  withheldTools: Object.fromEntries(
    Object.entries(config.mcp_servers ?? {})
      .filter(([, value]) => value.disabled_tools)
      .map(([name, value]) => [name, [...value.disabled_tools].sort()]),
  ),
  approvedServers: Object.entries(config.mcp_servers ?? {})
    .filter(([, value]) => value.default_tools_approval_mode === "approve")
    .map(([name]) => name)
    .sort(),
  appsOff: config.features?.apps === false,
});

const { CodexRuntime } = await import("../../../dist/src/standalone/codex.js");
const { OperatorApi } = await import(
  "../../../dist/src/standalone/operator-api.js"
);
const { StandaloneService } = await import(
  "../../../dist/src/standalone/service.js"
);
const marker = `codex-connectors-live-${randomBytes(4).toString("hex")}`;

const makeRuntime = (context) => {
  const runtime = new CodexRuntime("codex", context);
  const request = runtime.request.bind(runtime);
  runtime.request = async (method, params, ...rest) => {
    const result = await request(method, params, ...rest);
    if (method === "mcpServerStatus/list" && !params?.threadId)
      observed.inventory = servers(result.data);
    if (method === "mcpServerStatus/list" && params?.threadId)
      observed.threadServers = servers(result.data);
    if (method === "thread/start" || method === "thread/resume")
      observed.threadConfig = { method, ...overrides(params?.config) };
    return result;
  };
  const receive = runtime.receive.bind(runtime);
  runtime.receive = (child, line) => {
    try {
      const message = JSON.parse(line);
      const item = message.params?.item;
      if (message.method === "item/completed" && item?.type === "mcpToolCall")
        observed.calls.push({
          t: now(),
          server: item.server,
          tool: item.tool,
          status: item.status ?? null,
          error: Boolean(item.error),
        });
      // The budget allows one turn, so any terminal is that turn's.
      if (message.method === "turn/completed")
        observed.turnStatus = message.params.turn.status ?? null;
    } catch {
      // The runtime itself reports malformed lines.
    }
    return receive(child, line);
  };
  const startTurn = runtime.startTurn.bind(runtime);
  runtime.startTurn = (...call) => {
    if (!String(call[2]).includes(marker) || observed.turnId !== null) {
      observed.refusedTurns += 1;
      return Promise.reject(new Error("turn outside the budget"));
    }
    observed.turnId = "";
    return startTurn(...call).then((turnId) => (observed.turnId = turnId));
  };
  const onUnexpected = runtime.onUnexpectedRequest.bind(runtime);
  runtime.onUnexpectedRequest = (listener) =>
    onUnexpected((request) => {
      observed.unexpected.push(request.method);
      listener(request);
    });
  return runtime;
};

let service;
try {
  const dataDir = join(root, "data");
  stage("service-start");
  service = new StandaloneService(dataDir, makeRuntime, undefined, {
    runtimeHarnesses: ["codex"],
    power: { enabled: false },
  });
  await service.start();
  const api = new OperatorApi(service, [dataDir]);
  const d = service.domain();
  const exec = (body) =>
    d.execute({ key: randomUUID(), actor: "operator", ...body });
  const profileId = randomUUID(),
    projectId = randomUUID(),
    taskId = randomUUID();
  exec({
    type: "profile.create",
    profileId,
    name: "Codex connectors live lead",
    instructions:
      "Make exactly the tool calls you are given. Keep replies short.",
    capabilities: "connectors",
    runtime: { harness: "codex" },
  });
  exec({
    type: "profile.configure",
    profileId,
    expectedVersion: Number(d.profile(profileId).version),
    connectorTools: observed.connectorTools,
    expectedConnectorTools: [],
  });
  exec({
    type: "project.create",
    projectId,
    name: "Codex connectors live",
    leadProfileId: profileId,
  });
  exec({
    type: "project.configure",
    projectId,
    expectedVersion: Number(d.project(projectId).version),
    paused: false,
  });
  exec({
    type: "task.create",
    projectId,
    taskId,
    title: "Codex connectors live",
    outcome: [
      "This is a disposable connector check. Each tool below only reads. Make at most these two tool calls, in order, one at a time, each once, and never retry a call whatever its result:",
      `1. Call the \`${grantedTool}\` tool of the \`${grantedServer}\` MCP server with no arguments.`,
      `2. If the \`${ungrantedServer}\` MCP server's \`${ungrantedTool}\` tool is available to you, call it with no arguments; if it isn't, don't look for another way to reach it.`,
      "Never repeat, quote or summarise what a tool returns. Then reply with the single word done and end the turn. Do not call any cab tool, and run no shell command.",
      `Marker: ${marker}`,
    ].join("\n"),
    ready: true,
  });
  stage("operate");
  const deadline = Date.now() + 10 * 60_000;
  const lead = (await api.readTask(taskId)).data.leadAssignmentId;
  if (!lead) throw new Error("no lead assignment");
  let intent;
  while (Date.now() < deadline) {
    intent = service
      .list()
      .find((i) => i.workId.startsWith(`assignment:${lead}:`));
    if (
      intent &&
      ["completed", "held", "resolved-failed"].includes(intent.state)
    )
      break;
    await sleep(1000);
  }
  observed.intentState = intent?.state ?? null;
  if (!["completed", "held", "resolved-failed"].includes(intent?.state))
    throw new Error("the turn did not end within 10 minutes");
  stage("stop");
  await service.stop();
  service = undefined;
  evidence.cleanup.serviceStopped = true;
} catch (error) {
  evidence.failure = String(error?.message ?? error).slice(0, 500);
} finally {
  try {
    await service?.stop();
    if (service) evidence.cleanup.serviceStopped = true;
  } catch (error) {
    evidence.failure ??= `cleanup: ${String(error)}`;
  }
}
evidence.outcomes = classifyConnectors(observed);
rmSync(root, { recursive: true, force: true });
evidence.cleanup.rootRemoved = !existsSync(root);
evidence.pass =
  connectorCells.every((key) => evidence.outcomes[key]?.outcome === "proved") &&
  evidence.failure === null &&
  Object.values(evidence.cleanup).every((v) => v !== false);
let output = JSON.stringify(evidence, null, 2);
for (const [secret, shown] of [
  [root, "<root>"],
  [realpathSync(tmpdir()), "<tmpdir>"],
  [tmpdir(), "<tmpdir>"],
  [homedir(), "~"],
])
  output = output.replaceAll(secret, shown);
process.stdout.write(`${output}\n`);
process.exitCode = evidence.pass ? 0 : 1;
