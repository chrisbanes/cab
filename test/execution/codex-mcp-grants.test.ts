import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  CodexRuntime,
  managedApprovalOverrides,
} from "../../src/standalone/codex.js";
import {
  McpGrantRefusedError,
  McpReviewOverriddenError,
} from "../../src/standalone/pre-turn-failure.js";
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
 * Files in its root switch behaviour while it runs: `ignore` (drop overrides from then on),
 * `list-error`, `list-malformed`, `list-repeat` or `list-hang` for a failing server listing,
 * `thread-list-error` or `thread-list-hang` for a failing thread listing, `shrink` (arr's
 * `radarr_get_queue` leaves the listing and later loads), `late` (a thread also offers a `late`
 * server the global listing never showed) and `resume-malformed-once` (the next resume that loads
 * a thread answers with a result the client refuses). `managed` holds a legacy managed layer's
 * JSON: as in Codex, `config/read` lists it above the user's layer, and it merges over a thread's
 * own config when the thread loads. `managed-on-resume` becomes `managed` at the next resume,
 * and `arr-disabled` lists arr without tools, as a requirements allowlist leaves it.
 */
function fakeAppServer(
  root: string,
  mode: "apply" | "ignore",
  arrTools = ["radarr_search", "radarr_delete_queue_item"],
) {
  const executable = join(root, "fake-codex.mjs");
  const log = join(root, "requests.ndjson");
  writeFileSync(
    executable,
    String.raw`#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { createInterface } from "node:readline";
const all = [
  { name: "arr", pluginId: null, tools: Object.fromEntries(${JSON.stringify(arrTools)}.map((tool) => [tool, {}])) },
  { name: "homeassistant", pluginId: null, tools: { ha_get_state: {} } },
  { name: "event-stream", pluginId: "record-and-replay@openai-bundled", tools: { read_events: {} } },
  { name: "codex_apps", pluginId: null, tools: { "github.get_pr_diff": {} } },
];
const loaded = new Map();
const flag = (name) => existsSync(${JSON.stringify(root)} + "/" + name);
const inventoryNow = () =>
  [...all, ...(flag("proto-server") ? [{ name: "__proto__", pluginId: null, tools: { proto_read: {} } }] : [])].map((server) =>
    flag("arr-disabled") && server.name === "arr"
      ? { ...server, tools: {} }
      : flag("proto-tool") && server.name === "arr"
      ? { ...server, tools: { ...server.tools, ...JSON.parse('{"__proto__":{}}') } }
      : flag("shrink") && server.name === "arr"
      ? { ...server, tools: Object.fromEntries(Object.entries(server.tools).filter(([tool]) => tool !== "radarr_get_queue")) }
      : server,
  );
let started = 0;
const offered = (config = {}) =>
  inventoryNow()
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
        Object.entries(server.tools).filter(([tool]) => !own.enabled_tools || own.enabled_tools.includes(tool)),
      );
      return { ...server, tools };
    });
const managed = () => flag("managed") ? JSON.parse(readFileSync(${JSON.stringify(root)} + "/managed", "utf8")) : undefined;
const isObject = (value) => value !== null && typeof value === "object";
const merge = (low, high) =>
  high && typeof high === "object" && !Array.isArray(high) && low && typeof low === "object" && !Array.isArray(low)
    ? Object.fromEntries([...new Set([...Object.keys(low), ...Object.keys(high)])].map((key) => [key, key in high ? merge(low[key], high[key]) : low[key]]))
    : high === undefined ? low : high;
// The user's own per-tool approve ranks below thread config, so it never refuses review.
const layers = () => [
  ...(flag("managed") ? [{ name: { type: "legacyManagedConfigTomlFromMdm" }, version: "1", config: managed() }] : []),
  { name: { type: "user", file: "/home/u/.codex/config.toml", profile: null }, version: "1", config: { mcp_servers: { arr: { tools: { radarr_search: { approval_mode: "approve" } } } } } },
];
const write = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const thread = (id) => ({ thread: { id }, approvalPolicy: "never", sandbox: { type: "workspaceWrite" } });
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.id === undefined) continue;
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ method: m.method, params: m.params }) + "\n");
  const own = ${JSON.stringify(mode)} === "apply" && !flag("ignore") ? m.params?.config : undefined;
  // The managed layer is read only where Codex reads it: listed layers and thread loads.
  const config = (m.method === "thread/start" || m.method === "thread/resume") && isObject(managed()) ? merge(own ?? {}, managed()) : own;
  if (m.method === "mcpServerStatus/list" && flag("list-error"))
    write({ id: m.id, error: { code: -32603, message: "listing failed" } });
  else if (m.method === "mcpServerStatus/list" && flag("list-malformed"))
    write({ id: m.id, result: { data: "servers", nextCursor: null } });
  else if (m.method === "mcpServerStatus/list" && flag("list-repeat"))
    write({ id: m.id, result: { data: [], nextCursor: "same" } });
  else if (m.method === "mcpServerStatus/list" && flag("list-hang")) {}
  else if (m.method === "mcpServerStatus/list" && m.params.threadId && flag("thread-list-error"))
    write({ id: m.id, error: { code: -32603, message: "listing failed" } });
  else if (m.method === "mcpServerStatus/list" && m.params.threadId && flag("thread-list-hang")) {}
  else if (m.method === "account/read") write({ id: m.id, result: { account: { type: "chatgpt" } } });
  else if (m.method === "config/read") write({ id: m.id, result: { config: { approval_policy: "never", sandbox_mode: "workspace-write" }, origins: {}, ...(m.params?.includeLayers ? { layers: layers() } : {}) } });
  else if (m.method === "mcpServerStatus/list")
    write({ id: m.id, result: { data: m.params.threadId ? [...loaded.get(m.params.threadId), ...(flag("late") ? [{ name: "late", pluginId: null, tools: { late_read: {} } }] : [])] : inventoryNow(), nextCursor: null } });
  else if (m.method === "thread/start") {
    const id = "thread-" + ++started;
    loaded.set(id, offered(config));
    write({ id: m.id, result: thread(id) });
  } else if (m.method === "thread/resume" && !loaded.has(m.params.threadId) && flag("resume-malformed-once")) {
    // Loads the thread, then answers with a result the client refuses.
    loaded.set(m.params.threadId, offered(config));
    unlinkSync(${JSON.stringify(root)} + "/resume-malformed-once");
    write({ id: m.id, result: { thread: { id: 7 } } });
  } else if (m.method === "thread/resume") {
    if (flag("managed-on-resume")) renameSync(${JSON.stringify(root)} + "/managed-on-resume", ${JSON.stringify(root)} + "/managed");
    if (!loaded.has(m.params.threadId)) loaded.set(m.params.threadId, offered(config));
    write({ id: m.id, result: thread(m.params.threadId) });
  } else if (m.method === "turn/start") {
    write({ id: m.id, result: { turn: { id: "turn-" + ++started } } });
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

/** Written whole, so the fake App Server never reads a half-written file. */
function writeAtomic(path: string, text: string) {
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
}

async function withRuntime(
  mode: "apply" | "ignore",
  body: (
    runtime: CodexRuntime,
    root: string,
    requests: ReturnType<typeof fakeAppServer>["requests"],
  ) => Promise<void>,
  arrTools?: string[],
) {
  const root = mkdtempSync(join(tmpdir(), "cab-codex-mcp-"));
  const { executable, requests } = fakeAppServer(root, mode, arrTools);
  const runtime = new CodexRuntime(executable, {
    safety: runtimeSafetyFixture().safety,
    mcpListingTimeoutMs: 300,
  });
  try {
    await runtime.start();
    await body(runtime, root, requests);
  } finally {
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
}

const settings = (mcpServers?: string[], mcpReview?: boolean) => ({
  model: null,
  reasoningEffort: null,
  ...(mcpServers ? { mcpServers } : {}),
  ...(mcpReview ? { mcpReview } : {}),
});

test("a Codex thread gets only its granted servers, without their tools that send or delete", async () => {
  await withRuntime("apply", async (runtime, root, requests) => {
    await runtime.startThread(root, [], settings(["arr"]));
    const start = requests().find((r) => r.method === "thread/start");
    assert.deepEqual(start?.params.config, {
      plugins: { "record-and-replay@openai-bundled": { enabled: false } },
      mcp_servers: {
        // Only narrows: the user's own tool lists already shaped the listing.
        arr: {
          enabled_tools: ["radarr_search"],
          default_tools_approval_mode: "approve",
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

test("a Codex thread that still offers an ungranted server runs no turn and is unloaded", async () => {
  await withRuntime("ignore", async (runtime, root, requests) => {
    await assert.rejects(
      runtime.startThread(root, [], settings(["arr"])),
      (error) =>
        error instanceof McpGrantRefusedError &&
        JSON.stringify(error.servers) ===
          '["arr","homeassistant","event-stream","codex_apps"]',
    );
    const methods = requests().map((r) => r.method);
    assert.equal(methods.includes("turn/start"), false);
    assert.equal(methods.at(-1), "thread/unsubscribe");
  });
});

test("a new Codex thread whose own server listing fails or times out is unloaded and keeps the error", async () => {
  for (const [flag, message] of [
    ["thread-list-error", /listing failed/],
    ["thread-list-hang", /mcpServerStatus\/list timed out/],
  ] as const)
    await withRuntime("apply", async (runtime, root, requests) => {
      writeFileSync(join(root, flag), "");
      await assert.rejects(
        runtime.startThread(root, [], settings(["arr"])),
        (error) =>
          !(error instanceof McpGrantRefusedError) &&
          message.test((error as Error).message),
        flag,
      );
      const all = requests();
      const last = all.at(-1);
      assert.equal(last?.method, "thread/unsubscribe", flag);
      assert.deepEqual(last?.params, { threadId: "thread-1" }, flag);
      assert.equal(
        all.some((r) => r.method === "turn/start"),
        false,
        flag,
      );
    });
});

test("a granted server whose every tool sends or deletes is switched off, and the apps server is never granted", async () => {
  await withRuntime(
    "apply",
    async (runtime, root, requests) => {
      await runtime.startThread(root, [], settings(["arr", "codex_apps"]));
      const start = requests().find((r) => r.method === "thread/start");
      assert.deepEqual(start?.params.config, {
        plugins: { "record-and-replay@openai-bundled": { enabled: false } },
        mcp_servers: {
          arr: { enabled: false },
          homeassistant: { enabled: false },
        },
        features: { apps: false },
      });
    },
    ["radarr_delete_queue_item"],
  );
});

test("a resume that still offers ungranted servers after its reload runs no turn", async () => {
  await withRuntime(
    "apply",
    async (runtime, root, requests) => {
      const threadId = await runtime.startThread(
        root,
        [],
        settings(["homeassistant"]),
      );
      // From now on Codex drops cab's overrides, so the reload offers everything.
      writeFileSync(join(root, "ignore"), "");
      await assert.rejects(
        runtime.resumeThread(threadId, [], settings(["arr"]), root),
        (error) =>
          error instanceof McpGrantRefusedError &&
          JSON.stringify(error.servers) ===
            '["arr","homeassistant","event-stream","codex_apps"]',
      );
      const resumes = requests().filter((r) => r.method === "thread/resume");
      // The send/delete-only arr is switched off even though it is granted.
      assert.deepEqual(
        (
          resumes[0]?.params.config?.mcp_servers as
            | { arr?: unknown }
            | undefined
        )?.arr,
        { enabled: false },
      );
      assert.deepEqual(
        requests()
          .map((r) => r.method)
          .filter((m) => m.startsWith("thread/") || m === "turn/start"),
        [
          "thread/start",
          "thread/resume",
          "thread/unsubscribe",
          "thread/resume",
          // Refused: unloaded, as a refused new thread is.
          "thread/unsubscribe",
        ],
      );
    },
    ["radarr_delete_queue_item"],
  );
});

test("a failed, malformed or looping server listing refuses thread start and resume", async () => {
  for (const flag of ["list-error", "list-malformed", "list-repeat"])
    await withRuntime("apply", async (runtime, root, requests) => {
      const threadId = await runtime.startThread(root, [], settings(["arr"]));
      writeFileSync(join(root, flag), "");
      await assert.rejects(
        runtime.startThread(root, [], settings(["arr"])),
        /./,
        flag,
      );
      await assert.rejects(
        runtime.resumeThread(threadId, [], settings(["arr"]), root),
        /./,
        flag,
      );
      const methods = requests().map((r) => r.method);
      // Neither request reached the thread: the listing comes first.
      assert.equal(methods.filter((m) => m === "thread/start").length, 1, flag);
      assert.equal(methods.includes("thread/resume"), false, flag);
      assert.equal(methods.includes("turn/start"), false, flag);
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

test("a silent server listing times out and refuses, without holding later thread starts", async () => {
  await withRuntime("apply", async (runtime, root, requests) => {
    writeFileSync(join(root, "list-hang"), "");
    await assert.rejects(
      runtime.startThread(root, [], settings(["arr"])),
      /mcpServerStatus\/list timed out/,
    );
    rmSync(join(root, "list-hang"));
    await runtime.startThread(root, [], settings(["arr"]));
    assert.equal(
      requests().filter((r) => r.method === "thread/start").length,
      1,
    );
  });
});

test("a thread offering a granted server the listing didn't show runs no turn", async () => {
  await withRuntime("apply", async (runtime, root) => {
    writeFileSync(join(root, "late"), "");
    await assert.rejects(
      runtime.startThread(root, [], settings(["arr", "late"])),
      (error) =>
        error instanceof McpGrantRefusedError &&
        JSON.stringify(error.servers) === '["late"]',
    );
  });
});

test("a loaded thread offering a granted server's tool the listing no longer shows is reloaded", async () => {
  await withRuntime(
    "apply",
    async (runtime, root, requests) => {
      const threadId = await runtime.startThread(root, [], settings(["arr"]));
      writeFileSync(join(root, "shrink"), "");
      await runtime.resumeThread(threadId, [], settings(["arr"]), root);
      const methods = requests()
        .map((r) => r.method)
        .filter((m) => m.startsWith("thread/"));
      assert.deepEqual(methods, [
        "thread/start",
        "thread/resume",
        "thread/unsubscribe",
        "thread/resume",
      ]);
      const last = requests()
        .filter((r) => r.method === "thread/resume")
        .at(-1);
      assert.deepEqual(
        (last?.params.config?.mcp_servers as { arr?: unknown } | undefined)
          ?.arr,
        {
          enabled_tools: ["radarr_search"],
          default_tools_approval_mode: "approve",
        },
      );
    },
    ["radarr_search", "radarr_get_queue"],
  );
});

test("with reviewed connector calls a granted server asks for approval and still withholds tools that send or delete", async () => {
  await withRuntime("apply", async (runtime, root, requests) => {
    await runtime.startThread(root, [], settings(["arr"], true));
    await runtime.startThread(root, [], settings(["arr"]));
    const [reviewed, approved] = requests()
      .filter((r) => r.method === "thread/start")
      .map(
        (r) =>
          (r.params.config?.mcp_servers as { arr?: unknown } | undefined)?.arr,
      );
    // Codex's reviewer was not shown refusing a steered call, so the name rule holds (#1876).
    // Each enabled tool's own mode is set too: a user's per-tool `approve` would outrank the
    // server default and skip the reviewer.
    assert.deepEqual(reviewed, {
      enabled_tools: ["radarr_search"],
      default_tools_approval_mode: "prompt",
      tools: { radarr_search: { approval_mode: "prompt" } },
    });
    // Without review the grant is the approval.
    assert.deepEqual(approved, {
      enabled_tools: ["radarr_search"],
      default_tools_approval_mode: "approve",
    });
  });
});

test("a loaded thread resumed for the other review setting is unloaded and resumed once", async () => {
  await withRuntime("apply", async (runtime, root, requests) => {
    const threadId = await runtime.startThread(
      root,
      [],
      settings(["arr"], true),
    );
    // Same setting: the loaded thread already matches.
    await runtime.resumeThread(threadId, [], settings(["arr"], true), root);
    // Another level: reloaded so its servers approve again, then kept.
    await runtime.resumeThread(threadId, [], settings(["arr"]), root);
    await runtime.resumeThread(threadId, [], settings(["arr"]), root);
    // Back to review: reloaded once more.
    await runtime.resumeThread(threadId, [], settings(["arr"], true), root);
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
        "thread/resume",
        "thread/unsubscribe",
        "thread/resume",
      ],
    );
  });
});

/** The approval mode a thread request's config gives arr. */
const arrMode = (
  request: { params: { config?: Record<string, unknown> } } | undefined,
) =>
  (
    request?.params.config?.mcp_servers as
      | { arr?: { default_tools_approval_mode?: string } }
      | undefined
  )?.arr?.default_tools_approval_mode;

test("a review setting change whose reload fails before the unload still reloads on retry", async () => {
  await withRuntime("apply", async (runtime, root, requests) => {
    const threadId = await runtime.startThread(root, [], settings(["arr"]));
    // The thread's own listing fails after the first resume, before the unload.
    writeFileSync(join(root, "thread-list-error"), "");
    await assert.rejects(
      runtime.resumeThread(threadId, [], settings(["arr"], true), root),
      /listing failed/,
    );
    rmSync(join(root, "thread-list-error"));
    await runtime.resumeThread(threadId, [], settings(["arr"], true), root);
    const thread = requests().filter((r) => r.method.startsWith("thread/"));
    assert.deepEqual(
      thread.map((r) => r.method),
      [
        "thread/start",
        "thread/resume",
        "thread/resume",
        "thread/unsubscribe",
        "thread/resume",
      ],
    );
    assert.equal(arrMode(thread.at(-1)), "prompt");
  });
});

test("a review setting change whose resume after the unload fails still reloads on retry", async () => {
  await withRuntime("apply", async (runtime, root, requests) => {
    const threadId = await runtime.startThread(
      root,
      [],
      settings(["arr"], true),
    );
    // Leaving review: the unload succeeds, and the thread loads with approved servers, but the
    // client refuses the resume's answer.
    writeFileSync(join(root, "resume-malformed-once"), "");
    await assert.rejects(
      runtime.resumeThread(threadId, [], settings(["arr"]), root),
      /Expected string|invalid_type/i,
    );
    // Back to review: the setting the thread loaded with is unknown, so it reloads.
    await runtime.resumeThread(threadId, [], settings(["arr"], true), root);
    const thread = requests().filter((r) => r.method.startsWith("thread/"));
    assert.deepEqual(
      thread.map((r) => r.method),
      [
        "thread/start",
        "thread/resume",
        "thread/unsubscribe",
        "thread/resume",
        "thread/resume",
        "thread/unsubscribe",
        "thread/resume",
      ],
    );
    assert.equal(arrMode(thread.at(-1)), "prompt");
  });
});

test("a review setting change whose first resume loads an unloaded thread and fails still reloads on retry", async () => {
  await withRuntime("apply", async (runtime, root, requests) => {
    const threadId = await runtime.startThread(
      root,
      [],
      settings(["arr"], true),
    );
    // A refused grant leaves the thread unloaded while cab still knows its reviewed servers.
    writeFileSync(join(root, "late"), "");
    await assert.rejects(
      runtime.resumeThread(threadId, [], settings(["arr"], true), root),
      McpGrantRefusedError,
    );
    rmSync(join(root, "late"));
    // Leaving review: the first resume loads the thread with approved servers, then fails.
    writeFileSync(join(root, "resume-malformed-once"), "");
    await assert.rejects(
      runtime.resumeThread(threadId, [], settings(["arr"]), root),
      /Expected string|invalid_type/i,
    );
    const before = requests().length;
    // Back to review: the setting the thread loaded with is unknown, so it reloads.
    await runtime.resumeThread(threadId, [], settings(["arr"], true), root);
    const retry = requests()
      .slice(before)
      .filter((r) => r.method.startsWith("thread/"));
    assert.deepEqual(
      retry.map((r) => r.method),
      ["thread/resume", "thread/unsubscribe", "thread/resume"],
    );
    assert.equal(arrMode(retry.at(-1)), "prompt");
  });
});

test("a granted thread whose loaded review setting is unknown is unloaded and resumed once", async () => {
  await withRuntime("apply", async (runtime, root, requests) => {
    const threadId = await runtime.startThread(root, [], settings(["arr"]));
    // The thread stays loaded with approved servers, but cab no longer knows it, as after its
    // snapshot is evicted.
    (
      runtime as unknown as { threadSnapshots: Map<string, unknown> }
    ).threadSnapshots.delete(threadId);
    await runtime.resumeThread(threadId, [], settings(["arr"], true), root);
    const thread = requests().filter((r) => r.method.startsWith("thread/"));
    assert.deepEqual(
      thread.map((r) => r.method),
      ["thread/start", "thread/resume", "thread/unsubscribe", "thread/resume"],
    );
    assert.equal(arrMode(thread.at(-1)), "prompt");
  });
});

test("with reviewed connector calls an ungranted, plugin or apps server is still refused after start", async () => {
  await withRuntime("ignore", async (runtime, root, requests) => {
    await assert.rejects(
      runtime.startThread(root, [], settings(["arr"], true)),
      // arr too: the thread ignored its narrowing and offers the tool the name rule withheld.
      (error) =>
        error instanceof McpGrantRefusedError &&
        JSON.stringify(error.servers) ===
          '["arr","homeassistant","event-stream","codex_apps"]',
    );
    assert.equal(requests().at(-1)?.method, "thread/unsubscribe");
  });
});

test("a grant refusal bounds its server list", () => {
  const message = new McpGrantRefusedError(
    Array.from({ length: 50 }, (_, i) => `server_${i}_${"x".repeat(40)}`),
  ).message;
  assert.ok(message.length < 700, String(message.length));
  assert.match(
    message,
    /…\)\. Check the agent's connector list, or restart the runtime$/,
  );
});

const reviewTurn = {
  networkAccess: false,
  sandboxEscalation: "auto-review" as const,
};
const approve = {
  mcp_servers: {
    arr: { tools: { radarr_search: { approval_mode: "approve" } } },
  },
};
const threadRequests = (
  requests: ReturnType<typeof fakeAppServer>["requests"],
  from: number,
) =>
  requests()
    .slice(from)
    .map((r) => r.method)
    .filter(
      (method) => method.startsWith("thread/") || method === "turn/start",
    );
const reviewRefused = (servers: string[]) => (error: unknown) =>
  error instanceof McpReviewOverriddenError &&
  JSON.stringify(error.servers) === JSON.stringify(servers);

test("a managed layer that sets a granted server's approval mode refuses reviewed threads before any thread request", async () => {
  await withRuntime("apply", async (runtime, root, requests) => {
    const threadId = await runtime.startThread(
      root,
      [],
      settings(["arr"], true),
    );
    writeAtomic(join(root, "managed"), JSON.stringify(approve));
    const before = requests().length;
    await assert.rejects(
      runtime.startThread(root, [], settings(["arr"], true)),
      reviewRefused(["arr"]),
    );
    await assert.rejects(
      runtime.resumeThread(threadId, [], settings(["arr"], true), root),
      reviewRefused(["arr"]),
    );
    assert.deepEqual(threadRequests(requests, before), []);
    // Unaffected: a turn without review, where the grant is the approval anyway.
    const unreviewed = await runtime.startThread(root, [], settings(["arr"]));
    await runtime.startTurn(unreviewed, root, "plain", settings(["arr"]));
    // Once the setting is gone a reviewed turn starts again.
    rmSync(join(root, "managed"));
    await runtime.resumeThread(threadId, [], settings(["arr"], true), root);
    await runtime.startTurn(
      threadId,
      root,
      "plain",
      settings(["arr"], true),
      reviewTurn,
    );
    assert.equal(requests().filter((r) => r.method === "turn/start").length, 2);
  });
});

test("a managed layer cab can't read refuses a reviewed thread before any thread request", async () => {
  await withRuntime("apply", async (runtime, root, requests) => {
    // Codex answers null for a layer it can't serialize.
    writeAtomic(join(root, "managed"), "null");
    const before = requests().length;
    await assert.rejects(
      runtime.startThread(root, [], settings(["arr"], true)),
      reviewRefused(["arr"]),
    );
    assert.deepEqual(threadRequests(requests, before), []);
  });
});

test("the reload of a reviewed thread is checked again just before it resumes", async () => {
  await withRuntime("apply", async (runtime, root, requests) => {
    const threadId = await runtime.startThread(root, [], settings(["arr"]));
    // The managed setting arrives after the first resume, before the reload's.
    writeAtomic(join(root, "managed-on-resume"), JSON.stringify(approve));
    const before = requests().length;
    await assert.rejects(
      runtime.resumeThread(threadId, [], settings(["arr"], true), root),
      reviewRefused(["arr"]),
    );
    assert.deepEqual(threadRequests(requests, before), [
      "thread/resume",
      "thread/unsubscribe",
    ]);
  });
});

test("a managed layer that leaves review in place still lets a reviewed turn start", async () => {
  await withRuntime("apply", async (runtime, root, requests) => {
    writeAtomic(
      join(root, "managed"),
      JSON.stringify({
        mcp_servers: {
          arr: { default_tools_approval_mode: "prompt" },
          homeassistant: { default_tools_approval_mode: "approve" },
        },
      }),
    );
    const threadId = await runtime.startThread(
      root,
      [],
      settings(["arr"], true),
    );
    await runtime.startTurn(
      threadId,
      root,
      "plain",
      settings(["arr"], true),
      reviewTurn,
    );
    assert.equal(requests().at(-1)?.method, "turn/start");
  });
});

for (const [fixture, name] of [
  ["proto-server", "server"],
  ["proto-tool", "tool"],
] as const)
  test(`a listing that offers an MCP ${name} named __proto__ refuses the thread before any thread request`, async () => {
    await withRuntime("apply", async (runtime, root, requests) => {
      writeFileSync(join(root, fixture), "");
      // Reviewed or not, and granted or not: cab can't scope or check that name.
      for (const grant of [
        settings(["arr"], true),
        settings(["arr"]),
        settings(),
      ])
        await assert.rejects(
          runtime.startThread(root, [], grant),
          new RegExp(`An MCP ${name} named __proto__ can't be scoped`),
        );
      assert.deepEqual(threadRequests(requests, 0), []);
    });
  });

test("a granted server a requirements allowlist switched off is no review bypass", async () => {
  await withRuntime("apply", async (runtime, root, requests) => {
    writeFileSync(join(root, "arr-disabled"), "");
    writeAtomic(join(root, "managed"), JSON.stringify(approve));
    await runtime.startThread(root, [], settings(["arr"], true));
    const start = requests().find((r) => r.method === "thread/start");
    // Listed without tools, so the thread switches it off rather than granting it.
    assert.deepEqual(
      (start?.params.config?.mcp_servers as { arr?: unknown } | undefined)?.arr,
      { enabled: false },
    );
  });
});

test("a granted server the thread got none of is reported once, on start and on resume", async () => {
  await withRuntime("apply", async (runtime, root) => {
    writeFileSync(join(root, "arr-disabled"), "");
    const threadId = await runtime.startThread(
      root,
      [],
      settings(["arr", "homeassistant", "gone"], true),
    );
    assert.deepEqual(runtime.takeUnavailableMcpGrants(threadId), [
      "arr",
      "gone",
    ]);
    assert.equal(runtime.takeUnavailableMcpGrants(threadId), undefined);
    rmSync(join(root, "arr-disabled"));
    await runtime.resumeThread(threadId, [], settings(["arr"], true), root);
    assert.equal(runtime.takeUnavailableMcpGrants(threadId), undefined);
  });
});

test("a managed layer that re-enables what a reviewed thread switched off is refused after start", async () => {
  await withRuntime("apply", async (runtime, root, requests) => {
    writeAtomic(
      join(root, "managed"),
      JSON.stringify({
        features: { apps: true },
        plugins: { "record-and-replay@openai-bundled": { enabled: true } },
        mcp_servers: {
          arr: { enabled_tools: ["radarr_search", "radarr_delete_queue_item"] },
          homeassistant: { enabled: true },
        },
      }),
    );
    await assert.rejects(
      runtime.startThread(root, [], settings(["arr"], true)),
      (error) =>
        error instanceof McpGrantRefusedError &&
        JSON.stringify(error.servers) ===
          '["arr","homeassistant","event-stream","codex_apps"]',
    );
    assert.equal(requests().at(-1)?.method, "thread/unsubscribe");
  });
});

test("the effective approval mode among layers above thread config decides", () => {
  const layer = (type: string, config: unknown) => ({
    name: { type },
    config,
  });
  const mode = (value: string) => ({
    mcp_servers: { arr: { default_tools_approval_mode: value } },
  });
  const toolMode = (value: string) => ({
    mcp_servers: {
      arr: { tools: { radarr_search: { approval_mode: value } } },
    },
  });
  const file = "legacyManagedConfigTomlFromFile";
  const mdm = "legacyManagedConfigTomlFromMdm";
  const cases: Array<[ReturnType<typeof layer>[], string[]]> = [
    [[layer(file, mode("auto"))], ["arr"]],
    [[layer(file, toolMode("writes"))], ["arr"]],
    [[layer(file, mode("prompt")), layer(mdm, {})], []],
    // MDM outranks the file, whichever order they are listed in.
    [[layer(file, toolMode("approve")), layer(mdm, toolMode("prompt"))], []],
    [[layer(mdm, toolMode("prompt")), layer(file, toolMode("approve"))], []],
    [[layer(mdm, mode("approve")), layer(file, mode("prompt"))], ["arr"]],
    // Ranked below thread config: overridden by cab's own settings.
    [
      [
        "user",
        "system",
        "mdm",
        "enterpriseManaged",
        "project",
        "sessionFlags",
      ].map((type) => layer(type, mode("approve"))),
      [],
    ],
    // A source cab doesn't know ranks above and hides nothing.
    [[layer("future", mode("approve"))], ["arr"]],
    [[layer("constructor", mode("approve"))], ["arr"]],
    [[layer(mdm, mode("prompt")), layer("future", mode("approve"))], ["arr"]],
    // One cab can't read affects every server.
    [[layer(file, null)], ["arr"]],
    [[layer(mdm, { mcp_servers: [] })], ["arr"]],
    [
      [
        layer(mdm, {
          mcp_servers: { arr: { tools: { radarr_search: "approve" } } },
        }),
      ],
      ["arr"],
    ],
    // Another server's setting doesn't count.
    [
      [
        layer(file, {
          mcp_servers: {
            homeassistant: { default_tools_approval_mode: "approve" },
          },
        }),
      ],
      [],
    ],
  ];
  for (const [layers, expected] of cases)
    assert.deepEqual(
      managedApprovalOverrides(layers, ["arr"]),
      expected,
      JSON.stringify(layers),
    );
});

test("a server or tool named __proto__ is checked like any other", () => {
  const layers = (config: string) => [
    {
      name: { type: "legacyManagedConfigTomlFromMdm" },
      config: JSON.parse(config),
    },
  ];
  assert.deepEqual(
    managedApprovalOverrides(
      layers(
        '{"mcp_servers":{"__proto__":{"default_tools_approval_mode":"approve"}}}',
      ),
      ["__proto__"],
    ),
    ["__proto__"],
  );
  assert.deepEqual(
    managedApprovalOverrides(
      layers(
        '{"mcp_servers":{"arr":{"tools":{"__proto__":{"approval_mode":"approve"}}}}}',
      ),
      ["arr"],
    ),
    ["arr"],
  );
  assert.deepEqual(
    managedApprovalOverrides(layers('{"mcp_servers":{}}'), [
      "__proto__",
      "toString",
    ]),
    [],
  );
});

test("a managed-config refusal bounds its server list", () => {
  const message = new McpReviewOverriddenError(
    Array.from({ length: 50 }, (_, i) => `server_${i}_${"x".repeat(40)}`),
  ).message;
  assert.ok(message.length < 800, String(message.length));
  assert.match(message, /^cab refused the thread: .*…\)/);
});
