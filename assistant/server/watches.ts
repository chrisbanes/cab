import { randomUUID } from "node:crypto";
import {
  ApiError,
  type Assistant,
  type AssistantAccess,
  digest,
  insertTask,
  receipted,
  validated,
  type WatchGap,
} from "./assistant.js";
import {
  type AssistantWatch,
  type AssistantWatchListResponse,
  type AssistantWatchOccurrence,
  type AssistantWatchOutcome,
  type AssistantWatchResponse,
  assistantApiVersion,
  assistantTextLimit,
  assistantThreadCommandSchema,
  assistantWatchCreateSchema,
  assistantWatchLinkSchema,
  assistantWatchListResponseSchema,
  assistantWatchRemoveSchema,
  assistantWatchResponseSchema,
  assistantWatchUpdateSchema,
  canonicalTimeZone,
  runUsageSchema,
  watchQuietStreakLimit,
} from "./contracts.js";
import { inheritedLinks, watchLinks, watchTargets } from "./context.js";
import { type Database, transaction } from "./db.js";
import { createdByRun } from "./origins.js";
import { sanitizeText } from "./redaction.js";
import { owedAnswers, type Runner } from "./runner.js";
import type { RunUsage } from "./runtime.js";
import type { WatchFile } from "./watch-file.js";

const tickEveryMs = 30_000;
/** Consecutive unsuccessful occurrences that make a persistent gap. */
const gapAfter = 3;
/** A watch list shows each watch's latest occurrences only. */
const listedOccurrences = 10;
/** The rolling windows a watch's health is counted over, in days. */
const healthWindows = [14, 30] as const;
const day = 24 * 60 * 60_000;
/** A daily watch's interval: a run pending longer than a day has overrun. */
const dailyIntervalMinutes = 1440;

const zoneFormats = new Map<string, Intl.DateTimeFormat>();

/** The zone's offset from UTC at `at`, in milliseconds. */
function offsetAt(at: number, timeZone: string): number {
  let format = zoneFormats.get(timeZone);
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
    zoneFormats.set(timeZone, format);
  }
  const part = (type: string) =>
    Number(format.formatToParts(at).find((p) => p.type === type)?.value);
  const second = Math.floor(at / 1000) * 1000;
  return (
    Date.UTC(
      part("year"),
      part("month") - 1,
      part("day"),
      part("hour"),
      part("minute"),
      part("second"),
    ) - second
  );
}

/**
 * The instant a daily watch's slot falls on for the local date `date` (as a UTC midnight):
 * `time` on that date in `timeZone`. On a day that repeats the time, its first occurrence; on
 * one that skips it, the next valid local minute, which is the transition itself.
 */
function dailySlot(date: number, time: string, timeZone: string): number {
  const [hours, minutes] = time.split(":").map(Number);
  // The wall time read as if it were UTC; each offset in force near it gives one candidate.
  const wall = date + (hours! * 60 + minutes!) * 60_000;
  const candidates = [
    ...new Set([
      offsetAt(wall - day, timeZone),
      offsetAt(wall + day, timeZone),
    ]),
  ]
    .map((offset) => wall - offset)
    .sort((a, b) => a - b);
  const valid = candidates.find((at) => at + offsetAt(at, timeZone) === wall);
  if (valid !== undefined) return valid;
  // Skipped: the offset changes between the two candidates; find the first instant after it.
  let before = candidates[0]!,
    after = candidates.at(-1)!;
  const offset = offsetAt(before, timeZone);
  while (after - before > 1) {
    const mid = before + Math.floor((after - before) / 2);
    if (offsetAt(mid, timeZone) === offset) before = mid;
    else after = mid;
  }
  return after;
}

/** A daily watch's first slot strictly after `at`. */
function nextDailyAfter(at: number, time: string, timeZone: string): number {
  const local = at + offsetAt(at, timeZone);
  const today = local - (((local % day) + day) % day);
  const slot = dailySlot(today, time, timeZone);
  return slot > at ? slot : dailySlot(today + day, time, timeZone);
}

interface WatchRow {
  id: string;
  homeThreadId: string;
  instruction: string;
  intervalMinutes: number;
  /** A daily watch's local `HH:MM` and IANA zone; both null on an interval watch. */
  dailyTime: string | null;
  timeZone: string | null;
  state: "active" | "paused" | "removed";
  createdBy: "operator" | "agent";
  revision: number;
  nextDueAt: number;
  createdAt: number;
  removedAt: number | null;
  gapSince: number | null;
}

/** An occurrence with its task's state and its latest run, newest first as read. */
interface OccurrenceRow {
  id: string;
  occurrenceAt: number;
  missedSlots: number;
  intervalMinutes: number;
  taskId: string;
  createdAt: number;
  cancelledAt: number | null;
  recovered: number;
  checkFailure: string | null;
  taskState: string;
  /** Whether any run of its task was handed its prompt. */
  dispatched: number;
  runState: string | null;
  finishedAt: number | null;
}

export interface WatchesOptions {
  db: Database;
  runner: Runner;
  /** Shows the home thread's and linked threads' titles as their own reads do. */
  assistant: Assistant;
  now: () => number;
}

/**
 * Watches (CONTEXT.md): a recurring instruction run in its home thread on a fixed interval or
 * daily at a local time.
 * Each due slot becomes one occurrence: a fresh task in the home thread, started like a
 * follow-up and handed to the runner, so watches have no execution path of their own. The
 * occurrence, its task and message, and the watch's next slot commit together, keyed by
 * slot, so no restart or second tick starts a slot twice. Outcomes are derived on every read
 * from the occurrence's task and runs; a gap's start and a recovery are stored as they happen,
 * so later events never move them.
 */
export class Watches {
  private timer: NodeJS.Timeout | undefined;
  private stopped = true;

  constructor(private readonly options: WatchesOptions) {}

  private get db() {
    return this.options.db;
  }

  /** Startup, after the runner's recovery: checks at once, then every 30 seconds until `stop`. */
  start(): void {
    this.stopped = false;
    this.tick();
    this.timer = setInterval(() => this.tick(), tickEveryMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
  }

  /**
   * Closes every occurrence task whose work is over, as recovery or a failed settlement left
   * it, and starts each occurrence that has no run yet. Then starts one occurrence for each active watch that is due, at its latest slot not
   * after now: slots missed while the service was stopped or asleep are counted, never
   * replayed. Then checks every watch's gap, as a pending occurrence overruns with time alone.
   */
  tick(): void {
    if (this.stopped || !this.options.runner.recovered) return;
    // Called from a timer: a failure is reported, and the next tick tries again.
    try {
      const now = this.options.now();
      for (const { taskId } of this.db
        .prepare(
          "SELECT o.taskId FROM watch_occurrences o JOIN tasks t ON t.id = o.taskId WHERE t.state = 'open'",
        )
        .all() as { taskId: string }[])
        try {
          this.finished(taskId);
        } catch {
          console.warn("cab-assistant: a watch run could not be settled");
        }
      // A committed occurrence whose run never started, as after a scheduling failure or while
      // no agent was configured; one with any run, finished or not, is never started again.
      for (const { taskId } of this.db
        .prepare(
          "SELECT o.taskId FROM watch_occurrences o JOIN tasks t ON t.id = o.taskId WHERE t.state = 'open' AND NOT EXISTS (SELECT 1 FROM runs WHERE taskId = o.taskId)",
        )
        .all() as { taskId: string }[])
        try {
          this.options.runner.schedule(taskId);
        } catch {
          console.warn("cab-assistant: a watch run could not be started");
        }
      for (const { id } of this.db
        .prepare(
          "SELECT id FROM watches WHERE state = 'active' AND nextDueAt <= ? ORDER BY nextDueAt, rowid",
        )
        .all(now) as { id: string }[])
        try {
          this.occur(id, now);
        } catch {
          console.warn("cab-assistant: a watch occurrence could not start");
        }
      for (const { id } of this.db
        .prepare("SELECT id FROM watches WHERE state != 'removed'")
        .all() as { id: string }[])
        try {
          transaction(this.db, () => this.evaluate(id, now));
        } catch {
          console.warn("cab-assistant: a watch's gap could not be checked");
        }
    } catch {
      console.warn("cab-assistant: due watches could not be checked");
    }
  }

  private occur(watchId: string, now: number): void {
    const taskId = transaction(this.db, () => {
      const watch = this.row(watchId);
      if (watch.state !== "active" || watch.nextDueAt > now) return undefined;
      let missedSlots: number, occurrenceAt: number, nextDueAt: number;
      if (watch.dailyTime !== null && watch.timeZone !== null) {
        const { dailyTime, timeZone } = watch;
        const after = (at: number) => nextDailyAfter(at, dailyTime, timeZone);
        missedSlots = 0;
        occurrenceAt = watch.nextDueAt;
        for (let slot = after(occurrenceAt); slot <= now; slot = after(slot)) {
          occurrenceAt = slot;
          missedSlots += 1;
        }
        nextDueAt = after(occurrenceAt);
      } else {
        const interval = watch.intervalMinutes * 60_000;
        missedSlots = Math.floor((now - watch.nextDueAt) / interval);
        occurrenceAt = watch.nextDueAt + missedSlots * interval;
        nextDueAt = occurrenceAt + interval;
      }
      this.db
        .prepare("UPDATE watches SET nextDueAt = ? WHERE id = ?")
        .run(nextDueAt, watchId);
      if (
        this.db
          .prepare(
            "SELECT 1 FROM watch_occurrences WHERE watchId = ? AND occurrenceAt = ?",
          )
          .get(watchId, occurrenceAt)
      )
        return undefined;
      const taskId = insertTask(this.db, {
        threadId: watch.homeThreadId,
        text: watch.instruction,
        // Not a UUID, so it never meets a client's command id.
        commandId: `watch:${watchId}:${occurrenceAt}`,
        payloadHash: digest({
          watchId,
          occurrenceAt,
          instruction: watch.instruction,
        }),
        now,
      });
      this.db
        .prepare(
          "INSERT INTO watch_occurrences (id, watchId, occurrenceAt, taskId, missedSlots, intervalMinutes, createdAt, cancelledAt) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)",
        )
        .run(
          randomUUID(),
          watchId,
          occurrenceAt,
          taskId,
          missedSlots,
          watch.intervalMinutes,
          now,
        );
      return taskId;
    });
    if (taskId) this.options.runner.schedule(taskId);
  }

  /**
   * Closes an occurrence's task once its work is over, with no run in flight: at once when its
   * latest run failed, so a failed occurrence is final and its open decisions are withdrawn;
   * otherwise once a run finished with no plain or form decision open and no answer owed. A
   * question keeps a run that succeeded open, as Today shows it. Closing quiet fixes whether
   * it was a recovery; either way the watch's gap is checked. Repeating it changes nothing,
   * so a replayed dismissal or the next tick can call it again.
   */
  finished(taskId: string): void {
    const now = this.options.now();
    transaction(this.db, () => {
      const occurrence = this.db
        .prepare("SELECT watchId FROM watch_occurrences WHERE taskId = ?")
        .get(taskId) as { watchId: string } | undefined;
      if (!occurrence) return;
      const closed = this.db
        .prepare(
          `UPDATE tasks SET state = 'done' WHERE id = ? AND state = 'open'
            AND EXISTS (SELECT 1 FROM runs WHERE taskId = tasks.id)
            AND NOT EXISTS (SELECT 1 FROM runs WHERE taskId = tasks.id AND state IN ('queued','running'))
            AND ((SELECT state FROM runs WHERE taskId = tasks.id ORDER BY rowid DESC LIMIT 1) = 'failed'
              OR NOT EXISTS (SELECT 1 FROM questions WHERE taskId = tasks.id
                AND ((kind != 'native' AND status = 'open' AND dismissedAt IS NULL) OR (${owedAnswers}))))`,
        )
        .run(taskId);
      if (closed.changes) {
        if (recovers(this.newestOccurrences(occurrence.watchId), taskId, now))
          this.db
            .prepare(
              "UPDATE watch_occurrences SET recovered = 1 WHERE taskId = ?",
            )
            .run(taskId);
      }
      this.evaluate(occurrence.watchId, now);
    });
  }

  /**
   * Closes a failed occurrence's task, in the transaction that records its run's failure, so
   * no answer or restart can run it again before it settles. Other tasks are left alone; the
   * rest of settling follows in `finished`.
   */
  closeFailed(taskId: string): void {
    this.db
      .prepare(
        `UPDATE tasks SET state = 'done' WHERE id = ? AND state = 'open'
          AND id IN (SELECT taskId FROM watch_occurrences)
          AND NOT EXISTS (SELECT 1 FROM runs WHERE taskId = tasks.id AND state IN ('queued','running'))
          AND (SELECT state FROM runs WHERE taskId = tasks.id ORDER BY rowid DESC LIMIT 1) = 'failed'`,
      )
      .run(taskId);
  }

  /** Each home thread with an active watch in a persistent gap: the latest gap to begin. */
  gaps(): Map<string, WatchGap> {
    const gaps = new Map<string, WatchGap>();
    for (const { id, homeThreadId, gapSince } of this.db
      .prepare(
        "SELECT id, homeThreadId, gapSince FROM watches WHERE state = 'active' AND gapSince IS NOT NULL ORDER BY gapSince, rowid",
      )
      .all() as { id: string; homeThreadId: string; gapSince: number }[])
      gaps.set(homeThreadId, { watchId: id, since: gapSince });
    return gaps;
  }

  /** Every watch, newest first, each with its latest occurrences. */
  async list(access: AssistantAccess): Promise<AssistantWatchListResponse> {
    const rows = this.db
      .prepare("SELECT * FROM watches ORDER BY createdAt DESC, rowid DESC")
      .all() as unknown as WatchRow[];
    return validated(assistantWatchListResponseSchema, {
      apiVersion: assistantApiVersion,
      watches: await Promise.all(
        rows.map((row) => this.shownWatch(row, access, listedOccurrences)),
      ),
    });
  }

  /** One watch with every occurrence and its context. */
  async read(
    watchId: string,
    access: AssistantAccess,
  ): Promise<AssistantWatchResponse> {
    const row = this.row(watchId);
    // Read every row before the first await, so a link changed meanwhile cannot split the response.
    const targets = watchTargets(this.db, watchId, row.homeThreadId);
    const inherited = inheritedLinks(this.db, watchId, row.homeThreadId);
    const own = watchLinks(this.db, watchId);
    const watch = await this.shownWatch(row, access);
    // Usability follows the lifetime the run quotes a target under; its head length sets the byte bound.
    const shownLink = async (
      link: { id: string; targetThreadId: string; createdAt: number },
      lifetime: "thread" | "watch",
    ) => {
      const target = await this.options.assistant.linkedThread(
        link.targetThreadId,
        targets.get(link.targetThreadId) ?? lifetime,
        access,
      );
      return {
        id: link.id,
        threadId: link.targetThreadId,
        title: target.title,
        createdAt: link.createdAt,
        usable: !target.withheld,
        ...(target.withheld ? { reason: target.withheld } : {}),
      };
    };
    return validated(assistantWatchResponseSchema, {
      apiVersion: assistantApiVersion,
      watch: {
        ...watch,
        context: {
          wiki: { status: this.options.runner.wiki().status },
          inherited: await Promise.all(
            inherited.map(async (link) => ({
              ...(await shownLink(link, "thread")),
              excluded: link.excluded,
            })),
          ),
          links: await Promise.all(own.map((link) => shownLink(link, "watch"))),
        },
      },
    });
  }

  /**
   * Creates an active watch for a thread, created by the operator. An interval watch's first
   * slot is one interval away; a daily watch's is its next local time.
   */
  async create(
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<{ created: boolean; response: AssistantWatchResponse }> {
    const request = assistantWatchCreateSchema.parse(input);
    const { applied, result } = receipted(
      this.db,
      this.options.now,
      request.commandId,
      { action: "watch-create", request },
      authorized,
      () => {
        if (
          !this.db
            .prepare("SELECT 1 FROM threads WHERE id = ?")
            .get(request.homeThreadId)
        )
          throw new ApiError(404, "not-found");
        const id = insertWatch(this.db, {
          homeThreadId: request.homeThreadId,
          instruction: request.instruction,
          intervalMinutes: request.intervalMinutes,
          daily: request.daily,
          state: "active",
          now: this.options.now(),
        });
        return { watchId: id };
      },
    );
    return {
      created: applied,
      response: await this.shown(result.watchId ?? "", access),
    };
  }

  /**
   * Edits, pauses or resumes a watch at `revision`. On an interval watch a changed interval, a
   * switch from daily, or resuming, moves the next slot to one interval after the latest
   * occurrence, or now if that has passed. On a daily watch a changed time or zone, a switch
   * from an interval, or resuming, moves it to the next local time, so resuming runs nothing at once. Pausing
   * cancels occurrences whose prompt was never handed to the agent, so none starts later, as
   * after a restart (a queued run then fails before dispatch); one already dispatched goes on. A gap is kept while paused, unshown, so resuming never
   * moves its start.
   */
  async update(
    watchId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<AssistantWatchResponse> {
    const request = assistantWatchUpdateSchema.parse(input);
    receipted(
      this.db,
      this.options.now,
      request.commandId,
      { watchId, action: "watch-update", request },
      authorized,
      () => {
        const watch = this.current(watchId, request.revision);
        const now = this.options.now();
        const was =
          watch.dailyTime !== null && watch.timeZone !== null
            ? { time: watch.dailyTime, timeZone: watch.timeZone }
            : null;
        const daily = request.daily
          ? storedDaily(request.daily)
          : request.intervalMinutes === undefined
            ? was
            : null;
        const intervalMinutes = daily
          ? dailyIntervalMinutes
          : (request.intervalMinutes ?? watch.intervalMinutes);
        const state = request.state ?? watch.state;
        const rescheduled =
          (watch.state === "paused" && state === "active") ||
          intervalMinutes !== watch.intervalMinutes ||
          daily?.time !== was?.time ||
          daily?.timeZone !== was?.timeZone;
        this.db
          .prepare(
            "UPDATE watches SET instruction = ?, intervalMinutes = ?, dailyTime = ?, timeZone = ?, state = ?, nextDueAt = ?, revision = revision + 1 WHERE id = ?",
          )
          .run(
            request.instruction ?? watch.instruction,
            intervalMinutes,
            daily?.time ?? null,
            daily?.timeZone ?? null,
            state,
            !rescheduled
              ? watch.nextDueAt
              : daily
                ? nextDailyAfter(now, daily.time, daily.timeZone)
                : this.nextDue(watchId, intervalMinutes, now),
            watchId,
          );
        if (state === "paused")
          this.cancelPending(watchId, now, (o) => !o.dispatched);
        this.evaluate(watchId, now);
        return { watchId };
      },
    );
    // On every apply and replay: what a failure after the commit left waiting goes on now.
    this.release(watchId);
    return this.shown(watchId, access);
  }

  /**
   * Removes a watch for good: it never runs again, its pending occurrences are cancelled, and
   * every other task of its still open, as a failed one with an open decision, closes with its
   * outcome kept, so no answer or restart starts another turn. Its gap ends. Every occurrence,
   * task and message is kept.
   */
  async remove(
    watchId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<AssistantWatchResponse> {
    const request = assistantWatchRemoveSchema.parse(input);
    receipted(
      this.db,
      this.options.now,
      request.commandId,
      { watchId, action: "watch-remove", request },
      authorized,
      () => {
        this.current(watchId, request.revision);
        const now = this.options.now();
        this.db
          .prepare(
            "UPDATE watches SET state = 'removed', removedAt = ?, gapSince = NULL, revision = revision + 1 WHERE id = ?",
          )
          .run(now, watchId);
        this.cancelPending(watchId, now, () => true);
        this.db
          .prepare(
            "UPDATE tasks SET state = 'done' WHERE state = 'open' AND id IN (SELECT taskId FROM watch_occurrences WHERE watchId = ?)",
          )
          .run(watchId);
        return { watchId };
      },
    );
    this.release(watchId);
    return this.shown(watchId, access);
  }

  /**
   * Cancels a pending occurrence: its task closes as cancelled. A run not yet handed its prompt
   * fails before dispatch; a turn already dispatched runs to its end.
   */
  async cancel(
    watchId: string,
    occurrenceId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<AssistantWatchResponse> {
    const request = assistantThreadCommandSchema.parse(input);
    receipted(
      this.db,
      this.options.now,
      request.commandId,
      { watchId, occurrenceId, action: "watch-cancel", request },
      authorized,
      () => {
        this.row(watchId);
        if (
          !this.db
            .prepare(
              "SELECT 1 FROM watch_occurrences WHERE id = ? AND watchId = ?",
            )
            .get(occurrenceId, watchId)
        )
          throw new ApiError(404, "not-found");
        const now = this.options.now();
        // Only a pending occurrence can be cancelled.
        if (!this.cancelPending(watchId, now, (o) => o.id === occurrenceId))
          throw new ApiError(409, "conflict");
        this.evaluate(watchId, now);
        return { occurrenceId };
      },
    );
    this.release(watchId, occurrenceId);
    return this.shown(watchId, access);
  }

  /** Retains a thread for this watch's runs only, until revoked. Linking it again returns the live link. */
  async link(
    watchId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<{ created: boolean; response: AssistantWatchResponse }> {
    const request = assistantWatchLinkSchema.parse(input);
    const { applied } = receipted(
      this.db,
      this.options.now,
      request.commandId,
      { watchId, action: "watch-link", request },
      authorized,
      () => {
        const watch = this.row(watchId);
        if (watch.state === "removed") throw new ApiError(409, "conflict");
        if (
          !this.db
            .prepare("SELECT 1 FROM threads WHERE id = ?")
            .get(request.threadId)
        )
          throw new ApiError(404, "not-found");
        // The home thread is always the run's own thread.
        if (request.threadId === watch.homeThreadId)
          throw new ApiError(400, "invalid-input");
        const live = this.db
          .prepare(
            "SELECT id FROM watch_context_links WHERE watchId = ? AND targetThreadId = ? AND revokedAt IS NULL",
          )
          .get(watchId, request.threadId) as { id: string } | undefined;
        if (live) return { linkId: live.id };
        const id = randomUUID();
        this.db
          .prepare(
            "INSERT INTO watch_context_links (id, watchId, targetThreadId, createdAt, revokedAt) VALUES (?, ?, ?, ?, NULL)",
          )
          .run(id, watchId, request.threadId, this.options.now());
        return { linkId: id };
      },
    );
    return { created: applied, response: await this.shown(watchId, access) };
  }

  /** Revokes a watch's link: no later run gets it. The row is kept for audit. */
  async unlink(
    watchId: string,
    linkId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<AssistantWatchResponse> {
    const request = assistantThreadCommandSchema.parse(input);
    receipted(
      this.db,
      this.options.now,
      request.commandId,
      { watchId, linkId, action: "watch-revoke", request },
      authorized,
      () => {
        if (
          !this.db
            .prepare(
              "SELECT 1 FROM watch_context_links WHERE id = ? AND watchId = ?",
            )
            .get(linkId, watchId)
        )
          throw new ApiError(404, "not-found");
        this.db
          .prepare(
            "UPDATE watch_context_links SET revokedAt = ? WHERE id = ? AND revokedAt IS NULL",
          )
          .run(this.options.now(), linkId);
        return { linkId };
      },
    );
    return this.shown(watchId, access);
  }

  /**
   * Revokes one of the home thread's kept links for this watch's runs only (`excluded`), or
   * undoes that: the thread and other watches keep it either way. The exclusion is kept for
   * audit once undone.
   */
  async exclude(
    watchId: string,
    linkId: string,
    excluded: boolean,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<AssistantWatchResponse> {
    const request = assistantThreadCommandSchema.parse(input);
    receipted(
      this.db,
      this.options.now,
      request.commandId,
      {
        watchId,
        linkId,
        action: excluded ? "watch-exclude" : "watch-restore",
        request,
      },
      authorized,
      () => {
        const watch = this.row(watchId);
        if (watch.state === "removed") throw new ApiError(409, "conflict");
        const link = this.db
          .prepare(
            "SELECT revokedAt FROM context_links WHERE id = ? AND threadId = ? AND lifetime = 'thread'",
          )
          .get(linkId, watch.homeThreadId) as
          | { revokedAt: number | null }
          | undefined;
        if (!link) throw new ApiError(404, "not-found");
        const now = this.options.now();
        const live = this.db
          .prepare(
            "SELECT 1 FROM watch_link_exclusions WHERE watchId = ? AND linkId = ? AND restoredAt IS NULL",
          )
          .get(watchId, linkId);
        if (excluded) {
          // The thread revoked it: there is nothing left for this watch to revoke.
          if (link.revokedAt !== null) throw new ApiError(409, "conflict");
          if (!live)
            this.db
              .prepare(
                "INSERT INTO watch_link_exclusions (id, watchId, linkId, createdAt, restoredAt) VALUES (?, ?, ?, ?, NULL)",
              )
              .run(randomUUID(), watchId, linkId, now);
        } else
          this.db
            .prepare(
              "UPDATE watch_link_exclusions SET restoredAt = ? WHERE watchId = ? AND linkId = ? AND restoredAt IS NULL",
            )
            .run(now, watchId, linkId);
        return { linkId };
      },
    );
    return this.shown(watchId, access);
  }

  /** A watch's next slot after a schedule change: one interval after its latest occurrence, or now. */
  private nextDue(watchId: string, intervalMinutes: number, now: number) {
    const { latest } = this.db
      .prepare(
        "SELECT MAX(occurrenceAt) AS latest FROM watch_occurrences WHERE watchId = ?",
      )
      .get(watchId) as { latest: number | null };
    const interval = intervalMinutes * 60_000;
    return latest === null ? now + interval : Math.max(now, latest + interval);
  }

  /**
   * Cancels the watch's pending occurrences `which` selects: each task closes as cancelled and
   * the occurrence records when. Failed and quiet ones are history and never change. Returns
   * how many it cancelled.
   */
  private cancelPending(
    watchId: string,
    now: number,
    which: (o: OccurrenceRow) => boolean,
  ): number {
    const tasks = this.occurrences(watchId)
      .filter((o) => outcomeOf(o) === "pending" && which(o))
      .map((o) => o.taskId);
    for (const taskId of tasks) {
      this.db
        .prepare("UPDATE tasks SET state = 'cancelled' WHERE id = ?")
        .run(taskId);
      this.db
        .prepare(
          "UPDATE watch_occurrences SET cancelledAt = ? WHERE taskId = ?",
        )
        .run(now, taskId);
    }
    return tasks.length;
  }

  /**
   * Lets turns waiting on a native question of the watch's closed occurrence tasks go on
   * without an answer: of one occurrence, or of every one. Read from what is stored, so a
   * replay releases what a failure after the commit left waiting; an open task's are kept.
   */
  private release(watchId: string, occurrenceId?: string): void {
    for (const { id } of this.db
      .prepare(
        `SELECT q.id FROM questions q JOIN tasks t ON t.id = q.taskId
          JOIN watch_occurrences o ON o.taskId = q.taskId
          WHERE o.watchId = ? AND (o.id = ? OR ? IS NULL) AND t.state != 'open'
            AND q.kind = 'native' AND q.status = 'open'`,
      )
      .all(watchId, occurrenceId ?? null, occurrenceId ?? null) as {
      id: string;
    }[])
      this.options.runner.releaseNative(id, "Cancelled");
  }

  /**
   * Holds the watch's gap (CONTEXT.md). It begins, at `now`, once the gap rule holds: since
   * the latest quiet occurrence, `gapAfter` have been unsuccessful (see `missed`). It ends
   * only when the latest occurrence with an outcome is quiet, so an older one settling quiet
   * after newer ones failed leaves it, and on removal. Nothing else moves its start.
   */
  private evaluate(watchId: string, now: number): void {
    const watch = this.row(watchId);
    if (watch.state === "removed") return;
    let misses = 0;
    let healthy: boolean | undefined;
    for (const o of this.newestOccurrences(watchId)) {
      if (outcomeOf(o) === "quiet") {
        healthy ??= true;
        break;
      }
      if (missed(o, now)) {
        misses++;
        healthy ??= false;
      }
      // The result is decided: a gap opens at `gapAfter` misses, and closes or stays at the first outcome.
      if (watch.gapSince === null ? misses >= gapAfter : healthy !== undefined)
        break;
    }
    if (watch.gapSince === null ? misses >= gapAfter : healthy === true)
      this.db
        .prepare("UPDATE watches SET gapSince = ? WHERE id = ?")
        .run(watch.gapSince === null ? now : null, watchId);
  }

  private row(watchId: string): WatchRow {
    const row = this.db
      .prepare("SELECT * FROM watches WHERE id = ?")
      .get(watchId) as unknown as WatchRow | undefined;
    if (!row) throw new ApiError(404, "not-found");
    return row;
  }

  /** The watch, refused unless it is not removed and still at `revision`. */
  private current(watchId: string, revision: number): WatchRow {
    const watch = this.row(watchId);
    if (watch.state === "removed" || watch.revision !== revision)
      throw new ApiError(409, "conflict");
    return watch;
  }

  /** The watch's occurrences, newest first: the latest `limit`, or every one. */
  private occurrences(watchId: string, limit = -1): OccurrenceRow[] {
    return [...this.newestOccurrences(watchId, limit)];
  }

  /** Read lazily, so a caller that stops early reads no older ones. */
  private newestOccurrences(watchId: string, limit = -1) {
    return this.db
      .prepare(
        `SELECT o.id, o.occurrenceAt, o.missedSlots, o.intervalMinutes, o.taskId, o.createdAt,
          o.cancelledAt, o.recovered, o.checkFailure, t.state AS taskState, r.state AS runState, r.finishedAt,
          EXISTS (SELECT 1 FROM runs WHERE taskId = o.taskId AND dispatchedAt IS NOT NULL) AS dispatched
        FROM watch_occurrences o JOIN tasks t ON t.id = o.taskId
        LEFT JOIN runs r ON r.rowid = (SELECT MAX(rowid) FROM runs WHERE taskId = o.taskId)
        WHERE o.watchId = ? ORDER BY o.occurrenceAt DESC, o.rowid DESC LIMIT ?`,
      )
      .iterate(watchId, limit) as Iterable<OccurrenceRow>;
  }

  /** A committed watch's response; failing to show it says nothing about the commit. */
  private async shown(watchId: string, access: AssistantAccess) {
    try {
      return await this.read(watchId, access);
    } catch {
      throw new ApiError(503, "command-outcome-unknown");
    }
  }

  private async shownWatch(
    row: WatchRow,
    access: AssistantAccess,
    limit?: number,
  ): Promise<AssistantWatch> {
    const occurrences = this.occurrences(row.id, limit);
    const created = createdByRun(this.db, "watchId", row.id);
    const runs = this.db
      .prepare(
        // The run in flight at a stop is the one the operator stopped: never a failure. One that
        // had already failed keeps its own failure.
        `SELECT r.taskId, r.id, r.state, r.createdAt, r.finishedAt,
          (SELECT stoppedAt FROM task_stops s WHERE s.runId = r.id) AS stoppedAt,
          MAX(0, r.finishedAt - r.dispatchedAt) AS durationMs, r.usage AS storedUsage FROM runs r
          JOIN watch_occurrences o ON o.taskId = r.taskId
          WHERE o.watchId = ? AND o.occurrenceAt >= ? ORDER BY r.rowid`,
      )
      .all(row.id, occurrences.at(-1)?.occurrenceAt ?? 0) as unknown as ({
      taskId: string;
      id: string;
      storedUsage: string | null;
      stoppedAt: number | null;
    } & Omit<
      AssistantWatchOccurrence["attempts"][number],
      "usage" | "stoppedAt"
    >)[];
    // Titles only for the attempts shown, as their own reads show them.
    const titles = new Map<string, string | null>();
    for (const { threadId } of runs.flatMap((r) => created.get(r.id) ?? []))
      titles.set(
        threadId,
        await this.options.assistant.shownTitle(threadId, access),
      );
    const attempts = new Map<string, AssistantWatchOccurrence["attempts"]>();
    for (const { taskId, id, storedUsage, stoppedAt, ...run } of runs) {
      const usage = readUsage(storedUsage);
      const made = created.get(id)?.map((c) => ({
        ...c,
        title: titles.get(c.threadId) ?? null,
      }));
      attempts.set(taskId, [
        ...(attempts.get(taskId) ?? []),
        {
          ...run,
          ...(stoppedAt !== null ? { stoppedAt } : {}),
          ...(usage ? { usage } : {}),
          ...(made ? { created: made } : {}),
        },
      ]);
    }
    // Exclusions are the installation's: a watch has no task of its own to name.
    const excluded = await access.exclusions(row.id);
    const instruction = excluded && sanitizeText(row.instruction, excluded);
    // Agent text, redacted like the instruction; absent when it cannot be shown safely.
    const shownFailure = (reason: string | null) => {
      const text =
        reason && excluded ? sanitizeText(reason, excluded) : undefined;
      return text && text.length <= assistantTextLimit ? text : undefined;
    };
    const home = await this.options.assistant.linkedThread(
      row.homeThreadId,
      "watch",
      access,
    );
    return {
      id: row.id,
      homeThreadId: row.homeThreadId,
      homeThreadTitle: home.title,
      instruction:
        instruction !== undefined && instruction.length <= assistantTextLimit
          ? instruction
          : null,
      intervalMinutes: row.intervalMinutes,
      daily:
        row.dailyTime !== null && row.timeZone !== null
          ? { time: row.dailyTime, timeZone: row.timeZone }
          : null,
      state: row.state,
      createdBy: row.createdBy,
      revision: row.revision,
      nextDueAt: row.state === "active" ? row.nextDueAt : null,
      createdAt: row.createdAt,
      removedAt: row.removedAt,
      gap:
        row.state === "active" && row.gapSince !== null
          ? { since: row.gapSince }
          : null,
      health: this.health(row.id),
      occurrences: occurrences.map((o) => {
        const outcome = outcomeOf(o);
        // Only a failed occurrence shows it: a stopped or cancelled one was no failure.
        const failure =
          outcome === "failed" ? shownFailure(o.checkFailure) : undefined;
        return {
          id: o.id,
          occurrenceAt: o.occurrenceAt,
          missedSlots: o.missedSlots,
          taskId: o.taskId,
          outcome,
          createdAt: o.createdAt,
          finishedAt:
            o.runState === "done" || o.runState === "failed"
              ? o.finishedAt
              : null,
          attempts: attempts.get(o.taskId) ?? [],
          recovered: o.recovered === 1,
          ...(failure ? { checkFailure: failure } : {}),
        };
      }),
    };
  }

  /**
   * The watch's proof of life and signal-to-noise, from every occurrence, never the listed ones
   * only: its newest outcome, its streak of runs that were quiet and raised and created nothing,
   * and per window what its occurrences came to and the decisions they and the tasks they
   * created raised.
   */
  private health(watchId: string): AssistantWatch["health"] {
    const now = this.options.now();
    let lastRun: AssistantWatch["health"]["lastRun"] = null;
    let quietStreak = 0;
    const raisedOrCreated = this.db.prepare(
      `SELECT EXISTS (SELECT 1 FROM questions WHERE taskId = ?1)
        OR EXISTS (SELECT 1 FROM task_origins WHERE sourceTaskId = ?1) AS noisy`,
    );
    for (const o of this.newestOccurrences(watchId, watchQuietStreakLimit)) {
      const outcome = outcomeOf(o);
      if (outcome === "pending") continue;
      lastRun ??= {
        occurrenceId: o.id,
        outcome,
        at: (outcome === "cancelled" ? o.cancelledAt : o.finishedAt)!,
      };
      if (
        outcome !== "quiet" ||
        (raisedOrCreated.get(o.taskId) as { noisy: number }).noisy
      )
        break;
      quietStreak++;
    }
    // Counted as outcomeOf derives each outcome; pending is what is left.
    const occurrences = this.db.prepare(
      `SELECT COUNT(*) AS checks,
          COALESCE(SUM(t.state = 'cancelled'), 0) AS cancelled,
          COALESCE(SUM(t.state != 'cancelled' AND r.state = 'failed'), 0) AS failed,
          COALESCE(SUM(t.state = 'done' AND r.state = 'done'), 0) AS quiet,
          COALESCE(SUM((SELECT SUM(MAX(0, finishedAt - dispatchedAt)) FROM runs
            WHERE taskId = o.taskId AND dispatchedAt IS NOT NULL AND finishedAt IS NOT NULL)), 0) AS runTimeMs
        FROM watch_occurrences o JOIN tasks t ON t.id = o.taskId
        LEFT JOIN runs r ON r.rowid = (SELECT MAX(rowid) FROM runs WHERE taskId = o.taskId)
        WHERE o.watchId = ? AND o.occurrenceAt >= ?`,
    );
    // One scan of questions (none is indexed by time) serves every window.
    const raised = this.db
      .prepare(
        `SELECT createdAt, status = 'answered' AS answered, dismissedAt IS NOT NULL AS dismissed,
          snoozedUntil IS NOT NULL AS snoozed
        FROM questions q WHERE createdAt >= ?2 AND (
          EXISTS (SELECT 1 FROM watch_occurrences o WHERE o.taskId = q.taskId AND o.watchId = ?1)
          OR EXISTS (SELECT 1 FROM task_origins t WHERE t.taskId = q.taskId AND t.watchId = ?1))`,
      )
      .all(watchId, now - Math.max(...healthWindows) * day) as {
      createdAt: number;
      answered: number;
      dismissed: number;
      snoozed: number;
    }[];
    // Runs that reported usage, of the occurrences in the widest window.
    const used = (
      this.db
        .prepare(
          `SELECT o.occurrenceAt, r.usage FROM watch_occurrences o
            JOIN runs r ON r.taskId = o.taskId
            WHERE o.watchId = ? AND o.occurrenceAt >= ? AND r.usage IS NOT NULL`,
        )
        .all(watchId, now - Math.max(...healthWindows) * day) as {
        occurrenceAt: number;
        usage: string;
      }[]
    ).flatMap(({ occurrenceAt, usage }) => {
      const parsed = readUsage(usage);
      return parsed ? [{ occurrenceAt, usage: parsed }] : [];
    });
    return {
      lastRun,
      quietStreak,
      windows: healthWindows.map((days) => {
        const since = now - days * day;
        const o = occurrences.get(watchId, since) as Record<
          "checks" | "quiet" | "failed" | "cancelled" | "runTimeMs",
          number
        >;
        const inWindow = raised.filter((q) => q.createdAt >= since);
        const d = {
          raised: inWindow.length,
          answered: inWindow.filter((q) => q.answered).length,
          dismissed: inWindow.filter((q) => q.dismissed).length,
          snoozed: inWindow.filter((q) => q.snoozed).length,
        };
        const usage = sumUsage(
          used.filter((u) => u.occurrenceAt >= since).map((u) => u.usage),
        );
        return {
          days,
          checks: o.checks,
          quiet: o.quiet,
          failed: o.failed,
          cancelled: o.cancelled,
          pending: o.checks - o.quiet - o.failed - o.cancelled,
          decisions: {
            ...d,
            unanswered: d.raised - d.answered - d.dismissed,
          },
          runTimeMs: o.runTimeMs,
          ...(usage ? { usage } : {}),
        };
      }),
    };
  }
}

/**
 * An occurrence's outcome: cancelled once its task is; failed when its latest run failed;
 * quiet once its latest run is done and its task closed; pending otherwise, including while a
 * decision it asked is open.
 */
function outcomeOf(o: OccurrenceRow): AssistantWatchOutcome {
  if (o.taskState === "cancelled") return "cancelled";
  if (o.runState === "failed") return "failed";
  if (o.runState === "done" && o.taskState === "done") return "quiet";
  return "pending";
}

/**
 * Whether an occurrence was unsuccessful: it failed, or it overran the interval it started
 * under still pending. A cancelled one counts only if it had overrun before it was cancelled.
 */
function missed(o: OccurrenceRow, now: number): boolean {
  const outcome = outcomeOf(o);
  if (outcome === "quiet") return false;
  if (outcome === "failed") return true;
  const until = outcome === "cancelled" ? (o.cancelledAt ?? now) : now;
  return until >= o.createdAt + o.intervalMinutes * 60_000;
}

/**
 * Whether the occurrence of `taskId`, settling quiet now, ends an unsuccessful run: the
 * nearest older one with an outcome was unsuccessful. Stored when it settles, never redone.
 * Reads `newest` lazily, stopping at that older outcome.
 */
function recovers(
  newest: Iterable<OccurrenceRow>,
  taskId: string,
  now: number,
): boolean {
  let found = false;
  for (const o of newest) {
    if (!found) {
      if (o.taskId !== taskId) continue;
      if (outcomeOf(o) !== "quiet") return false;
      found = true;
    } else if (outcomeOf(o) === "quiet") return false;
    else if (missed(o, now)) return true;
  }
  return false;
}

/** A run's stored usage; undefined when it has none or what is stored does not parse. */
function readUsage(stored: string | null): RunUsage | undefined {
  if (stored === null) return undefined;
  try {
    const parsed = runUsageSchema.safeParse(JSON.parse(stored));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Runs' usage summed; optional parts only over the runs that reported them. */
function sumUsage(usages: RunUsage[]): RunUsage | undefined {
  if (usages.length === 0) return undefined;
  const sum = (key: keyof RunUsage) =>
    usages.some((u) => u[key] !== undefined)
      ? usages.reduce((total, u) => total + (u[key] ?? 0), 0)
      : undefined;
  const cachedInputTokens = sum("cachedInputTokens");
  const costUsd = sum("costUsd");
  return {
    inputTokens: sum("inputTokens")!,
    outputTokens: sum("outputTokens")!,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

/**
 * Inserts an operator-created watch at revision 1 and returns its id. An interval watch's
 * first slot is one interval away; a daily watch's is its next local time. Runs inside the
 * caller's transaction.
 */
function insertWatch(
  db: Database,
  watch: {
    homeThreadId: string;
    instruction: string;
    intervalMinutes?: number | undefined;
    daily?: { time: string; timeZone: string } | undefined;
    state: "active" | "paused";
    now: number;
  },
): string {
  const id = randomUUID();
  const daily = watch.daily && storedDaily(watch.daily);
  const intervalMinutes = watch.intervalMinutes ?? dailyIntervalMinutes;
  db.prepare(
    "INSERT INTO watches (id, homeThreadId, instruction, intervalMinutes, dailyTime, timeZone, state, createdBy, revision, nextDueAt, createdAt, removedAt, gapSince) VALUES (?, ?, ?, ?, ?, ?, ?, 'operator', 1, ?, ?, NULL, NULL)",
  ).run(
    id,
    watch.homeThreadId,
    watch.instruction,
    intervalMinutes,
    daily?.time ?? null,
    daily?.timeZone ?? null,
    watch.state,
    daily
      ? nextDailyAfter(watch.now, daily.time, daily.timeZone)
      : watch.now + intervalMinutes * 60_000,
    watch.now,
  );
  return id;
}

/** A requested daily schedule as stored: its zone spelled as `Intl` names it. */
function storedDaily(daily: { time: string; timeZone: string }) {
  return {
    time: daily.time,
    timeZone: canonicalTimeZone(daily.timeZone) ?? daily.timeZone,
  };
}

/**
 * Imports a watch file as a new watch in a new thread titled `file.name`, paused unless
 * `active`, created by the operator. The thread and watch commit together.
 */
export function importWatch(
  db: Database,
  file: WatchFile,
  options: { active: boolean; now: number },
): { watchId: string; threadId: string; state: "active" | "paused" } {
  const state = options.active ? "active" : "paused";
  const threadId = randomUUID();
  const watchId = transaction(db, () => {
    db.prepare(
      "INSERT INTO threads (id, title, createdAt) VALUES (?, ?, ?)",
    ).run(threadId, file.name, options.now);
    return insertWatch(db, {
      homeThreadId: threadId,
      instruction: file.instruction,
      intervalMinutes: file.intervalMinutes,
      daily: file.daily,
      state,
      now: options.now,
    });
  });
  return { watchId, threadId, state };
}

/** A watch as a watch file, or undefined when it does not exist or was removed. */
export function exportWatch(
  db: Database,
  watchId: string,
): WatchFile | undefined {
  const row = db
    .prepare(
      "SELECT w.instruction, w.intervalMinutes, w.dailyTime, w.timeZone, t.title FROM watches w JOIN threads t ON t.id = w.homeThreadId WHERE w.id = ? AND w.state != 'removed'",
    )
    .get(watchId) as
    | {
        instruction: string;
        intervalMinutes: number;
        dailyTime: string | null;
        timeZone: string | null;
        title: string;
      }
    | undefined;
  if (!row) return undefined;
  return {
    name: row.title,
    ...(row.dailyTime !== null && row.timeZone !== null
      ? { daily: { time: row.dailyTime, timeZone: row.timeZone } }
      : { intervalMinutes: row.intervalMinutes }),
    instruction: row.instruction,
  };
}
