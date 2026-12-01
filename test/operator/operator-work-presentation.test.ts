import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  taskSourceSummarySchema,
  type InboxItem,
  type TaskInboxItem,
  type TaskListSummary,
} from "../../src/operator/contracts.js";
import {
  activeColumns,
  attentionCandidate,
  boardColumns,
  capacityNotice,
  columnCounts,
  columns,
  defaultTaskFilters,
  filterTasks,
  nextActor,
  operatorNext,
  parseTaskFilters,
  readyButBlocked,
  taskColumn,
  taskReasonItems,
  taskReasons,
  taskRouteSubtitle,
  visibleBoardColumns,
  visibleColumns,
} from "../../web/src/tasks.js";
import {
  interventionRequester,
  requestActionLabel,
  requestHref,
  requestKindLabel,
} from "../../web/src/request-presentation.js";
import { summary, type Overrides } from "../fixtures/task-summary.js";
import { closureSuffix } from "../../src/cli/task-write.js";
import { waitLabels } from "../../src/operator/wait-reasons.js";

test("board columns group every State exactly once, in the order work flows", () => {
  const grouped = boardColumns.flatMap((c) => c.states);
  assert.deepEqual([...grouped].sort(), [...columns].sort());
  assert.equal(new Set(grouped).size, columns.length);
  const names = (state: string) =>
    visibleBoardColumns(state).map((c) => c.name);
  const active = ["Draft", "Ready", "In progress", "Waiting", "Needs you"];
  assert.deepEqual(names(""), active);
  assert.deepEqual(names("Stopping"), active);
  assert.deepEqual(names("Done"), [...active, "Closed"]);
  assert.deepEqual(names("all"), [...active, "Closed"]);
});

test("closure and dependency copy remains accurate for either issue tracker", () => {
  for (const jira of [false, true]) {
    const task = summary({
      closure: "held",
      reasons: ["imported-blockers-blocked", "imported-blockers-unknown"],
    });
    if (jira && task.source) task.source.identity.tracker = "jira";
    assert.ok(taskReasons(task).includes("Held · closed at source"));
    assert.match(closureSuffix("held"), /closed at source; held/);
    assert.equal(closureSuffix("completed"), " (closed at source)");
    assert.match(
      closureSuffix("unattributed"),
      /closure not attributed to cab; held/,
    );
    assert.doesNotMatch(taskReasons(task).join(" "), /GitHub|Jira/);
    assert.equal(
      waitLabels["imported-blockers-blocked"],
      "Blocked by a source dependency",
    );
    assert.equal(
      waitLabels["imported-blockers-unknown"],
      "Source dependencies unconfirmed",
    );
  }
});

test("an imported Draft task names its unmet readiness conditions; other tasks keep the generic reason", () => {
  const label = (name: string) => ({ kind: "label", operator: "has", name });
  const field = {
    kind: "project-field",
    projectNodeId: "P_1",
    fieldNodeId: "F_1",
    operator: "in",
    optionNodeIds: ["O_1"],
  };
  const draft = (readiness?: object, closure: "held" | null = null) =>
    summary({ ready: false, closure, reasons: ["task-unready"], readiness });
  const unmet = (mode: string, conditions: object[], missing: object[]) =>
    taskReasons(
      draft({
        rule: { kind: "rule", mode, conditions },
        outcome: "unmet",
        unmet: missing,
      }),
    );
  assert.deepEqual(unmet("all", [label("ready")], [label("ready")]), [
    "Not Ready: needs label `ready`",
  ]);
  assert.deepEqual(unmet("all", [label("a"), field], [label("a"), field]), [
    "Not Ready: needs label `a`, Project field F_1 = O_1",
  ]);
  assert.deepEqual(
    unmet("any", [label("a"), label("b")], [label("a"), label("b")]),
    ["Not Ready: needs any of label `a`, label `b`"],
  );
  const rule = { kind: "rule", mode: "all", conditions: [label("a")] };
  for (const task of [
    draft({ rule, outcome: "matched", unmet: [] }),
    draft({ rule, outcome: "not-evaluated", unmet: [] }),
    summary({ ready: false, reasons: ["task-unready"] }),
  ]) {
    assert.deepEqual(taskReasons(task), ["Draft: not Ready"]);
    assert.equal(taskColumn(task), "Draft");
  }
  const held = draft({ rule, outcome: "not-evaluated", unmet: [] }, "held");
  assert.deepEqual(taskReasons(held), ["Held · closed at source"]);
  assert.equal(
    taskColumn(draft({ rule, outcome: "unmet", unmet: [label("a")] })),
    "Draft",
  );
});

test("closure provenance places held tasks in Paused and names provider completion", () => {
  for (const ready of [true, false]) {
    const held = summary({
      ready,
      closure: "held",
      reasons: ["task-unready", "source-held"],
    });
    assert.equal(taskColumn(held), "Paused");
    assert.ok(taskReasons(held).includes("Held · closed at source"));
    assert.equal(taskReasons(held).includes("Draft: not Ready"), false);
    const unattributed = summary({
      ready,
      closure: "unattributed",
      reasons: ["task-unready", "source-held"],
    });
    assert.equal(taskColumn(unattributed), "Paused");
    assert.equal(
      taskReasons(unattributed)[0],
      "Held · closure not attributed to cab",
    );
    assert.equal(taskReasons(unattributed).includes("Draft: not Ready"), false);
  }
  const completed = summary({ state: "done", closure: "completed" });
  assert.equal(taskColumn(completed), "Done");
  assert.ok(
    taskReasons(completed).includes("Closed at source, not delivered by cab"),
  );
  for (const plain of [
    summary({ state: "done", closure: null }),
    summary({ state: "done" }),
  ]) {
    assert.equal(taskColumn(plain), "Done");
    assert.equal(
      taskReasons(plain).some((reason) => reason.includes("GitHub")),
      false,
    );
  }
});

test("columns follow the design order and Active tasks hides only terminal work", () => {
  assert.deepEqual(
    [...columns],
    [
      "Ready",
      "Running",
      "Waiting",
      "Paused",
      "Stopping",
      "Uncertain",
      "Not started",
      "Draft",
      "Done",
      "Cancelled",
    ],
  );
  assert.deepEqual([...activeColumns], columns.slice(0, 8));
  assert.deepEqual([...visibleColumns("")], [...activeColumns]);
  assert.deepEqual([...visibleColumns("all")], [...columns]);
  assert.deepEqual([...visibleColumns("Done")], [...activeColumns, "Done"]);
  assert.deepEqual([...visibleColumns("Stopping")], [...activeColumns]);
  const tasks = [
    summary(),
    summary({ execution: "running" }),
    summary({ state: "done" }),
    summary({ state: "cancelled" }),
    summary({ ready: false }),
  ];
  const counts = columnCounts(tasks);
  assert.equal(counts.Ready, 1);
  assert.equal(counts.Running, 1);
  assert.equal(counts.Draft, 1);
  assert.equal(
    Object.values(counts).reduce((a, b) => a + b, 0),
    tasks.length,
  );
  assert.equal(filterTasks(tasks, parseTaskFilters("")).length, 2);
  assert.equal(filterTasks(tasks, parseTaskFilters("?ready=any")).length, 3);
  assert.equal(filterTasks(tasks, parseTaskFilters("?state=all")).length, 4);
  assert.equal(
    filterTasks(tasks, parseTaskFilters("?state=all&ready=any")).length,
    5,
  );
  assert.equal(filterTasks(tasks, parseTaskFilters("?state=Done")).length, 1);
});

test("the next actor is derived from recorded attention and state only", () => {
  const next = (o: Overrides) => {
    const task = summary(o);
    return nextActor(task.attention.codes, taskColumn(task)).text;
  };
  assert.equal(next({ codes: ["question"] }), "Next: you · answer question");
  assert.equal(
    next({ codes: ["approval"] }),
    "Next: you · review material & decide",
  );
  assert.equal(
    next({ codes: ["question", "execution-uncertain"] }),
    "Next: you · inspect execution",
  );
  assert.equal(
    next({ codes: ["question-delivery"] }),
    "Next: cab · delivering answer",
  );
  assert.equal(operatorNext(summary({ codes: ["question-delivery"] })), false);
  assert.equal(next({ state: "done" }), "Next: none · no decision");
  assert.equal(next({ state: "cancelled" }), "Next: none · history retained");
  assert.equal(next({}), "No operator decision");
  // The Uncertain column alone (no attention code) reads the same in the row and the bar.
  const columnOnly = summary({ execution: "uncertain" });
  assert.equal(
    next({ execution: "uncertain" }),
    "Next: you · inspect execution",
  );
  assert.equal(attentionCandidate([summary(), columnOnly]), columnOnly);
});

test("capacity is stated once for the visible work, never per task", () => {
  const rechecks = "it rechecks as turns finish.";
  assert.equal(capacityNotice([summary(), summary({ globalUsage: 9 })]), null);
  assert.equal(capacityNotice([]), null);
  const globalFull = summary({ globalUsage: 10 });
  assert.equal(
    capacityNotice([summary(), globalFull]),
    `Capacity is full; ${rechecks}`,
  );
  // Only a project limit is full: the notice names each such project once, in first-seen order.
  const a = summary({ projectUsage: 10, projectName: "Alpha" });
  assert.equal(
    capacityNotice([summary({ projectName: "Beta" }), a]),
    `Capacity is full for Alpha; ${rechecks}`,
  );
  const b = summary({ projectUsage: 10, projectName: "Beta" });
  assert.equal(
    capacityNotice([b, summary({ projectUsage: 10, projectName: "Beta" }), a]),
    `Capacity is full for Beta, Alpha; ${rechecks}`,
  );
  assert.equal(
    capacityNotice([summary({ projectUsage: 10, projectName: null })]),
    `Capacity is full for Project name unavailable; ${rechecks}`,
  );
  // The global limit wins over a project limit.
  assert.equal(
    capacityNotice([a, globalFull]),
    `Capacity is full; ${rechecks}`,
  );
  // Finished work no longer waits on capacity.
  assert.equal(
    capacityNotice([
      summary({ state: "done", globalUsage: 10 }),
      summary({ state: "cancelled", projectUsage: 10 }),
    ]),
    null,
  );
  for (const full of [globalFull, a])
    assert.equal(
      taskReasons(full).some((r) => /Capacity is full/.test(r)),
      false,
    );
});

test("only Ready work that admission holds keeps its Ready label in Waiting", () => {
  const held = summary({ ready: true, reasons: ["local-dependency"] });
  assert.equal(taskColumn(held), "Waiting");
  assert.equal(readyButBlocked(held), true);
  // Waiting on a decision with eligible admission is not the dependency-blocked card.
  const deciding = summary({ ready: true, execution: "waiting" });
  assert.equal(taskColumn(deciding), "Waiting");
  assert.equal(readyButBlocked(deciding), false);
  for (const other of [
    summary({ ready: false }),
    summary(),
    summary({ execution: "running" }),
    summary({ paused: true, reasons: ["project-paused"] }),
  ])
    assert.equal(readyButBlocked(other), false, taskColumn(other));
});

test("a GitHub blocker imported as a cab task is named by its title and links to it", () => {
  const blockerId = randomUUID();
  const task = summary({
    closure: null,
    readiness: { rule: { kind: "none" }, outcome: "not-evaluated", unmet: [] },
    reasons: ["imported-blockers-blocked"],
    openBlockers: [
      {
        label: "acme/atlas#7",
        task: { id: blockerId, title: "Ship the API" },
        url: "https://github.com/acme/atlas/issues/7",
      },
      {
        label: "acme/other#9",
        task: null,
        url: "https://github.com/acme/other/issues/9",
      },
    ],
  });
  assert.deepEqual(taskReasonItems(task), [
    {
      text: "Waiting on Ship the API (acme/atlas#7)",
      href: `/tasks/${blockerId}`,
    },
    { text: "Waiting on a source dependency" },
  ]);
  // No recorded blockers keeps the generic wording.
  assert.deepEqual(
    taskReasons(summary({ reasons: ["imported-blockers-blocked"] })),
    ["Waiting on a source dependency"],
  );
});

test("the operator is next only while an attention code names them", () => {
  assert.equal(operatorNext(summary({ codes: ["question"] })), true);
  assert.equal(operatorNext(summary({ codes: ["approval"] })), true);
  assert.equal(operatorNext(summary()), false);
});

test("source summaries only accept https links", () => {
  const source = (url: string | null) =>
    taskSourceSummarySchema.safeParse({
      identity: { provider: "github.com", nodeId: "n", repositoryId: "r" },
      repositoryName: "a/b",
      number: 1,
      url,
      state: "open",
      closure: null,
      closureWait: null,
      readiness: {
        rule: { kind: "none" },
        outcome: "not-evaluated",
        unmet: [],
      },
      openBlockers: [],
    }).success;
  assert.equal(source("https://github.com/a/b/issues/1"), true);
  assert.equal(source(null), true);
  for (const bad of ["javascript:alert(1)", "http://x", "data:text/html,x"])
    assert.equal(source(bad), false);
});

test("route subtitles count filtered tasks and name the accountable lead", () => {
  const a = randomUUID(),
    b = randomUUID(),
    lead = randomUUID();
  const workspace = {
    projects: [
      { id: a, leadProfileId: lead },
      { id: b, leadProfileId: null },
    ],
    profiles: [{ id: lead, name: "Mira Chen" }],
  };
  const tasks = [
    summary({ projectId: a }),
    summary({ projectId: a, execution: "running" }),
    summary({ projectId: b }),
    summary({ projectId: b, state: "done" }),
  ];
  const visible = filterTasks(tasks, defaultTaskFilters);
  assert.equal(
    taskRouteSubtitle("tasks", visible, workspace),
    "3 tasks shown · 2 projects",
  );
  assert.equal(
    taskRouteSubtitle("tasks", [tasks[0] as TaskListSummary], {
      ...workspace,
      projects: [workspace.projects[0] as never],
    }),
    "1 task shown · 1 project",
  );
  assert.equal(
    taskRouteSubtitle(
      "project",
      filterTasks(tasks, defaultTaskFilters, a),
      workspace,
      a,
    ),
    "2 tasks shown · accountable lead Mira Chen",
  );
  assert.equal(
    taskRouteSubtitle(
      "project",
      filterTasks(tasks, defaultTaskFilters, b),
      workspace,
      b,
    ),
    "1 task shown · no accountable lead",
  );
  assert.equal(taskRouteSubtitle("tasks", undefined, workspace), undefined);
  assert.equal(taskRouteSubtitle("overview", undefined, null), undefined);
});

test("the attention summary prefers uncertain ownership, then Stopping, and ignores terminal work", () => {
  const stopping = summary({ execution: "stopping" }),
    uncertain = summary({
      codes: ["execution-uncertain"],
      execution: "stopping",
    });
  assert.equal(attentionCandidate([stopping, uncertain]), uncertain);
  assert.equal(attentionCandidate([summary(), stopping]), stopping);
  assert.equal(
    attentionCandidate([
      summary({ state: "done", codes: ["execution-uncertain"] }),
      summary({ state: "cancelled" }),
    ]),
    null,
  );
  assert.equal(attentionCandidate([]), null);
});

test("request wording is exhaustive and links match the Inbox selection", () => {
  const kinds: InboxItem["kind"][] = ["question", "approval", "intervention"];
  assert.deepEqual(kinds.map(requestKindLabel), [
    "Question",
    "Approval",
    "Intervention",
  ]);
  assert.deepEqual(
    kinds.map((kind) => requestActionLabel({ kind, attentionCode: null })),
    ["Answer question", "Review material & decide", "Inspect execution"],
  );
  const taskId = randomUUID();
  const item = (kind: TaskInboxItem["kind"], rest: object = {}) => ({
    id: "interaction:1/x",
    kind,
    taskId,
    destination:
      kind === "approval" ? `/tasks/${taskId}?request=a` : `/tasks/${taskId}`,
    requesterName: "Jonas",
    createdAt: new Date(2026, 9, 9, 9, 5).getTime(),
    ...rest,
  });
  assert.equal(
    requestHref(item("question")),
    `/inbox?task=${taskId}&request=interaction%3A1%2Fx`,
  );
  assert.equal(requestHref(item("approval")), `/tasks/${taskId}?request=a`);
  assert.equal(requestHref(item("intervention")), `/tasks/${taskId}`);
  // Only an intervention names who is responsible for execution; a question's requester does not.
  const other = { taskId, kind: "question", requesterName: "Nora" } as const;
  assert.equal(interventionRequester([other], taskId), null);
  assert.equal(
    interventionRequester(
      [other, { ...other, kind: "intervention", requesterName: "Jonas" }],
      taskId,
    ),
    "Jonas",
  );
  assert.equal(
    interventionRequester(
      [{ ...other, kind: "intervention", requesterName: null }],
      taskId,
    ),
    null,
  );
  assert.equal(
    interventionRequester(
      [{ ...other, kind: "intervention", taskId: randomUUID() }],
      taskId,
    ),
    null,
  );
});

test("stack markers use exactly the recorded blocker PR number and invent no identity", async () => {
  const { stackedPrMarker } = await import("../../web/src/tasks.js");
  const { stackSummary } = await import("../../src/operator/stacking-copy.js");
  const task = summary();
  assert.equal(stackedPrMarker(task), null);
  const facts = {
    blockerPr: { repositoryId: "R1", nodeId: "P1", number: 17 },
    membership: { id: 42, number: 9, position: 2, size: 3 },
    membershipKnown: true,
    reason: null,
  };
  assert.equal(
    stackedPrMarker({ ...task, stackDelivery: facts }),
    "stacked on #17",
  );
  assert.equal(
    stackedPrMarker({ ...task, stackDelivery: { ...facts, blockerPr: null } }),
    null,
  );
  const stack = {
    state: "stacked" as const,
    reason: null,
    blockerTaskId: randomUUID(),
    repositoryId: "R1",
    parentHead: "a".repeat(40),
    restack: "current" as const,
  };
  assert.match(
    stackSummary(stack, facts) ?? "",
    /Blocker PR #17.*position 2 of 3/,
  );
  const refused = stackSummary(stack, {
    ...facts,
    membership: null,
    reason: "GitHub refused the stack (422)",
  });
  assert.match(refused ?? "", /Plain chained PR.*422/);
  assert.match(
    stackSummary(stack, {
      ...facts,
      membership: null,
      membershipKnown: false,
    }) ?? "",
    /membership unconfirmed/,
  );
});

test("request-only refusal copy names Start again or its independent blocker", async () => {
  const { requestRefusalText } = await import(
    "../../src/operator/task-restart-copy.js"
  );
  const request = {
    workId: "old-request",
    reason: "Prepared against older revisions and never ran.",
  };
  assert.match(
    requestRefusalText({ ...request, startAgain: { available: true } }),
    /never ran.*Start again is available/,
  );
  assert.match(
    requestRefusalText({
      ...request,
      startAgain: { available: false, reason: "source-held" },
    }),
    /source.*held/,
  );
});

test("a held turn with no saved turn ID says quiet time won't release it and names its recovery", async () => {
  const { unsavedTurnHoldText } = await import(
    "../../src/operator/task-restart-copy.js"
  );
  const held = { intentState: "held", threadId: "thread-1", turnId: null };
  assert.match(
    unsavedTurnHoldText([held]) ?? "",
    /quiet time won't release it.*reports the turn's ID and its end, or its process is verified to have exited.*end the runtime process.*Stop only keeps the task from continuing/,
  );
  // A saved turn keeps the quiet-period release; no saved thread never sent a turn.
  for (const record of [
    { ...held, turnId: "turn-1" },
    { ...held, threadId: null },
    { ...held, intentState: "resolved-failed" },
  ])
    assert.equal(unsavedTurnHoldText([record]), null);
});
