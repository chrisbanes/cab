import { builtInProject } from "../core/project-names.js";
import { knownTimeZone, type ScheduleTiming } from "../core/schedules.js";
import {
  type CommandReceipt,
  schedulesReadSchema,
} from "../operator/contracts.js";
import {
  parseScheduleDays,
  scheduleTimingLabel,
} from "../operator/schedule-copy.js";
import { type BrowseCommand, browseOutput, uuidArg } from "./browse.js";
import { exactCommand, inlineText, positiveIntFlag } from "./configure.js";
import { CliError } from "./connections.js";
import { table } from "./render.js";
import { connectWrite, writeOutput } from "./task-write.js";
import {
  chooseKey,
  derivedUuid,
  type Session,
  sendCommand,
  type WriteCommand,
  type WriteContext,
  withConflictRemedy,
} from "./write.js";

const API = "/api/operator/schedules";
const READ = ["cli.identity", "workspace.read"];
const WRITE = ["cli.identity", "workspace.read", "configuration.write"];
type ScheduleRead =
  (typeof schedulesReadSchema)["_output"]["data"]["schedules"][number];

const readSchedules = (session: Pick<Session, "client">) =>
  session.client.get(API, schedulesReadSchema);

const due = (at: number | null) =>
  at === null ? "paused" : new Date(at).toISOString();

const lines = (s: ScheduleRead): [string, string][] => [
  ["Schedule", s.id],
  ["Name", s.name ?? "(unavailable)"],
  ["When", scheduleTimingLabel(s.timing)],
  ["Agent", s.agent ? (s.agent.name ?? s.agent.profileId) : "default agent"],
  ["Next due", due(s.nextDueAt)],
];

/** --at, --days and --time-zone over `base`; the CLI host's time zone when none is given. */
function timingFlags(
  ctx: WriteContext,
  base?: ScheduleTiming,
): ScheduleTiming | undefined {
  const { at, days, "time-zone": zone } = ctx.values;
  if (!base && at === undefined)
    throw new CliError("usage", "--at HH:MM is required.");
  if (base && at === undefined && days === undefined && zone === undefined)
    return undefined;
  if (at !== undefined && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(at))
    throw new CliError("invalid-input", "--at must be a 24-hour time, HH:MM.");
  const parsedDays = days === undefined ? undefined : parseScheduleDays(days);
  if (days !== undefined && !parsedDays)
    throw new CliError(
      "invalid-input",
      "--days must be daily, weekdays, or days such as mon,wed,fri.",
    );
  if (zone !== undefined && !knownTimeZone(zone))
    throw new CliError(
      "invalid-input",
      `--time-zone ${zone} is not a known IANA time zone, such as Europe/London.`,
    );
  return {
    time: at ?? base?.time ?? "",
    days: parsedDays ??
      base?.days ?? ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
    timeZone:
      zone ??
      base?.timeZone ??
      Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

const agentFlag = (value: string | undefined) =>
  value === undefined
    ? undefined
    : value === "default"
      ? null
      : uuidArg(value, "--agent");

/** Sends one schedule command and reads the schedule back, best effort. */
async function send(
  ctx: WriteContext,
  session: Session,
  o: {
    type: "schedule.create" | "schedule.configure" | "schedule.delete";
    projectId: string;
    /** The schedule id, from the request key for a new schedule. */
    scheduleId: string | ((key: string) => string);
    command: Record<string, unknown>;
    sent?: number | undefined;
    summary: string;
    notes: string[];
  },
) {
  const scope = `project:${o.projectId}`;
  const { key, digest, reused } = await chooseKey(
    ctx,
    session,
    { scope, type: o.type },
    o.command,
  );
  const scheduleId =
    typeof o.scheduleId === "string" ? o.scheduleId : o.scheduleId(key);
  const { receipt, request } = await withConflictRemedy(
    () =>
      sendCommand(ctx, session, {
        scope,
        type: o.type,
        key,
        digest,
        resource: scheduleId,
        command: exactCommand({ ...o.command, scheduleId }, key),
        match: (r: CommandReceipt) =>
          r.kind === "schedule" && r.scheduleId === scheduleId,
      }),
    {
      subject: `Schedule ${scheduleId}`,
      sent: o.sent,
      read: "cab schedule list",
      current: () =>
        readSchedules(session).then((r) =>
          r.data.schedules.find((s) => s.id === scheduleId),
        ),
    },
  );
  const after = await readSchedules(session).then(
    (r) => r.data.schedules.find((s) => s.id === scheduleId),
    () => undefined,
  );
  return writeOutput({
    request,
    receipt,
    reused,
    effect: "saved",
    summary: o.summary.replace("SCHEDULE_ID", scheduleId),
    lines: after ? lines(after) : [["Schedule", scheduleId]],
    notes: o.notes,
    data: { scheduleId, ...(after ? { schedule: after } : {}) },
  });
}

/** Reads the schedule a change names, for its project and current version. */
async function current(ctx: WriteContext, session: Session) {
  const scheduleId = uuidArg(ctx.positionals[2] ?? "", "SCHEDULE_ID");
  const schedule = (await readSchedules(session)).data.schedules.find(
    (s) => s.id === scheduleId,
  );
  if (!schedule)
    throw new CliError("not-found", `Schedule ${scheduleId} was not found.`, {
      fix: "Run 'cab schedule list' to see the schedules.",
    });
  const sent = positiveIntFlag(
    ctx.values["expected-version"],
    "expected-version",
  );
  return { schedule, sent, expectedVersion: sent ?? schedule.version };
}

const scheduleList: BrowseCommand = {
  usage: "schedule list",
  positionals: 0,
  capabilities: READ,
  async run(ctx) {
    const client = await ctx.connect();
    const read = await client.get(API, schedulesReadSchema);
    const { schedules } = read.data;
    return browseOutput(ctx, {
      data: { schedules },
      observedAt: read.observedAt,
      human: schedules.length
        ? table(
            ["SCHEDULE", "NAME", "WHEN", "NEXT DUE", "VERSION"],
            schedules.map((s) => [
              s.id,
              s.name ?? "(unavailable)",
              scheduleTimingLabel(s.timing),
              due(s.nextDueAt),
              String(s.version),
            ]),
          )
        : "No schedules.",
    });
  },
};

const created: WriteCommand = {
  usage:
    "schedule create [--project ID] --name N (--instructions TEXT|- | --instructions-file FILE) --at HH:MM [--days daily|weekdays|mon,tue,...] [--time-zone ZONE] [--agent PROFILE_ID] [--request-id UUID]",
  positionals: 0,
  flags: [
    "project",
    "name",
    "instructions",
    "instructions-file",
    "at",
    "days",
    "time-zone",
    "agent",
    "request-id",
  ],
  async run(ctx) {
    const v = ctx.values;
    const projectId =
      v.project === undefined
        ? builtInProject.id
        : uuidArg(v.project, "--project");
    if (v.name === undefined)
      throw new CliError("usage", "--name N is required.");
    const timing = timingFlags(ctx);
    const agentProfileId = agentFlag(v.agent) ?? null;
    const instructions = await inlineText(ctx, "instructions");
    if (!instructions?.trim())
      throw new CliError(
        "usage",
        "--instructions TEXT (or - for standard input) or --instructions-file FILE is required.",
      );
    const session = await connectWrite(ctx, WRITE);
    const service = session.identity.service.installationId;
    return send(ctx, session, {
      type: "schedule.create",
      projectId,
      // Derived from the request key, so a retry with the same key rebuilds the same command.
      scheduleId: (key) => derivedUuid(service, projectId, key, "schedule"),
      command: {
        type: "schedule.create",
        projectId,
        name: v.name,
        instructions,
        agentProfileId,
        timing,
      },
      summary: "Created schedule SCHEDULE_ID",
      notes: [
        "Each due time creates a new item. Pause it with 'schedule pause', or remove it with 'schedule delete'.",
      ],
    });
  },
};

const edit: WriteCommand = {
  usage:
    "schedule edit SCHEDULE_ID [--expected-version N] [--name N] [--instructions TEXT|- | --instructions-file FILE] [--at HH:MM] [--days daily|weekdays|mon,tue,...] [--time-zone ZONE] [--agent PROFILE_ID|default] [--request-id UUID]",
  positionals: 1,
  expects:
    "--expected-version: the schedule's version ('cab schedule list'); omitted, the version this command reads first.",
  flags: [
    "expected-version",
    "name",
    "instructions",
    "instructions-file",
    "at",
    "days",
    "time-zone",
    "agent",
    "request-id",
  ],
  async run(ctx) {
    const v = ctx.values;
    uuidArg(ctx.positionals[2] ?? "", "SCHEDULE_ID");
    const agentProfileId = agentFlag(v.agent);
    const instructions = await inlineText(ctx, "instructions");
    const session = await connectWrite(ctx, WRITE);
    const { schedule, sent, expectedVersion } = await current(ctx, session);
    const timing = timingFlags(ctx, schedule.timing);
    const fields = {
      ...(v.name === undefined ? {} : { name: v.name }),
      ...(instructions === undefined ? {} : { instructions }),
      ...(agentProfileId === undefined ? {} : { agentProfileId }),
      ...(timing === undefined ? {} : { timing }),
    };
    if (!Object.keys(fields).length)
      throw new CliError(
        "usage",
        "Give at least one of --name, --instructions, --instructions-file, --at, --days, --time-zone or --agent.",
      );
    return send(ctx, session, {
      type: "schedule.configure",
      projectId: schedule.projectId,
      scheduleId: schedule.id,
      sent,
      command: {
        type: "schedule.configure",
        projectId: schedule.projectId,
        scheduleId: schedule.id,
        expectedVersion,
        ...fields,
      },
      summary: `Edited schedule ${schedule.id}`,
      notes: timing
        ? ["New times apply from now; a time already missed does not run."]
        : [],
    });
  },
};

const toggle = (verb: "pause" | "resume"): [string, WriteCommand] => [
  `schedule ${verb}`,
  {
    usage: `schedule ${verb} SCHEDULE_ID [--expected-version N] [--request-id UUID]`,
    positionals: 1,
    expects:
      "--expected-version: the schedule's version ('cab schedule list'); omitted, the version this command reads first.",
    flags: ["expected-version", "request-id"],
    async run(ctx) {
      uuidArg(ctx.positionals[2] ?? "", "SCHEDULE_ID");
      const session = await connectWrite(ctx, WRITE);
      const { schedule, sent, expectedVersion } = await current(ctx, session);
      return send(ctx, session, {
        type: "schedule.configure",
        projectId: schedule.projectId,
        scheduleId: schedule.id,
        sent,
        command: {
          type: "schedule.configure",
          projectId: schedule.projectId,
          scheduleId: schedule.id,
          expectedVersion,
          paused: verb === "pause",
        },
        summary: `${verb === "pause" ? "Paused" : "Resumed"} schedule ${schedule.id}`,
        notes: [
          verb === "pause"
            ? `Due times pass without a run until 'schedule resume ${schedule.id}'.`
            : "Times missed while paused do not run; the next due time does.",
        ],
      });
    },
  },
];

const remove: WriteCommand = {
  usage:
    "schedule delete SCHEDULE_ID [--expected-version N] [--request-id UUID]",
  positionals: 1,
  expects:
    "--expected-version: the schedule's version ('cab schedule list'); omitted, the version this command reads first.",
  flags: ["expected-version", "request-id"],
  async run(ctx) {
    uuidArg(ctx.positionals[2] ?? "", "SCHEDULE_ID");
    const session = await connectWrite(ctx, WRITE);
    const { schedule, sent, expectedVersion } = await current(ctx, session);
    return send(ctx, session, {
      type: "schedule.delete",
      projectId: schedule.projectId,
      scheduleId: schedule.id,
      sent,
      command: {
        type: "schedule.delete",
        projectId: schedule.projectId,
        scheduleId: schedule.id,
        expectedVersion,
      },
      summary: `Deleted schedule ${schedule.id}`,
      notes: [
        "Deleting a schedule cannot be undone. The items it created stay; to stop it for a while instead, use 'schedule pause'.",
      ],
    });
  },
};

export const scheduleBrowseCommands: [string, BrowseCommand][] = [
  ["schedule list", scheduleList],
];

export const scheduleWriteCommands = new Map<string, WriteCommand>([
  ["schedule create", created],
  ["schedule edit", edit],
  toggle("pause"),
  toggle("resume"),
  ["schedule delete", remove],
]);
