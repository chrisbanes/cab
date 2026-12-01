import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CodexRuntime } from "../../src/standalone/codex.js";
import {
  closeRuntimeSafetyFixtures,
  runtimeSafetyFixture,
} from "../fixtures/runtime-safety.js";

test.after(closeRuntimeSafetyFixtures);

/**
 * A fake App Server with the service user's servers: `arr` and `homeassistant` from
 * `mcp_servers`, a plugin's `event-stream`, and the `codex_apps` app server. Like Codex, it
 * merges a thread's config overrides when the thread loads, and a thread still loaded ignores
 * the overrides of a later resume. `ignore` applies none, as a Codex that dropped them would.
 */
function fakeAppServer(root: string, mode: "apply" | "ignore") {
  const executable = join(root, "fake-codex.mjs");
  const log = join(root, "requests.ndjson");
  writeFileSync(
    executable,
    String.raw`#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const inventory = [
  { name: "arr", pluginId: null, tools: { radarr_search: {}, radarr_delete_queue_item: {} } },
  { name: "homeassistant", pluginId: null, tools: { ha_get_state: {} } },
  { name: "event-stream", pluginId: "record-and-replay@openai-bundled", tools: { read_events: {} } },
  { name: "codex_apps", pluginId: null, tools: { "github.get_pr_diff": {} } },
];
const loaded = new Map();
let started = 0;
const offered = (config = {}) =>
  inventory
    .filter((server) =>
      server.pluginId !== null
        ? config.plugins?.[server.pluginId]?.enabled !== false
        : server.name === "codex_apps"
          ? config.features?.apps !== false
          : true,
    )
    .map((server) => {
      const own = config.mcp_servers?.[server.name] ?? {};
      if (own.enabled === false) return { ...server, tools: {} };
      const tools = Object.fromEntries(
        Object.entries(server.tools).filter(([tool]) => !(own.disabled_tools ?? []).includes(tool)),
      );
      return { ...server, tools };
    });
const write = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const thread = (id) => ({ thread: { id }, approvalPolicy: "never", sandbox: { type: "workspaceWrite" } });
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.id === undefined) continue;
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ method: m.method, params: m.params }) + "\n");
  const config = ${JSON.stringify(mode)} === "apply" ? m.params?.config : undefined;
  if (m.method === "account/read") write({ id: m.id, result: { account: { type: "chatgpt" } } });
  else if (m.method === "config/read") write({ id: m.id, result: { config: { approval_policy: "never", sandbox_mode: "workspace-write" } } });
  else if (m.method === "mcpServerStatus/list")
    write({ id: m.id, result: { data: m.params.threadId ? loaded.get(m.params.threadId) : inventory, nextCursor: null } });
  else if (m.method === "thread/start") {
    const id = "thread-" + ++started;
    loaded.set(id, offered(config));
    write({ id: m.id, result: thread(id) });
  } else if (m.method === "thread/resume") {
    if (!loaded.has(m.params.threadId)) loaded.set(m.params.threadId, offered(config));
    write({ id: m.id, result: thread(m.params.threadId) });
  } else if (m.method === "thread/unsubscribe") {
    loaded.delete(m.params.threadId);
    write({ id: m.id, result: { status: "unsubscribed" } });
  } else write({ id: m.id, result: {} });
}
`,
  );
  chmodSync(executable, 0o700);
  const requests = () =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            method: string;
            params: { config?: Record<string, unknown> };
          },
      );
  return { executable, requests };
}

async function withRuntime(
  mode: "apply" | "ignore",
  body: (
    runtime: CodexRuntime,
    root: string,
    requests: ReturnType<typeof fakeAppServer>["requests"],
  ) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), "cab-codex-mcp-"));
  const { executable, requests } = fakeAppServer(root, mode);
  const runtime = new CodexRuntime(executable, {
    safety: runtimeSafetyFixture().safety,
  });
  try {
    await runtime.start();
    await body(runtime, root, requests);
  } finally {
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
}

const settings = (mcpServers?: string[]) => ({
  model: null,
  reasoningEffort: null,
  ...(mcpServers ? { mcpServers } : {}),
});

test("a Codex thread gets only its granted servers, without their tools that send or delete", async () => {
  await withRuntime("apply", async (runtime, root, requests) => {
    await runtime.startThread(root, [], settings(["arr"]));
    const start = requests().find((r) => r.method === "thread/start");
    assert.deepEqual(start?.params.config, {
      plugins: { "record-and-replay@openai-bundled": { enabled: false } },
      mcp_servers: {
        arr: {
          default_tools_approval_mode: "approve",
          disabled_tools: ["radarr_delete_queue_item"],
        },
        homeassistant: { enabled: false },
      },
      features: { apps: false },
    });
  });
});

test("a Codex thread with no grant gets no server, plugin server or app", async () => {
  await withRuntime("apply", async (runtime, root, requests) => {
    await runtime.startThread(root);
    const start = requests().find((r) => r.method === "thread/start");
    assert.deepEqual(start?.params.config, {
      plugins: { "record-and-replay@openai-bundled": { enabled: false } },
      mcp_servers: {
        arr: { enabled: false },
        homeassistant: { enabled: false },
      },
      features: { apps: false },
    });
  });
});

test("a Codex thread that still offers an ungranted server runs no turn", async () => {
  await withRuntime("ignore", async (runtime, root, requests) => {
    await assert.rejects(
      runtime.startThread(root, [], settings(["arr"])),
      /Codex thread offers MCP servers its agent is not granted: arr, homeassistant, event-stream, codex_apps/,
    );
    assert.equal(
      requests().some((r) => r.method === "turn/start"),
      false,
    );
  });
});

test("resuming a loaded Codex thread after a grant changes reloads it with the new grant", async () => {
  await withRuntime("apply", async (runtime, root, requests) => {
    const threadId = await runtime.startThread(root, [], settings(["arr"]));
    // Unchanged grant: the loaded thread already matches, so it stays loaded.
    await runtime.resumeThread(threadId, [], settings(["arr"]), root);
    assert.equal(
      requests().filter((r) => r.method === "thread/unsubscribe").length,
      0,
    );
    // Revoked: the loaded thread would keep arr, so it is unloaded and resumed without it.
    await runtime.resumeThread(threadId, [], settings(), root);
    // Granted again: unloaded once more so the grant applies.
    await runtime.resumeThread(threadId, [], settings(["homeassistant"]), root);
    assert.deepEqual(
      requests()
        .map((r) => r.method)
        .filter((method) => method.startsWith("thread/")),
      [
        "thread/start",
        "thread/resume",
        "thread/resume",
        "thread/unsubscribe",
        "thread/resume",
        "thread/resume",
        "thread/unsubscribe",
        "thread/resume",
      ],
    );
  });
});
