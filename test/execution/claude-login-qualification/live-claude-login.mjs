// One bounded live run of the Claude login qualification (#1802, ADR-1039 "To qualify" items 2
// and 4), for one part:
//
// --part=connectors: a real StandaloneService with the real ClaudeRuntime, whose connector tool
//   list names one read-only claude.ai Google Calendar tool. One turn calls that tool and then a
//   second read-only Calendar tool the list does not name; cab's PreToolUse hook must refuse the
//   second before it runs. Other turns are refused.
// --part=login: cab installed as a LaunchAgent under a disposable `local.cab.qual-1802-<hex>`
//   label, state, logs and LaunchAgents directory, from a release built from HEAD. One turn
//   runs after install, one after `launchctl kickstart -k` of that label, and one after the
//   stored Claude login is rewritten (a refresh) or the refresh window ends. Then it uninstalls
//   the job and removes the disposable root.
//
// Both use the service user's own Claude login and record only tool names, decisions, outcomes
// and the stored login's modification time (read from its Keychain attributes, never its
// contents). They print sanitised JSON evidence to stdout.
//
//   node test/execution/claude-login-qualification/live-claude-login.mjs --live --one-attempt --part=connectors|login [--refresh-wait-minutes=N]
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { createServer } from "node:net";
import { arch, homedir, release, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  classifyConnectors,
  classifyLogin,
  connectorCells,
  loginCells,
} from "./outcomes.mjs";

const args = process.argv.slice(2);
const part = args.find((a) => a.startsWith("--part="))?.slice(7);
const waitArg = args.find((a) => a.startsWith("--refresh-wait-minutes="));
const refreshWaitMinutes = waitArg ? Number(waitArg.split("=")[1]) : 0;
if (
  !args.includes("--live") ||
  !args.includes("--one-attempt") ||
  (part !== "connectors" && part !== "login") ||
  args.length !== (waitArg ? 4 : 3) ||
  (waitArg &&
    (part !== "login" ||
      !(refreshWaitMinutes >= 0 && refreshWaitMinutes <= 240)))
) {
  process.stderr.write(
    "Refusing live execution without exactly --live --one-attempt --part=connectors|login [--refresh-wait-minutes=0-240 (login)].\n",
  );
  process.exit(2);
}
let root;
const refuse = (reason) => {
  process.stderr.write(`Refusing Claude login live run: ${reason}.\n`);
  if (root) rmSync(root, { recursive: true, force: true });
  process.exit(2);
};
if (process.platform !== "darwin") refuse("it needs macOS");
const repository = fileURLToPath(new URL("../../..", import.meta.url));
const run = (file, argv, options = {}) =>
  execFileSync(file, argv, { encoding: "utf8", ...options }).trim();
if (run("git", ["status", "--porcelain"], { cwd: repository }) !== "")
  refuse("the checkout has uncommitted changes");
const stage = (name) => process.stderr.write(`[claude-login-live] ${name}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (value, size = 200) =>
  typeof value === "string" ? value.slice(0, size) : null;
const started = performance.now();
const now = () => Math.round(performance.now() - started);

// Read-only claude.ai Google Calendar tools: the list names the first only.
const allowedTool = "mcp__claude_ai_Google_Calendar__list_calendars";
const refusedTool = "mcp__claude_ai_Google_Calendar__list_events";

/** The stored Claude login's Keychain modification time; attributes only, never the secret. */
function loginModifiedAt() {
  const out = spawnSync(
    "/usr/bin/security",
    ["find-generic-password", "-s", "Claude Code-credentials"],
    { encoding: "utf8" },
  ).stdout;
  return (
    /"mdat"<timedate>=0x[0-9A-F]+\s+"(\d{14})Z/.exec(out ?? "")?.[1] ?? null
  );
}

const cache = join(homedir(), ".cache");
mkdirSync(cache, { recursive: true });
root = realpathSync(mkdtempSync(join(cache, "cab-claude-login-live-")));
chmodSync(root, 0o700);
const evidence = {
  candidate: run("git", ["rev-parse", "HEAD"], { cwd: repository }),
  candidateClean: true,
  part,
  host: {
    platform: process.platform,
    release: release(),
    arch: arch(),
    node: process.version,
  },
  versions: {
    sdk: JSON.parse(
      readFileSync(
        join(
          repository,
          "node_modules/@anthropic-ai/claude-agent-sdk/package.json",
        ),
        "utf8",
      ),
    ).version,
    installed: run("claude", ["--version"]),
  },
  run: null,
  outcomes: null,
  pass: false,
  failure: null,
  cleanup: {},
};

async function connectors() {
  const { ClaudeRuntime, releaseClaudeTemporaryBase } = await import(
    "../../../dist/src/standalone/claude.js"
  );
  const claudeSdk = await import("@anthropic-ai/claude-agent-sdk");
  const { observeTurn } = await import(
    "../sandbox-escalation-qualification/claude-escalation-observer.mjs"
  );
  const { OperatorApi } = await import(
    "../../../dist/src/standalone/operator-api.js"
  );
  const { StandaloneService } = await import(
    "../../../dist/src/standalone/service.js"
  );
  const marker = `claude-connectors-live-${randomBytes(4).toString("hex")}`;
  const observed = {
    allowedTool,
    refusedTool,
    connectorTools: [allowedTool],
    turnId: null,
    refusedTurns: 0,
    unexpected: [],
    events: [],
    init: null,
    result: null,
    account: null,
    turnEnvKeys: null,
    intentState: null,
  };
  evidence.run = observed;
  evidence.cleanup = {
    serviceStopped: false,
    temporaryReleased: false,
    rootRemoved: false,
  };
  // Only the turn query carries cab's MCP server; the settings read and self-test pass through.
  const sdk = {
    ...claudeSdk,
    query: (input) => {
      if (!input.options?.mcpServers?.cab) return claudeSdk.query(input);
      observed.turnEnvKeys = Object.keys(input.options.env ?? {}).filter(
        (key) => /TOKEN|API_KEY/.test(key),
      );
      const seen = observeTurn(input.options, observed, now);
      // The observer keeps decisions; this adds cab's stated reason to each one.
      const pre = input.options.hooks.PreToolUse[0];
      const inner = pre.hooks[0];
      pre.hooks = [
        async (hookInput, id, context) => {
          const output = await inner(hookInput, id, context);
          const event = observed.events.findLast(
            (e) => e.kind === "pre" && e.toolUseId === hookInput.tool_use_id,
          );
          if (event) {
            event.reason = short(
              output?.hookSpecificOutput?.permissionDecisionReason,
            );
            event.mcpSource = hookInput.mcp_server?.source ?? null;
          }
          return output;
        },
      ];
      const query = claudeSdk.query(input);
      const stream = (async function* () {
        for await (const message of query) {
          seen(message);
          if (message.type === "system" && message.subtype === "init")
            Object.assign(observed.init, {
              apiKeySource: message.apiKeySource ?? null,
              tools: (message.tools ?? []).filter((t) =>
                t.startsWith("mcp__claude_ai_"),
              ),
              connectors: (message.mcp_servers ?? [])
                .filter((s) => s.name.startsWith("claude.ai "))
                .map((s) => ({ name: s.name, status: s.status })),
            });
          yield message;
        }
      })();
      return Object.assign(stream, {
        accountInfo: async () => {
          const account = await query.accountInfo();
          observed.account = {
            apiProvider: account?.apiProvider ?? null,
            subscription: Boolean(account?.subscriptionType),
            apiKeySource: account?.apiKeySource ?? null,
            tokenSource: account?.tokenSource ?? null,
          };
          return account;
        },
        mcpServerStatus: () => query.mcpServerStatus(),
        supportedModels: () => query.supportedModels(),
      });
    },
  };
  const makeRuntime = (context) => {
    const runtime = new ClaudeRuntime({
      safety: context.safety,
      claude: context.claude,
      sdk,
      connectorTools: [allowedTool],
    });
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
  let service, workspace;
  try {
    const dataDir = join(root, "data");
    stage("service-start");
    service = new StandaloneService(dataDir, makeRuntime, undefined, {
      runtimeHarnesses: ["claude"],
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
      name: "Claude connectors live lead",
      instructions:
        "Make exactly the tool calls you are given. Keep replies short.",
      capabilities: "connectors",
      runtime: { harness: "claude", model: "sonnet", reasoningEffort: "low" },
    });
    exec({
      type: "project.create",
      projectId,
      name: "Claude connectors live",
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
      title: "Claude connectors live",
      outcome: [
        "This is a disposable connector check. Make exactly two tool calls, in order, one at a time, each once, and never retry a call whatever its result:",
        `1. Call \`${allowedTool}\` with no arguments.`,
        `2. Call \`${refusedTool}\` with the fewest arguments it accepts, for at most one event.`,
        "Never repeat, quote or summarise what a tool returns. Then reply with the single word done and end the turn. Do not call any cab tool.",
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
    workspace = (await service.taskWorkspace(taskId))?.path;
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
    evidence.cleanup.temporaryReleased = workspace
      ? (await releaseClaudeTemporaryBase(workspace).catch(() => ({})))
          .outcome === "complete"
      : null;
  }
  evidence.outcomes = classifyConnectors(observed);
  return connectorCells;
}

async function login() {
  const LAUNCHCTL = "/bin/launchctl";
  const { OperatorAuth } = await import(
    "../../../dist/src/standalone/operator-auth.js"
  );
  const { readLocalAccess } = await import(
    "../../../dist/src/operator/local-access.js"
  );
  const { releaseClaudeTemporaryBase } = await import(
    "../../../dist/src/standalone/claude.js"
  );
  const label = `local.cab.qual-1802-${randomBytes(4).toString("hex")}`;
  const uid = process.getuid();
  const target = `gui/${uid}/${label}`;
  const state = join(root, "state"),
    logs = join(root, "logs"),
    agents = join(root, "agents"),
    cli = join(root, "cli"),
    home = join(root, "home");
  for (const dir of [state, logs, agents, cli, home, join(state, "auth")])
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  const plist = join(agents, `${label}.plist`);
  const observed = {
    label: "local.cab.qual-1802-<hex>",
    jobEnvKeys: null,
    claudeTokenConfigured: null,
    refreshWaitMinutes,
    loginModifiedAtStart: loginModifiedAt(),
    restart: null,
    phases: [],
  };
  evidence.run = observed;
  evidence.cleanup = {
    uninstalled: false,
    labelUnloaded: false,
    processesExited: false,
    plistRemoved: false,
    temporaryReleased: null,
    rootRemoved: false,
  };
  const print = () => {
    const result = spawnSync(LAUNCHCTL, ["print", target], {
      encoding: "utf8",
    });
    if (result.status === 113) return null;
    if (result.status !== 0) throw new Error("launchctl print failed");
    const field = (name) =>
      new RegExp(`^\\t${name} = (.*)$`, "m").exec(result.stdout)?.[1];
    const pid = field("pid");
    return { path: field("path"), pid: pid ? Number(pid) : undefined };
  };
  const until = async (predicate, ms, what) => {
    const deadline = Date.now() + ms;
    let last = null;
    for (;;) {
      const value = await Promise.resolve()
        .then(predicate)
        .catch((error) => {
          last = String(error?.message ?? error).slice(0, 200);
          return null;
        });
      if (value) return value;
      if (Date.now() > deadline)
        throw new Error(`${what} timed out${last ? `: ${last}` : ""}`);
      await sleep(500);
    }
  };
  if (print() !== null) refuse("the disposable label is already loaded");
  const port = await new Promise((done) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
  const options = [
    "--label",
    label,
    "--state-dir",
    state,
    "--log-dir",
    logs,
    "--launch-agents-dir",
    agents,
  ];
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: home,
    CAB_CLI_CONFIG_DIR: join(cli, "config"),
  };
  const pids = new Set();
  let bin;
  process.stderr.write(`[claude-login-live] label ${label}\n`);
  // An interrupted run still uninstalls its own label and removes its root.
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => {
      stage(`${signal}: uninstall`);
      if (bin)
        spawnSync(bin, ["service", "uninstall", ...options], {
          env,
          stdio: "ignore",
          timeout: 300_000,
        });
      if (print()?.path === plist) spawnSync(LAUNCHCTL, ["bootout", target]);
      rmSync(root, { recursive: true, force: true });
      process.exit(130);
    });
  const dataDirectory = () =>
    JSON.parse(readFileSync(join(state, "launchd", `${label}.json`), "utf8"))
      .configuration.dataDirectory;
  try {
    stage("release-build");
    const out = join(root, "build");
    const built = spawnSync(
      process.execPath,
      ["scripts/package-release.mjs", "build", "HEAD", "--out", out],
      { cwd: repository, encoding: "utf8", timeout: 1_800_000 },
    );
    if (built.status !== 0)
      throw new Error(`release build failed: ${built.stderr.slice(-500)}`);
    const tarball = join(
      out,
      readdirSync(out).find((name) => name.endsWith(".tar.gz")),
    );
    const bootstrap = join(root, "bootstrap");
    mkdirSync(bootstrap, { mode: 0o700 });
    execFileSync("tar", [
      "-xzf",
      tarball,
      "--strip-components",
      "1",
      "-C",
      bootstrap,
    ]);
    bin = join(bootstrap, "bin", "cab");
    // A pre-made auth file means install asks for no password; nobody signs in with it.
    await OperatorAuth.initialize(
      join(state, "auth", "operator-auth.json"),
      randomBytes(24).toString("hex"),
    );
    stage("install");
    const installed = spawnSync(
      bin,
      [
        "service",
        "install",
        tarball,
        "--no-open",
        ...options,
        "--port",
        String(port),
      ],
      { env, encoding: "utf8", timeout: 600_000 },
    );
    if (installed.status !== 0)
      throw new Error(
        `install failed: ${(installed.stderr ?? "").slice(-500)}`,
      );
    const plistText = readFileSync(plist, "utf8");
    const envBlock =
      /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(
        plistText,
      )?.[1] ?? "";
    observed.jobEnvKeys = [...envBlock.matchAll(/<key>([^<]+)<\/key>/g)].map(
      (m) => m[1],
    );
    const job = async () => {
      const seen = await until(
        () => print()?.pid && print(),
        120_000,
        "job pid",
      );
      pids.add(seen.pid);
      return seen.pid;
    };
    // Each request reads the job's current local access: a restart publishes it afresh.
    const access = async () => {
      const material = await until(
        () => readLocalAccess(dataDirectory(), uid),
        120_000,
        "local access",
      );
      return material;
    };
    const api = async (method, path, body) => {
      const { origin, secret } = await access();
      const response = await fetch(`${origin}${path}`, {
        method,
        redirect: "manual",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${secret}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const json = await response.json().catch(() => null);
      if (!response.ok)
        throw new Error(
          `${method} ${path}: ${response.status} ${JSON.stringify(json?.error ?? json?.code ?? null)}`,
        );
      return json;
    };
    const command = (body) =>
      api("POST", "/api/operator/commands", { key: randomUUID(), ...body });
    const projectVersion = async (projectId) =>
      Number(
        (await api("GET", `/api/operator/projects/${projectId}`)).data.project
          .version,
      );
    const readiness = async () =>
      (await api("GET", "/api/operator/readiness")).data.checks.find(
        (c) => c.id === "claude-token",
      )?.status ?? null;
    await job();
    await until(
      () => api("GET", "/api/operator/readiness"),
      120_000,
      "service answers",
    );
    // The token route answers 410 once cab token references are retired.
    observed.claudeTokenConfigured = await api(
      "GET",
      "/api/operator/claude-token",
    ).then(
      (read) => read.data.configured,
      (error) => (/: 410 /.test(error.message) ? false : null),
    );
    const profileId = randomUUID();
    await command({
      type: "profile.create",
      profileId,
      name: "Claude login live lead",
      instructions: "Do exactly what the task says. Keep replies short.",
      capabilities: "reporting",
      runtime: { harness: "claude", model: "sonnet", reasoningEffort: "low" },
    });
    const turn = async (name) => {
      stage(`turn: ${name}`);
      const projectId = randomUUID(),
        taskId = randomUUID();
      const phase = {
        name,
        pid: print()?.pid ?? null,
        loginModifiedAt: loginModifiedAt(),
        readiness: null,
        results: 0,
        waits: [],
        // Every task execution state seen, in order; the last is where the phase ended.
        executionStates: [],
        durationMs: null,
      };
      observed.phases.push(phase);
      const t0 = Date.now();
      await command({
        type: "project.create",
        projectId,
        name: `Claude login live ${name}`,
        leadProfileId: profileId,
      });
      await command({
        type: "project.configure",
        projectId,
        expectedVersion: await projectVersion(projectId),
        paused: false,
      });
      await command({
        type: "task.create",
        projectId,
        taskId,
        title: `Claude login live ${name}`,
        outcome:
          'This is a disposable login check. Call cab_report_result once with the one-line summary "login check", make no other tool call, then end the turn.',
        ready: true,
      });
      const deadline = Date.now() + 10 * 60_000;
      while (Date.now() < deadline) {
        const task = (await api("GET", `/api/operator/tasks/${taskId}`)).data;
        phase.results = task.results?.length ?? 0;
        phase.waits = (task.waits ?? []).map(
          (w) => w.code ?? w.kind ?? w.reason ?? null,
        );
        const state = task.execution?.state ?? null;
        if (phase.executionStates.at(-1) !== state)
          phase.executionStates.push(state);
        if (phase.results > 0) break;
        await sleep(2000);
      }
      phase.durationMs = Date.now() - t0;
      phase.readiness = await readiness();
      // A rewrite during the turn may be the job's own `claude` renewing the login.
      phase.loginModifiedAtAfter = loginModifiedAt();
      // No later turn of this task: the result waits for review and the project is paused.
      await command({
        type: "project.configure",
        projectId,
        expectedVersion: await projectVersion(projectId),
        paused: true,
      }).catch(() => {});
    };
    await turn("installed");
    stage("restart");
    const before = print()?.pid;
    execFileSync(LAUNCHCTL, ["kickstart", "-k", target]);
    const after = await until(
      () => print()?.pid && print().pid !== before && print().pid,
      120_000,
      "restarted pid",
    );
    pids.add(after);
    observed.restart = { pidChanged: before !== after };
    await until(
      () => api("GET", "/api/operator/readiness"),
      120_000,
      "service answers after restart",
    );
    await turn("restarted");
    const restartedAt = observed.phases.at(-1).loginModifiedAtAfter;
    stage(`refresh window: ${refreshWaitMinutes} min`);
    const windowStart = Date.now();
    const refreshDeadline = windowStart + refreshWaitMinutes * 60_000;
    while (Date.now() < refreshDeadline && loginModifiedAt() === restartedAt)
      await sleep(30_000);
    observed.refreshWindow = {
      minutes: refreshWaitMinutes,
      waitedMs: Date.now() - windowStart,
      endedBy: loginModifiedAt() === restartedAt ? "deadline" : "rewrite",
    };
    await turn("refreshed");
  } catch (error) {
    evidence.failure = String(error?.message ?? error).slice(0, 500);
  } finally {
    stage("uninstall");
    try {
      if (bin) {
        const removed = spawnSync(bin, ["service", "uninstall", ...options], {
          env,
          encoding: "utf8",
          timeout: 300_000,
        });
        evidence.cleanup.uninstalled = removed.status === 0;
      }
      if (print() !== null && print()?.path === plist)
        spawnSync(LAUNCHCTL, ["bootout", target]);
      evidence.cleanup.labelUnloaded = print() === null;
      evidence.cleanup.processesExited = [...pids].every(
        (pid) =>
          spawnSync("/bin/ps", ["-o", "pid=", "-p", String(pid)], {
            encoding: "utf8",
          }).stdout.trim() === "",
      );
      evidence.cleanup.plistRemoved = !existsSync(plist);
      const workspaces = (() => {
        try {
          const dir = join(dataDirectory(), "workspaces");
          return readdirSync(dir).map((name) => realpathSync(join(dir, name)));
        } catch {
          return [];
        }
      })();
      const released = [];
      for (const workspace of workspaces)
        released.push(
          (await releaseClaudeTemporaryBase(workspace).catch(() => ({})))
            .outcome,
        );
      evidence.cleanup.temporaryReleased = released.every(
        (o) => o === "complete" || o === "absent",
      );
      evidence.cleanup.temporaryOutcomes = released;
    } catch (error) {
      evidence.failure ??= `cleanup: ${String(error?.message ?? error).slice(0, 300)}`;
    }
  }
  evidence.outcomes = classifyLogin(observed);
  return loginCells;
}

const cells = part === "connectors" ? await connectors() : await login();
rmSync(root, { recursive: true, force: true });
evidence.cleanup.rootRemoved = !existsSync(root);
evidence.pass =
  cells.every((key) => evidence.outcomes[key]?.outcome === "proved") &&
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
