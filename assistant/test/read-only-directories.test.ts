import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { HookInput, Options } from "@anthropic-ai/claude-agent-sdk";
import {
  ClaudeRuntime,
  fileAccessHook,
  permissionOptions,
} from "../server/claude.js";
import { CodexRuntime } from "../server/codex.js";
import { acquire, AssistantService } from "../server/service.js";
import {
  createFixture,
  fakeCodex,
  recordingHooks,
  until,
  untilTaskWorkSettles,
} from "./fixtures.js";

async function directory(t: Pick<TestContext, "after">, prefix: string) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const denied = [
  "AskUserQuestion",
  "WebFetch",
  "WebSearch",
  "EnterPlanMode",
  "ExitPlanMode",
];
const sandbox = (filesystem: Record<string, string[]>) => ({
  enabled: true,
  failIfUnavailable: true,
  allowUnsandboxedCommands: false,
  autoAllowBashIfSandboxed: true,
  network: { allowedDomains: [] },
  filesystem,
});

test("with no read-only directories a Claude turn's permissions are unchanged", () => {
  assert.deepEqual(permissionOptions("/data/ws", "/tmp/ens-1", []), {
    disallowedTools: denied,
    sandbox: sandbox({ allowWrite: ["/data/ws", "/tmp/ens-1"] }),
  });
});

test("Claude reads each configured directory beside the wiki, with edits and sandboxed writes denied", () => {
  const wiki = "/Users/someone/wiki";
  const skills = "/Users/someone/skills";
  assert.deepEqual(
    permissionOptions("/data/ws", "/tmp/ens-1", [wiki, skills, "/bad/*"]),
    {
      additionalDirectories: [wiki, skills],
      disallowedTools: [
        ...denied,
        `Edit(/${wiki}/**)`,
        `Write(/${wiki}/**)`,
        `Edit(/${skills}/**)`,
        `Write(/${skills}/**)`,
      ],
      sandbox: sandbox({
        allowWrite: ["/data/ws", "/tmp/ens-1"],
        denyWrite: [wiki, skills],
      }),
    },
  );
});

test("a Claude turn grants the runner's read-only directories in its options and file hook", async (t) => {
  const workspace = await directory(t, "cab-ro-ws-");
  const baseRoot = await directory(t, "cab-ro-base-");
  const skills = await directory(t, "cab-ro-skills-");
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
      prompt: () => ({ text: "Read the skill", readOnly: [skills] }),
      agent: { runtime: "claude" },
      env: {},
    },
    recordingHooks().hooks,
  );
  assert.deepEqual(configured?.additionalDirectories, [skills]);
  assert.ok(configured?.disallowedTools?.includes(`Write(/${skills}/**)`));
  assert.deepEqual(configured?.sandbox?.filesystem?.denyWrite, [skills]);
  await writeFile(join(skills, "SKILL.md"), "x");
  const hook = configured?.hooks?.PreToolUse?.[0]?.hooks[0];
  const output = (await hook?.(
    {
      hook_event_name: "PreToolUse",
      session_id: "s",
      transcript_path: "/nonexistent",
      cwd: workspace,
      tool_name: "Read",
      tool_input: { file_path: join(skills, "SKILL.md") },
      tool_use_id: "t",
    },
    "t",
    { signal: new AbortController().signal },
  )) as { hookSpecificOutput?: unknown } | undefined;
  assert.equal(output?.hookSpecificOutput, undefined);
});

test("Claude's file tools read inside a read-only directory and never write or escape it", async (t) => {
  const workspace = await directory(t, "cab-ro-ws-");
  const base = await directory(t, "cab-ro-base-");
  const root = await directory(t, "cab-ro-root-");
  const dir = join(root, "dir");
  const outside = join(root, "outside");
  const sibling = join(root, "dir-x");
  for (const d of [dir, outside, sibling]) await mkdir(d);
  for (const d of [dir, outside, sibling])
    await writeFile(join(d, "notes.md"), "x");
  await symlink(outside, join(dir, "link"));
  const decide = async (
    hook: ReturnType<typeof fileAccessHook>,
    tool_name: string,
    tool_input: unknown,
  ) => {
    const output = (await hook(
      {
        hook_event_name: "PreToolUse",
        session_id: "s",
        transcript_path: "/nonexistent",
        cwd: workspace,
        tool_name,
        tool_input,
        tool_use_id: "t",
      } as HookInput,
      "t",
      { signal: new AbortController().signal },
    )) as { hookSpecificOutput?: { permissionDecision?: string } };
    return output.hookSpecificOutput?.permissionDecision;
  };
  const granted = fileAccessHook(workspace, base, [dir]);
  const file = join(dir, "notes.md");
  assert.equal(await decide(granted, "Read", { file_path: file }), undefined);
  assert.equal(
    await decide(granted, "Glob", { pattern: "*.md", path: dir }),
    undefined,
  );
  assert.equal(
    await decide(granted, "Grep", { pattern: "x", path: dir }),
    undefined,
  );
  assert.equal(
    await decide(granted, "Write", { file_path: file, content: "y" }),
    "deny",
  );
  assert.equal(
    await decide(granted, "Edit", {
      file_path: file,
      old_string: "x",
      new_string: "y",
    }),
    "deny",
  );
  for (const escaped of [
    join(dir, "link", "notes.md"),
    `${dir}/../outside/notes.md`,
    join(sibling, "notes.md"),
  ])
    assert.equal(
      await decide(granted, "Read", { file_path: escaped }),
      "deny",
      escaped,
    );
  // Without the grant the same read is refused, as before.
  assert.equal(
    await decide(fileAccessHook(workspace, base, []), "Read", {
      file_path: file,
    }),
    "deny",
  );
});

async function startTask(f: Awaited<ReturnType<typeof createFixture>>) {
  const { response } = await f.service.assistant.start(
    { commandId: randomUUID(), text: "Read the skill" },
    f.service.access(),
  );
  return response.thread.tasks[0]!.id;
}

test("a turn is granted only the configured directories still available, and none overlapping its workspace", async (t) => {
  const kept = await directory(t, "cab-ro-kept-");
  const removed = await directory(t, "cab-ro-removed-");
  const f = await createFixture(t, {
    agent: { runtime: "claude" },
    readOnlyDirectories: [kept, removed],
  });
  const granted: (string[] | undefined)[] = [];
  const runTurn = f.runtime.runTurn.bind(f.runtime);
  f.runtime.runTurn = (input, hooks) =>
    runTurn(
      {
        ...input,
        prompt: (writable) => {
          const prompt = input.prompt(writable);
          granted.push(prompt.readOnly);
          return prompt;
        },
      },
      hooks,
    );
  await rm(removed, { recursive: true });
  await startTask(f);
  await until(() => f.runtime.turns === 1);
  assert.deepEqual(granted, [[kept]]);

  // Workspaces linked into a configured directory: the turn fails before anything is sent.
  await mkdir(join(kept, "workspaces"));
  await rm(join(f.dataDir, "workspaces"), { recursive: true });
  await symlink(join(kept, "workspaces"), join(f.dataDir, "workspaces"));
  const taskId = await startTask(f);
  await untilTaskWorkSettles(f, taskId);
  assert.equal(f.runtime.turns, 1);
  assert.deepEqual(await readdir(join(kept, "workspaces")), []);
  const { state } = f.db
    .prepare(
      "SELECT state FROM runs WHERE taskId = ? ORDER BY createdAt DESC LIMIT 1",
    )
    .get(taskId) as { state: string };
  assert.equal(state, "failed");
});

test("a configured directory that has become a dangling link fails every turn before anything is sent", async (t) => {
  const root = await directory(t, "cab-ro-dangling-");
  const link = join(root, "skills");
  await symlink(join(root, "missing"), link);
  const f = await createFixture(t);
  // An edit while the service runs: startup never saw it.
  await f.configure({
    agent: { runtime: "claude" },
    readOnlyDirectories: [link],
  });
  const taskId = await startTask(f);
  await untilTaskWorkSettles(f, taskId);
  assert.equal(f.runtime.turns, 0);
  const { state } = f.db
    .prepare(
      "SELECT state FROM runs WHERE taskId = ? ORDER BY createdAt DESC LIMIT 1",
    )
    .get(taskId) as { state: string };
  assert.equal(state, "failed");
});

test("a turn whose Claude temporary base overlaps a configured directory fails before anything is sent", async (t) => {
  const skills = await directory(t, "cab-ro-skills-");
  const f = await createFixture(t, {
    agent: { runtime: "claude" },
    readOnlyDirectories: [skills],
  });
  const runTurn = f.runtime.runTurn.bind(f.runtime);
  // As ClaudeRuntime hands over its prompt: the base is among the turn's writable directories.
  f.runtime.runTurn = (input, hooks) =>
    runTurn(
      {
        ...input,
        prompt: (writable) => input.prompt([...writable, join(skills, "base")]),
      },
      hooks,
    );
  const taskId = await startTask(f);
  await untilTaskWorkSettles(f, taskId);
  assert.equal(f.runtime.turns, 0);
  const { state, dispatchedAt } = f.db
    .prepare(
      "SELECT state, dispatchedAt FROM runs WHERE taskId = ? ORDER BY createdAt DESC LIMIT 1",
    )
    .get(taskId) as { state: string; dispatchedAt: number | null };
  assert.deepEqual(
    { state, dispatchedAt },
    { state: "failed", dispatchedAt: null },
  );
});

test("a Codex turn writes only its workspace whatever read-only directories it is given", async (t) => {
  const fake = await fakeCodex(
    t,
    `let n = 0;
on("turn/start", (m) => {
  const id = "turn-" + ++n;
  send({ id: m.id, result: { turn: { id } } });
  send({ method: "turn/completed", params: { threadId: m.params.threadId, turn: { id, status: "completed" } } });
});`,
  );
  const runtime = new CodexRuntime(fake.executable);
  t.after(() => runtime.stop());
  const workspace = await directory(t, "cab-ro-codex-ws-");
  const skills = await directory(t, "cab-ro-codex-skills-");
  assert.equal(
    await runtime.runTurn(
      {
        sessionId: null,
        workspace,
        prompt: () => ({ text: "Read the skill", readOnly: [skills] }),
        agent: { runtime: "codex" },
        env: {},
      },
      recordingHooks().hooks,
    ),
    "completed",
  );
  const [turn] = fake.received().filter((m) => m.method === "turn/start") as {
    params: { sandboxPolicy: { writableRoots: unknown } };
  }[];
  assert.deepEqual(turn?.params.sandboxPolicy.writableRoots, [workspace]);
});

test("the service refuses to start on a read-only directory it could not grant, naming it, and starts on a valid list", async (t) => {
  const dataDir = await directory(t, "cab-ro-data-");
  const root = await directory(t, "cab-ro-dirs-");
  const valid = join(root, "skills");
  const file = join(root, "file.md");
  const glob = join(root, "a[b]");
  const inside = join(dataDir, "inside");
  const unreadable = join(root, "unreadable");
  await mkdir(unreadable);
  await chmod(unreadable, 0);
  await mkdir(valid);
  await mkdir(glob);
  await mkdir(inside);
  await writeFile(file, "x");
  const config = (readOnlyDirectories: string[]) =>
    writeFile(
      join(dataDir, "config.json"),
      JSON.stringify({ readOnlyDirectories }),
    );
  for (const [dir, reason] of [
    [join(root, "missing"), "does not exist"],
    [file, "is not a directory"],
    ["relative/skills", "is not an absolute path"],
    [glob, "is not a literal path"],
    [inside, "overlaps the data directory"],
    // Root reads any directory, so it gets no refusal.
    ...(process.getuid?.() === 0
      ? []
      : ([[unreadable, "cannot be read"]] as const)),
    [root.replace(/\/[^/]+$/, ""), "overlaps the data directory"],
  ] as const) {
    await config([valid, dir]);
    await assert.rejects(AssistantService.open({ dataDir }), {
      message: `config.json readOnlyDirectories[1]: ${JSON.stringify(dir)} ${reason}`,
    });
  }
  // Another invalid key does not hide a bad entry.
  await writeFile(
    join(dataDir, "config.json"),
    JSON.stringify({
      agent: { runtime: "invalid" },
      readOnlyDirectories: [join(root, "missing")],
    }),
  );
  await assert.rejects(AssistantService.open({ dataDir }), {
    message: `config.json readOnlyDirectories[0]: ${JSON.stringify(join(root, "missing"))} does not exist`,
  });
  // The lock was never taken.
  acquire(join(dataDir, "service.lock")).close();
  for (const list of [[], [valid]]) {
    await config(list);
    await (await AssistantService.open({ dataDir })).close();
  }
});
