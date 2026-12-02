import {
  deliveryActionLabel,
  mergeBlockerSentence,
} from "../operator/delivery-action-copy.js";
import {
  statusMappingActionLabel,
  statusMappingAuthorityText,
} from "../operator/status-mapping-copy.js";
import { taskSchema } from "../operator/contracts.js";
import {
  type BrowseCommand,
  browseOutput,
  type CoverageGap,
  uuidArg,
} from "./browse.js";
import { positiveIntFlag } from "./configure.js";
import { CliError } from "./connections.js";
import { keyValues, table, unavailable } from "./render.js";
import type { ServiceClient } from "./transport.js";
import {
  requestKey,
  type Session,
  sendCommand,
  type WriteCommand,
  type WriteContext,
} from "./write.js";

type TaskRead = Awaited<ReturnType<typeof readTask>>;
type Delivery = NonNullable<TaskRead["data"]["delivery"]>;
type Action = Delivery["actions"][number];

const readTask = (client: ServiceClient, taskId: string) =>
  client.get(`/api/operator/tasks/${encodeURIComponent(taskId)}`, taskSchema);

/** Actions whose provider outcome is not settled yet. */
const UNSETTLED = ["prepared", "attempting", "uncertain"];

function deliveryView(read: TaskRead) {
  const { task, delivery, source } = read.data;
  return {
    taskId: task.id,
    projectId: task.projectId,
    taskVersion: task.version,
    delivery: delivery ?? null,
    issue: source
      ? {
          repositoryName: source.repositoryName,
          number: source.number,
          url: source.url,
          state: source.state,
        }
      : null,
  };
}

function deliveryGaps(read: TaskRead): CoverageGap[] {
  const d = read.data.delivery;
  return [
    ...(read.data.contentUnavailable ? (["content-unavailable"] as const) : []),
    ...(d &&
    (d.omittedBlockerCount ||
      d.omittedActionCount ||
      d.binding?.omittedCheckCount ||
      d.binding?.omittedFeedbackCount)
      ? (["item-omitted"] as const)
      : []),
    ...(d?.binding?.readError ? (["evidence-gap"] as const) : []),
  ];
}

const actionRows = (actions: Action[]) =>
  table(
    ["Operation", "Kind", "State", "Reason"],
    actions.map((a) => [
      a.operationId,
      a.caller === "service" && a.event
        ? `${deliveryActionLabel(a.kind)} (${statusMappingActionLabel}: ${a.event})`
        : deliveryActionLabel(a.kind),
      a.state,
      a.refusalReasons
        ? `${a.reason ?? "-"} (${a.refusalReasons.join(", ")})`
        : (a.reason ?? "-"),
    ]),
  );

function deliveryLines(view: ReturnType<typeof deliveryView>): string[] {
  const d = view.delivery,
    b = d?.binding;
  return [
    keyValues([
      ["Task", `${view.taskId} (version ${view.taskVersion})`],
      [
        "Issue",
        view.issue
          ? `${unavailable(view.issue.repositoryName)}#${view.issue.number ?? "?"} (${view.issue.state ?? "unknown"})`
          : "none (local task)",
      ],
      ["Delivery", d ? `policy version ${d.policyVersion}` : "not reported"],
      [
        "Status mapping",
        d?.statusMappingAuthority === undefined
          ? "not reported"
          : // The CLI reads no Project title, so the text names the Project by node ID.
            statusMappingAuthorityText(d.statusMappingAuthority),
      ],
      [
        // A converted binding is the record from before the upgrade; its request is listed live below.
        b?.converted ? "Pull request (converted)" : "Pull request",
        b
          ? `${b.repositoryName}#${b.number} ${b.state} head ${b.headSha.slice(0, 12)}, observed ${b.observedAt}${b.readError ? `, last read failed: ${b.readError}` : ""}`
          : (d?.unregisteredPr ?? "none registered"),
      ],
      ...(b && d?.unregisteredPr
        ? [["Unregistered pull request", d.unregisteredPr] as [string, string]]
        : []),
      ...(d?.changeRequests ?? []).map((r): [string, string] => [
        "Registered change request",
        `${r.repositoryName}${r.codeHost === "gitlab" ? "!" : "#"}${r.number} ${r.withdrawn && r.state !== "MERGED" ? "WITHDRAWN" : r.state} head ${r.headSha.slice(0, 12)}, observed ${r.observedAt}${r.readError ? `, last read failed: ${r.readError}` : ""}`,
      ]),
    ]),
    ...(b?.checks.length
      ? [
          "",
          table(
            ["Check", "Status"],
            b.checks.map((c) => [unavailable(c.name), c.status]),
          ),
        ]
      : []),
    ...(b ? [`Feedback items: ${b.feedback.length}`] : []),
    ...(b?.mergeBlockers?.length
      ? [
          "",
          "Merge blockers:",
          ...b.mergeBlockers.map((code) => {
            const sentence =
              code &&
              mergeBlockerSentence(code, {
                codeHost: b.codeHost,
                baseRef: b.baseRef,
              });
            return `  ${sentence ? `${sentence} (${code})` : unavailable(code)}`;
          }),
        ]
      : []),
    ...(d?.blockers.length
      ? ["", "Blockers:", ...d.blockers.map((x) => `  ${x}`)]
      : []),
    ...(d?.actions.length ? ["", actionRows(d.actions)] : []),
  ];
}

const getCommand: BrowseCommand = {
  usage: "delivery get TASK_ID",
  positionals: 1,
  capabilities: ["cli.identity", "task.read"],
  async run(ctx) {
    const id = uuidArg(ctx.positionals[2] ?? "", "TASK_ID");
    const read = await readTask(await ctx.connect(), id);
    const view = deliveryView(read);
    return browseOutput(ctx, {
      data: view,
      observedAt: read.observedAt,
      gaps: deliveryGaps(read),
      human: deliveryLines(view).join("\n"),
    });
  },
};

const scope = (taskId: string) => `task:${taskId}`;

const keyFor = (
  ctx: WriteContext,
  session: Session,
  type: string,
  taskId: string,
  material: unknown[],
  options: Parameters<typeof requestKey>[4] = {},
) =>
  requestKey(ctx, session, { scope: scope(taskId), type }, material, options);

/** Parses and validates the flags shared by the review-confirm commands. */
export function reviewDecisionArgs(ctx: WriteContext) {
  const taskId = uuidArg(ctx.positionals[2] ?? "", "TASK_ID");
  const reviewId = uuidArg(ctx.values["review-id"] ?? "", "--review-id");
  const revision = positiveIntFlag(
    ctx.values["expected-revision"],
    "expected-revision",
  );
  const materialHash = ctx.values["material-hash"] ?? "";
  const decision = ctx.values.decision;
  if (revision === undefined)
    throw new CliError("usage", "--expected-revision N is required.");
  if (!/^[a-f0-9]{64}$/.test(materialHash))
    throw new CliError(
      "invalid-input",
      "--material-hash must be the 64-character hash the review printed.",
    );
  if (decision !== "approved" && decision !== "denied")
    throw new CliError(
      "invalid-input",
      "--decision must be approved or denied.",
    );
  return { taskId, reviewId, revision, materialHash, decision };
}

export const deliveryBrowseCommands: [string, BrowseCommand][] = [
  ["delivery get", getCommand],
];

export const deliveryWriteCommands = new Map<string, WriteCommand>([
  [
    "delivery refresh",
    {
      usage: "delivery refresh TASK_ID [--request-id UUID]",
      positionals: 1,
      flags: ["request-id"],
      async run(ctx) {
        const taskId = uuidArg(ctx.positionals[2] ?? "", "TASK_ID");
        const session = await ctx.connect([
          "cli.identity",
          "task.read",
          "delivery.write",
        ]);
        const before = await readTask(session.client, taskId).catch(
          () => undefined,
        );
        // Refresh is repeatable: reuse only a key whose outcome is still unknown.
        const { key, digest } = await keyFor(
          ctx,
          session,
          "delivery.refresh",
          taskId,
          [taskId],
          { repeatable: true },
        );
        const { receipt, request } = await sendCommand(ctx, session, {
          scope: scope(taskId),
          type: "delivery.refresh",
          key,
          digest,
          resource: taskId,
          command: { type: "delivery.refresh", key, taskId },
          match: (r) =>
            r.kind === "review" &&
            r.operation === "delivery.refresh" &&
            r.taskId === taskId,
        });
        const after = await readTask(session.client, taskId);
        const prior = new Map(
          before?.data.delivery?.actions.map((a) => [a.operationId, a.state]),
        );
        const actions = after.data.delivery?.actions ?? [];
        const changed = actions.filter(
          (a) => prior.get(a.operationId) !== a.state,
        );
        const unsettled = actions.filter((a) => UNSETTLED.includes(a.state));
        const binding = after.data.delivery?.binding ?? null;
        const partial = Boolean(binding?.readError) || unsettled.length > 0;
        const view = deliveryView(after);
        return {
          request,
          data: {
            receipt,
            outcome: partial ? "partial" : "complete",
            observedAt: {
              before: before?.data.delivery?.binding?.observedAt ?? null,
              after: binding?.observedAt ?? null,
            },
            readError: binding?.readError ?? null,
            changed,
            unsettled,
            ...view,
          },
          coverage: {
            observedAt: after.observedAt,
            complete: !partial && deliveryGaps(after).length === 0,
            gaps: [
              ...new Set([
                ...deliveryGaps(after),
                ...(partial ? (["evidence-gap"] as const) : []),
              ]),
            ],
            notes: [],
          },
          human: [
            partial
              ? `Refresh recorded (request ${key}) but its outcome is PARTIAL: ${binding?.readError ? `the provider read failed (${binding.readError}); the previous observation is kept` : ""}${binding?.readError && unsettled.length ? "; " : ""}${unsettled.length ? `${unsettled.length} action(s) are still unsettled` : ""}.`
              : `Refreshed delivery (request ${key}).`,
            "Delivery refresh is installation-wide: it reconciles unfinished delivery actions (it may re-attempt prepared or retryable ones and reads back uncertain ones) and re-reads every registered pull request. TASK_ID selects the task reported here.",
            ...(changed.length
              ? ["", "Changed actions:", actionRows(changed)]
              : []),
            "",
            ...deliveryLines(view),
          ].join("\n"),
        };
      },
    },
  ],
]);
