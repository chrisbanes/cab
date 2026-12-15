import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { HookInput, Options } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeRuntime, webFetchHook } from "../server/claude.js";
import { CodexRuntime } from "../server/codex.js";
import { acquire, AssistantService, configSchema } from "../server/service.js";
import {
  createFixture,
  type Fixture,
  fakeCodex,
  recordingHooks,
  until,
} from "./fixtures.js";

const fpl = "fantasy.premierleague.com";

test("the allowlist takes exact lowercase host names and refuses anything else, naming the entry", () => {
  assert.ok(
    configSchema.safeParse({ network: { allowedDomains: [fpl, "a.b-c.io"] } })
      .success,
  );
  assert.ok(configSchema.safeParse({ network: {} }).success);
  for (const bad of [
    "https://a.com",
    "a.com/x",
    "a.com:443",
    "*.a.com",
    "A.com",
    "1.2.3.4",
    "localhost",
    "a.com.",
    "-a.com",
    "a-.com",
    "0x7f.0x1",
    "127.0.0.0x1",
    "0x7f.0x0.0x0.0x1",
    "",
  ]) {
    const parsed = configSchema.safeParse({
      network: { allowedDomains: [fpl, bad] },
    });
    assert.equal(parsed.success, false, bad);
    assert.deepEqual(parsed.error?.issues[0]?.path, [
      "network",
      "allowedDomains",
      1,
    ]);
  }
  assert.equal(
    configSchema.safeParse({
      network: {
        allowedDomains: Array.from({ length: 101 }, (_, i) => `h${i}.com`),
      },
    }).success,
    false,
  );
  assert.equal(
    configSchema.safeParse({ network: { allowedDomains: [], extra: 1 } })
      .success,
    false,
  );
});

test("the service refuses to start on an invalid allowlist entry, naming it, and starts on other invalid config", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "cab-network-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const config = (value: unknown) =>
    writeFile(
      join(dataDir, "config.json"),
      typeof value === "string" ? value : JSON.stringify(value),
    );
  await config({ network: { allowedDomains: [fpl, "https://x.com"] } });
  await assert.rejects(AssistantService.open({ dataDir }), {
    message:
      'config.json network.allowedDomains[1]: "https://x.com" is not a host name',
  });
  await config({ network: { allowedDomains: [42] } });
  await assert.rejects(AssistantService.open({ dataDir }), {
    message: /^config\.json network\.allowedDomains\[0\]: 42 /,
  });
  // The lock was never taken.
  acquire(join(dataDir, "service.lock")).close();
  for (const value of [
    { network: { allowedDomains: [fpl] } },
    "{ not json",
    { unknown: true },
  ]) {
    await config(value);
    const service = await AssistantService.open({ dataDir });
    await service.close();
  }
});

async function startTask(f: Fixture, text: string) {
  await f.service.assistant.start(
    { commandId: randomUUID(), text },
    f.service.access(),
  );
}

test("each turn gets the allowlist in force when it starts, and an invalid edit holds the task", async (t) => {
  const f = await createFixture(t);
  await startTask(f, "First");
  await until(() => f.runtime.turns === 1);
  assert.deepEqual(f.runtime.turn(1).input.allowedDomains, []);

  await f.configure({
    agent: { runtime: "claude" },
    network: { allowedDomains: [fpl] },
  });
  await startTask(f, "Second");
  await until(() => f.runtime.turns === 2);
  assert.deepEqual(f.runtime.turn(2).input.allowedDomains, [fpl]);

  await writeFile(
    join(f.dataDir, "config.json"),
    JSON.stringify({
      agent: { runtime: "claude" },
      network: { allowedDomains: ["*.premierleague.com"] },
    }),
  );
  await startTask(f, "Third");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(f.runtime.turns, 2);

  await f.configure({
    agent: { runtime: "claude" },
    network: { allowedDomains: ["example.com"] },
  });
  await f.reopen();
  await until(() => f.runtime.turns === 3);
  assert.deepEqual(f.runtime.turn(3).input.allowedDomains, ["example.com"]);
});

test("WebFetch reaches only a listed host, however the URL is written", async () => {
  const decide = async (
    tool_input: unknown,
    tool_name = "WebFetch",
    hook = webFetchHook([fpl]),
  ) => {
    const result = await hook(
      {
        hook_event_name: "PreToolUse",
        tool_name,
        tool_input,
        tool_use_id: "t",
        session_id: "s",
        transcript_path: "/x/s.jsonl",
        cwd: "/x",
      } as HookInput,
      "t",
      { signal: new AbortController().signal },
    );
    return (result as { hookSpecificOutput?: { permissionDecision?: string } })
      .hookSpecificOutput?.permissionDecision;
  };
  assert.equal(await decide({ url: `https://${fpl}/api/x` }), undefined);
  assert.equal(
    await decide({ url: "https://Fantasy.PremierLeague.com/" }),
    undefined,
  );
  for (const [index, input] of [
    { url: "https://example.com" },
    { url: `https://${fpl}.evil.com/` },
    { url: `https://evil.com/?u=${fpl}` },
    { url: `https://${fpl}@evil.com/` },
    { url: `ftp://${fpl}/` },
    { url: `https://${fpl}./` },
    { url: "https://127.0.0.1/" },
    { url: "https://[::1]/" },
    // A Cyrillic "а" in place of the Latin "a".
    { url: "https://f\u0430ntasy.premierleague.com/" },
    { url: "not a url" },
    // Input that throws as it is read.
    {
      get url(): string {
        throw new Error("unreadable");
      },
    },
    { url: 42 },
    {},
    null,
  ].entries())
    assert.equal(await decide(input), "deny", `case ${index}`);
  assert.equal(
    await decide({ url: `https://${fpl}/` }, "WebFetch", webFetchHook([])),
    "deny",
  );
  // Other tools are left to their own rules.
  assert.equal(await decide({ command: "ls" }, "Bash"), undefined);
});

test("Codex runs have no network and no web search, whatever the allowlist holds", async (t) => {
  const argvLog = join(
    await mkdtemp(join(tmpdir(), "cab-codex-argv-")),
    "argv.json",
  );
  t.after(() => rm(dirname(argvLog), { recursive: true, force: true }));
  const fake = await fakeCodex(
    t,
    `appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)));
let n = 0;
on("turn/start", (m) => {
  const id = "turn-" + ++n;
  send({ id: m.id, result: { turn: { id } } });
  send({ method: "turn/completed", params: { threadId: m.params.threadId, turn: { id, status: "completed" } } });
});`,
  );
  const runtime = new CodexRuntime(fake.executable);
  t.after(() => runtime.stop());
  const workspace = await mkdtemp(join(tmpdir(), "cab-codex-workspace-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  for (const allowedDomains of [[], [fpl]])
    assert.equal(
      await runtime.runTurn(
        {
          sessionId: null,
          workspace,
          prompt: () => ({ text: "Fetch the fixtures" }),
          agent: { runtime: "codex" },
          env: {},
          allowedDomains,
        },
        recordingHooks().hooks,
      ),
      "completed",
    );
  const turns = fake.received().filter((m) => m.method === "turn/start") as {
    params: { sandboxPolicy: { networkAccess: unknown } };
  }[];
  assert.deepEqual(
    turns.map((m) => m.params.sandboxPolicy.networkAccess),
    [false, false],
  );
  const argv = JSON.parse(await readFile(argvLog, "utf8")) as string[];
  assert.equal(argv[argv.indexOf("web_search=disabled") - 1], "-c");
});

test("a Claude turn offers WebFetch only for listed hosts, and never WebSearch", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "cab-claude-ws-"));
  const baseRoot = await mkdtemp(join(tmpdir(), "cab-claude-base-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  t.after(() => rm(baseRoot, { recursive: true, force: true }));
  const options = async (allowedDomains: string[]) => {
    let configured: Options | undefined;
    const runtime = new ClaudeRuntime({
      executable: async () => "/nonexistent/claude",
      query: ((params: { options: Options }) => {
        configured = params.options;
        return (async function* () {
          yield { type: "result", subtype: "success", is_error: false };
        })();
      }) as unknown as NonNullable<
        NonNullable<ConstructorParameters<typeof ClaudeRuntime>[0]>["query"]
      >,
      baseRoot,
    });
    t.after(() => runtime.stop());
    await runtime.runTurn(
      {
        sessionId: null,
        workspace,
        prompt: () => ({ text: "Fetch the fixtures" }),
        agent: { runtime: "claude" },
        env: {},
        allowedDomains,
      },
      recordingHooks().hooks,
    );
    assert.ok(configured);
    return configured;
  };
  const closed = await options([]);
  assert.ok(
    Array.isArray(closed.tools) &&
      !closed.tools.some((tool) => tool.startsWith("Web")),
  );
  assert.ok(closed.disallowedTools?.includes("WebFetch"));
  assert.ok(closed.disallowedTools?.includes("WebSearch"));
  assert.ok(!closed.hooks?.PreToolUse?.some((m) => m.matcher === "WebFetch"));
  assert.ok(!closed.allowedTools?.some((tool) => tool.startsWith("Web")));
  assert.deepEqual(closed.sandbox?.network?.allowedDomains, []);

  const open = await options([fpl]);
  assert.ok(Array.isArray(open.tools) && open.tools.includes("WebFetch"));
  assert.ok(!open.tools.includes("WebSearch"));
  assert.ok(open.allowedTools?.includes(`WebFetch(domain:${fpl})`));
  assert.ok(open.disallowedTools?.includes("WebSearch"));
  assert.ok(!open.disallowedTools?.includes("WebFetch"));
  assert.deepEqual(open.sandbox?.network?.allowedDomains, [fpl]);
  // The turn's PreToolUse hooks include the host check.
  const matcher = open.hooks?.PreToolUse?.find((m) => m.matcher === "WebFetch");
  assert.equal(matcher?.onFailure, "block");
  const hooks = matcher?.hooks ?? [];
  const decisions = await Promise.all(
    hooks.map((hook) =>
      hook(
        {
          hook_event_name: "PreToolUse",
          tool_name: "WebFetch",
          tool_input: { url: "https://example.com/" },
          tool_use_id: "t",
          session_id: "s",
          transcript_path: "/x/s.jsonl",
          cwd: workspace,
        } as HookInput,
        "t",
        { signal: new AbortController().signal },
      ),
    ),
  );
  assert.ok(
    decisions.some(
      (d) =>
        (d as { hookSpecificOutput?: { permissionDecision?: string } })
          .hookSpecificOutput?.permissionDecision === "deny",
    ),
  );
});
