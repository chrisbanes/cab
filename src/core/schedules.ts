import { z } from "zod";
import type { Database } from "./store.js";

/** Weekday names, in `Date.getUTCDay()` order. */
export const scheduleDays = [
  "sun",
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
] as const;
export type ScheduleDay = (typeof scheduleDays)[number];

/** True when the runtime knows `zone` as an IANA time zone. */
export function knownTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * When a schedule is due: a local time of day on some weekdays, in an IANA time zone.
 * `days` lists the weekdays it runs on, every day when all seven are listed.
 */
export const scheduleTimingSchema = z
  .object({
    time: z
      .string()
      .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM, 00:00 to 23:59"),
    days: z
      .array(z.enum(scheduleDays))
      .min(1)
      .max(7)
      .refine((days) => new Set(days).size === days.length, "Duplicate day"),
    timeZone: z
      .string()
      .min(1)
      .max(64)
      .refine(knownTimeZone, "Unknown time zone"),
  })
  .strict();
export type ScheduleTiming = z.output<typeof scheduleTimingSchema>;

/** A run that starts this long after its due time is marked late. */
export const scheduleLateAfterMs = 2 * 60_000;

const day = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

/** The zone's offset from UTC at `instant`, in milliseconds (whole seconds). */
function offsetAt(instant: number, timeZone: string): number {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(timeZone, format);
  }
  const part = Object.fromEntries(
    format.formatToParts(instant).map((p) => [p.type, Number(p.value)]),
  ) as Record<string, number>;
  const wall = Date.UTC(
    part.year ?? 0,
    (part.month ?? 1) - 1,
    part.day ?? 1,
    part.hour ?? 0,
    part.minute ?? 0,
    part.second ?? 0,
  );
  return wall - (instant - (((instant % 1000) + 1000) % 1000));
}

/**
 * The instant a local wall-clock time occurs in `timeZone`. A time repeated when clocks go back
 * is its first occurrence; a time skipped when clocks go forward moves forward by the gap.
 */
function zonedInstant(wall: number, timeZone: string): number {
  const before = wall - offsetAt(wall - day, timeZone);
  const after = wall - offsetAt(wall + day, timeZone);
  const valid = [before, after]
    .filter((c) => c + offsetAt(c, timeZone) === wall)
    .sort((a, b) => a - b);
  return valid[0] ?? before;
}

/** The first due time strictly after `after`. */
export function nextDueAt(timing: ScheduleTiming, after: number): number {
  const [hours, minutes] = timing.time.split(":").map(Number) as [
    number,
    number,
  ];
  const local = new Date(after + offsetAt(after, timing.timeZone));
  // Eight days covers a weekly schedule whose day is today but whose time has passed.
  for (let i = -1; i <= 8; i++) {
    const date = new Date(
      Date.UTC(
        local.getUTCFullYear(),
        local.getUTCMonth(),
        local.getUTCDate() + i,
      ),
    );
    if (!timing.days.includes(scheduleDays[date.getUTCDay()] as ScheduleDay))
      continue;
    const due = zonedInstant(
      date.getTime() + (hours * 60 + minutes) * 60_000,
      timing.timeZone,
    );
    if (due > after) return due;
  }
  throw new Error("No due time within eight days");
}

export const scheduleRowSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  version: z.number().int().positive(),
  name: z.string(),
  instructions: z.string(),
  profileId: z.string().uuid().nullable(),
  timing: z
    .string()
    .transform((json) => scheduleTimingSchema.parse(JSON.parse(json))),
  paused: z.number().transform((value) => value === 1),
  /** Due times after this instant are owed; null until the service first sees the schedule. */
  dueAfter: z.number().int().nullable(),
});
export type Schedule = z.output<typeof scheduleRowSchema>;

export const schedulesTable = `CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES domain_projects(id),
    version INTEGER NOT NULL, name TEXT NOT NULL, instructions TEXT NOT NULL,
    profileId TEXT REFERENCES profiles(id), timing TEXT NOT NULL,
    paused INTEGER NOT NULL CHECK(paused IN (0,1)), dueAfter INTEGER
  );
  CREATE TABLE IF NOT EXISTS scheduled_runs (
    taskId TEXT PRIMARY KEY REFERENCES domain_tasks(id), scheduleId TEXT NOT NULL,
    dueAt INTEGER NOT NULL, late INTEGER NOT NULL CHECK(late IN (0,1)),
    UNIQUE(scheduleId, dueAt)
  );`;

const columns =
  "id, projectId, version, name, instructions, profileId, timing, paused, dueAfter";

/** Another pass already ran this due time. */
export class ScheduleRunTakenError extends Error {
  constructor() {
    super("Schedule run already recorded");
  }
}

/** Schedule rows; writes other than the due pass's bookkeeping go through domain commands. */
export class ScheduleStore {
  constructor(private readonly db: Database) {}

  list(projectId?: string): Schedule[] {
    return (
      projectId === undefined
        ? this.db
            .prepare(`SELECT ${columns} FROM schedules ORDER BY name, id`)
            .all()
        : this.db
            .prepare(
              `SELECT ${columns} FROM schedules WHERE projectId = ? ORDER BY name, id`,
            )
            .all(projectId)
    ).map((row) => scheduleRowSchema.parse(row));
  }

  get(scheduleId: string): Schedule | undefined {
    const row = this.db
      .prepare(`SELECT ${columns} FROM schedules WHERE id = ?`)
      .get(scheduleId);
    return row === undefined ? undefined : scheduleRowSchema.parse(row);
  }

  setDueAfter(scheduleId: string, dueAfter: number): void {
    this.db
      .prepare("UPDATE schedules SET dueAfter = ? WHERE id = ?")
      .run(dueAfter, scheduleId);
  }

  /**
   * Records a run and moves `dueAfter` from `since` to `now`. Throws `ScheduleRunTakenError`
   * when another pass already moved it, so the caller's transaction (and its task) rolls back.
   */
  recordRun(
    scheduleId: string,
    taskId: string,
    dueAt: number,
    late: boolean,
    since: number,
    now: number,
  ): void {
    const moved = this.db
      .prepare(
        "UPDATE schedules SET dueAfter = ? WHERE id = ? AND dueAfter = ?",
      )
      .run(now, scheduleId, since) as { changes?: number | bigint };
    if (Number(moved.changes) !== 1) throw new ScheduleRunTakenError();
    this.db
      .prepare(
        "INSERT INTO scheduled_runs (taskId, scheduleId, dueAt, late) VALUES (?, ?, ?, ?)",
      )
      .run(taskId, scheduleId, dueAt, Number(late));
  }

  /** Every schedule's id, so a pass can read and handle each row on its own. */
  ids(): string[] {
    return this.db
      .prepare("SELECT id FROM schedules ORDER BY name, id")
      .all()
      .map((row) => String((row as { id: unknown }).id));
  }

  /** The schedule's latest run whose task still exists. */
  lastRun(
    scheduleId: string,
  ): { taskId: string; dueAt: number; late: boolean } | null {
    const row = this.db
      .prepare(
        "SELECT taskId, dueAt, late FROM scheduled_runs WHERE scheduleId = ? ORDER BY dueAt DESC LIMIT 1",
      )
      .get(scheduleId);
    return row === undefined
      ? null
      : z
          .object({
            taskId: z.string().uuid(),
            dueAt: z.number().int(),
            late: z.number().transform((value) => value === 1),
          })
          .parse(row);
  }

  /** The schedule run that created a task, if any. */
  run(
    taskId: string,
  ): { scheduleId: string; dueAt: number; late: boolean } | null {
    const row = this.db
      .prepare(
        "SELECT scheduleId, dueAt, late FROM scheduled_runs WHERE taskId = ?",
      )
      .get(taskId);
    return row === undefined
      ? null
      : z
          .object({
            scheduleId: z.string().uuid(),
            dueAt: z.number().int(),
            late: z.number().transform((value) => value === 1),
          })
          .parse(row);
  }
}
