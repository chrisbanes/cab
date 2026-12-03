import { connectorGrants } from "../core/connector-tools.js";
import { executionHarnessLabels } from "../core/execution-runtime.js";
import {
  projectExternalRetention,
  retainedProjectLine,
} from "../operator/project-lifecycle-copy.js";
import {
  profileConfigurationSchema,
  projectConfigurationSchema,
  projectSchema,
  runtimeSettingsSchema,
  searchReadSchema,
  taskListPageSchema,
  taskMessagePageSchema,
  workspaceSchema,
} from "../operator/contracts.js";
import { commandNetworkDisclosure } from "../operator/command-network-copy.js";
import {
  connectorReviewLevelLine,
  connectorSteeringLimit,
} from "../operator/policy-disclosure.js";
import {
  escalateApprovalLines,
  escalateAutoReviewLines,
  sandboxLevelLabels,
  unsandboxedGrantLines,
  unsandboxedRisk,
  unsandboxedSupersededLine,
} from "../operator/sandbox-level-copy.js";
import { taskColumn } from "../operator/task-presentation.js";
import {
  anyNull,
  type BrowseCommand,
  browseOutput,
  cursorQuery,
  decodeCursor,
  enumArg,
  optionalUuid,
  pageLimit,
  readWithCursor,
  timeArg,
  uuidArg,
} from "./browse.js";
import { CliError } from "./connections.js";
import {
  avatarText,
  connectorToolsText,
  describeSkills,
} from "./configure-profile.js";
import { nextLine, nextText } from "./remedy.js";
import { closureSuffix } from "./task-write.js";
import { isoTime, keyValues, oneLine, table, unavailable } from "./render.js";

const API = "/api/operator";
const superseded = " (superseded by the unsandboxed level)";
const query = (params: Record<string, string | number | undefined>) =>
  new URLSearchParams(
    Object.entries(params).flatMap(([k, v]) =>
      v === undefined ? [] : [[k, String(v)]],
    ),
  ).toString();

/** The footer that says the runtime is down; an available runtime needs no line. */
const runtimeNote = (r: { state: string; since?: number }) =>
  r.state === "available"
    ? []
    : [`Runtime: unavailable since ${isoTime(r.since ?? 0)}`];
/** The default agent's name from the same read, `none` without one. */
const leadName = (
  profileId: string | null,
  profiles: readonly { id: string; name: string | null }[],
) =>
  profileId === null
    ? "none"
    : oneLine(unavailable(profiles.find((p) => p.id === profileId)?.name), 30);
const harnessLine = (r: {
  harness: string;
  model?: string | null | undefined;
  reasoningEffort?: string | null | undefined;
}) =>
  r.harness === "claude" || r.model != null || r.reasoningEffort != null
    ? `${r.harness} (model ${r.model ?? "default"}, effort ${r.reasoningEffort ?? "default"})`
    : r.harness;

const projectList: BrowseCommand = {
  usage: "project list [--archived]",
  positionals: 0,
  capabilities: ["cli.identity", "workspace.read"],
  async run(ctx) {
    const client = await ctx.connect();
    const read = await client.get(
      `${API}/workspace${ctx.values.archived ? "?includeArchived=true" : ""}`,
      workspaceSchema,
    );
    const { projects, profiles, runtime } = read.data;
    return browseOutput(ctx, {
      data: { projects, runtime },
      observedAt: read.observedAt,
      gaps: anyNull(...projects.map((p) => p.name))
        ? ["content-unavailable"]
        : [],
      human: [
        projects.length
          ? table(
              [
                "Name",
                "Default agent",
                "Paused",
                ...(ctx.values.archived ? ["Archived"] : []),
                "Version",
                "Project id",
              ],
              projects.map((p) => [
                unavailable(p.name),
                leadName(p.leadProfileId, profiles),
                p.paused ? "yes" : "no",
                ...(ctx.values.archived ? [p.archived ? "yes" : "no"] : []),
                String(p.version),
                p.id,
              ]),
            )
          : "No projects.",
        ...runtimeNote(runtime),
      ].join("\n"),
    });
  },
};

const profileList: BrowseCommand = {
  usage: "profile list",
  positionals: 0,
  capabilities: ["cli.identity", "workspace.read"],
  async run(ctx) {
    const client = await ctx.connect();
    const read = await client.get(`${API}/workspace`, workspaceSchema);
    const { profiles, runtime } = read.data;
    return browseOutput(ctx, {
      data: { profiles, runtime },
      observedAt: read.observedAt,
      gaps: anyNull(...profiles.flatMap((p) => [p.name, p.summary]))
        ? ["content-unavailable"]
        : [],
      human: [
        profiles.length
          ? table(
              ["Name", "Revoked", "Version", "Summary", "Profile id"],
              profiles.map((p) => [
                unavailable(p.name),
                p.revoked ? "yes" : "no",
                String(p.version),
                oneLine(p.summary),
                p.id,
              ]),
            )
          : [
              "No profiles.",
              nextLine(
                "cab profile prepare-create --out profile.json --name NAME --instructions TEXT",
              ),
            ].join("\n"),
        ...runtimeNote(runtime),
      ].join("\n"),
    });
  },
};

const projectGet: BrowseCommand = {
  usage: "project get PROJECT_ID",
  positionals: 1,
  capabilities: ["cli.identity", "workspace.read"],
  async run(ctx) {
    const id = uuidArg(ctx.positionals[2] ?? "", "PROJECT_ID");
    const client = await ctx.connect();
    const lifecycle = await client.get(`${API}/projects/${id}`, projectSchema);
    if (lifecycle.data.state === "deleted") {
      const tombstone = lifecycle.data.tombstone;
      return browseOutput(ctx, {
        data: lifecycle.data,
        observedAt: lifecycle.observedAt,
        gaps: [],
        human:
          keyValues([
            ["Project", id],
            ["State", "Deleted"],
            ["Name", unavailable(tombstone.name)],
            ["Deleted at", tombstone.deletedAt],
            ["Tasks", String(tombstone.counts.tasks)],
            ["Assignments", String(tombstone.counts.assignments)],
            ["Worktrees", String(tombstone.counts.worktrees)],
            [
              "Cleanup",
              `${tombstone.cleanup.state}; ${tombstone.cleanup.pending} pending`,
            ],
          ]) +
          "\n" +
          [
            projectExternalRetention,
            ...tombstone.externalRemnants.map(retainedProjectLine),
          ].join("\n"),
      });
    }
    const read = await client.get(
      `${API}/projects/${encodeURIComponent(id)}/configuration`,
      projectConfigurationSchema,
    );
    const d = read.data;
    return browseOutput(ctx, {
      data: d,
      observedAt: read.observedAt,
      gaps: anyNull(
        d.project.name,
        ...d.profiles.flatMap((p) => [p.name, p.summary]),
        ...d.source.selections.flatMap((s) => [s.id, s.descriptor]),
        ...d.repositories.links.flatMap((r) => [r.repositoryId, r.host, r.ref]),
      )
        ? ["content-unavailable"]
        : [],
      human: [
        keyValues([
          ["Project", d.project.id],
          ["Name", unavailable(d.project.name)],
          ["Version", String(d.project.version)],
          ["Paused", d.project.paused ? "yes" : "no"],
          ["Archived", d.project.archived ? "yes" : "no"],
          ["Default agent", leadName(d.project.leadProfileId, d.profiles)],
          [
            "Instructions",
            `revision ${d.instructionsRevision}, ${d.instructionPresent ? "present" : "empty"}`,
          ],
          ["Diagnostic capture", d.diagnosticCapture ?? "not reported"],
          [
            "Reasoning summaries",
            d.reasoningSummaries === undefined
              ? "not reported"
              : d.reasoningSummaries
                ? "enabled"
                : "disabled",
          ],
          [
            "Command network access",
            (d.commandNetworkAccess === undefined
              ? "not reported"
              : d.commandNetworkAccess
                ? "enabled"
                : "disabled") + (d.sandbox === "unsandboxed" ? superseded : ""),
          ],
          [
            "Local listening",
            (d.localListening === undefined
              ? "not reported"
              : d.localListening
                ? "enabled"
                : "disabled") + (d.sandbox === "unsandboxed" ? superseded : ""),
          ],
          [
            "Sandbox level",
            d.sandbox === undefined
              ? "not reported"
              : sandboxLevelLabels[d.sandbox],
          ],
          [
            "Permitted agents",
            `${d.permittedAgents.candidateProfileIds.length} (version ${d.permittedAgents.version})`,
          ],
          ["Sources", `${d.source.selections.length} selections`],
          [
            "Repositories",
            `${d.repositories.links.length} linked (version ${d.repositories.version})`,
          ],
        ]),
        ...(d.repositories.links.length
          ? [
              "",
              table(
                [
                  "Repository",
                  "Name",
                  "Code host",
                  "Host",
                  "Ref",
                  "Base",
                  "Fetch",
                ],
                d.repositories.links.map((r) => [
                  unavailable(r.repositoryId),
                  ("name" in r && r.name) || "none",
                  r.codeHost,
                  unavailable(r.host),
                  unavailable(r.ref),
                  r.baseMode ?? "ref",
                  r.fetchBeforeProvisioning ? "before workspace" : "off",
                ]),
              ),
            ]
          : []),
        commandNetworkDisclosure,
        ...(d.sandbox === "unsandboxed"
          ? [
              ...unsandboxedGrantLines("task"),
              unsandboxedSupersededLine,
              unsandboxedRisk("task"),
            ]
          : d.sandbox === "escalate-approval"
            ? escalateApprovalLines("task")
            : d.sandbox === "escalate-auto-review"
              ? escalateAutoReviewLines("task")
              : []),
        "",
        d.profiles.length
          ? table(
              ["Name", "Profile id"],
              d.profiles.map((p) => [unavailable(p.name), p.id]),
            )
          : "No profiles.",
      ].join("\n"),
    });
  },
};

const profileGet: BrowseCommand = {
  usage: "profile get PROFILE_ID",
  positionals: 1,
  capabilities: ["cli.identity", "workspace.read"],
  async run(ctx) {
    const id = uuidArg(ctx.positionals[2] ?? "", "PROFILE_ID");
    const client = await ctx.connect();
    const read = await client.get(
      `${API}/profiles/${encodeURIComponent(id)}/configuration`,
      profileConfigurationSchema,
    );
    const d = read.data;
    return browseOutput(ctx, {
      data: d,
      observedAt: read.observedAt,
      gaps: anyNull(d.profile.name, d.profile.summary, d.capabilities)
        ? ["content-unavailable"]
        : [],
      human: keyValues([
        ["Profile", d.profile.id],
        ["Name", unavailable(d.profile.name)],
        ["Summary", unavailable(d.profile.summary)],
        ["Avatar", avatarText(d.profile.avatar)],
        [
          `Connector tools (${executionHarnessLabels.claude})`,
          d.invalidConnectorTools.length > 0
            ? `invalid, grants nothing (refused: ${d.invalidConnectorTools.join(", ")}); stored: ${connectorToolsText(d.connectorTools)}`
            : connectorToolsText(connectorGrants(d.connectorTools).claude),
        ],
        [
          `Servers (${executionHarnessLabels.codex})`,
          d.invalidConnectorTools.length > 0
            ? "invalid, grants nothing"
            : connectorToolsText(connectorGrants(d.connectorTools).codex),
        ],
        ["Connector review", connectorReviewLevelLine],
        ["Connector steering", connectorSteeringLimit],
        ["Version", String(d.profile.version)],
        ["Revoked", d.profile.revoked ? "yes" : "no"],
        ["Runtime", harnessLine(d.runtime)],
        ["Legacy skills (inactive)", describeSkills(d.skills)],
        ["Capabilities", unavailable(d.capabilities)],
        [
          "Instructions",
          `revision ${d.instructionRevision}, ${d.instructionPresent ? "present" : "empty"}`,
        ],
      ]),
    });
  },
};

const taskListCommand: BrowseCommand = {
  usage:
    "task list [--project ID] [--state open|done|cancelled] [--snoozed] [--limit N] [--cursor TOKEN]",
  positionals: 0,
  capabilities: ["cli.identity", "task.list"],
  async run(ctx) {
    const { values } = ctx;
    const project = optionalUuid(values.project, "--project");
    const state = enumArg(
      values.state,
      ["open", "done", "cancelled"],
      "--state",
    );
    const limit = pageLimit(values, { serverMax: 100 });
    const snoozed = values.snoozed ? "true" : undefined;
    const q = cursorQuery({ project, state, snoozed });
    const cursor = decodeCursor(values.cursor, "task list", q);
    const client = await ctx.connect();
    const read = await readWithCursor(!!cursor, () =>
      client.get(
        `${API}/task-list?${query({ limit: limit.limit, cursor: cursor?.c, projectId: project, state, snoozed })}`,
        taskListPageSchema,
      ),
    );
    const { nextCursor, catalogFingerprint, ...page } = read.data;
    const changed = cursor?.f !== undefined && cursor.f !== catalogFingerprint;
    return browseOutput(ctx, {
      data: page,
      observedAt: read.observedAt,
      gaps: [
        ...(changed ? (["catalog-changed"] as const) : []),
        ...(anyNull(...page.tasks.map((t) => t.title))
          ? (["content-unavailable"] as const)
          : []),
      ],
      ...(changed ? { continuity: "changed" as const } : {}),
      page: {
        kind: "task list",
        query: q,
        limit,
        returned: page.tasks.length,
        next: nextCursor,
        fingerprint: cursor?.f ?? catalogFingerprint,
      },
      human: page.tasks.length
        ? table(
            [
              "Title",
              ...(project ? [] : ["Project"]),
              "State",
              "Next",
              "Agent",
              "Priority",
              ...(snoozed ? ["Snoozed until"] : []),
              "Task id",
            ],
            page.tasks.map((t) => {
              const column = taskColumn(t);
              return [
                oneLine(t.title),
                ...(project ? [] : [oneLine(t.project.name, 30)]),
                `${column}${closureSuffix(t.source?.closure, t.source?.closureWait)}`,
                nextText(t.attention.codes, column).text,
                t.lead ? oneLine(t.lead.name, 30) : "none",
                t.priority,
                ...(snoozed && t.snoozedUntil !== null
                  ? [new Date(t.snoozedUntil).toISOString()]
                  : []),
                t.id,
              ];
            }),
          )
        : "No tasks.",
    });
  },
};

const taskSearch: BrowseCommand = {
  usage:
    "task search QUERY [--project ID] [--type task|decision|result] [--after TIME] [--before TIME] [--historical] [--limit N] [--cursor TOKEN]",
  positionals: 1,
  capabilities: ["cli.identity", "task.search"],
  async run(ctx) {
    const { values } = ctx;
    const text = (ctx.positionals[2] ?? "").trim();
    if (!text || text.length > 256)
      throw new CliError("invalid-input", "QUERY must be 1 to 256 characters.");
    const project = optionalUuid(values.project, "--project");
    const type = enumArg(values.type, ["task", "decision", "result"], "--type");
    const after = timeArg(values.after, "--after");
    const before = timeArg(values.before, "--before");
    const limit = pageLimit(values, { serverMax: 50 });
    const q = cursorQuery({
      query: text,
      project,
      type,
      after,
      before,
      historical: values.historical,
    });
    const cursor = decodeCursor(values.cursor, "task search", q);
    const client = await ctx.connect();
    const read = await readWithCursor(!!cursor, () =>
      client.get(
        `${API}/search?${query({
          query: text,
          projectId: project,
          type,
          after,
          before,
          historical: values.historical ? "true" : undefined,
          cursor: cursor?.c,
          limit: limit.limit,
        })}`,
        searchReadSchema,
      ),
    );
    const { nextCursor, ...page } = read.data;
    return browseOutput(ctx, {
      data: page,
      observedAt: read.observedAt,
      notes: ["retained records only"],
      gaps: [
        ...(page.omittedCount > 0 ? (["item-omitted"] as const) : []),
        ...(anyNull(
          ...page.matches.flatMap((m) => [
            m.taskTitle,
            m.excerpt,
            m.projectName,
          ]),
        )
          ? (["content-unavailable"] as const)
          : []),
      ],
      page: {
        kind: "task search",
        query: q,
        limit,
        returned: page.matches.length,
        next: nextCursor,
      },
      human: page.matches.length
        ? table(
            [
              "Title",
              ...(project ? [] : ["Project"]),
              "Type",
              "Created",
              "Excerpt",
              "Task id",
            ],
            page.matches.map((m) => [
              oneLine(m.taskTitle, 40),
              ...(project ? [] : [oneLine(m.projectName, 30)]),
              m.type,
              isoTime(m.createdAt),
              oneLine(m.excerpt),
              m.taskId,
            ]),
          )
        : "No matches.",
    });
  },
};

const taskMessages: BrowseCommand = {
  usage: "task messages TASK_ID [--limit N] [--cursor TOKEN]",
  positionals: 1,
  capabilities: ["cli.identity", "task.records"],
  async run(ctx) {
    const id = uuidArg(ctx.positionals[2] ?? "", "TASK_ID");
    const limit = pageLimit(ctx.values, { serverMax: 200 });
    const q = cursorQuery({ task: id });
    const cursor = decodeCursor(ctx.values.cursor, "task messages", q);
    const client = await ctx.connect();
    const read = await readWithCursor(!!cursor, () =>
      client.get(
        `${API}/tasks/${encodeURIComponent(id)}/messages?${query({ limit: limit.limit, cursor: cursor?.c })}`,
        taskMessagePageSchema,
      ),
    );
    const { nextCursor, ...page } = read.data;
    return browseOutput(ctx, {
      data: page,
      observedAt: read.observedAt,
      gaps: anyNull(
        ...page.messages.flatMap((m) => [
          m.text,
          m.action,
          m.target,
          m.routingReason,
        ]),
      )
        ? ["content-unavailable"]
        : [],
      page: {
        kind: "task messages",
        query: q,
        limit,
        returned: page.messages.length,
        next: nextCursor,
      },
      human: [
        `${page.total} messages`,
        page.messages.length
          ? table(
              ["Event", "Created", "Type", "Delivery", "Text"],
              page.messages.map((m) => [
                m.eventId,
                isoTime(m.createdAt),
                m.eventType,
                m.deliveryState,
                m.text === undefined ? "-" : oneLine(m.text),
              ]),
            )
          : "",
      ]
        .filter(Boolean)
        .join("\n"),
    });
  },
};

/** Reads capacity through the runtime settings read; per-task rows are dropped. */
const capacityGet: BrowseCommand = {
  usage: "capacity get",
  positionals: 0,
  capabilities: ["cli.identity", "capacity.read"],
  async run(ctx) {
    const client = await ctx.connect();
    const read = await client.get(`${API}/runtime`, runtimeSettingsSchema);
    const r = read.data;
    const projects = r.projects.map((p) => ({
      projectId: p.project.id,
      name: p.project.name,
      limit: p.limit,
      override: p.override,
      usage: p.usage,
    }));
    const agents = r.agents.map((a) => ({
      agentId: a.agent.id,
      name: a.agent.name,
      limit: a.limit,
      usage: a.usage,
    }));
    return browseOutput(ctx, {
      data: {
        globalLimit: r.globalLimit,
        globalUsage: r.globalUsage,
        minimumLeadSlots: r.minimumLeadSlots,
        leadUsage: r.leadUsage,
        agents,
        projects,
      },
      observedAt: read.observedAt,
      gaps: anyNull(
        ...projects.map((p) => p.name),
        ...agents.map((a) => a.name),
      )
        ? ["content-unavailable"]
        : [],
      human: [
        keyValues([
          ["Global limit", String(r.globalLimit)],
          ["Global usage", String(r.globalUsage)],
          ["Minimum lead slots", String(r.minimumLeadSlots)],
          ["Lead usage", String(r.leadUsage)],
        ]),
        "",
        table(
          ["AGENT", "NAME", "LIMIT", "USAGE"],
          agents.map((a) => [
            a.agentId,
            oneLine(a.name, 40),
            a.limit === null ? "none" : String(a.limit),
            String(a.usage),
          ]),
        ),
        "",
        table(
          ["PROJECT", "NAME", "LIMIT", "USAGE"],
          projects.map((p) => [
            p.projectId,
            oneLine(p.name, 40),
            p.limit === null ? "none" : String(p.limit),
            String(p.usage),
          ]),
        ),
      ].join("\n"),
    });
  },
};

export const workspaceCommands: [string, BrowseCommand][] = [
  ["capacity get", capacityGet],
  ["project list", projectList],
  ["profile list", profileList],
  ["project get", projectGet],
  ["profile get", profileGet],
  ["task list", taskListCommand],
  ["task search", taskSearch],
  ["task messages", taskMessages],
];
