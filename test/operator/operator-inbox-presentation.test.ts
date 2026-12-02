import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { builtInProject } from "../../src/core/project-names.js";
import {
  type AttentionCode,
  attentionNext,
  tableReasonCodes,
} from "../../src/operator/attention.js";
import {
  ageLabel,
  assignmentChain,
  filterCounts,
  holdNotices,
  itemRows,
  itemTotal,
  rowFor,
  rowKey,
  settleSends,
  holdNoticesBesideRequests,
  queueGroups,
  queueSteps,
  requestActionLabel,
  requestHeading,
  requestIdentity,
  requestKindLabel,
  taskAttentionProjection,
  taskContext,
  messageLink,
  messageSenderText,
} from "../../web/src/inbox-presentation.js";
import {
  emptyTabText,
  inboxTabHref,
  inboxTabLabels,
  inboxTabOf,
  itemCount,
  legacyHomeUrl,
  agentDecidesLabel,
  defaultSnoozeUntil,
  priorityLabels,
  snoozedUntilText,
  snoozeInputValue,
  snoozeUntilOf,
} from "../../web/src/inbox-tabs.js";
import type {
  RuntimeInboxItem,
  TaskInboxItem,
  TaskRead,
  WorkspaceMaintenanceInboxItem,
} from "../../src/operator/contracts.js";
import {
  maintenanceInboxReason,
  moreBlockersText,
} from "../../src/operator/workspace-maintenance-copy.js";
import { orderWaits } from "../../src/operator/wait-reasons.js";

const minute = 60_000;
test("relative age reads at the largest useful unit and never goes negative", () => {
  const now = 1_700_000_000_000;
  assert.equal(ageLabel(now - 0, now), "just now");
  assert.equal(ageLabel(now - 59_000, now), "just now");
  assert.equal(ageLabel(now + 5 * minute, now), "just now");
  assert.equal(ageLabel(now - 61_000, now), "1m");
  assert.equal(ageLabel(now - 8 * minute, now), "8m");
  assert.equal(ageLabel(now - 106 * minute, now), "1h 46m");
  assert.equal(ageLabel(now - 120 * minute, now), "2h");
  assert.equal(ageLabel(now - 25 * 60 * minute, now), "1d 1h");
  assert.equal(ageLabel(now - 48 * 60 * minute, now), "2d");
});

const runtimeItem = (
  harness: "codex" | "claude" = "codex",
): RuntimeInboxItem => ({
  id: `runtime:${harness}`,
  kind: "runtime",
  urgency: 0,
  createdAt: 1_000,
  harness,
  since: 1_000,
  headline: `${harness === "codex" ? "Codex" : "Claude"} runtime unavailable`,
  reason: "Restart retries exhausted",
  lastFailure: "exited",
  attempts: [],
  destination: "/settings/runtime",
});

test("kind and action labels cover every request kind", () => {
  assert.equal(requestKindLabel("runtime"), "Runtime");
  assert.equal(
    requestActionLabel({ kind: "runtime" }),
    "Open runtime settings",
  );
  assert.deepEqual(requestHeading(runtimeItem()), {
    title: "Codex runtime unavailable",
    subtitle: null,
    reason: "Retries exhausted",
  });
  for (const [kind, label, action] of [
    ["question", "Question", "Answer question"],
    ["approval", "Approval", "Review material & decide"],
    ["result-review", "Result review", "Review result"],
    ["intervention", "Intervention", "Inspect execution"],
  ] as const) {
    assert.equal(requestKindLabel(kind), label);
    assert.equal(requestActionLabel({ kind, attentionCode: null }), action);
  }
  for (const [code, action] of [
    ["execution-uncertain", "Inspect execution"],
    ["stacked-blocker-failed", "Open item"],
    ["external-action-uncertain", "Refresh delivery or check the action"],
    ["unresolved-result", "Inspect execution"],
    ["completion-rejected", "Inspect execution"],
  ] as const)
    assert.equal(
      requestActionLabel({ kind: "intervention", attentionCode: code }),
      action,
    );
  // A recorded answer awaiting native delivery offers no answer action.
  assert.equal(
    requestActionLabel({
      kind: "question",
      attentionCode: "question-delivery",
    }),
    "View item",
  );
});

const item = (
  kind: TaskInboxItem["kind"],
  projectId: string,
): TaskInboxItem => ({
  id: randomUUID(),
  kind,
  urgency: 1,
  createdAt: null,
  taskId: randomUUID(),
  projectId,
  projectName: "P",
  taskTitle: "T",
  agent: null,
  message: null,
  priority: "normal",
  prioritySetBy: null,
  requestingAssignmentId: null,
  requesterName: "R",
  interactionId: null,
  revision: null,
  headline: null,
  reason: "r",
  destination: "/",
  attentionCode: null,
  evidence: "/",
  conversation: null,
});

test("a request leads with its question or exact action and keeps only the reasons the operator needs", () => {
  const base = {
    taskTitle: "Guide",
    projectId: randomUUID(),
    projectName: "Docs",
    reason: "Operator answer requested",
    attentionCode: null,
  } as const;
  assert.deepEqual(
    requestHeading({ ...base, kind: "question", headline: "Pick an audience" }),
    { title: "Pick an audience", subtitle: "Docs / Guide", reason: null },
  );
  assert.deepEqual(
    requestHeading({
      ...base,
      kind: "approval",
      reason: "Review exact approval material",
      headline: "Create a pull request.",
    }),
    { title: "Create a pull request.", subtitle: "Docs / Guide", reason: null },
  );
  // A recorded answer waiting on native delivery keeps its reason.
  assert.deepEqual(
    requestHeading({
      ...base,
      kind: "question",
      headline: "Pick an audience",
      reason: "Answer recorded; native delivery remains unresolved",
      attentionCode: "question-delivery",
    }),
    {
      title: "Pick an audience",
      subtitle: "Docs / Guide",
      reason: "Answer recorded; native delivery remains unresolved",
    },
  );
  assert.deepEqual(
    requestHeading({
      ...base,
      kind: "intervention",
      headline: null,
      reason: "Execution ownership is uncertain",
    }),
    {
      title: "Guide",
      subtitle: "Docs",
      reason: "Execution ownership is uncertain",
    },
  );
  // A withheld headline falls back to the task title, never an "Unavailable" title.
  assert.deepEqual(
    requestHeading({ ...base, kind: "question", headline: null }),
    { title: "Guide", subtitle: "Docs", reason: null },
  );
  // The built-in project reads as no project.
  const builtIn = {
    ...base,
    projectId: builtInProject.id,
    projectName: "Personal",
  };
  assert.deepEqual(
    requestHeading({
      ...builtIn,
      kind: "question",
      headline: "Pick an audience",
    }),
    { title: "Pick an audience", subtitle: "Guide", reason: null },
  );
  assert.deepEqual(
    requestHeading({ ...builtIn, kind: "question", headline: null }),
    { title: "Guide", subtitle: null, reason: null },
  );
});

test("a long or multi-line stored headline is one line with its full text kept", () => {
  const base = {
    taskTitle: "Guide",
    projectId: randomUUID(),
    projectName: "Docs",
    reason: "Operator answer requested",
    attentionCode: null,
    kind: "question",
  } as const;
  const long =
    "Please provide the provider validation detail for pr.create operation 3ac791e2-d016-41c1-a71a-1e9414bc0831 (confirmed-failure provider-http-422). The request included repositoryId R_kgDORzdwYA, baseRef main, expectedHeadSha 6d1dc6c2. ".repeat(
      3,
    );
  const title = requestHeading({ ...base, headline: long }).title;
  assert.equal(title, long.trim());
  assert.ok(long.length > 600);
  assert.equal(
    requestHeading({ ...base, headline: "Ship it?\n\n\tBackground  here\r\n" })
      .title,
    "Ship it? Background here",
  );
  assert.equal(
    requestHeading({ ...base, headline: "Release" }).title,
    "Release",
  );
});

test("a request with neither headline nor task title has no title, so the page words its own fallback", () => {
  assert.deepEqual(
    requestHeading({
      kind: "question",
      headline: null,
      taskTitle: null,
      projectId: randomUUID(),
      projectName: "Docs",
      reason: null,
      attentionCode: null,
    }),
    { title: null, subtitle: "Docs", reason: null },
  );
});

test("a runtime item counts toward the total and its kind but under no project", () => {
  const p = randomUUID(),
    counts = filterCounts([
      runtimeItem(),
      runtimeItem("claude"),
      item("question", p),
    ]);
  assert.equal(counts.total, 3);
  assert.deepEqual(counts.project, { [p]: 1 });
  assert.deepEqual(counts.kind, { runtime: 2, question: 1 });
});

const maintenanceItem = (): WorkspaceMaintenanceInboxItem => ({
  id: "workspace-maintenance",
  kind: "workspace-maintenance",
  urgency: 0,
  createdAt: 2_000,
  headline: "Workspace maintenance needs attention",
  reason: maintenanceInboxReason(
    { measuredBytes: 12_300_000_000, capBytes: 10_000_000_000 },
    [{ condition: "retention", reason: "unsettled" }],
    "task",
  ),
  usage: { measuredBytes: 12_300_000_000, capBytes: 10_000_000_000 },
  blockers: [],
  moreBlockers: 0,
  destination: "/inbox?request=workspace-maintenance",
  dismissible: false,
});

test("the maintenance item is named by its kind, says what is unresolved and belongs to no project", () => {
  const maintenance = maintenanceItem();
  assert.equal(requestKindLabel(maintenance.kind), "Workspace maintenance");
  assert.equal(requestActionLabel(maintenance), "Review blocking workspaces");
  assert.deepEqual(requestHeading(maintenance), {
    title: "Workspace maintenance needs attention",
    subtitle: null,
    // Rebuilt from the item's usage and listed blockers, with item wording, not the service's text.
    reason: "Item workspaces use 12.3 GB, over the 10.0 GB disk limit.",
  });
  assert.equal(
    maintenanceInboxReason(
      null,
      [{ condition: "retention", reason: "unsettled" }],
      "task",
    ),
    "A workspace past its retention was not removed.",
  );
  // A workspace of unknown retention time is never called past its retention.
  const unknown = { condition: "retention", reason: "clock-unknown" } as const;
  assert.equal(
    maintenanceInboxReason(null, [unknown], "item"),
    "A finished workspace's retention time predates cab's records, so retention never removes it; remove it by hand.",
  );
  assert.equal(
    maintenanceInboxReason(
      null,
      [{ condition: "retention", reason: "unsettled" }, unknown],
      "item",
    ),
    "A workspace past its retention was not removed; a finished workspace's retention time predates cab's records, so retention never removes it; remove it by hand.",
  );
  // An unknown size never reads as resolved, and an emptied list still reads truthfully.
  assert.equal(
    maintenanceInboxReason(
      null,
      [{ condition: "disk-cap", reason: "unmeasured" }],
      "task",
    ),
    "The disk usage of some workspaces could not be measured, so the disk limit is unconfirmed.",
  );
  assert.equal(
    maintenanceInboxReason(null, [], "task"),
    "No blocking workspace remains; the next pass resolves this item.",
  );
  // Blockers beyond the stored bound are counted, never silently cut.
  assert.equal(moreBlockersText(0), null);
  assert.equal(moreBlockersText(1), "And 1 more workspace not listed.");
  assert.equal(moreBlockersText(5), "And 5 more workspaces not listed.");
  const p = randomUUID(),
    counts = filterCounts([maintenance, item("question", p)]);
  assert.deepEqual(counts.project, { [p]: 1 });
  assert.deepEqual(counts.kind, { "workspace-maintenance": 1, question: 1 });
  // It leads the Intervention group with runtime problems.
  assert.deepEqual(
    queueGroups([item("question", p), maintenance]).map((g) =>
      g.items.map((i) => i.kind),
    ),
    [["workspace-maintenance"], ["question"]],
  );
});

test("filter counts add up per project and per kind", () => {
  const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()],
    counts = filterCounts([
      item("question", a),
      item("question", a),
      item("approval", b),
      item("intervention", c),
      item("question", c),
    ]);
  assert.equal(counts.total, 5);
  assert.deepEqual(counts.project, { [a]: 2, [b]: 1, [c]: 2 });
  assert.deepEqual(counts.kind, { question: 3, approval: 1, intervention: 1 });
});

const task = (
  reasons: TaskRead["data"]["admission"]["reasons"],
  extra: Partial<TaskRead["data"]> = {},
) =>
  ({
    admission: { eligible: reasons.length === 0, reasons },
    // As the task read derives them: the flow's order, Drafts and closed tasks excluded.
    waits: orderWaits(
      reasons
        .filter((r) => r !== "task-unready" && r !== "task-not-open")
        .map((code) => ({ code, fix: null, links: [] })),
    ),
    localDependencies: [],
    source: null,
    unresolvedResults: [],
    ...extra,
  }) as unknown as TaskRead["data"];

const attentionTask = (patch: Partial<TaskRead["data"]> = {}) =>
  ({
    ...task([]),
    task: { state: "open", ready: true },
    execution: {
      state: "idle",
      holds: {
        stop: false,
        writer: false,
        capacity: false,
        uncertainty: false,
        task: false,
      },
      reasonCodes: [],
    },
    attention: { codes: [], count: 0 },
    questions: [],
    approvals: [],
    completionRequests: [],
    taskHold: null,
    ...patch,
  }) as unknown as TaskRead["data"];

test("task attention projection filters normal running capacity and writer holds from every pinned surface", () => {
  const running = attentionTask({
    execution: {
      state: "running",
      holds: {
        stop: false,
        writer: true,
        capacity: true,
        uncertainty: false,
        task: false,
      },
      reasonCodes: [],
    } as never,
    waits: [{ code: "capacity", fix: null, links: [] } as never],
  });
  const ordinary = taskAttentionProjection(running, "answer", null);
  assert.equal(ordinary.pinned, false);
  assert.deepEqual(ordinary.waits, []);
  assert.deepEqual(ordinary.executionHolds, []);
  assert.deepEqual(ordinary.rows, []);

  // Submission reports a healthy turn start as starting, holding the same writer and capacity.
  const starting = taskAttentionProjection(
    {
      ...running,
      execution: { ...running.execution, state: "starting" },
    } as TaskRead["data"],
    "answer",
    null,
  );
  assert.equal(starting.pinned, false);
  assert.deepEqual(starting.executionHolds, []);
  assert.deepEqual(starting.rows, []);

  const withQuestion = taskAttentionProjection(
    {
      ...running,
      questions: [
        { interactionId: "question-1", kind: "question", status: "open" },
      ] as never,
    },
    "answer",
    null,
  );
  assert.equal(withQuestion.pinned, true);
  assert.deepEqual(withQuestion.waits, []);
  assert.deepEqual(withQuestion.executionHolds, []);
  assert.deepEqual(withQuestion.rows, [
    { id: "request:question-1", title: "Question pending", kind: "request" },
  ]);
});

test("task attention projection pins a wait the operator can act on, never an idle task with none", () => {
  assert.equal(
    taskAttentionProjection(attentionTask(), "answer", null).pinned,
    false,
  );
  const paused = taskAttentionProjection(
    attentionTask({
      waits: [
        {
          code: "project-paused",
          fix: { kind: "resume-project", projectId: randomUUID() },
          links: [],
        } as never,
      ],
    }),
    "answer",
    null,
  );
  assert.equal(paused.pinned, true);
  assert.deepEqual(
    paused.waits.map((wait) => wait.code),
    ["project-paused"],
  );
  assert.ok(paused.rows.length > 0, "the inspector counts what the card pins");

  // Queued capacity is normal waiting: no pin, whatever the execution state.
  const queued = taskAttentionProjection(
    attentionTask({
      waits: [{ code: "capacity", fix: null, links: [] } as never],
    }),
    "answer",
    null,
  );
  assert.equal(queued.pinned, false);
  assert.deepEqual(queued.rows, []);

  // Beside a wait the card shows the wait with its Fix and no notices; the inspector agrees.
  const unready = taskAttentionProjection(
    attentionTask({
      admission: { eligible: false, reasons: ["task-unready"] } as never,
      waits: [
        {
          code: "project-paused",
          fix: { kind: "resume-project", projectId: randomUUID() },
          links: [],
        } as never,
      ],
    }),
    "answer",
    null,
  );
  assert.deepEqual(unready.cardNotices, []);
  assert.deepEqual(
    unready.rows.map((row) => row.id),
    ["hold:paused"],
  );
});

test("task attention projection pins safety, source holds and operator recovery with readable rows", () => {
  const execution = (state: string) =>
    ({
      state,
      holds: {
        stop: false,
        writer: false,
        capacity: false,
        uncertainty: false,
        task: false,
      },
      reasonCodes: [],
    }) as never;
  const uncertain = taskAttentionProjection(
    attentionTask({ execution: execution("uncertain") }),
    "approve",
    null,
  );
  assert.equal(uncertain.pinned, true);
  assert.ok(
    uncertain.rows.some((row) => /ownership is uncertain/.test(row.title)),
  );

  const stopping = taskAttentionProjection(
    attentionTask({ execution: execution("stopping") }),
    "approve",
    null,
  );
  assert.ok(
    stopping.rows.some(
      (row) => row.title === "Stop requested; effects may continue",
    ),
  );

  const source = taskAttentionProjection(
    attentionTask({
      source: { hold: { active: true } } as never,
      waits: [{ code: "source-held", fix: null, links: [] } as never],
    }),
    "approve",
    null,
  );
  assert.equal(source.rows.length, 1);
  assert.match(source.rows[0]!.title, /held by the source/);

  const recovery = taskAttentionProjection(
    attentionTask({ attention: { codes: ["not-started"], count: 1 } as never }),
    "approve",
    null,
  );
  assert.equal(recovery.pinned, true);
  assert.ok(
    recovery.rows.some((row) => /Refused before it ran/.test(row.title)),
  );
});

test("task attention projection counts combined uncertainty state, hold and code once", () => {
  const result = taskAttentionProjection(
    attentionTask({
      execution: {
        state: "uncertain",
        holds: {
          stop: false,
          writer: false,
          capacity: false,
          uncertainty: true,
          task: false,
        },
        reasonCodes: [],
      } as never,
      attention: { codes: ["execution-uncertain"], count: 1 } as never,
    }),
    "approve",
    null,
  );
  assert.equal(result.pinned, true);
  assert.deepEqual(result.rows, [
    { id: "execution:uncertainty", title: "Uncertainty", kind: "execution" },
  ]);
});

test("uncertainty keeps an unready explanation and rejected completion action beside it", () => {
  const result = taskAttentionProjection(
    attentionTask({
      task: { state: "open", ready: false } as never,
      admission: { eligible: false, reasons: ["task-unready"] } as never,
      execution: {
        state: "uncertain",
        holds: {
          stop: false,
          writer: false,
          capacity: false,
          uncertainty: true,
          task: false,
        },
        reasonCodes: [],
      } as never,
      attention: {
        codes: ["execution-uncertain", "completion-rejected"],
        count: 2,
      } as never,
    }),
    "approve",
    null,
  );
  assert.equal(result.rows.length, 3);
  assert.deepEqual(
    result.rows.map((row) => row.id),
    ["hold:task-unready", "execution:uncertainty", "completion-rejected"],
  );
  assert.equal(result.cardNotices.length, 1);
});

test("task attention projection deduplicates stop state and flag and source notice while retaining intervention", () => {
  const stopped = taskAttentionProjection(
    attentionTask({
      execution: {
        state: "stopping",
        holds: {
          stop: true,
          writer: false,
          capacity: false,
          uncertainty: false,
          task: false,
        },
        reasonCodes: [],
      } as never,
    }),
    "approve",
    null,
  );
  assert.deepEqual(stopped.rows, [
    {
      id: "execution:stop",
      title: "Operator Stop",
      kind: "execution",
    },
  ]);

  const source = taskAttentionProjection(
    attentionTask({
      source: { hold: { active: true } } as never,
      waits: [{ code: "source-held", fix: null, links: [] } as never],
      attention: { codes: ["unresolved-result"], count: 1 } as never,
    }),
    "approve",
    null,
  );
  assert.equal(
    source.rows.filter((row) => row.id === "hold:source-held").length,
    1,
  );
  assert.ok(source.rows.some((row) => row.id === "unresolved-result"));
});

test("selected and unselected open approvals each produce one inspector request row", () => {
  const approval = {
    interactionId: "approval-1",
    kind: "approval",
    status: "open",
  } as never;
  const taskWithApproval = attentionTask({
    approvals: [approval],
    waits: [
      {
        code: "approval",
        fix: null,
        links: [{ kind: "request", id: "approval-1" }],
      } as never,
    ],
  });
  for (const deciding of [null, "approval-1"]) {
    const result = taskAttentionProjection(
      taskWithApproval,
      "approve",
      deciding,
    );
    assert.equal(result.pinned, true);
    assert.deepEqual(result.rows, [
      { id: "request:approval-1", title: "Approval pending", kind: "request" },
    ]);
  }
});

test("open approvals suppress their merged wait while project pause stays a single projected hold", () => {
  const ids = ["approval-1", "approval-2"],
    requests = ids.map(
      (interactionId) =>
        ({ interactionId, kind: "approval", status: "open" }) as never,
    ),
    result = taskAttentionProjection(
      attentionTask({
        approvals: requests,
        waits: [
          {
            code: "approval",
            fix: null,
            links: ids.map((id) => ({
              kind: "request",
              id,
            })),
          } as never,
          { code: "project-paused", fix: null, links: [] } as never,
        ],
      }),
      "approve",
      "approval-1",
    );
  assert.equal(result.rows.length, 3);
  assert.deepEqual(
    result.rows.map((row) => row.id),
    ["request:approval-1", "request:approval-2", "hold:paused"],
  );
  assert.equal(
    result.notices.filter((notice) => notice.id === "approval").length,
    0,
  );
  assert.equal(
    result.cardNotices.filter((notice) => notice.id === "paused").length,
    1,
  );
});

test("operator recovery hold pins the card even when the wait is its only signal", () => {
  const result = taskAttentionProjection(
    attentionTask({
      waits: [
        {
          code: "assignment-recovery-unresolved",
          fix: null,
          links: [],
        } as never,
      ],
    }),
    "approve",
    null,
  );
  assert.equal(result.pinned, true);
  assert.ok(
    result.rows.some((row) => row.id === "hold:assignment-recovery-unresolved"),
  );
});

test("hold notices name each independent hold and what approval does not clear", () => {
  assert.deepEqual(holdNotices(task([]), "approve", null), []);
  const source = {
    nativeBlockers: [
      {
        nodeId: "n1",
        repositoryId: "r1",
        repositoryName: "acme/design-system",
        number: 87,
        state: "open",
        label: "acme/design-system#87",
      },
      {
        nodeId: "n2",
        repositoryId: "r1",
        repositoryName: "acme/design-system",
        number: 12,
        state: "closed",
        label: "acme/design-system#12",
      },
    ],
  } as unknown as TaskRead["data"]["source"];
  const blocked = holdNotices(
    task(["imported-blockers-blocked"], { source }),
    "approve",
    null,
  );
  assert.deepEqual(blocked, [
    {
      id: "blocked",
      title: "Execution blocked by dependency",
      items: ["acme/design-system#87"],
      detail:
        "Source-owned hold. Approval does not clear it; execution still waits for the GitHub blocker.",
    },
  ]);
  // Unknown blockers never claim a GitHub blocker that was not found.
  const unknown = holdNotices(
    task(["imported-blockers-unknown"]),
    "approve",
    null,
  );
  assert.equal(unknown.length, 1);
  assert.equal(unknown[0]?.title, "Execution held: dependencies unconfirmed");
  assert.deepEqual(unknown[0]?.items, []);
  assert.ok(!unknown[0]?.detail.includes("waits for the GitHub blocker"));
  // A source review or hold is its own hold, not a dependency.
  const held = holdNotices(task(["source-held"]), "approve", null);
  assert.equal(held.length, 1);
  assert.equal(held[0]?.title, "Execution held by the source");
  assert.ok(!held[0]?.detail.includes("GitHub blocker"));
  const local = holdNotices(
    task(["local-dependency"], {
      localDependencies: [
        { id: randomUUID(), title: "Build the base", state: "open" },
        { id: randomUUID(), title: "Done already", state: "done" },
      ],
    }),
    "approve",
    null,
  );
  assert.deepEqual(local[0]?.items, ["Build the base"]);
  assert.equal(
    local[0]?.detail,
    "Dependency hold. Approval does not clear it.",
  );
  // Notices follow the waits' order, as task detail and the CLI do.
  assert.deepEqual(
    holdNotices(
      task(["source-held", "local-dependency", "project-paused"]),
      "approve",
      null,
    ).map((notice) => notice.id),
    ["paused", "dependency", "source-held"],
  );
  const paused = holdNotices(task(["project-paused"]), "approve", null);
  assert.equal(paused[0]?.title, "Project paused");
  assert.equal(paused[0]?.detail, "Approval does not resume work.");
});

test("every other admission reason still produces a hold notice", () => {
  for (const [reason, label] of [
    ["task-unready", "item not ready"],
    ["task-not-open", "item not open"],
    ["project-lead-unconfigured", "project lead not configured"],
    ["project-lead-revoked", "project lead revoked"],
    ["admission-blocked", "waiting to start"],
  ] as const) {
    const notices = holdNotices(task([reason]), "approve", null);
    assert.equal(notices.length, 1, reason);
    assert.equal(notices[0]?.title, `Execution held (${label})`);
    assert.equal(notices[0]?.detail, "Approving does not clear it.");
  }
  // Several reasons give several notices; an ineligible task with no known reason still says so.
  assert.equal(
    holdNotices(task(["task-unready", "project-paused"]), "approve", null)
      .length,
    2,
  );
  const unexplained = holdNotices(
    task([], { admission: { eligible: false, reasons: [] } }),
    "approve",
    null,
  );
  assert.equal(unexplained.length, 1);
  assert.equal(unexplained[0]?.title, "Execution held");
});

test("a hold notice keeps a proper noun's capitals when the wait label sits inside the title", () => {
  for (const [code, label] of [
    ["claude-token-unavailable", "Claude native login unavailable"],
    ["runtime-unavailable", "runtime unavailable"],
    ["capacity", "capacity full"],
  ] as const) {
    const notices = holdNotices(
      task([], { waits: [{ code, fix: null, links: [] }] }),
      "approve",
      null,
    );
    assert.equal(notices.length, 1, code);
    assert.equal(notices[0]?.title, `Execution held (${label})`);
  }
});

test("a power hold notice lists the supervisor's reason in the waits' order", () => {
  const reason = "Power-event history is incomplete or ambiguous";
  const withPower = (
    reasons: TaskRead["data"]["admission"]["reasons"],
    detail?: string,
  ) =>
    task(reasons, {
      waits: orderWaits([
        ...task(reasons).waits,
        { code: "power-held", fix: null, links: [], ...(detail && { detail }) },
      ]),
    });
  const notices = holdNotices(
    withPower(["local-dependency", "project-paused"], reason),
    "approve",
    null,
  );
  assert.deepEqual(
    notices.map((notice) => notice.id),
    ["paused", "power-held", "dependency"],
  );
  assert.deepEqual(notices[1], {
    id: "power-held",
    title: "Execution held by power supervision",
    items: [reason],
    detail: "Approving does not clear it.",
  });
  assert.deepEqual(holdNotices(withPower([]), "approve", null)[0]?.items, []);
  assert.equal(
    holdNotices(withPower([], reason), "answer", null)[0]?.detail,
    "Answering does not clear it.",
  );
});

test("assignment waits are hold notices in the waits' order, worded from their labels and naming the profile", () => {
  const waits = orderWaits([
    { code: "assignment-held", fix: null, links: [], detail: "Worker" },
    { code: "assignment-profile-revoked", fix: null, links: [] },
  ]);
  const notices = holdNotices(task([], { waits }), "approve", null);
  assert.deepEqual(
    notices.map(({ id, title, items }) => ({ id, title, items })),
    [
      {
        id: "assignment-profile-revoked",
        title: "Execution held (assignment agent revoked)",
        items: [],
      },
      {
        id: "assignment-held",
        title: "Execution held (assignment held)",
        items: ["Worker"],
      },
    ],
  );
  assert.ok(notices.every((n) => n.detail === "Approving does not clear it."));
  assert.ok(
    holdNotices(task([], { waits }), "answer", null).every(
      (n) => n.detail === "Answering does not clear it.",
    ),
  );
});

test("revoked repository access and unresolved recovery are hold notices in the waits' order", () => {
  const projectId = randomUUID(),
    assignmentId = randomUUID();
  const waits = orderWaits([
    {
      code: "assignment-recovery-unresolved",
      fix: null,
      links: [{ kind: "recovery", assignmentId, label: "Open recovery" }],
      detail: "Worker",
    },
    {
      code: "repository-access-revoked",
      fix: { kind: "open-repositories", projectId },
      links: [],
    },
  ]);
  assert.deepEqual(
    holdNotices(task([], { waits }), "approve", null).map(
      ({ id, title, items }) => ({
        id,
        title,
        items,
      }),
    ),
    [
      {
        id: "repository-access-revoked",
        title: "Execution held (repository access revoked)",
        items: [],
      },
      {
        id: "assignment-recovery-unresolved",
        title: "Execution held (assignment recovery unresolved)",
        items: ["Worker"],
      },
    ],
  );
});

const approvalWait = (
  extra: TaskRead["data"]["admission"]["reasons"],
  ...ids: string[]
) =>
  task(extra, {
    waits: orderWaits([
      ...task(extra).waits,
      {
        code: "approval",
        fix: null,
        links: ids.map((id) => ({
          kind: "request" as const,
          id,
          label: "Review material & decide",
        })),
      },
    ]),
  });
const held = ["Execution held (approval needs a decision)"];
const titles = (notices: ReturnType<typeof holdNotices>) =>
  notices.map((n) => n.title);

test("a pending approval is a hold unless it is the approval being decided", () => {
  // The selected approval alone is not a hold on itself.
  assert.deepEqual(holdNotices(approvalWait([], "a1"), "approve", "a1"), []);
  // Two open approvals, one in view: the other still holds.
  assert.deepEqual(
    titles(holdNotices(approvalWait([], "a1", "a2"), "approve", "a1")),
    held,
  );
  // With no approval in view, every pending approval holds execution.
  assert.deepEqual(
    titles(holdNotices(approvalWait([], "a1"), "approve", null)),
    held,
  );
  // Also when the wait names no request.
  assert.deepEqual(
    titles(holdNotices(approvalWait([]), "approve", null)),
    held,
  );
});

test("a question beside an open approval lists the approval as a hold in the answering wording", () => {
  const [notice, ...rest] = holdNotices(approvalWait([], "a1"), "answer", null);
  assert.equal(rest.length, 0);
  assert.equal(notice?.title, held[0]);
  assert.equal(notice?.detail, "Answering does not clear it.");
  assert.equal(
    holdNotices(approvalWait([], "a1"), "approve", null)[0]?.detail,
    "Approving does not clear it.",
  );
});

test("surfaces that list every open approval drop the merged approval hold unless one is in view", () => {
  // No approval in view: the approvals are rows already, so only the other holds remain.
  assert.deepEqual(
    holdNoticesBesideRequests(
      approvalWait(["task-unready"], "a1", "a2"),
      "approve",
      null,
    ).map((n) => n.id),
    ["task-unready"],
  );
  // One in view: the other approval is the hold.
  assert.deepEqual(
    titles(
      holdNoticesBesideRequests(approvalWait([], "a1", "a2"), "approve", "a1"),
    ),
    held,
  );
  assert.deepEqual(
    holdNoticesBesideRequests(approvalWait([], "a1"), "approve", "a1"),
    [],
  );
  // The remaining notices keep the action's wording.
  const wording = (action: "approve" | "answer") =>
    holdNoticesBesideRequests(
      approvalWait(["task-unready"], "a1"),
      action,
      null,
    ).map((n) => n.detail);
  assert.deepEqual(wording("approve"), ["Approving does not clear it."]);
  assert.deepEqual(wording("answer"), ["Answering does not clear it."]);
});

test("answering a question words each hold notice for answers, with the same titles and items", () => {
  const source = {
    nativeBlockers: [
      {
        nodeId: "n1",
        repositoryId: "r1",
        repositoryName: "acme/design-system",
        number: 87,
        state: "open",
        label: "acme/design-system#87",
      },
    ],
  } as unknown as TaskRead["data"]["source"];
  const answer = (...args: Parameters<typeof task>) =>
    holdNotices(task(...args), "answer", null);
  const shape = (notices: ReturnType<typeof holdNotices>) =>
    notices.map(({ id, title, items }) => ({ id, title, items }));
  const cases: [
    TaskRead["data"]["admission"]["reasons"],
    Partial<TaskRead["data"]>,
    string,
    string,
    string[],
    string,
  ][] = [
    [
      ["imported-blockers-blocked"],
      { source },
      "blocked",
      "Execution blocked by dependency",
      ["acme/design-system#87"],
      "Source-owned hold. Answering does not clear it; execution still waits for the GitHub blocker.",
    ],
    [
      ["imported-blockers-unknown"],
      {},
      "blockers-unknown",
      "Execution held: dependencies unconfirmed",
      [],
      "GitHub blockers could not be confirmed. Answering does not clear this hold.",
    ],
    [
      ["source-held"],
      {},
      "source-held",
      "Execution held by the source",
      [],
      "Source review or hold is unresolved. Answering does not clear it.",
    ],
    [
      ["local-dependency"],
      {
        localDependencies: [
          { id: randomUUID(), title: "Build the base", state: "open" },
        ],
      },
      "dependency",
      "Execution blocked by dependency",
      ["Build the base"],
      "Dependency hold. Answering does not clear it.",
    ],
    [
      ["project-paused"],
      {},
      "paused",
      "Project paused",
      [],
      "Answering does not resume work.",
    ],
  ];
  for (const [reason, label] of [
    ["task-unready", "item not ready"],
    ["task-not-open", "item not open"],
    ["project-lead-unconfigured", "project lead not configured"],
    ["project-lead-revoked", "project lead revoked"],
    ["admission-blocked", "waiting to start"],
  ] as const) {
    cases.push([
      [reason],
      {},
      reason,
      `Execution held (${label})`,
      [],
      "Answering does not clear it.",
    ]);
  }
  for (const [reasons, extra, id, title, items, detail] of cases) {
    const notices = answer(reasons, extra);
    // Wording is the only difference from the approval notices.
    assert.deepEqual(
      shape(notices),
      shape(holdNotices(task(reasons, extra), "approve", null)),
      id,
    );
    assert.deepEqual(shape(notices), [{ id, title, items }], id);
    assert.equal(notices[0]?.detail, detail, id);
    assert.ok(!notices[0]?.detail.includes("Approv"), id);
  }
  const unexplained = holdNotices(
    task([], { admission: { eligible: false, reasons: [] } }),
    "answer",
    null,
  );
  assert.equal(unexplained[0]?.id, "held");
  assert.equal(unexplained[0]?.detail, "Answering does not clear it.");
  assert.deepEqual(answer([]), []);
});

test("the queue groups interventions first, then questions and approvals, keeping server order", () => {
  const [i1, i2] = [item("intervention", "p"), item("intervention", "p")],
    [q1, a1, q2] = [
      item("question", "p"),
      item("approval", "p"),
      item("question", "p"),
    ],
    groups = queueGroups([i1, i2, q1, a1, q2]);
  assert.deepEqual(
    groups.map(({ id, heading }) => ({ id, heading })),
    [
      { id: "intervention", heading: "Intervention · 2" },
      { id: "requests", heading: "Questions & approvals · oldest first" },
    ],
  );
  assert.deepEqual(groups[0]?.items, [i1, i2]);
  assert.deepEqual(groups[1]?.items, [q1, a1, q2]);
  assert.deepEqual(
    queueGroups([q1]).map((g) => g.id),
    ["requests"],
  );
  assert.deepEqual(queueGroups([]), []);
});

test("a result review joins questions and approvals in server order", () => {
  const [i1, q1, r1, a1] = [
    item("intervention", "p"),
    item("question", "p"),
    item("result-review", "p"),
    item("approval", "p"),
  ];
  assert.deepEqual(
    queueGroups([i1, q1, r1, a1]).map((g) => g.items),
    [[i1], [q1, r1, a1]],
  );
});

test("task attention projection pins a pending review as one request row, not a generic action", () => {
  const review = (status: string, lifecycle = "actionable") =>
    ({
      reviewId: randomUUID(),
      status,
      lifecycle: { status: lifecycle },
    }) as never;
  const [pending, dismissed, answered] = [
    review("pending"),
    review("pending", "dismissed"),
    review("responded", "resolved"),
  ];
  const result = taskAttentionProjection(
    attentionTask({
      resultReviews: [pending, dismissed, answered],
      attention: { codes: ["result-review"], count: 1 } as never,
    }),
    "answer",
    null,
  );
  assert.equal(result.pinned, true);
  assert.deepEqual(result.reviews, [pending]);
  assert.deepEqual(result.rows, [
    {
      id: `request:${(pending as { reviewId: string }).reviewId}`,
      title: "Review requested",
      kind: "request",
    },
  ]);
  assert.deepEqual(result.actions, []);
  // A task read from an older service has no review list.
  assert.deepEqual(
    taskAttentionProjection(attentionTask(), "answer", null).reviews,
    [],
  );
});

test("a runtime item leads the Intervention group and counts in its heading", () => {
  const [r, i1, q1] = [
      runtimeItem(),
      item("intervention", "p"),
      item("question", "p"),
    ],
    groups = queueGroups([r, i1, q1]);
  assert.deepEqual(
    groups.map(({ id, heading }) => ({ id, heading })),
    [
      { id: "intervention", heading: "Intervention · 2" },
      { id: "requests", heading: "Questions & approvals · oldest first" },
    ],
  );
  assert.deepEqual(groups[0]?.items, [r, i1]);
  assert.deepEqual(
    queueGroups([r]).map((g) => g.id),
    ["intervention"],
  );
});

test("a request's identity line names the requester, version and time from the read model", () => {
  const at = new Date(2026, 9, 1, 10, 52).getTime();
  assert.equal(
    requestIdentity({ requesterName: "Mira", revision: 2, createdAt: at }),
    "Mira · version 2 · 10:52",
  );
  assert.equal(
    requestIdentity({ requesterName: "Mira", revision: null, createdAt: at }),
    "Mira · 10:52",
  );
  // A missing requester or time is omitted, never printed as a placeholder.
  assert.equal(
    requestIdentity({ requesterName: null, revision: 1, createdAt: null }),
    "version 1",
  );
  assert.equal(
    requestIdentity({ requesterName: null, revision: null, createdAt: null }),
    "",
  );
});

const assignment = (
  assignmentId: string,
  name: string,
  requesterAssignmentId?: string | null,
) =>
  ({
    assignmentId,
    name,
    ...(requesterAssignmentId === undefined ? {} : { requesterAssignmentId }),
  }) as TaskRead["data"]["assignments"][number];

test("the assignment chain runs from the operator to the requesting assignment", () => {
  const [mira, jonas] = [randomUUID(), randomUUID()],
    assignments = [
      assignment(mira, "Mira", null),
      assignment(jonas, "Jonas", mira),
    ];
  assert.deepEqual(assignmentChain({ assignments }, jonas), [
    "Operator",
    "Mira",
    "Jonas",
  ]);
  assert.deepEqual(assignmentChain({ assignments }, mira), [
    "Operator",
    "Mira",
  ]);
  assert.deepEqual(
    assignmentChain({ assignments: [assignment(jonas, "Jonas")] }, jonas),
    ["Requester unknown", "Jonas"],
  );
  assert.deepEqual(
    assignmentChain(
      {
        assignments: [
          assignment(mira, "Mira", jonas),
          assignment(jonas, "Jonas", mira),
        ],
      },
      jonas,
    ),
    ["Requester unknown", "Mira", "Jonas"],
  );
  assert.deepEqual(assignmentChain({ assignments }, null), []);
  assert.deepEqual(assignmentChain({ assignments }, randomUUID()), []);
});

test("task context reads the source, lead and the task's next actor", () => {
  const read = (
    patch: Record<string, unknown>,
    codes: string[] = [],
    execution = "idle",
  ) =>
    ({
      task: { state: "open", ready: true, version: 1 },
      execution: {
        state: execution,
        holds: {
          stop: false,
          writer: false,
          capacity: false,
          uncertainty: false,
          task: false,
        },
      },
      admission: { eligible: true, reasons: [] },
      attention: { codes, count: codes.length },
      ...patch,
    }) as unknown as TaskRead["data"];
  const local = read(
      { source: null, lead: { profileId: randomUUID(), name: "Mira" } },
      ["question"],
    ),
    imported = read(
      { source: { repositoryName: "acme/atlas", number: 142 }, lead: null },
      ["approval"],
    );
  assert.deepEqual(taskContext(local, item("question", "p"), true), {
    source: "Local item",
    lead: "Mira",
    next: "Next: you · answer question",
  });
  assert.deepEqual(taskContext(imported, item("approval", "p"), true), {
    source: "acme/atlas#142",
    // Lead accountability stays visible, in the task views' wording.
    lead: "No lead configured",
    next: "Next: you · review material & decide",
  });
  // An imported task with an unreadable identity is never called local.
  assert.equal(
    taskContext(
      read({ source: { repositoryName: null, number: null }, lead: null }),
      item("approval", "p"),
      true,
    ).source,
    "repository unavailable#?",
  );
  // Before the task read lands, the item's own action or attention code names the next actor.
  assert.deepEqual(taskContext(undefined, item("intervention", "p"), true), {
    source: null,
    lead: "Unavailable",
    next: "Next: you · inspect execution",
  });
  assert.equal(
    taskContext(
      undefined,
      { ...item("question", "p"), attentionCode: "question-delivery" },
      true,
    ).next,
    "Next: cab · delivering answer",
  );
  // Once it lands, the task's codes and column name it, as on the List and the task page.
  for (const [codes, execution, request, next] of [
    [
      ["question-delivery"],
      "idle",
      "question",
      "Next: cab · delivering answer",
    ],
    [
      ["question", "approval"],
      "idle",
      "question",
      "Next: you · review material & decide",
    ],
    [["question"], "uncertain", "question", "Next: you · inspect execution"],
    [
      ["unresolved-result", "approval"],
      "idle",
      "intervention",
      "Next: you · review material & decide",
    ],
  ] as const)
    assert.equal(
      taskContext(
        read({ source: null, lead: null }, [...codes], execution),
        item(request, "p"),
        true,
      ).next,
      next,
    );
  // A recorded or resolved request is no longer the operator's next action.
  assert.equal(taskContext(imported, item("question", "p"), false).next, null);
});

test("history actions name visibility rather than offering an obsolete response", () => {
  const lifecycle = {
    status: "resolved" as const,
    revision: 2,
    createdAt: 1,
    resolvedAt: 2,
    resolution: "Task is Done",
    dismissedAt: null,
    note: null,
  };
  assert.equal(
    requestActionLabel({ kind: "question", attentionCode: null, lifecycle }),
    "View resolved item",
  );
  assert.equal(
    requestActionLabel({
      kind: "runtime",
      lifecycle: { ...lifecycle, status: "dismissed" },
    }),
    "View dismissed item",
  );
});

test("Previous/Next continue from the selection's former place once it leaves the displayed queue", () => {
  const rows = (...ids: string[]) => ids.map((id) => ({ id })),
    anchor = (
      id: string,
      index: number,
      previousId?: string,
      nextId?: string,
    ) => ({ id, index, previousId, nextId }),
    ids = (steps: ReturnType<typeof queueSteps<{ id: string }>>) => [
      steps.previous?.id,
      steps.next?.id,
    ];
  // Displayed: its neighbours, whatever the anchor says.
  assert.deepEqual(ids(queueSteps(rows("a", "b", "c"), "b", null)), ["a", "c"]);
  // The middle row left: its former neighbours.
  const middle = anchor("b", 1, "a", "c");
  assert.deepEqual(ids(queueSteps(rows("a", "c"), "b", middle)), ["a", "c"]);
  // Its former Next left too: the row now at its place.
  assert.deepEqual(
    ids(queueSteps(rows("a", "d"), "b", anchor("b", 1, "a", "c"))),
    ["a", "d"],
  );
  // The last row left: no Next, and the new last row is Previous.
  assert.deepEqual(
    ids(queueSteps(rows("a", "b"), "c", anchor("c", 2, "b", undefined))),
    ["b", undefined],
  );
  // Every row above it left: the row that slid into its place is only Next.
  assert.deepEqual(ids(queueSteps(rows("c"), "b", middle)), [undefined, "c"]);
  // Nothing left, or no anchor for this selection: no targets.
  assert.deepEqual(ids(queueSteps([], "b", middle)), [undefined, undefined]);
  assert.deepEqual(ids(queueSteps(rows("a", "c"), "x", middle)), [
    undefined,
    undefined,
  ]);
  // Its former Next left and rows arrived above: Next follows its former Previous, not its index.
  assert.deepEqual(
    ids(queueSteps(rows("x", "y", "a", "c"), "s", anchor("s", 1, "a", "b"))),
    ["a", "c"],
  );
  // Its former Previous and the rows above left (say, filtered out): nothing is above its Next.
  assert.deepEqual(
    ids(queueSteps(rows("c", "d"), "s", anchor("s", 2, "a", "c"))),
    [undefined, "c"],
  );
  // A row inserted above keeps the neighbour-id targets.
  assert.deepEqual(ids(queueSteps(rows("new", "a", "c"), "b", middle)), [
    "a",
    "c",
  ]);
  // The selection itself is never a target, even when the queue repeats it at its old place.
  for (const queue of [rows("a", "c"), rows("c"), rows("a"), []])
    for (const step of Object.values(queueSteps(queue, "b", middle)))
      assert.notEqual(step?.id, "b");
});

test("Inbox tabs name items, open from their address and take the former home and task list addresses", () => {
  assert.deepEqual(Object.values(inboxTabLabels), [
    "Needs you",
    "In progress",
    "Closed",
    "Snoozed",
  ]);
  assert.equal(inboxTabOf("/inbox"), "needs-you");
  assert.equal(inboxTabOf("/inbox?tab=snoozed"), "snoozed");
  assert.equal(emptyTabText.snoozed, "No snoozed items.");
  assert.equal(inboxTabOf("/inbox?tab=closed"), "closed");
  assert.equal(inboxTabOf("/inbox?tab=unknown"), "needs-you");
  assert.equal(inboxTabHref("needs-you"), "/inbox");
  assert.equal(inboxTabHref("in-progress"), "/inbox?tab=in-progress");
  assert.equal(legacyHomeUrl("/", "?q=atlas"), "/inbox");
  assert.equal(legacyHomeUrl("/tasks", ""), "/inbox?tab=in-progress");
  assert.equal(legacyHomeUrl("/tasks", "?state=Done"), "/inbox?tab=closed");
  assert.equal(
    legacyHomeUrl("/tasks", "?state=Cancelled&ready=any"),
    "/inbox?tab=closed",
  );
  assert.equal(legacyHomeUrl("/tasks/new", ""), null);
  assert.equal(legacyHomeUrl("/inbox", "?request=x"), null);
  assert.equal(itemCount(1), "1 item");
  assert.equal(itemCount(0), "0 items");
  assert.equal(emptyTabText["in-progress"], "No items in progress.");
});

test("a snooze form offers 09:00 tomorrow and takes only a future local time; priorities have labels", () => {
  const now = new Date(2026, 11, 1, 15, 30).getTime();
  assert.equal(snoozeInputValue(defaultSnoozeUntil(now)), "2026-12-02T09:00");
  assert.equal(
    snoozeUntilOf("2026-12-02T09:00", now),
    new Date(2026, 11, 2, 9, 0).getTime(),
  );
  assert.equal(snoozeUntilOf("2026-12-01T15:30", now), null);
  assert.equal(snoozeUntilOf("", now), null);
  assert.match(snoozedUntilText(now), /^Snoozed until /);
  assert.equal(agentDecidesLabel("high", "agent"), "Agent decides (High)");
  assert.equal(agentDecidesLabel("normal", null), "Agent decides (Normal)");
  assert.equal(agentDecidesLabel("low", "operator"), "Let the agent decide");
  assert.deepEqual(Object.values(priorityLabels), [
    "Low",
    "Normal",
    "High",
    "Urgent",
  ]);
});

test("Needs you rows are one per item, led by its first request, with problems without an item on their own", () => {
  const request = (
    id: string,
    taskId: string,
    kind: "question" | "intervention" = "question",
  ) => ({ id, kind, taskId });
  const runtime = { id: "runtime:codex:1", kind: "runtime" } as const;
  const requests = [
    request("i1", "a", "intervention"),
    runtime,
    request("q1", "b"),
    request("q2", "a"),
  ];
  assert.deepEqual(
    itemRows(requests).map((r) => r.id),
    ["i1", "runtime:codex:1", "q1"],
  );
  assert.equal(itemTotal(requests), 3);
  assert.equal(rowFor(itemRows(requests), requests[3]!)?.id, "i1");
  assert.equal(rowFor(itemRows(requests), runtime)?.id, runtime.id);
  assert.equal(rowFor(itemRows(requests), null), undefined);
  // A row is its item's whichever request leads it; a problem without one keeps its id.
  assert.equal(rowKey(requests[0]!), "item:a");
  assert.equal(rowKey(requests[3]!), "item:a");
  assert.equal(rowKey(runtime), runtime.id);
});

test("a visibility change resends only the commands whose reply was lost", () => {
  assert.deepEqual(
    settleSends(
      ["a", "b", "c", "d"],
      ["recorded", "unknown", "conflict", "unknown"],
    ),
    { unconfirmed: ["b", "d"], refused: 1 },
  );
  assert.deepEqual(settleSends(["a"], ["recorded"]), {
    unconfirmed: [],
    refused: 0,
  });
});

test("a message item names its sender and source, and links only to an http(s) message", () => {
  assert.equal(
    messageSenderText({ sender: "Ann Lee", source: "Slack #team" }),
    "From Ann Lee · Slack #team",
  );
  assert.equal(
    messageSenderText({ sender: "Ann Lee", source: null }),
    "From Ann Lee",
  );
  assert.equal(
    messageSenderText({ sender: null, source: "Gmail" }),
    "From an unavailable sender · Gmail",
  );
  assert.deepEqual(messageLink("https://mail.example.com/m/1"), {
    href: "https://mail.example.com/m/1",
    host: "mail.example.com",
  });
  assert.equal(messageLink("javascript:alert(1)"), null);
  assert.equal(messageLink("not a url"), null);
  assert.equal(messageLink(null), null);
});

test("a cab-written intervention reason is rendered from its code with item wording; other reasons stay as written", () => {
  const item = (attentionCode: AttentionCode, reason: string) =>
    requestHeading({
      kind: "intervention",
      headline: null,
      taskTitle: "Fix login",
      projectId: "p",
      projectName: "Project",
      reason,
      attentionCode,
    });
  assert.equal(
    item(
      "creation-cap-reached",
      "Its agents created the most tasks allowed beneath it; cab refuses more",
    ).reason,
    "Its agents created the most items allowed beneath it; cab refuses more",
  );
  assert.equal(
    item("blocker-cancelled", "ignored").reason,
    "An item this item waits on was cancelled, so it would wait for ever",
  );
  assert.equal(
    item(
      "allowance-exhausted",
      attentionNext("task")["allowance-exhausted"].reason,
    ).reason,
    "The item's execution allowance holds a new turn; admitted work continues",
  );
  assert.equal(
    item(
      "external-action-uncertain",
      attentionNext("task")["external-action-uncertain"].reason,
    ).reason,
    "External action outcome is unknown",
  );
  // The web renders exactly the codes whose reason the API always writes from the table.
  for (const code of tableReasonCodes)
    assert.equal(
      item(code, attentionNext("task")[code].reason).reason,
      attentionNext("item")[code].reason,
    );
  // Execution-uncertain reasons can name agents and holds, so the service's text is kept.
  assert.equal(
    item("execution-uncertain", "task hold: the agent's task broke").reason,
    "task hold: the agent's task broke",
  );
});

test("a closed task's leftovers raise no Inbox holds; only live work raises execution-uncertain", () => {
  const none = {
    stop: false,
    writer: false,
    capacity: false,
    uncertainty: false,
    task: false,
  };
  for (const [state, executionState] of [
    ["done", "completed"],
    ["cancelled", "cancelled"],
  ] as const) {
    const closed = (holds: typeof none) =>
      attentionTask({
        task: { state, ready: false } as never,
        execution: {
          state: executionState,
          reasonCodes: ["execution-not-settled"],
          holds,
        } as never,
      });
    const leftovers = taskAttentionProjection(
      closed({
        ...none,
        writer: true,
        capacity: true,
        uncertainty: true,
        task: true,
      }),
      "answer",
      null,
    );
    assert.deepEqual(
      leftovers,
      taskAttentionProjection(closed(none), "answer", null),
    );
    assert.ok(
      !leftovers.actions.some((row) => row.id === "execution-uncertain"),
    );
  }
  const live = taskAttentionProjection(
    attentionTask({
      task: { state: "done", ready: false } as never,
      execution: {
        state: "uncertain",
        reasonCodes: ["recovery-held"],
        holds: none,
      } as never,
    }),
    "answer",
    null,
  );
  assert.ok(live.actions.some((row) => row.id === "execution-uncertain"));
});
