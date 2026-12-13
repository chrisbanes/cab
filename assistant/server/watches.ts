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
} from "./contracts.js";
import { watchLinks } from "./context.js";
import { type Database, transaction } from "./db.js";
import { sanitizeText } from "./redaction.js";
import { owedAnswers, type Runner } from "./runner.js";

const tickEveryMs = 30_000;
/** Consecutive unsuccessful occurrences that make a persistent gap. */
const gapAfter = 3;
/** A watch list shows each watch's latest occurrences only. */
const listedOccurrences = 10;

interface WatchRow {
  id: string;
  homeThreadId: string;
  instruction: string;
  intervalMinutes: number;
  state: "active" | "paused" | "removed";
  createdBy: "operator" | "agent";
  revision: number;
  nextDueAt: number;
  createdAt: number;
  removedAt: number | null;
}

/** An occurrence with its task's state and its latest run, newest first as read. */
interface OccurrenceRow {
  id: string;
  occurrenceAt: number;
  missedSlots: number;
  taskId: string;
  createdAt: number;
  taskState: string;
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
 * Watches (CONTEXT.md): a recurring instruction run in its home thread on a fixed interval.
 * Each due slot becomes one occurrence: a fresh task in the home thread, started like a
 * follow-up and handed to the runner, so watches have no execution path of their own. The
 * occurrence, its task and message, and the watch's next slot commit together, keyed by
 * slot, so no restart or second tick starts a slot twice. Outcomes and gaps are derived on
 * every read from the occurrence's task and runs.
 */
export class Watches {
  private timer: NodeJS.Timeout | undefined;
  private stopped = true;

  constructor(private readonly options: WatchesOptions) {}

  private get db() {
    return this.options.db;
  }

  /**
   * Startup, after the runner's recovery: closes the occurrence tasks recovery left finished,
   * starts every due watch, then checks again every 30 seconds until `stop`.
   */
  start(): void {
    this.stopped = false;
    for (const { taskId } of this.db
      .prepare(
        "SELECT o.taskId FROM watch_occurrences o JOIN tasks t ON t.id = o.taskId WHERE t.state = 'open'",
      )
      .all() as { taskId: string }[])
      this.finished(taskId);
    this.tick();
    this.timer = setInterval(() => this.tick(), tickEveryMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
  }

  /**
   * Starts one occurrence for each active watch that is due, at its latest slot not after now:
   * slots missed while the service was stopped or asleep are counted, never replayed.
   */
  tick(): void {
    if (this.stopped || !this.options.runner.recovered) return;
    const now = this.options.now();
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
  }

  private occur(watchId: string, now: number): void {
    const taskId = transaction(this.db, () => {
      const watch = this.row(watchId);
      if (watch.state !== "active" || watch.nextDueAt > now) return undefined;
      const interval = watch.intervalMinutes * 60_000;
      const missedSlots = Math.floor((now - watch.nextDueAt) / interval);
      const occurrenceAt = watch.nextDueAt + missedSlots * interval;
      this.db
        .prepare("UPDATE watches SET nextDueAt = ? WHERE id = ?")
        .run(occurrenceAt + interval, watchId);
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
          "INSERT INTO watch_occurrences (id, watchId, occurrenceAt, taskId, missedSlots, createdAt) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(randomUUID(), watchId, occurrenceAt, taskId, missedSlots, now);
      return taskId;
    });
    if (taskId) this.options.runner.schedule(taskId);
  }

  /**
   * Closes an occurrence's task once its work is over: a run finished, none is in flight, and
   * no plain or form decision is open and no answer is owed. A question keeps it open, as
   * Today shows it.
   */
  finished(taskId: string): void {
    this.db
      .prepare(
        `UPDATE tasks SET state = 'done' WHERE id = ? AND state = 'open'
          AND id IN (SELECT taskId FROM watch_occurrences)
          AND EXISTS (SELECT 1 FROM runs WHERE taskId = tasks.id)
          AND NOT EXISTS (SELECT 1 FROM runs WHERE taskId = tasks.id AND state IN ('queued','running'))
          AND NOT EXISTS (SELECT 1 FROM questions WHERE taskId = tasks.id
            AND ((kind != 'native' AND status = 'open' AND dismissedAt IS NULL) OR (${owedAnswers})))`,
      )
      .run(taskId);
  }

  /** Each home thread with an active watch in a persistent gap: the latest gap to begin. */
  gaps(now: number): Map<string, WatchGap> {
    const gaps = new Map<string, WatchGap>();
    for (const watch of this.db
      .prepare("SELECT * FROM watches WHERE state = 'active'")
      .all() as unknown as WatchRow[]) {
      const since = gapSince(watch, this.occurrences(watch.id), now);
      const prior = gaps.get(watch.homeThreadId);
      if (since !== null && (!prior || since > prior.since))
        gaps.set(watch.homeThreadId, { watchId: watch.id, since });
    }
    return gaps;
  }

  /** Every watch, newest first, each with its latest occurrences. */
  async list(access: AssistantAccess): Promise<AssistantWatchListResponse> {
    const now = this.options.now();
    const rows = this.db
      .prepare("SELECT * FROM watches ORDER BY createdAt DESC, rowid DESC")
      .all() as unknown as WatchRow[];
    return validated(assistantWatchListResponseSchema, {
      apiVersion: assistantApiVersion,
      watches: await Promise.all(
        rows.map(async (row) => {
          const shown = await this.shownWatch(row, access, now);
          return {
            ...shown,
            occurrences: shown.occurrences.slice(0, listedOccurrences),
          };
        }),
      ),
    });
  }

  /** One watch with every occurrence and its context. */
  async read(
    watchId: string,
    access: AssistantAccess,
  ): Promise<AssistantWatchResponse> {
    const row = this.row(watchId);
    const links = watchLinks(this.db, watchId);
    const watch = await this.shownWatch(row, access, this.options.now());
    return validated(assistantWatchResponseSchema, {
      apiVersion: assistantApiVersion,
      watch: {
        ...watch,
        context: {
          wiki: { status: this.options.runner.wiki().status },
          links: await Promise.all(
            links.map(async (link) => {
              const target = await this.options.assistant.linkedThread(
                link.targetThreadId,
                "watch",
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
            }),
          ),
        },
      },
    });
  }

  /** Creates an active watch for a thread, created by the operator; its first slot is one interval away. */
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
        const id = randomUUID(),
          now = this.options.now();
        this.db
          .prepare(
            "INSERT INTO watches (id, homeThreadId, instruction, intervalMinutes, state, createdBy, revision, nextDueAt, createdAt, removedAt) VALUES (?, ?, ?, ?, 'active', 'operator', 1, ?, ?, NULL)",
          )
          .run(
            id,
            request.homeThreadId,
            request.instruction,
            request.intervalMinutes,
            now + request.intervalMinutes * 60_000,
            now,
          );
        return { watchId: id };
      },
    );
    return {
      created: applied,
      response: await this.shown(result.watchId ?? "", access),
    };
  }

  /**
   * Edits, pauses or resumes a watch at `revision`. A changed interval, or resuming, moves the
   * next slot to one interval after the latest occurrence, or now if that has passed.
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
        const intervalMinutes =
          request.intervalMinutes ?? watch.intervalMinutes;
        const state = request.state ?? watch.state;
        const rescheduled =
          (watch.state === "paused" && state === "active") ||
          intervalMinutes !== watch.intervalMinutes;
        this.db
          .prepare(
            "UPDATE watches SET instruction = ?, intervalMinutes = ?, state = ?, nextDueAt = ?, revision = revision + 1 WHERE id = ?",
          )
          .run(
            request.instruction ?? watch.instruction,
            intervalMinutes,
            state,
            rescheduled
              ? this.nextDue(watchId, intervalMinutes, now)
              : watch.nextDueAt,
            watchId,
          );
        return { watchId };
      },
    );
    return this.shown(watchId, access);
  }

  /**
   * Removes a watch for good: it never runs again and its pending occurrences are cancelled.
   * Every occurrence, task and message is kept.
   */
  async remove(
    watchId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<AssistantWatchResponse> {
    const request = assistantWatchRemoveSchema.parse(input);
    const { applied } = receipted(
      this.db,
      this.options.now,
      request.commandId,
      { watchId, action: "watch-remove", request },
      authorized,
      () => {
        this.current(watchId, request.revision);
        this.db
          .prepare(
            "UPDATE watches SET state = 'removed', removedAt = ?, revision = revision + 1 WHERE id = ?",
          )
          .run(this.options.now(), watchId);
        this.db
          .prepare(
            "UPDATE tasks SET state = 'cancelled' WHERE state = 'open' AND id IN (SELECT taskId FROM watch_occurrences WHERE watchId = ?)",
          )
          .run(watchId);
        return { watchId };
      },
    );
    if (applied) this.release(watchId);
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
    const { applied } = receipted(
      this.db,
      this.options.now,
      request.commandId,
      { watchId, occurrenceId, action: "watch-cancel", request },
      authorized,
      () => {
        this.row(watchId);
        const occurrence = this.db
          .prepare(
            "SELECT taskId FROM watch_occurrences WHERE id = ? AND watchId = ?",
          )
          .get(occurrenceId, watchId) as { taskId: string } | undefined;
        if (!occurrence) throw new ApiError(404, "not-found");
        const changed = this.db
          .prepare(
            "UPDATE tasks SET state = 'cancelled' WHERE id = ? AND state = 'open'",
          )
          .run(occurrence.taskId).changes;
        // Only a pending occurrence can be cancelled.
        if (Number(changed) !== 1) throw new ApiError(409, "conflict");
        return { occurrenceId };
      },
    );
    if (applied) this.release(watchId);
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

  /** Lets turns waiting on a native question of a cancelled occurrence go on without an answer. */
  private release(watchId: string): void {
    for (const { id } of this.db
      .prepare(
        `SELECT q.id FROM questions q JOIN watch_occurrences o ON o.taskId = q.taskId
        WHERE o.watchId = ? AND q.kind = 'native' AND q.status = 'open'`,
      )
      .all(watchId) as { id: string }[])
      this.options.runner.releaseNative(id, "Cancelled");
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

  private occurrences(watchId: string): OccurrenceRow[] {
    return this.db
      .prepare(
        `SELECT o.id, o.occurrenceAt, o.missedSlots, o.taskId, o.createdAt,
          t.state AS taskState, r.state AS runState, r.finishedAt
        FROM watch_occurrences o JOIN tasks t ON t.id = o.taskId
        LEFT JOIN runs r ON r.rowid = (SELECT MAX(rowid) FROM runs WHERE taskId = o.taskId)
        WHERE o.watchId = ? ORDER BY o.occurrenceAt DESC, o.rowid DESC`,
      )
      .all(watchId) as unknown as OccurrenceRow[];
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
    now: number,
  ): Promise<AssistantWatch> {
    const occurrences = this.occurrences(row.id);
    // Exclusions are the installation's: a watch has no task of its own to name.
    const excluded = await access.exclusions(row.id);
    const instruction = excluded && sanitizeText(row.instruction, excluded);
    const home = await this.options.assistant.linkedThread(
      row.homeThreadId,
      "watch",
      access,
    );
    const since = gapSince(row, occurrences, now);
    return {
      id: row.id,
      homeThreadId: row.homeThreadId,
      homeThreadTitle: home.title,
      instruction:
        instruction !== undefined && instruction.length <= assistantTextLimit
          ? instruction
          : null,
      intervalMinutes: row.intervalMinutes,
      state: row.state,
      createdBy: row.createdBy,
      revision: row.revision,
      nextDueAt: row.state === "active" ? row.nextDueAt : null,
      createdAt: row.createdAt,
      removedAt: row.removedAt,
      gap: since === null ? null : { since },
      occurrences: occurrences.map((o) => ({
        id: o.id,
        occurrenceAt: o.occurrenceAt,
        missedSlots: o.missedSlots,
        taskId: o.taskId,
        outcome: outcomeOf(o),
        createdAt: o.createdAt,
        finishedAt:
          o.runState === "done" || o.runState === "failed"
            ? o.finishedAt
            : null,
      })),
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
 * When an active watch's persistent gap began, or null when it has none: its latest 3
 * occurrences since its last quiet one, cancelled ones aside, each failed or still pending a
 * whole interval after it started. Each counts from the earlier of the two, so the start is
 * fixed while the gap holds; one quiet occurrence clears it. Missed slots never count, so
 * sleep or downtime alone is no gap.
 */
function gapSince(
  watch: WatchRow,
  occurrences: readonly OccurrenceRow[],
  now: number,
): number | null {
  if (watch.state !== "active") return null;
  const interval = watch.intervalMinutes * 60_000;
  // When each unsuccessful occurrence became so, newest first.
  const misses: number[] = [];
  for (const o of occurrences) {
    const outcome = outcomeOf(o);
    if (outcome === "quiet") break;
    const overran = o.createdAt + interval;
    if (outcome === "failed")
      misses.push(Math.min(o.finishedAt ?? overran, overran));
    else if (outcome === "pending" && now >= overran) misses.push(overran);
  }
  return misses.length < gapAfter ? null : Math.max(...misses.slice(-gapAfter));
}
