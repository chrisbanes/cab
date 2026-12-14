import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { type TestContext, test } from "node:test";
import type { HookCallback, Options } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeRuntime } from "../server/claude.js";
import { recordingHooks } from "./fixtures.js";

async function directory(t: TestContext, prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Runs one turn of the real runtime and returns the PreToolUse hook it configured, as a
 * function from a tool call to its decision: "deny", or undefined for none.
 */
async function fileAccess(t: TestContext, options: { wiki?: string } = {}) {
  const workspace = await directory(t, "cab-workspace-");
  const outside = await directory(t, "cab-outside-");
  const baseRoot = await directory(t, "cab-base-");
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
  const outcome = await runtime.runTurn(
    {
      sessionId: null,
      workspace,
      prompt: () => ({
        text: "Tidy the notes",
        ...(options.wiki ? { wiki: options.wiki } : {}),
      }),
      agent: { runtime: "claude" },
      env: {},
    },
    recordingHooks().hooks,
  );
  assert.equal(outcome, "completed");
  const hook = configured?.hooks?.PreToolUse?.[0]?.hooks[0];
  assert.equal(typeof hook, "function");
  const base = configured?.sandbox?.filesystem?.allowWrite?.[1];
  assert.match(base ?? "", new RegExp(`^${baseRoot}/ens-[0-9a-f]{16}$`));
  const decide = async (
    tool_name: string,
    tool_input: unknown,
    signal = new AbortController().signal,
    cwd: unknown = workspace,
  ) => {
    const output = (await (hook as HookCallback)(
      {
        hook_event_name: "PreToolUse",
        session_id: "s",
        transcript_path: "/nonexistent",
        cwd: cwd as string,
        tool_name,
        tool_input,
        tool_use_id: "t",
      },
      "t",
      { signal },
    )) as { hookSpecificOutput?: { permissionDecision?: string } };
    return output.hookSpecificOutput?.permissionDecision;
  };
  return { workspace, outside, base: base!, decide };
}

test("Claude's file tools are refused outside the turn's directories", async (t) => {
  const { outside, decide } = await fileAccess(t);
  await writeFile(join(outside, "secret.txt"), "x");
  const file = join(outside, "secret.txt");
  assert.equal(await decide("Read", { file_path: file }), "deny");
  assert.equal(await decide("Read", { file_path: "/etc/hosts" }), "deny");
  assert.equal(
    await decide("Write", { file_path: file, content: "y" }),
    "deny",
  );
  assert.equal(
    await decide("Edit", { file_path: file, old_string: "x", new_string: "y" }),
    "deny",
  );
  assert.equal(await decide("Grep", { pattern: "x", path: outside }), "deny");
  assert.equal(await decide("Read", {}), "deny");
  assert.equal(await decide("Read", { file_path: 7 }), "deny");
  assert.equal(await decide("Read", { file_path: "" }), "deny");
});

test("Claude's file tools may read and change the workspace and the temporary base", async (t) => {
  const { workspace, base, decide } = await fileAccess(t);
  for (const dir of [workspace, base]) {
    await writeFile(join(dir, "notes.md"), "x");
    const file = join(dir, "notes.md");
    assert.equal(await decide("Read", { file_path: file }), undefined);
    assert.equal(
      await decide("Write", { file_path: file, content: "y" }),
      undefined,
    );
    assert.equal(
      await decide("Edit", {
        file_path: file,
        old_string: "x",
        new_string: "y",
      }),
      undefined,
    );
    assert.equal(
      await decide("Write", {
        file_path: join(dir, "new/deeper/file.md"),
        content: "y",
      }),
      undefined,
    );
  }
  assert.equal(await decide("Read", { file_path: `${workspace}/` }), undefined);
  assert.equal(
    await decide("Grep", { pattern: "x", path: `${workspace}//` }),
    undefined,
  );
  assert.equal(
    await decide("Read", { file_path: `${workspace}//notes.md` }),
    undefined,
  );
  assert.equal(await decide("Glob", { pattern: "**/*.md" }), undefined);
  assert.equal(await decide("Grep", { pattern: "x" }), undefined);
});

test("the wiki may be read but not changed by Claude's file tools", async (t) => {
  // Outside any data directory and real, as runs get it.
  const wiki = await realpath(await directory(t, "cab-wiki-"));
  await writeFile(join(wiki, "page.md"), "x");
  const { decide } = await fileAccess(t, { wiki });
  const page = join(wiki, "page.md");
  assert.equal(await decide("Read", { file_path: page }), undefined);
  assert.equal(await decide("Grep", { pattern: "x", path: wiki }), undefined);
  assert.equal(
    await decide("Glob", { pattern: "*.md", path: wiki }),
    undefined,
  );
  assert.equal(
    await decide("Write", { file_path: page, content: "y" }),
    "deny",
  );
  assert.equal(
    await decide("Edit", { file_path: page, old_string: "x", new_string: "y" }),
    "deny",
  );
});

test("links in the workspace are judged by where they lead", async (t) => {
  const { workspace, outside, decide } = await fileAccess(t);
  await writeFile(join(outside, "secret.txt"), "x");
  await symlink(join(outside, "secret.txt"), join(workspace, "file-link"));
  await symlink(outside, join(workspace, "dir-link"));
  await symlink(join(outside, "missing"), join(workspace, "dangling"));
  assert.equal(
    await decide("Read", { file_path: join(workspace, "file-link") }),
    "deny",
  );
  assert.equal(
    await decide("Read", { file_path: join(workspace, "dir-link/secret.txt") }),
    "deny",
  );
  assert.equal(
    await decide("Grep", { pattern: "x", path: join(workspace, "dir-link") }),
    "deny",
  );
  assert.equal(
    await decide("Write", {
      file_path: join(workspace, "dangling"),
      content: "y",
    }),
    "deny",
  );
  // `link/..` is the link target's parent, not the workspace.
  assert.equal(
    await decide("Write", {
      file_path: `${workspace}/dir-link/../x`,
      content: "y",
    }),
    "deny",
  );
});

test("relative paths and searches without a path are judged from the session's current directory, never lexically", async (t) => {
  const { workspace, outside, decide } = await fileAccess(t);
  const sub = join(workspace, "a");
  await mkdir(sub);
  const fromSub = (tool: string, args: unknown) =>
    decide(tool, args, undefined, sub);
  assert.equal(await fromSub("Read", { file_path: "notes.md" }), undefined);
  assert.equal(await fromSub("Read", { file_path: "../notes.md" }), undefined);
  assert.equal(
    await fromSub("Write", { file_path: "new.md", content: "y" }),
    undefined,
  );
  assert.equal(await fromSub("Glob", { pattern: "*.md" }), undefined);
  // From the workspace this would be <workspace>/f; from `a` it leaves the workspace.
  const [parent, name] = workspace.split("/").slice(-2);
  assert.equal(
    await fromSub("Write", {
      file_path: `../../${parent}/${name}/f`,
      content: "y",
    }),
    "deny",
  );
  assert.equal(await fromSub("Read", { file_path: "../../x" }), "deny");
  assert.equal(await decide("Read", { file_path: "../x" }), "deny");
  assert.equal(await decide("Grep", { pattern: "x", path: "../" }), "deny");
  // A `cd` out of the workspace takes a search without a path with it.
  assert.equal(
    await decide("Grep", { pattern: "x" }, undefined, outside),
    "deny",
  );
  assert.equal(
    await decide("Read", { file_path: "notes.md" }, undefined, 7),
    "deny",
  );
  assert.equal(await decide("Read", { file_path: "~/x" }), "deny");
  assert.equal(await decide("Grep", { pattern: "x", path: "~" }), "deny");
});

test("a Glob pattern cannot reach outside its directory", async (t) => {
  const { decide } = await fileAccess(t);
  assert.equal(await decide("Glob", { pattern: "/etc/*" }), "deny");
  assert.equal(await decide("Glob", { pattern: "~/.ssh/*" }), "deny");
  assert.equal(await decide("Glob", { pattern: "../**/*" }), "deny");
  assert.equal(await decide("Glob", { pattern: "docs/../../*" }), "deny");
  assert.equal(await decide("Glob", { pattern: "{..,docs}/*" }), "deny");
  assert.equal(await decide("Glob", { pattern: "{docs,/etc}/*" }), "deny");
  assert.equal(await decide("Glob", {}), "deny");
  assert.equal(await decide("Glob", { pattern: "docs/..x/*.md" }), undefined);
});

test("tools other than the file tools get no decision from the file policy", async (t) => {
  const { decide } = await fileAccess(t);
  assert.equal(await decide("Bash", { command: "cat /etc/hosts" }), undefined);
  assert.equal(
    await decide("mcp__cab__cab_ask_question", { file_path: "/etc/hosts" }),
    undefined,
  );
});

test("a file tool call whose hook is aborted is refused", async (t) => {
  const { workspace, decide } = await fileAccess(t);
  const write = {
    file_path: join(workspace, "drafts/next/note.md"),
    content: "y",
  };
  assert.equal(await decide("Write", write), undefined);
  assert.equal(await decide("Write", write, AbortSignal.abort()), "deny");
  assert.equal(
    await decide("Glob", { pattern: "**/*.md" }, AbortSignal.abort()),
    "deny",
  );
  assert.equal(
    await decide("Grep", { pattern: "notes" }, AbortSignal.abort()),
    "deny",
  );
  // Aborted after the first filesystem call has started, before resolution finishes.
  const abort = new AbortController();
  const decision = decide("Write", write, abort.signal);
  abort.abort();
  assert.equal(await decision, "deny");
});

test("Claude may read, but not change, its own session's persisted tool results", async (t) => {
  const { workspace } = await fileAccess(t);
  const projects = await realpath(await directory(t, "cab-projects-"));
  const transcript = join(projects, "sess.jsonl");
  const results = join(projects, "sess", "tool-results");
  await mkdir(results, { recursive: true });
  await mkdir(join(projects, "other", "tool-results"), { recursive: true });
  const file = join(results, "b31zrceup.txt");
  const sibling = join(projects, "sess", "notes.txt");
  const otherFile = join(projects, "other", "tool-results", "x.txt");
  for (const f of [file, sibling, otherFile]) await writeFile(f, "x");
  // The helper's hook ignores the transcript, so capture one that sees these values.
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
    baseRoot: await directory(t, "cab-base-"),
  });
  t.after(() => runtime.stop());
  await runtime.runTurn(
    {
      sessionId: null,
      workspace,
      prompt: () => ({ text: "Tidy the notes" }),
      agent: { runtime: "claude" },
      env: {},
    },
    recordingHooks().hooks,
  );
  const hook = configured?.hooks?.PreToolUse?.[0]?.hooks[0] as HookCallback;
  const decide = async (
    tool_name: string,
    tool_input: unknown,
    session: Record<string, unknown> = {
      session_id: "sess",
      transcript_path: transcript,
    },
  ) => {
    const output = (await hook(
      {
        hook_event_name: "PreToolUse",
        ...(session as { session_id: string; transcript_path: string }),
        cwd: workspace,
        tool_name,
        tool_input,
        tool_use_id: "t",
      },
      "t",
      { signal: new AbortController().signal },
    )) as { hookSpecificOutput?: { permissionDecision?: string } };
    return output.hookSpecificOutput?.permissionDecision;
  };

  assert.equal(await decide("Read", { file_path: file }), undefined);
  assert.equal(
    await decide("Grep", { pattern: "x", path: results }),
    undefined,
  );
  assert.equal(
    await decide("Glob", { pattern: "*.txt", path: results }),
    undefined,
  );
  assert.equal(
    await decide("Write", { file_path: file, content: "y" }),
    "deny",
  );
  assert.equal(
    await decide("Edit", { file_path: file, old_string: "x", new_string: "y" }),
    "deny",
  );
  assert.equal(await decide("Read", { file_path: sibling }), "deny");
  assert.equal(await decide("Read", { file_path: otherFile }), "deny");

  for (const session of [
    { session_id: "sess" },
    { session_id: "sess", transcript_path: "sess.jsonl" },
    { session_id: "sess", transcript_path: 7 },
    { session_id: "", transcript_path: join(projects, ".jsonl") },
    { session_id: "..", transcript_path: join(projects, "...jsonl") },
    {
      session_id: "a/sess",
      transcript_path: join(projects, "a", "sess.jsonl"),
    },
    { session_id: "sess", transcript_path: join(projects, "other.jsonl") },
  ]) {
    const path = session.transcript_path;
    const read = join(
      dirname(typeof path === "string" && isAbsolute(path) ? path : transcript),
      session.session_id,
      "tool-results",
      "x.txt",
    );
    assert.equal(await decide("Read", { file_path: file }, session), "deny");
    assert.equal(await decide("Read", { file_path: read }, session), "deny");
  }
});
