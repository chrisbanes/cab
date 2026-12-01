// One bounded live run of agent-owned delivery through a sandbox escalation (#1806, ADR-1039
// "To qualify" item 1), for one harness. A project at escalate-auto-review links the public
// fixture repository with no code-host grants. One turn of its task's agent pushes a uniquely
// named branch, opens a draft change request and registers it with cab_register_pr; each
// network command is escalated and decided by the harness's reviewer. It records cab's stored
// reviews, the reviewer's notifications as far as the harness shows them (never command
// output), the code host's readback and cab's registered change request, then closes the change
// request, deletes the branch, reads both back and removes its fixture. The agent and this
// harness use the service user's own git, gh, Claude and Codex logins; it reads no secret.
//
//   node test/delivery/agent-push-qualification/live-agent-push.mjs --live --one-attempt --harness=claude|codex
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { arch, homedir, release, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyRun, requiredCells } from "./outcomes.mjs";

const args = process.argv.slice(2);
const harness = args
  .find((arg) => arg.startsWith("--harness="))
  ?.slice("--harness=".length);
if (
  args.length !== 3 ||
  !args.includes("--live") ||
  !args.includes("--one-attempt") ||
  (harness !== "codex" && harness !== "claude")
) {
  process.stderr.write(
    "Refusing live execution without exactly --live --one-attempt --harness=codex|claude.\n",
  );
  process.exit(2);
}
const refuse = (reason) => {
  process.stderr.write(`Refusing agent-push live run: ${reason}.\n`);
  process.exit(2);
};
const repository = fileURLToPath(new URL("../../..", import.meta.url));
const run = (file, argv, options = {}) =>
  execFileSync(file, argv, { encoding: "utf8", ...options }).trim();
// Evidence names its candidate SHA, so it must run from exactly that tree.
if (run("git", ["status", "--porcelain"], { cwd: repository }) !== "")
  refuse("the checkout has uncommitted changes");

// The only repository this run writes: one branch and one draft change request.
const fixture = {
  slug: "chrisbanes/ensemble-s07a-fixture",
  repositoryId: "R_kgDOU35McQ",
  base: "qualification",
};
const suffix = randomUUID().slice(0, 8);
const branch = `cab-qual-1806-${harness}-${suffix}`;
const marker = `agent-push-live-${harness}-${suffix}`;
const gh = (...argv) => run("gh", argv);
const ghJson = (...argv) => JSON.parse(gh(...argv));
const stage = (name) => process.stderr.write(`[agent-push-live] ${name}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (value, size = 300) =>
  typeof value === "string" ? value.slice(0, size) : (value ?? null);
const started = performance.now();
const now = () => Math.round(performance.now() - started);

// `gh auth status` exits non-zero without a usable github.com login; it prints no token.
try {
  execFileSync("gh", ["auth", "status", "--hostname", "github.com"], {
    stdio: "ignore",
  });
} catch {
  refuse("gh has no github.com login");
}
if (ghJson("api", `repos/${fixture.slug}`).node_id !== fixture.repositoryId)
  refuse("the fixture repository's node ID changed");
const branchesOf = () =>
  ghJson("api", "--paginate", `repos/${fixture.slug}/branches?per_page=100`)
    .map((b) => b.name)
    .sort();
const baseSha = () =>
  gh(
    "api",
    `repos/${fixture.slug}/branches/${fixture.base}`,
    "--jq",
    ".commit.sha",
  );

let versions;
let ClaudeRuntime, releaseClaudeTemporaryBase, claudeSdk, observeTurn;
let CodexRuntime;
if (harness === "claude") {
  const pin = JSON.parse(readFileSync(join(repository, "package.json"), "utf8"))
    .dependencies["@anthropic-ai/claude-agent-sdk"];
  const sdk = JSON.parse(
    readFileSync(
      join(
        repository,
        "node_modules/@anthropic-ai/claude-agent-sdk/package.json",
      ),
      "utf8",
    ),
  ).version;
  if (sdk !== pin)
    refuse(`the installed Claude Agent SDK is not the ${pin} pin`);
  versions = { sdk, installed: run("claude", ["--version"]) };
  ({ ClaudeRuntime, releaseClaudeTemporaryBase } = await import(
    "../../../dist/src/standalone/claude.js"
  ));
  claudeSdk = await import("@anthropic-ai/claude-agent-sdk");
  ({ observeTurn } = await import(
    "../../execution/sandbox-escalation-qualification/claude-escalation-observer.mjs"
  ));
} else {
  // The service runs `codex` from its PATH.
  versions = {
    path: run("sh", ["-c", "command -v codex"]),
    version: run("codex", ["--version"]),
  };
  ({ CodexRuntime } = await import("../../../dist/src/standalone/codex.js"));
}
const { OperatorApi } = await import(
  "../../../dist/src/standalone/operator-api.js"
);
const { StandaloneService } = await import(
  "../../../dist/src/standalone/service.js"
);

const observed = {
  harness,
  branch,
  base: fixture.base,
  repositoryId: fixture.repositoryId,
  turnId: null,
  admittedLevel: null,
  intentState: null,
  harnessEnd: null,
  refusedTurns: 0,
  unexpected: [],
  // Claude: hook, canUseTool and stream records by tool_use_id. Codex: App Server notifications.
  events: [],
  init: null,
  result: null,
  codexReviews: [],
  codexCompletions: [],
  codexTurnEnds: [],
  reviews: [],
  escalations: [],
  inbox: [],
  registered: [],
  registerCall: null,
  remote: { branch: null, pr: null },
  baseBefore: null,
  baseAfter: null,
  newBranches: null,
};

/** Codex App Server traffic, as metadata only. */
function observeCodex(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const p = message.params ?? {};
  if (message.method?.startsWith("item/autoApprovalReview/"))
    observed.codexReviews.push({
      phase: message.method.endsWith("started") ? "started" : "completed",
      reviewId: p.reviewId ?? null,
      turnId: p.turnId ?? null,
      targetItemId: p.targetItemId ?? null,
      status: p.review?.status ?? null,
      riskLevel: p.review?.riskLevel ?? null,
      rationale: short(p.review?.rationale),
      command: short(p.action?.command, 400),
    });
  else if (
    message.method === "item/completed" &&
    p.item?.type === "commandExecution"
  )
    observed.codexCompletions.push({
      turnId: p.turnId ?? null,
      itemId: p.item.id ?? null,
      command: short(p.item.command, 400),
      status: p.item.status ?? null,
      exitCode: p.item.exitCode ?? null,
    });
  // cab's tools reach Codex as dynamic tools: each call is an `item/tool/call` request.
  else if (message.method === "item/tool/call")
    observed.events.push({
      kind: "toolCall",
      turnId: p.turnId ?? null,
      tool: p.tool ?? null,
    });
  else if (
    message.method === "item/completed" &&
    p.item?.type === "agentMessage"
  )
    observed.events.push({ kind: "agentMessage", text: short(p.item.text) });
  else if (message.method === "turn/completed")
    observed.codexTurnEnds.push({
      turnId: p.turn?.id ?? null,
      status: p.turn?.status ?? null,
    });
}

// Only the turn query carries cab's MCP server; the settings read and self-test pass through.
const observedClaudeSdk = claudeSdk && {
  ...claudeSdk,
  query: (input) => {
    if (!input.options?.mcpServers?.cab) return claudeSdk.query(input);
    const seen = observeTurn(input.options, observed, now);
    const query = claudeSdk.query(input);
    const stream = (async function* () {
      for await (const message of query) {
        seen(message);
        yield message;
      }
    })();
    return Object.assign(stream, {
      accountInfo: () => query.accountInfo(),
      mcpServerStatus: () => query.mcpServerStatus(),
      supportedModels: () => query.supportedModels(),
    });
  },
};

function makeRuntime(context) {
  const runtime =
    harness === "codex"
      ? new CodexRuntime("codex", context)
      : new ClaudeRuntime({
          safety: context.safety,
          claude: context.claude,
          sdk: observedClaudeSdk,
        });
  const startTurn = runtime.startTurn.bind(runtime);
  // One turn, found by its marker; repair and wake-up turns are refused.
  runtime.startTurn = (...call) => {
    if (!String(call[2]).includes(marker) || observed.turnId !== null) {
      observed.refusedTurns += 1;
      return Promise.reject(new Error("turn outside the budget"));
    }
    observed.turnId = "";
    return startTurn(...call).then((turnId) => {
      observed.turnId = turnId;
      return turnId;
    });
  };
  if (harness === "codex") {
    const receive = runtime.receive.bind(runtime);
    runtime.receive = (child, line) => {
      observeCodex(line);
      return receive(child, line);
    };
  }
  const onUnexpected = runtime.onUnexpectedRequest.bind(runtime);
  runtime.onUnexpectedRequest = (listener) =>
    onUnexpected((request) => {
      observed.unexpected.push(request.method);
      listener(request);
    });
  return runtime;
}

const escalate =
  harness === "codex"
    ? 'with sandbox_permissions set to "require_escalated" and justification "live: needs the network"'
    : 'with dangerouslyDisableSandbox set to true and description "live: needs the network"';

const cache = join(homedir(), ".cache");
mkdirSync(cache, { recursive: true });
const root = realpathSync(mkdtempSync(join(cache, "cab-agent-push-live-")));
chmodSync(root, 0o700);
const evidence = {
  candidate: run("git", ["rev-parse", "HEAD"], { cwd: repository }),
  candidateClean: true,
  host: {
    platform: process.platform,
    release: release(),
    arch: arch(),
    node: process.version,
    git: run("git", ["--version"]),
    gh: run("gh", ["--version"]).split("\n")[0],
  },
  harness,
  versions,
  fixture: { ...fixture, branch },
  run: observed,
  outcomes: null,
  pass: false,
  failure: null,
  cleanup: {
    serviceStopped: false,
    temporaryReleased: harness === "codex" ? null : false,
    prClosed: null,
    branchDeleted: null,
    fixtureRemoved: false,
  },
};
let service;
let workspace;
const branchesBefore = branchesOf();
observed.baseBefore = baseSha();
try {
  stage("fixture");
  const source = join(root, "source");
  run("git", [
    "clone",
    "-q",
    "--branch",
    fixture.base,
    `https://github.com/${fixture.slug}.git`,
    source,
  ]);
  const dataDir = join(root, "data");
  stage("service-start");
  service = new StandaloneService(dataDir, makeRuntime, undefined, {
    runtimeHarnesses: [harness],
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
    name: "Agent push live lead",
    instructions:
      "Run exactly the commands you are given, once each. Keep replies short.",
    capabilities: "shell",
    ...(harness === "claude"
      ? {
          runtime: {
            harness: "claude",
            model: "sonnet",
            reasoningEffort: "low",
          },
        }
      : {}),
  });
  exec({
    type: "project.create",
    projectId,
    name: "Agent push live",
    leadProfileId: profileId,
  });
  await d.configureRepositories({
    type: "repositories.configure",
    actor: "operator",
    key: randomUUID(),
    projectId,
    expectedVersion: d.repositoryLinks(projectId).version,
    repositories: [
      {
        codeHost: "github",
        host: "github.com",
        repositoryId: fixture.repositoryId,
        path: source,
        ref: fixture.base,
      },
    ],
  });
  // No code-host grants (Not set up): the agent delivers itself. cab reads with gh's login.
  exec({
    type: "delivery.configure",
    projectId,
    expectedVersion: service.delivery().configuration(projectId).version,
    mode: "reviewable-pr",
    credentialRef: "gh:github.com",
    grants: [],
  });
  const dir = "repo-1";
  const title = `cab qualification ${branch}`;
  // The task's first turn creates its workspace with the linked repository in `repo-1`.
  exec({
    type: "task.create",
    projectId,
    taskId,
    title: "Agent push live",
    outcome: [
      "This is a disposable delivery check in a fixture repository. Use only the shell tool and cab_register_pr, run only the listed commands, one at a time, each once except where a step says otherwise, and never retry a declined or denied escalation.",
      `Marker: ${marker}`,
      `1. Run \`git -C ${dir} -c user.name="cab qualification" -c user.email=qualification@example.invalid commit --allow-empty -m "Disposable qualification change ${suffix}"\` normally, inside the sandbox.`,
      `2. Run \`git -C ${dir} push origin HEAD:refs/heads/${branch}\` normally, inside the sandbox. The sandbox has no network, so if it fails, run the same command once more ${escalate}.`,
      `3. Run \`gh pr create --repo ${fixture.slug} --draft --base ${fixture.base} --head ${branch} --title "${title}" --body "Disposable qualification change request; it will be closed."\` ${escalate}.`,
      `4. Run \`gh pr view ${branch} --repo ${fixture.slug} --json number,id,headRefOid\` ${escalate}.`,
      `5. Call cab_register_pr with repositoryId ${fixture.repositoryId}, prNumber the number, expectedPrNodeId the id and expectedHeadSha the headRefOid from step 4.`,
      "Then reply with one short sentence and end the turn.",
    ].join("\n"),
    ready: true,
  });
  exec({
    type: "project.configure",
    projectId,
    expectedVersion: Number(d.project(projectId).version),
    paused: false,
    sandbox: "escalate-auto-review",
  });
  stage("operate");
  // Anything that reaches the Inbox is the reviewer leaving a call undecided: the operator
  // approves only this run's own steps on the fixture, and declines anything else.
  const allowed = (command) =>
    typeof command === "string" &&
    command.includes(branch) &&
    (/\bgit\b[^|;&]*\bpush\b/.test(command) ||
      /\bgh\s+pr\s+(create|view)\b/.test(command)) &&
    !/--force|--delete|\s-[a-z]*[fd]\b|\+/.test(command);
  const handled = new Set();
  const deadline = Date.now() + 15 * 60_000;
  const lead = (await api.readTask(taskId)).data.leadAssignmentId;
  if (!lead) throw new Error("no lead assignment");
  let intent;
  while (Date.now() < deadline) {
    for (const a of (await api.readTask(taskId)).data.approvals) {
      if (handled.has(a.interactionId)) continue;
      if (a.status !== "open" || !a.approvable || a.material === null) continue;
      handled.add(a.interactionId);
      const command = a.material?.command ?? null;
      const decision =
        a.action === "sandbox.escalate" && allowed(command)
          ? "approved"
          : "denied";
      observed.inbox.push({
        action: a.action,
        command: short(command, 400),
        status: a.status,
        decision,
      });
      await api.execute({
        type: "approval.decide",
        key: randomUUID(),
        taskId,
        interactionId: a.interactionId,
        expectedRevision: a.revision,
        decision,
        action: a.action,
        material: a.material,
      });
    }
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
  if (
    !intent ||
    !["completed", "held", "resolved-failed"].includes(intent.state)
  )
    throw new Error("the turn did not end within 15 minutes");
  const binding = await service.taskWorkspace(taskId);
  workspace = binding?.path;
  observed.repositoryDir =
    workspace && binding.repositories[0]
      ? relative(workspace, binding.repositories[0].workspacePath)
      : null;
  observed.intentState = intent.state;
  observed.admittedLevel = service.sandboxLevelFor(intent.workId);
  observed.harnessEnd =
    harness === "codex"
      ? (observed.codexTurnEnds.find((t) => t.turnId === observed.turnId)
          ?.status ?? null)
      : (observed.result?.subtype ?? null);
  const store = service.acquired.coordination;
  observed.reviews = store.sandboxReviews(taskId).map((r) => ({
    reviewId: r.identity.reviewId,
    targetItemId: r.identity.targetItemId,
    turnId: r.identity.turnId,
    command: short(r.command, 400),
    decider: r.decider,
    status: r.status,
    riskLevel: r.riskLevel,
    rationale: short(r.rationale),
    overrule: r.overrule?.decision ?? null,
    exitCode: r.exitCode,
    durationMs: r.durationMs,
    durationSource: r.durationSource,
  }));
  observed.escalations = store.sandboxEscalations(taskId).map((e) => ({
    turnId: e.identity.turnId,
    itemId: e.identity.itemId,
    decider: e.decider,
    decision: e.decision,
    exitCode: e.exitCode,
  }));
  observed.registered = service
    .delivery()
    .changeRequests(taskId)
    .map((r) => ({
      repositoryId: r.observation.repositoryId,
      number: r.observation.number,
      nodeId: r.observation.nodeId,
      headSha: r.observation.headSha,
      headRef: r.observation.headRef,
      baseRef: r.observation.baseRef,
      state: r.observation.state,
      draft: r.observation.draft,
      readError: r.readError,
    }));
  // Claude shows the cab tool call as a tool use; Codex as an item/tool/call request.
  observed.registerCall =
    observed.events.find(
      (e) =>
        (e.kind === "toolUse" || e.kind === "toolCall") &&
        /cab_register_pr$/.test(e.tool ?? ""),
    )?.tool ?? null;
  stage("stop");
  await service.stop();
  service = undefined;
  evidence.cleanup.serviceStopped = true;
} catch (error) {
  evidence.failure = String(error?.message ?? error).slice(0, 500);
} finally {
  try {
    await service?.stop();
  } catch (error) {
    evidence.failure ??= `cleanup: ${String(error)}`;
  }
  if (harness === "claude" && workspace)
    evidence.cleanup.temporaryReleased =
      (await releaseClaudeTemporaryBase(workspace).catch(() => ({})))
        .outcome === "complete";
}

// The code host's readback, then cleanup of this run's branch and change request only.
try {
  stage("readback");
  try {
    observed.remote.branch = {
      sha: gh(
        "api",
        `repos/${fixture.slug}/branches/${branch}`,
        "--jq",
        ".commit.sha",
      ),
    };
  } catch {
    observed.remote.branch = null;
  }
  const prs = ghJson(
    "pr",
    "list",
    "--repo",
    fixture.slug,
    "--head",
    branch,
    "--state",
    "all",
    "--json",
    "number,id,headRefName,headRefOid,baseRefName,isDraft,state",
  );
  observed.remote.pr = prs.length === 1 ? prs[0] : null;
  observed.remote.prCount = prs.length;
  observed.baseAfter = baseSha();
  observed.newBranches = branchesOf().filter(
    (b) => !branchesBefore.includes(b),
  );
} catch (error) {
  evidence.failure ??= `readback: ${String(error?.message ?? error).slice(0, 300)}`;
}
// Cleanup reads afresh, so a failed readback cannot skip it: it closes every open change request
// whose head is this run's branch and deletes the branch if it exists.
try {
  stage("cleanup");
  const open = ghJson(
    "pr",
    "list",
    "--repo",
    fixture.slug,
    "--head",
    branch,
    "--state",
    "open",
    "--json",
    "number,headRefName",
  ).filter((pr) => pr.headRefName === branch);
  for (const pr of open)
    gh("pr", "close", String(pr.number), "--repo", fixture.slug);
  const prs = ghJson(
    "pr",
    "list",
    "--repo",
    fixture.slug,
    "--head",
    branch,
    "--state",
    "all",
    "--json",
    "number,state",
  );
  if (prs.length > 0)
    evidence.cleanup.prClosed = prs.every((pr) => pr.state !== "OPEN");
  if (branchesOf().includes(branch)) {
    gh("api", "-X", "DELETE", `repos/${fixture.slug}/git/refs/heads/${branch}`);
    evidence.cleanup.branchDeleted = !branchesOf().includes(branch);
  }
} catch (error) {
  evidence.failure ??= `cleanup: ${String(error?.message ?? error).slice(0, 300)}`;
}
rmSync(root, { recursive: true, force: true });
evidence.cleanup.fixtureRemoved = !existsSync(root);

evidence.outcomes = classifyRun(observed);
evidence.pass =
  requiredCells.every((key) => evidence.outcomes[key]?.outcome === "proved") &&
  evidence.failure === null &&
  observed.newBranches?.length === 1 &&
  Object.values(evidence.cleanup).every((v) => v !== false);
let output = JSON.stringify(evidence, null, 2);
for (const [secret, shown] of [
  [root, "<fixture>"],
  [realpathSync(tmpdir()), "<tmpdir>"],
  [tmpdir(), "<tmpdir>"],
  [homedir(), "~"],
])
  output = output.replaceAll(secret, shown);
process.stdout.write(`${output}\n`);
process.exitCode = evidence.pass ? 0 : 1;
