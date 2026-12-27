import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  AssistantRepositoryTask,
  AssistantT3ThreadList,
} from "../server/contracts.js";
import {
  boardColumns,
  changesNote,
  leadNote,
  repositoryDetail,
  repositoryLabel,
  pullRequestNote,
  repositoryRefusal,
  taskFacts,
  threadIdFrom,
  threadListNote,
  threadNote,
  todayLayout,
} from "../web/src/repository-presentation.js";

const now = new Date(2026, 11, 23, 15).getTime();
const task = (overrides: Partial<AssistantRepositoryTask>) =>
  ({
    stage: "working",
    note: null,
    pr: null,
    prFact: null,
    waitsFor: [],
    threadFact: null,
    ...overrides,
  }) as AssistantRepositoryTask;

test("a pull request says what GitHub said, or that cab couldn't check", () => {
  const note = (
    state: NonNullable<AssistantRepositoryTask["prFact"]>["state"],
  ) => pullRequestNote({ pr: 12, prFact: { state, mergedAt: null } });
  assert.equal(note("merged"), "PR #12 merged");
  assert.equal(note("open"), "PR #12 not merged");
  assert.equal(note("closed"), "PR #12 closed without merging");
  assert.equal(note("checking"), "PR #12: checking GitHub…");
  assert.equal(note("unavailable"), "PR #12: couldn't check GitHub");
  assert.equal(pullRequestNote({ pr: null, prFact: null }), null);
});

test("a task's thread says whether its agent runs, or that cab couldn't check", () => {
  const note = (
    state: "running" | "idle" | "checking" | "unavailable",
    lastActiveAt: number | null = null,
  ) => threadNote({ threadFact: { state, lastActiveAt } }, now, "en-GB");
  assert.equal(note("running", now), "Agent running");
  assert.match(
    note("idle", now - 60_000)!,
    /^Agent not running, last active .*14:59/,
  );
  assert.equal(note("checking"), "Checking T3 Code…");
  assert.equal(note("unavailable"), "Couldn't check T3 Code");
});

test("a task's row names its repository, its waits only before it starts, and its pull request, never its note", () => {
  const waitsFor = [
    { id: "a", title: "A", stage: "working" as const },
    { id: "b", title: "B", stage: "done" as const },
    { id: "c", title: "C", stage: "cancelled" as const },
  ];
  const facts = (overrides: Partial<AssistantRepositoryTask>) =>
    taskFacts(task({ note: "Small", ...overrides }), "Garden app");
  assert.equal(
    facts({ stage: "queued", waitsFor }),
    "Garden app · waits for 1 task",
  );
  assert.equal(
    facts({ stage: "held", waitsFor: [waitsFor[0]!, waitsFor[0]!] }),
    "Garden app · waits for 2 tasks",
  );
  assert.equal(
    facts({ stage: "queued", waitsFor: waitsFor.slice(1) }),
    "Garden app",
  );
  const pr = (
    state: NonNullable<AssistantRepositoryTask["prFact"]>["state"],
    stage: AssistantRepositoryTask["stage"] = "working",
  ) => facts({ stage, waitsFor, pr: 3, prFact: { state, mergedAt: null } });
  assert.equal(pr("open"), "Garden app · PR #3");
  assert.equal(pr("checking"), "Garden app · PR #3");
  // No longer under way, it says the pull request isn't merged.
  assert.equal(pr("open", "done"), "Garden app · PR #3 not merged");
  assert.equal(
    pr("checking", "stopped"),
    "Garden app · PR #3: checking GitHub…",
  );
  assert.equal(pr("merged"), "Garden app · PR #3 merged");
  assert.equal(pr("closed"), "Garden app · PR #3 closed without merging");
  assert.equal(pr("unavailable"), "Garden app · PR #3: couldn't check GitHub");
});

test("a repository goes by its display name, else by owner/repo", () => {
  const name = "octo/alpha";
  assert.equal(
    repositoryLabel({ name, displayName: "Garden app" }),
    "Garden app",
  );
  assert.equal(repositoryLabel({ name, displayName: null }), name);
});

test("a quiet lead says when it was last heard from; one cab couldn't check never reads quiet", () => {
  const note = (
    status: "idle" | "active" | "checking" | "quiet" | "unavailable",
    lastActiveAt: number | null = null,
    displayName: string | null = null,
  ) =>
    leadNote(
      {
        name: "octo/alpha",
        displayName,
        lead: { status, lastActiveAt, links: null },
      },
      now,
      "en-GB",
    );
  const quiet = note("quiet", now - 2 * 60 * 60_000);
  assert.equal(quiet?.quiet, true);
  assert.match(
    quiet!.words,
    /^The lead of octo\/alpha has gone quiet with tasks under way\. Last heard from .*13:00/,
  );
  assert.deepEqual(note("unavailable"), {
    quiet: false,
    words: "Couldn't check whether the lead of octo/alpha is active.",
  });
  assert.equal(
    note("unavailable", null, "Garden app")?.words,
    "Couldn't check whether the lead of Garden app is active.",
  );
  for (const status of ["idle", "active", "checking"] as const)
    assert.equal(note(status), null);
});

test("a task's history says what changed", () => {
  assert.equal(
    changesNote({ stage: "reviewing", pr: 12, note: "Checks run" }),
    "Moved to Reviewing · PR #12 · Checks run",
  );
  assert.equal(
    changesNote({ note: null, thread: null, waitsFor: [], files: ["a", "b"] }),
    "Waits for nothing · Expects to change 2 files · Thread removed · Note removed",
  );
  assert.equal(changesNote({ approval: "start" }), "You pressed Start");
});

test("the lead's thread is taken from its id or a T3 Code link", () => {
  const id = "mcp:launch:06ab";
  for (const pasted of [
    ` ${id} `,
    `t3-thread://v2/env-1/${id}`,
    `https://app.t3.codes/threads/env-1/${encodeURIComponent(id)}`,
  ])
    assert.equal(threadIdFrom(pasted), id, pasted);
});

test("a refused repository says which field to fix", () => {
  assert.equal(
    repositoryRefusal("add", "invalid-input", ["name"]),
    "Name the repository as owner/repo.",
  );
  assert.equal(
    repositoryRefusal("add", "conflict"),
    "That repository is already in cab.",
  );
  assert.equal(
    repositoryRefusal("save", "unavailable"),
    "Couldn't save the repository. Try again.",
  );
});

test("listing a T3 project folder's threads says what came of it, and nothing once threads are listed", () => {
  const unavailable = (
    reason: "no-project" | "unavailable",
  ): AssistantT3ThreadList => ({
    apiVersion: 1,
    available: false,
    reason,
    threads: [],
  });
  const listed = (
    threads: { threadId: string; title: string }[],
  ): AssistantT3ThreadList => ({ apiVersion: 1, available: true, threads });
  assert.equal(threadListNote(null), null);
  assert.equal(threadListNote("loading"), "Reading that project's threads…");
  assert.equal(
    threadListNote("invalid"),
    "Give the folder's full path, starting with /.",
  );
  assert.equal(
    threadListNote(unavailable("no-project")),
    "No T3 project contains that folder.",
  );
  assert.equal(
    threadListNote(unavailable("unavailable")),
    "Couldn't read that project's threads. Paste a thread ID or link instead.",
  );
  assert.equal(
    threadListNote(listed([])),
    "That project has no open threads. Paste a thread ID or link instead.",
  );
  assert.equal(threadListNote(listed([{ threadId: "t", title: "T" }])), null);
  assert.equal(
    repositoryRefusal("save", "invalid-input", ["t3Project"]),
    "Give the T3 project folder's full path, starting with /.",
  );
});

/** A Tasks section item, its history the stages it went through before `stage`. */
const item = (
  name: string,
  stage: AssistantRepositoryTask["stage"],
  createdAt: number,
  ...before: AssistantRepositoryTask["stage"][]
) => ({
  name,
  task: task({
    stage,
    createdAt,
    history: [...before, stage].map((stage) => ({
      at: createdAt,
      by: "Lead",
      thread: null,
      changes: { stage },
    })),
  }),
});
const placed = (items: ReturnType<typeof item>[]) =>
  Object.fromEntries(
    boardColumns(items).map(({ title, items }) => [
      title,
      items.map(({ name }) => name),
    ]),
  );

test("the board puts each stage in its column, held tasks under the rest of Up next and finished ones as listed", () => {
  // The list's order: under way, stopped, up next, held, then finished, newest first.
  assert.deepEqual(
    placed([
      item("merging", "merging", 1),
      item("reviewing", "reviewing", 2),
      item("working", "working", 6),
      item("planning", "planning", 5),
      item("queued", "queued", 8),
      item("held", "held", 3),
      item("done", "done", 4),
      item("cancelled", "cancelled", 7),
    ]),
    {
      "Up next": ["queued", "held"],
      Building: ["planning", "working"],
      "In review": ["reviewing"],
      Ready: ["merging"],
      "Finished today": ["done", "cancelled"],
    },
  );
});

test("a stopped task stays in the column it stopped in, and one stopped before it started is up next", () => {
  assert.deepEqual(
    placed([
      item("in review", "stopped", 3, "working", "reviewing", "stopped"),
      item("never started", "stopped", 2),
      item("after it finished", "stopped", 4, "merging", "done"),
      item("queued", "queued", 1),
      item("held", "held", 0),
    ]),
    {
      "Up next": ["queued", "never started", "held"],
      Building: [],
      "In review": ["in review"],
      Ready: ["after it finished"],
      "Finished today": [],
    },
  );
});

test("an empty column says so", () => {
  assert.deepEqual(
    boardColumns([]).map(({ empty }) => empty),
    [
      "Nothing up next",
      "Nothing building",
      "Nothing in review",
      "Nothing ready",
      "Nothing finished today",
    ],
  );
});

test("with no layout chosen a wide window opens on the board and a phone's on the list", () => {
  assert.equal(todayLayout(null, false), "board");
  assert.equal(todayLayout(null, true), "list");
  assert.equal(todayLayout("list", false), "list");
  assert.equal(todayLayout("board", true), "board");
  assert.equal(todayLayout("grid", true), "list");
});

test("a repository's lead reads by its thread's title, else its id, then its folder", () => {
  const repository = { leadThread: "lead-1", t3Project: "/work/garden" };
  const threads = [{ threadId: "lead-1", title: "Garden lead" }];
  assert.equal(
    repositoryDetail(repository, threads),
    "Lead: Garden lead · /work/garden",
  );
  assert.equal(repositoryDetail(repository, null), "Lead: … · /work/garden");
  assert.equal(
    repositoryDetail({ ...repository, t3Project: null }, []),
    "Lead: lead-1",
  );
});
