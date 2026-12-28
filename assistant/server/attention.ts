import {
  type AssistantAppAlertsResponse,
  assistantApiVersion,
  assistantAppAlertsRequestSchema,
} from "./contracts.js";
import { type Database, transaction } from "./db.js";
import { dailySlot, offsetAt } from "./local-time.js";
import {
  loadOrCreateVapidKeys,
  type PushTransport,
  pushRequest,
  type VapidKeys,
} from "./push.js";

/** The operator's routine gap between checks when `config.json` sets none. */
export const defaultCheckIntervalMinutes = 240;
const evaluateEveryMs = 30_000;
const dayMs = 24 * 60 * 60_000;
const sendTimeoutMs = 10_000;
/** How long after a poll the Mac app counts as somewhere to send an alert; hidden, it polls every 30 s. */
const appPollingMs = 2 * 60_000;
/** Every alert's title: it names no thread, decision or content. */
export const alertTitle = "A decision needs you soon";

/** Whether a snooze ending at `until` is in force at `now`. */
export const snoozing = (until: number | null, now: number) =>
  until !== null && until > now;

/**
 * Whether a thread has a row in the Inbox: no snooze is in force, and it is not archived, or
 * since it was archived a persistent gap of a watch homed there began (`gapSince`) or a finding
 * task in it asked a decision not withdrawn (`findingAskedAt`, the latest one's creation, read
 * only when nothing else decides). Archiving again, or the gap clearing, hides it again. The one place Inbox visibility is decided, so
 * later rules extend it here.
 */
export function inboxVisible(
  thread: { archivedAt: number | null; snoozedUntil: number | null },
  now: number,
  gapSince: number | null = null,
  findingAskedAt: () => number | null = () => null,
): boolean {
  const since = (at: number | null) =>
    at !== null && thread.archivedAt !== null && at > thread.archivedAt;
  return (
    !snoozing(thread.snoozedUntil, now) &&
    (thread.archivedAt === null || since(gapSince) || since(findingAskedAt()))
  );
}

/** An open decision's attention state: its own and its thread's snooze, and its deadline. */
export interface Attended {
  snoozedUntil: number | null;
  threadSnoozedUntil: number | null;
  deadline: number | null;
  preparationMs: number;
}

/** When a snooze covering the decision ends (the later of the two), or null when none does. */
export function wakesAt(
  decision: Pick<Attended, "snoozedUntil" | "threadSnoozedUntil">,
  now: number,
): number | null {
  const covering = [decision.snoozedUntil, decision.threadSnoozedUntil].filter(
    (until): until is number => snoozing(until, now),
  );
  return covering.length ? Math.max(...covering) : null;
}

/**
 * The operator's local check-in times: `weekdays` Monday to Friday, `weekends` on Saturday and
 * Sunday (the weekday times when omitted, none when empty), in `timeZone` (the system's when omitted).
 */
export interface CheckIns {
  weekdays: string[];
  weekends?: string[] | undefined;
  timeZone?: string | undefined;
}

/** The earliest check-in strictly after `now`; `weekdays` is never empty, so eight days find one. */
export function nextCheckIn(now: number, checkIns: CheckIns): number {
  const zone =
    checkIns.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const local = now + offsetAt(now, zone);
  const today = local - (((local % dayMs) + dayMs) % dayMs);
  for (let i = 0; i < 8; i++) {
    const date = today + i * dayMs;
    const weekend = [0, 6].includes(new Date(date).getUTCDay());
    const next = (
      weekend ? (checkIns.weekends ?? checkIns.weekdays) : checkIns.weekdays
    )
      .map((time) => dailySlot(date, time, zone))
      .filter((slot) => slot > now);
    if (next.length) return Math.min(...next);
  }
  throw new Error("no check-in found within eight days");
}

/** The operator's next routine check: the configured check-in, else `now` plus the interval. */
export const nextCheck = (
  now: number,
  checkIntervalMs: number,
  nextCheckInAt?: (now: number) => number | null,
) => nextCheckInAt?.(now) ?? now + checkIntervalMs;

/**
 * Whether an open decision is at risk: it has a deadline, and the operator's next look at it
 * (`nextCheck`, their next routine check, or the end of a snooze covering it, whichever is later)
 * comes no earlier than the deadline less its preparation time. A passed deadline stays at risk.
 */
export function atRisk(
  decision: Attended,
  now: number,
  nextCheck: number,
): boolean {
  if (decision.deadline === null) return false;
  return (
    Math.max(nextCheck, wakesAt(decision, now) ?? now) >=
    decision.deadline - decision.preparationMs
  );
}

/** The same-origin page an alert opens: the decision in its thread. */
export const alertLink = (threadId: string, decisionId: string) =>
  `/threads/${threadId}?decision=${decisionId}`;

export interface AttentionOptions {
  db: Database;
  now: () => number;
  checkIntervalMs: () => number;
  /** The next configured check-in after `now`, or null when none is configured. */
  nextCheckIn?: (now: number) => number | null;
  /** `config.json`'s `attention.vapidSubject`; push is unconfigured while undefined. */
  vapidSubject: () => string | undefined;
  /** The VAPID key file, created on first use. */
  keyFile: string;
  transport: PushTransport;
}

interface Risk extends Attended {
  id: string;
  threadId: string;
  deadline: number;
}

/**
 * Alerts the operator's push subscriptions, and the Mac app while it polls (`appAlerts`), once
 * for each decision that becomes at risk. Each
 * risk (decision, deadline, preparation time) is recorded in `alerts` before anything is sent,
 * so an unchanged risk alerts at most once, across restarts too; a changed deadline or
 * preparation time is a new risk. Evaluations run one at a time, against the clock each time.
 * With neither a subscription that can be pushed to nor a polling app, nothing is sent or
 * recorded, so a risk still open once there is one alerts then. A decision asked through a credential whose delivery is not
 * Time-Sensitive is neither sent nor recorded, so it waits in Today for the check-in, and alerts
 * once the credential is set back to Time-Sensitive while it is still at risk. A Notice never
 * alerts, whatever its credential's delivery.
 */
export class Attention {
  private queue: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private keys: Promise<VapidKeys> | undefined;
  private stopped = false;
  /** When the Mac app last polled. In memory: after a restart its next poll says so again. */
  private appPolledAt: number | null = null;

  constructor(private readonly options: AttentionOptions) {}

  /** The VAPID public key browsers subscribe with; null, touching no key file, while unconfigured. */
  async publicKey(): Promise<string | null> {
    if (this.options.vapidSubject() === undefined) return null;
    return (await this.vapid()).publicKey;
  }

  private appPolls(): boolean {
    return (
      this.appPolledAt !== null &&
      this.options.now() - this.appPolledAt < appPollingMs
    );
  }

  /**
   * The Mac app's poll: it counts as somewhere to send an alert until it stops polling, and reads
   * the alerts recorded after `after` whose question still waits with the same risk. Without
   * `after`, or with one this database never gave, it reads only the cursor, never the history.
   */
  appAlerts(
    input: unknown,
    authorized: () => void,
  ): AssistantAppAlertsResponse {
    const { after } = assistantAppAlertsRequestSchema.parse(input);
    authorized();
    const { db } = this.options;
    const polled = this.appPolls();
    const now = this.options.now();
    this.appPolledAt = now;
    const { cursor } = db
      .prepare("SELECT COALESCE(MAX(rowid), 0) AS cursor FROM alerts")
      .get() as { cursor: number };
    const rows = db
      .prepare(
        `SELECT q.id, t.threadId FROM alerts a JOIN questions q ON q.id = a.decisionId
          JOIN tasks t ON t.id = q.taskId
        WHERE a.rowid > ? AND a.deadline = q.deadline AND a.preparationMs = q.preparationMs
          AND q.status = 'open' AND q.dismissedAt IS NULL
          AND (q.expiresAt IS NULL OR q.expiresAt > ?) AND t.state = 'open'
        ORDER BY a.rowid`,
      )
      .all(after ?? cursor, now) as { id: string; threadId: string }[];
    // As for a new subscription: a risk found while there was no one to alert alerts now.
    if (!polled) void this.evaluate();
    return {
      apiVersion: assistantApiVersion,
      cursor,
      alerts: rows.map(({ id, threadId }) => ({
        id,
        title: alertTitle,
        path: alertLink(threadId, id),
      })),
    };
  }

  /** Evaluates now and every 30 seconds until `stop`. */
  start(): void {
    void this.evaluate();
    this.timer = setInterval(() => void this.evaluate(), evaluateEveryMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.queue;
  }

  /** Queues an evaluation; resolves once it and every earlier one have sent their alerts. */
  evaluate(): Promise<void> {
    if (this.stopped) return this.queue;
    this.queue = this.queue.then(() =>
      this.alert().catch(() =>
        console.warn("cab-assistant: attention evaluation failed"),
      ),
    );
    return this.queue;
  }

  private vapid(): Promise<VapidKeys> {
    this.keys ??= loadOrCreateVapidKeys(this.options.keyFile).catch(
      (error: unknown) => {
        this.keys = undefined;
        throw error;
      },
    );
    return this.keys;
  }

  private async alert(): Promise<void> {
    const { db } = this.options;
    const active = () =>
      db
        .prepare(
          "SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE revokedAt IS NULL ORDER BY createdAt, endpoint",
        )
        .all() as {
        endpoint: string;
        p256dh: string;
        auth: string;
      }[];
    // Unconfigured, or with no one to push to, the key file is not touched. Keys that can't be
    // read stop only the push, never the app's alert.
    const keys =
      this.options.vapidSubject() !== undefined && active().length
        ? await this.vapid().catch((error: unknown) => {
            if (!this.appPolls()) throw error;
            console.warn("cab-assistant: push keys could not be read");
            return undefined;
          })
        : undefined;
    // Read once after the last await, so a subject removed while the keys loaded pushes
    // nothing, and every send of this evaluation signs with the same subject.
    const subject = this.options.vapidSubject();
    const now = this.options.now(),
      next = nextCheck(
        now,
        this.options.checkIntervalMs(),
        this.options.nextCheckIn,
      );
    const { fresh, subscriptions } = transaction(db, () => {
      const subscriptions =
        keys !== undefined && subject !== undefined ? active() : [];
      // With no one to alert, nothing is recorded: a later subscription still gets the alert.
      if (!subscriptions.length && !this.appPolls())
        return { fresh: [], subscriptions };
      const open = db
        .prepare(
          `SELECT q.id, t.threadId, q.deadline, q.preparationMs, q.snoozedUntil,
            th.snoozedUntil AS threadSnoozedUntil
          FROM questions q JOIN tasks t ON t.id = q.taskId JOIN threads th ON th.id = t.threadId
            LEFT JOIN outside_tasks o ON o.taskId = q.taskId
            LEFT JOIN credentials c ON c.id = o.credentialId
          WHERE (o.notice IS NULL OR o.notice = 0)
            AND (c.delivery IS NULL OR c.delivery = 'time-sensitive') AND q.deadline IS NOT NULL AND q.status = 'open' AND q.dismissedAt IS NULL
            AND (q.expiresAt IS NULL OR q.expiresAt > ?)
            AND t.state = 'open' AND q.kind != 'native'
            AND NOT EXISTS (SELECT 1 FROM alerts a WHERE a.decisionId = q.id
              AND a.deadline = q.deadline AND a.preparationMs = q.preparationMs)
          ORDER BY q.createdAt, q.rowid`,
        )
        .all(now) as unknown as Risk[];
      const record = db.prepare(
        "INSERT INTO alerts (decisionId, deadline, preparationMs, createdAt) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
      );
      const fresh = open.filter(
        (risk) =>
          atRisk(risk, now, next) &&
          Number(
            record.run(risk.id, risk.deadline, risk.preparationMs, now).changes,
          ) === 1,
      );
      return { fresh, subscriptions };
    });
    if (keys === undefined || subject === undefined) return;
    // Nothing is awaited between reading the subscriptions and starting the sends, so a
    // subscription revoked before then is not sent to. Every send settles before the next
    // evaluation or `stop`, so nothing writes after the service closes.
    await Promise.allSettled(
      fresh.flatMap((risk) =>
        subscriptions.map(async (subscription) => {
          const status = await this.options.transport(
            pushRequest(
              subscription,
              JSON.stringify({
                title: alertTitle,
                url: alertLink(risk.threadId, risk.id),
              }),
              keys,
              now,
              subject,
            ),
            AbortSignal.timeout(sendTimeoutMs),
          );
          // The push service no longer knows these keys; a renewal since then keeps its new ones.
          if (status === 404 || status === 410)
            db.prepare(
              "UPDATE push_subscriptions SET revokedAt = ? WHERE endpoint = ? AND revokedAt IS NULL AND p256dh = ? AND auth = ?",
            ).run(
              this.options.now(),
              subscription.endpoint,
              subscription.p256dh,
              subscription.auth,
            );
        }),
      ),
    );
  }
}
