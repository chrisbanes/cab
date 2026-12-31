import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  type ApiErrorCode,
  type AssistantDecision,
  type AssistantDecisionListResponse,
  type AssistantDecisionResponse,
  type AssistantInboxResponse,
  type AssistantNextStep,
  type AssistantPinResponse,
  type AssistantPushListResponse,
  type AssistantPushSubscriptionResponse,
  type AssistantSearchResponse,
  type AssistantThreadResponse,
  type AssistantTodayResponse,
  assistantApiVersion,
  assistantContextLinkCreateSchema,
  assistantContextLinkRevokeSchema,
  assistantDecisionAnswerSchema,
  assistantDecisionDismissSchema,
  assistantDecisionListQuerySchema,
  assistantDecisionListResponseSchema,
  assistantDecisionResponseSchema,
  assistantInboxResponseSchema,
  assistantOutsideDecisionCreateSchema,
  assistantOutsideDecisionUpdateSchema,
  assistantOutsideDecisionWithdrawSchema,
  holdsUpSchema,
  stoppedSchema,
  assistantPinResponseSchema,
  assistantPinSchema,
  assistantPushSubscribeSchema,
  assistantPushEndpointSchema,
  assistantPushListResponseSchema,
  assistantPushListSchema,
  assistantPushSubscriptionIdSchema,
  assistantPushSubscriptionResponseSchema,
  assistantSearchExcerptLimit,
  assistantSearchResponseSchema,
  assistantSearchResultLimit,
  assistantDecisionSnoozeSchema,
  assistantSnoozeSchema,
  assistantTaskMoveSchema,
  assistantTextLimit,
  assistantThreadCommandSchema,
  assistantThreadResponseSchema,
  assistantThreadStartSchema,
  assistantTodayResponseSchema,
  type AssistantOutsideDecisionCreateInput,
  type AssistantRepositoryTasks,
  type OutsideSource,
  outsideSourceSchema,
} from "./contracts.js";
import { CredentialStore } from "./credentials.js";
import {
  atRisk,
  defaultCheckIntervalMinutes,
  inboxVisible,
  nextCheck,
  snoozing,
  wakesAt,
} from "./attention.js";
import {
  type ContextLifetime,
  type QuotedLifetime,
  effectiveLifetimes,
  liveLinks,
  quotedLink,
  type Withheld,
} from "./context.js";
import { type Database, lastSequence, transaction } from "./db.js";
import { liveSteps, owedSteps } from "./next-steps.js";
import { enqueueReply, storedReply } from "./replies.js";
import { createdByRun } from "./origins.js";
import {
  blockStrings,
  insertOutsideDecision,
  updateOutsideDecision,
  outsideQuestion,
  type OutsideQuestion,
  outsideThread,
  outsideTimes,
  shownSource,
  sourceStrings,
} from "./outside.js";
import {
  type Evidence,
  evidenceSchema,
  nativeQuestionAnswers,
  nativeQuestionForm,
  type QuestionAnswers,
  questionAnswersSchema,
  type QuestionForm,
  questionFormSchema,
  refusalIssues,
  structuredQuestionSetSchema,
  validateQuestionAnswers,
} from "./questions.js";
import {
  canonicalEndpoint,
  InvalidSubscription,
  validateSubscription,
} from "./push.js";
import {
  answerStrings,
  evidenceStrings,
  formStrings,
  intact,
  sanitizeText,
} from "./redaction.js";
import { owedAnswers, plainForm, type Runner } from "./runner.js";
import { actor, grantStandingInstruction } from "./standing-instructions.js";

/** At most this many browsers receive alerts at once. */
const maxPushSubscriptions = 20;

/** A refusal with its HTTP status and public error code. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    /** Says why, in place of the code's standard message; never holds a secret. */
    readonly detail?: string,
  ) {
    super(code);
  }
}

/** The task's current redaction exclusions, or undefined when they cannot be prepared safely. */
export type TaskExclusions = (
  taskId: string,
) => Promise<readonly string[] | undefined>;

/** What a caller lends the assistant for one operation. */
export interface AssistantAccess {
  exclusions: TaskExclusions;
  /** The bearer credential a command came with; absent for the operator's browser session. */
  credentialId?: string;
}

type RunStatus = "queued" | "running" | "waiting" | "done" | "failed";
type TaskStatus = RunStatus | "cancelled";

/** A question row with its task's state, as decisions are derived from it. */
interface QuestionRow {
  id: string;
  threadId: string;
  taskId: string;
  taskState: string;
  kind: "plain" | "form" | "native";
  prompt: string | null;
  form: string | null;
  request: string | null;
  withheld: number;
  status: "open" | "answered" | "cancelled";
  answers: string | null;
  revision: number;
  createdAt: number;
  /** When its outside asker last updated it in place; null until it does. */
  updatedAt: number | null;
  answeredAt: number | null;
  dismissedAt: number | null;
  cancelledAt: number | null;
  snoozedUntil: number | null;
  snoozeRevision: number;
  threadSnoozedUntil: number | null;
  deadline: number | null;
  preparationMs: number;
  /** From when it reads withdrawn, unless settled first; null when it never expires. */
  expiresAt: number | null;
  /** When the operator stopped its task; null when it was never stopped. */
  stoppedAt: number | null;
  /** Why its outside asker withdrew it, as given. */
  withdrawReason: string | null;
  /** What the agent checked, as stored JSON; null when it gave none. */
  evidence: string | null;
  /** What its outside asker said it blocks: why it is stopped, and what waits, as stored JSON. */
  stopped: string | null;
  holdsUp: string | null;
  /** The id of the option that approves the merge of its repository task; null when none does. */
  approvesMerge: string | null;
  /** The credential an agent outside cab asked it with, and that credential's name. */
  outsideCredentialId: string | null;
  outsideName: string | null;
  /** The source an outside asker named, as stored JSON; null when none. */
  outsideSource: string | null;
  /** The repository task it is about, with its repository; null without one, or once that is removed. */
  repositoryTaskId: string | null;
  repositoryName: string | null;
  /** 1 when its outside task holds a Notice, which asks nothing; null for one cab asked. */
  notice: 0 | 1 | null;
  /** The reply its settlement owes its outside asker; null when none is owed. */
  replyOutcome: "answered" | "dismissed" | "expired" | null;
  replyStatus: "pending" | "delivered" | "failed" | null;
  replyFailure: string | null;
  replyDeliveredAt: number | null;
}

/** How long an answer stays in Today's Sent, and how many it lists at most. */
const sentWindowMs = 24 * 60 * 60_000;
const sentLimit = 20;

const questionSelect = `SELECT q.id, t.threadId, q.taskId, t.state AS taskState, q.kind, q.prompt,
    q.form, q.request, q.withheld, q.status, q.answers, q.revision, q.createdAt, q.updatedAt, q.answeredAt,
    q.dismissedAt, q.cancelledAt, q.snoozedUntil, q.snoozeRevision, th.snoozedUntil AS threadSnoozedUntil,
    q.deadline, q.preparationMs, q.expiresAt, ts.stoppedAt, q.withdrawReason, q.evidence, q.stopped, q.holdsUp, q.approvesMerge, ot.credentialId AS outsideCredentialId, cr.name AS outsideName, ot.source AS outsideSource, ot.notice, ot.repositoryTaskId, rr.name AS repositoryName,
    rp.outcome AS replyOutcome, rp.status AS replyStatus, rp.failure AS replyFailure, rp.deliveredAt AS replyDeliveredAt
  FROM questions q JOIN tasks t ON t.id = q.taskId JOIN threads th ON th.id = t.threadId
  LEFT JOIN outside_tasks ot ON ot.taskId = q.taskId LEFT JOIN credentials cr ON cr.id = ot.credentialId
  LEFT JOIN repository_tasks rt ON rt.id = ot.repositoryTaskId
  LEFT JOIN repositories rr ON rr.id = rt.repositoryId AND rr.removedAt IS NULL
  LEFT JOIN replies rp ON rp.decisionId = q.id LEFT JOIN task_stops ts ON ts.taskId = q.taskId`;

/** The clock and check interval decisions are read against. */
interface Clock {
  now: number;
  /** The operator's next routine check. */
  nextCheckAt: number;
}

export interface AssistantOptions {
  now?: () => number;
  /** The operator's routine gap between checks, from `config.json`. */
  checkIntervalMs?: () => number;
  /** The next configured check-in after `now`, or null when none is configured. */
  nextCheckIn?: (now: number) => number | null;
  /** `config.json`'s `attention.vapidSubject`; browsers cannot subscribe while undefined. */
  vapidSubject?: () => string | undefined;
  /** `config.json`'s `sources.t3.webUrl`: the https origin T3 serves its threads at, if any. */
  t3WebUrl?: () => string | undefined;
  /** A snooze or push subscription changed: attention needs evaluating. */
  attentionChanged?: () => void;
  /** A decision was answered or dismissed: a reply may be owed. Must not wait for delivery. */
  settled?: () => void;
  /** A decision was dismissed, or its dismissal replayed: its task may have no work left to settle. */
  dismissed?: (taskId: string) => void;
  /** Each home thread with an active watch in a persistent gap: which watch, and since when. */
  watchGaps?: () => ReadonlyMap<string, WatchGap>;
  /** The repositories the operator added, with their tasks. */
  repositories?: (
    access: AssistantAccess,
  ) => Promise<AssistantRepositoryTasks[]>;
}

/** A watch's persistent gap, as its home thread's Inbox row carries it. */
export interface WatchGap {
  watchId: string;
  since: number;
}

/** A decision's question as shown: its kind, form and recorded answers. */
interface Shown {
  source: "plain" | "form" | "native";
  form: QuestionForm | null;
  answers: QuestionAnswers | null;
  evidence: Evidence;
  /** What its outside asker said it blocks; null when not given or withheld. */
  stopped: string | null;
  holdsUp: string[] | null;
  approvesMerge?: string;
  /** Its outside asker's withdrawal reason when it can be shown safely, else null. */
  withdrawReason: string | null;
  /** The source its outside asker named, when it can be shown safely. */
  outsideSource?: AssistantDecision["source"];
  /** The repository task it is about, when its repository's name can be shown safely. */
  repositoryTask?: AssistantDecision["repositoryTask"];
  /** The reply its outside asker is owed, when one is. */
  reply?: AssistantDecision["reply"];
}

/** What a decision command's receipt records: its decision and the question revision it applied to. */
const receiptSchema = z
  .object({ decisionId: z.uuid(), revision: z.number().int().positive() })
  .strict();

/**
 * The operations behind assistant API v1 (ADR-1041, ADR-1042): start a subject thread, follow
 * it up, read it, list threads, Today, and answer or dismiss decisions. Clients reach storage and
 * execution only through these.
 */
export class Assistant {
  readonly now: () => number;

  constructor(
    private readonly db: Database,
    private readonly runner: Runner,
    private readonly options: AssistantOptions = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  private clock(): Clock {
    const now = this.now();
    return {
      now,
      nextCheckAt: nextCheck(
        now,
        this.options.checkIntervalMs?.() ??
          defaultCheckIntervalMinutes * 60_000,
        this.options.nextCheckIn,
      ),
    };
  }

  /**
   * Starts a thread with one task. The command id keys the thread, its first message and its
   * task in one transaction, so a replay returns the same thread and a crash leaves everything
   * or nothing. `authorized` checks the caller's authority inside that write transaction.
   */
  start(
    input: unknown,
    access: AssistantAccess,
    authorized: () => void = () => {},
  ): Promise<{ created: boolean; response: AssistantThreadResponse }> {
    return this.message(undefined, input, access, authorized);
  }

  /**
   * Adds an operator message to a thread. Each message starts its own task, with a fresh agent
   * session, so it never changes the status of the thread's other tasks. Keyed like `start`.
   */
  followUp(
    threadId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void = () => {},
  ): Promise<{ created: boolean; response: AssistantThreadResponse }> {
    return this.message(threadId, input, access, authorized);
  }

  /** Records an operator message and the task it starts: in a new thread, or in `existing`. */
  private async message(
    existing: string | undefined,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<{ created: boolean; response: AssistantThreadResponse }> {
    // Recovery records the replies a crash left unrecorded: a message before it would precede them.
    if (!this.runner.recovered) throw new ApiError(503, "unavailable");
    const { commandId, text, context } =
      assistantThreadStartSchema.parse(input);
    if (context?.some((entry) => entry.threadId === existing))
      throw new ApiError(400, "invalid-input");
    const payloadHash = digest(
      existing === undefined
        ? { text, context }
        : { threadId: existing, text, context },
    );
    const prior = this.db
      .prepare(
        // The thread the command put its message in, though its task may have moved since.
        `SELECT COALESCE(
            (SELECT fromThreadId FROM task_moves WHERE taskId = m.taskId ORDER BY rowid LIMIT 1),
            m.threadId) AS threadId, m.payloadHash
          FROM messages m WHERE m.commandId = ?`,
      )
      .get(commandId) as { threadId: string; payloadHash: string } | undefined;
    if (prior) {
      if (prior.payloadHash !== payloadHash)
        throw new ApiError(409, "conflict");
      return {
        created: false,
        response: await this.shown(prior.threadId, access),
      };
    }
    const threadId = existing ?? randomUUID(),
      now = this.now();
    const taskId = transaction(this.db, () => {
      authorized();
      // A start and the commands in `receipts` share one key space.
      if (
        this.db
          .prepare("SELECT 1 FROM receipts WHERE commandId = ?")
          .get(commandId)
      )
        throw new ApiError(409, "conflict");
      if (existing === undefined)
        this.db
          .prepare(
            "INSERT INTO threads (id, title, createdAt) VALUES (?, ?, ?)",
          )
          .run(threadId, taskTitle(text), now);
      else this.existingThread(existing);
      const taskId = insertTask(this.db, {
        threadId,
        text,
        commandId,
        payloadHash,
        now,
      });
      for (const entry of context ?? [])
        this.insertLink(threadId, entry.threadId, entry.lifetime, taskId);
      return taskId;
    });
    this.runner.schedule(taskId);
    return { created: true, response: await this.shown(threadId, access) };
  }

  /**
   * Links another thread to this one's runs. A request link binds to the thread's latest open
   * task, so it ends with that request; a thread link is kept until revoked. `commandId` keys the
   * whole request in `receipts`, so a replay links nothing more.
   */
  async link(
    threadId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<{ created: boolean; response: AssistantThreadResponse }> {
    const request = assistantContextLinkCreateSchema.parse(input);
    // A link kept for the thread binds to no task.
    if (request.lifetime === "thread" && request.taskId !== undefined)
      throw new ApiError(400, "invalid-input");
    const created = this.receipted(
      request.commandId,
      { threadId, action: "link", request },
      authorized,
      () => {
        this.existingThread(threadId);
        if (request.threadId === threadId)
          throw new ApiError(400, "invalid-input");
        const task = this.requestTask(threadId);
        // A request link meant for another task, or with none to bind to, would land elsewhere.
        if (
          request.lifetime === "request" &&
          (!task || (request.taskId !== undefined && request.taskId !== task))
        )
          throw new ApiError(409, "conflict");
        return {
          linkId: this.insertLink(
            threadId,
            request.threadId,
            request.lifetime,
            task,
          ),
        };
      },
    );
    return { created, response: await this.shown(threadId, access) };
  }

  /** Revokes a link: no later run gets it. The row is kept for audit; a replay changes nothing. */
  async unlink(
    threadId: string,
    linkId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<AssistantThreadResponse> {
    const request = assistantContextLinkRevokeSchema.parse(input);
    this.receipted(
      request.commandId,
      { threadId, linkId, action: "revoke", request },
      authorized,
      () => {
        this.existingThread(threadId);
        if (
          !this.db
            .prepare(
              "SELECT 1 FROM context_links WHERE id = ? AND threadId = ?",
            )
            .get(linkId, threadId)
        )
          throw new ApiError(404, "not-found");
        this.db
          .prepare(
            "UPDATE context_links SET revokedAt = ? WHERE id = ? AND revokedAt IS NULL",
          )
          .run(this.now(), linkId);
        return { linkId };
      },
    );
    return this.shown(threadId, access);
  }

  /**
   * Moves a task, with its messages and live request links, from `threadId` to another thread
   * or a new top-level one; its runs, decisions and origin follow it through the task. The
   * source keeps a moved-to entry where the task was, the destination a moved-from entry.
   * Keyed in `receipts`, so a replay moves nothing more and returns the same source thread.
   * Every refusal is checked in the write transaction, so it writes nothing.
   */
  async moveTask(
    threadId: string,
    taskId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<AssistantThreadResponse> {
    const request = assistantTaskMoveSchema.parse(input);
    this.receipted(
      request.commandId,
      { threadId, taskId, action: "move", request },
      authorized,
      () => {
        // An unknown thread holds no task, so this is its 404 too.
        if (
          !this.db
            .prepare("SELECT 1 FROM tasks WHERE id = ? AND threadId = ?")
            .get(taskId, threadId)
        )
          throw new ApiError(404, "not-found");
        const to = "threadId" in request.to ? request.to.threadId : null;
        if (to === threadId) throw new ApiError(400, "invalid-input");
        if (to !== null) this.existingThread(to);
        if (
          request.revision !== this.contextRevision(threadId) ||
          // A run in flight would reply into the thread it started from; a watch occurrence's
          // task keeps its home thread's run history; an outside task has no message to move.
          this.db
            .prepare(
              `SELECT 1 FROM runs WHERE taskId = ?1 AND state IN ('queued','running')
              UNION ALL SELECT 1 FROM watch_occurrences WHERE taskId = ?1
              UNION ALL SELECT 1 FROM outside_tasks WHERE taskId = ?1`,
            )
            .get(taskId)
        )
          throw new ApiError(409, "conflict");
        const now = this.now();
        const destination = to ?? randomUUID();
        if (to === null) {
          const first = this.db
            .prepare(
              "SELECT text FROM messages WHERE taskId = ? AND author = 'operator' ORDER BY sequence LIMIT 1",
            )
            .get(taskId) as { text: string };
          this.db
            .prepare(
              "INSERT INTO threads (id, title, createdAt) VALUES (?, ?, ?)",
            )
            .run(destination, taskTitle(first.text), now);
        }
        const messages = this.db
          .prepare(
            "SELECT id, sequence FROM messages WHERE taskId = ? ORDER BY sequence",
          )
          .all(taskId) as { id: string; sequence: number }[];
        const { last } = this.db
          .prepare(`SELECT ${lastSequence("?")} AS last`)
          .get(destination, destination) as { last: number };
        const rehome = this.db.prepare(
          "UPDATE messages SET threadId = ?, sequence = ? WHERE id = ?",
        );
        for (const [i, message] of messages.entries())
          rehome.run(destination, last + 1 + i, message.id);
        this.db
          .prepare("UPDATE tasks SET threadId = ? WHERE id = ?")
          .run(destination, taskId);
        // A request link to the destination would link the thread to itself: its content is
        // now the task's own thread. Revoked links stay where they were, for audit.
        this.db
          .prepare(
            "UPDATE context_links SET revokedAt = ? WHERE taskId = ? AND threadId = ? AND targetThreadId = ? AND revokedAt IS NULL",
          )
          .run(now, taskId, threadId, destination);
        const movedLinks = Number(
          this.db
            .prepare(
              "UPDATE context_links SET threadId = ? WHERE taskId = ? AND threadId = ? AND revokedAt IS NULL",
            )
            .run(destination, taskId, threadId).changes,
        );
        const moveId = randomUUID();
        this.db
          .prepare(
            "INSERT INTO task_moves (id, taskId, fromThreadId, toThreadId, fromSequence, movedLinks, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            moveId,
            taskId,
            threadId,
            destination,
            messages[0]!.sequence,
            movedLinks,
            now,
          );
        return { moveId, threadId: destination };
      },
    );
    return this.shown(threadId, access);
  }

  /**
   * Stops a task in `threadId` whose run is queued or running, that has no run yet, or that is
   * owed an answer no run has carried yet: it closes
   * as cancelled with a stop record, a watch occurrence's task as cancelled too, and after commit
   * its turn is interrupted. A task with nothing in flight is left as it is. Keyed in `receipts`,
   * so a replay stops nothing more and returns the thread.
   */
  async stopTask(
    threadId: string,
    taskId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<AssistantThreadResponse> {
    const request = assistantThreadCommandSchema.parse(input);
    // Only a stop that closed the task interrupts: a turn of a task closed otherwise keeps going.
    let stopped = false;
    this.receipted(
      request.commandId,
      { threadId, taskId, action: "stop", request },
      authorized,
      () => {
        // An unknown thread holds no task, so this is its 404 too.
        const task = this.db
          .prepare("SELECT state FROM tasks WHERE id = ? AND threadId = ?")
          .get(taskId, threadId) as { state: string } | undefined;
        if (!task) throw new ApiError(404, "not-found");
        const stoppable =
          task.state === "open" &&
          !!this.db
            .prepare(
              `SELECT 1 WHERE EXISTS (SELECT 1 FROM runs WHERE taskId = ?1 AND state IN ('queued','running'))
                OR NOT EXISTS (SELECT 1 FROM runs WHERE taskId = ?1)
                OR EXISTS (SELECT 1 FROM questions WHERE taskId = ?1 AND ${owedAnswers})
                OR EXISTS (SELECT 1 FROM next_steps s JOIN runs r ON r.id = s.runId WHERE r.taskId = ?1 AND ${owedSteps})`,
            )
            .get(taskId);
        if (!stoppable) return {};
        const now = this.now();
        const inFlight = this.db
          .prepare(
            "SELECT id FROM runs WHERE taskId = ? AND state IN ('queued','running') ORDER BY rowid DESC LIMIT 1",
          )
          .get(taskId) as { id: string } | undefined;
        this.db
          .prepare("UPDATE tasks SET state = 'cancelled' WHERE id = ?")
          .run(taskId);
        this.db
          .prepare(
            "INSERT INTO task_stops (taskId, threadId, commandId, stoppedAt, runId) VALUES (?, ?, ?, ?, ?)",
          )
          .run(taskId, threadId, request.commandId, now, inFlight?.id ?? null);
        this.db
          .prepare(
            "UPDATE watch_occurrences SET cancelledAt = ? WHERE taskId = ? AND cancelledAt IS NULL",
          )
          .run(now, taskId);
        stopped = true;
        return { stopped: taskId };
      },
    );
    if (stopped)
      try {
        this.runner.interrupt(taskId);
      } catch {
        console.warn(
          "cab-assistant: a stopped task's turn could not be interrupted",
        );
      }
    return this.shown(threadId, access);
  }

  /**
   * Archives or restores a thread, or snoozes it or ends its snooze. None changes its messages,
   * tasks, runs or decisions. Keyed in `receipts`, so a replay changes nothing more.
   */
  async threadCommand(
    threadId: string,
    action: "archive" | "restore" | "snooze",
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<AssistantThreadResponse> {
    const request: { commandId: string; until?: number | null } =
      action === "snooze"
        ? assistantSnoozeSchema.parse(input)
        : assistantThreadCommandSchema.parse(input);
    const applied = this.receipted(
      request.commandId,
      { threadId, action, request },
      authorized,
      () => {
        this.existingThread(threadId);
        if (request.until !== undefined) {
          const until = snoozeEnd({ until: request.until }, this.now());
          this.db
            .prepare("UPDATE threads SET snoozedUntil = ? WHERE id = ?")
            .run(until, threadId);
        } else {
          const now = this.now();
          // Archiving a thread a watch gap or a finding's decision brought back hides it again:
          // archived from now.
          const gap = this.options.watchGaps?.().get(threadId);
          this.db
            .prepare(
              "UPDATE threads SET archivedAt = CASE WHEN ? THEN CASE WHEN archivedAt IS NULL OR archivedAt < ? THEN ? ELSE archivedAt END END WHERE id = ?",
            )
            .run(
              action === "archive" ? 1 : 0,
              Math.max(gap?.since ?? -1, this.findingAskedAt(threadId) ?? -1),
              now,
              threadId,
            );
        }
        return {};
      },
    );
    if (applied && action === "snooze") this.options.attentionChanged?.();
    return this.shown(threadId, access);
  }

  /**
   * Snoozes an open decision, or ends its snooze. The snooze hides it from Today until it ends,
   * unless it becomes at risk; it never changes the decision's status, answers or revision.
   */
  async snoozeDecision(
    decisionId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<AssistantDecisionResponse> {
    const request = assistantDecisionSnoozeSchema.parse(input);
    const applied = this.receipted(
      request.commandId,
      { decisionId, action: "snooze", request },
      authorized,
      () => {
        const row = this.located(decisionId),
          now = this.now();
        if (
          this.status(row, now) !== "open" ||
          (request.expectedSnoozeRevision !== undefined &&
            request.expectedSnoozeRevision !== row.snoozeRevision)
        )
          throw new ApiError(409, "conflict");
        if (row.notice)
          throw new ApiError(
            400,
            "invalid-input",
            "A Notice can't be snoozed: it expires on its own. Dismiss it instead.",
          );
        this.db
          .prepare(
            "UPDATE questions SET snoozedUntil = ?, snoozeRevision = snoozeRevision + 1 WHERE id = ?",
          )
          .run(snoozeEnd(request, now), decisionId);
        return {};
      },
    );
    if (applied) this.options.attentionChanged?.();
    return this.disposed(decisionId, access);
  }

  /**
   * Makes this browser's push endpoint active with the keys given, or renews its keys. An
   * endpoint once revoked stays revoked: a browser subscribing afresh gets a new endpoint, so a
   * delayed subscribe for a revoked one changes nothing and answers inactive. At most 20 are
   * active at once; only a new endpoint counts against that. Safe to repeat. Refused `conflict`,
   * writing nothing, while `config.json` sets no `attention.vapidSubject`.
   */
  subscribe(
    input: unknown,
    authorized: () => void,
  ): AssistantPushSubscriptionResponse {
    const request = assistantPushSubscribeSchema.parse(input);
    if (this.options.vapidSubject?.() === undefined)
      throw new ApiError(409, "conflict");
    let subscription: ReturnType<typeof validateSubscription>;
    try {
      subscription = validateSubscription({
        endpoint: request.endpoint,
        ...request.keys,
      });
    } catch (error) {
      if (error instanceof InvalidSubscription)
        throw new ApiError(400, "invalid-input");
      throw error;
    }
    const active = transaction(this.db, () => {
      authorized();
      const known = this.db
        .prepare("SELECT revokedAt FROM push_subscriptions WHERE endpoint = ?")
        .get(subscription.endpoint) as { revokedAt: number | null } | undefined;
      if (known && known.revokedAt !== null) return false;
      if (!known) {
        const { count } = this.db
          .prepare(
            "SELECT COUNT(*) AS count FROM push_subscriptions WHERE revokedAt IS NULL",
          )
          .get() as { count: number };
        if (count >= maxPushSubscriptions) throw new ApiError(409, "conflict");
      }
      this.db
        .prepare(
          `INSERT INTO push_subscriptions (endpoint, p256dh, auth, createdAt, revokedAt)
          VALUES (?, ?, ?, ?, NULL)
          ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth`,
        )
        .run(
          subscription.endpoint,
          subscription.p256dh,
          subscription.auth,
          this.now(),
        );
      return true;
    });
    if (active) this.options.attentionChanged?.();
    return pushState(active);
  }

  /**
   * Stops alerts to this endpoint for good, recording one cab has not seen so a delayed
   * subscribe for it is refused. Safe to repeat; an endpoint that is not a push endpoint is
   * already inactive and writes nothing.
   */
  revokeSubscription(
    input: unknown,
    authorized: () => void,
  ): AssistantPushSubscriptionResponse {
    const endpoint = pushEndpointOf(input);
    if (endpoint === null) return pushState(false);
    const revoked = transaction(this.db, () => {
      authorized();
      const now = this.now();
      return Number(
        this.db
          .prepare(
            `INSERT INTO push_subscriptions (endpoint, p256dh, auth, createdAt, revokedAt) VALUES (?, '', '', ?, ?)
            ON CONFLICT(endpoint) DO UPDATE SET revokedAt = excluded.revokedAt WHERE push_subscriptions.revokedAt IS NULL`,
          )
          .run(endpoint, now, now).changes,
      );
    });
    if (revoked) this.options.attentionChanged?.();
    return pushState(false);
  }

  /** Whether alerts go to this endpoint: false once revoked here or refused by its push service. */
  subscriptionStatus(input: unknown): AssistantPushSubscriptionResponse {
    const endpoint = pushEndpointOf(input);
    return pushState(
      endpoint !== null &&
        !!this.db
          .prepare(
            "SELECT 1 FROM push_subscriptions WHERE endpoint = ? AND revokedAt IS NULL",
          )
          .get(endpoint),
    );
  }

  /** The browsers alerts go to, newest first, marking the one whose endpoint is given. */
  subscriptions(input: unknown): AssistantPushListResponse {
    const { endpoint } = assistantPushListSchema.parse(input);
    const own = endpoint === undefined ? null : pushEndpointOf({ endpoint });
    const rows = this.db
      .prepare(
        "SELECT endpoint, createdAt FROM push_subscriptions WHERE revokedAt IS NULL ORDER BY createdAt DESC, endpoint",
      )
      .all() as { endpoint: string; createdAt: number }[];
    return validated(assistantPushListResponseSchema, {
      apiVersion: assistantApiVersion,
      subscriptions: rows.map((row) => ({
        id: subscriptionId(row.endpoint),
        service: new URL(row.endpoint).hostname,
        createdAt: row.createdAt,
        thisBrowser: row.endpoint === own,
      })),
    });
  }

  /**
   * Stops alerts for good to the subscription the list gave `id`. Safe to repeat; an unknown or
   * already revoked id changes nothing and answers the same.
   */
  revokeSubscriptionById(
    id: string,
    input: unknown,
    authorized: () => void,
  ): AssistantPushSubscriptionResponse {
    assistantPushSubscriptionIdSchema.parse(id);
    z.object({}).strict().parse(input);
    const revoked = transaction(this.db, () => {
      authorized();
      const active = this.db
        .prepare(
          "SELECT endpoint FROM push_subscriptions WHERE revokedAt IS NULL",
        )
        .all() as { endpoint: string }[];
      const named = active.find((row) => subscriptionId(row.endpoint) === id);
      if (!named) return false;
      this.db
        .prepare(
          "UPDATE push_subscriptions SET revokedAt = ? WHERE endpoint = ?",
        )
        .run(this.now(), named.endpoint);
      return true;
    });
    if (revoked) this.options.attentionChanged?.();
    return pushState(false);
  }

  /**
   * Applies a command once: `commandId` and a digest of the whole request go in `receipts`
   * with the effect's result, in one transaction with the authority check. A replay applies
   * nothing; the same key with another request conflicts. Returns whether it applied now.
   */
  private receipted(
    commandId: string,
    request: unknown,
    authorized: () => void,
    effect: () => Record<string, string>,
  ): boolean {
    return receipted(this.db, this.now, commandId, request, authorized, effect)
      .applied;
  }

  /** Whether a thread start used `commandId`, which no other command may reuse. */
  private startedBy(commandId: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM messages WHERE commandId = ?")
      .get(commandId);
  }

  private existingThread(threadId: string): void {
    if (!this.db.prepare("SELECT 1 FROM threads WHERE id = ?").get(threadId))
      throw new ApiError(404, "not-found");
  }

  /** The task a request link added now binds to: the thread's newest open own request. */
  private requestTask(threadId: string): string | null {
    const task = this.db
      .prepare(
        // Newest by starter message, as reads and clients show tasks: a moved task is newest where it lands.
        // A watch occurrence's run never uses its home thread's links, so none binds to it; an
        // outside task never runs, so none binds to it either.
        `SELECT t.id FROM tasks t WHERE t.threadId = ? AND t.state = 'open' AND t.id NOT IN (SELECT taskId FROM watch_occurrences)
          AND t.id NOT IN (SELECT taskId FROM outside_tasks)
          ORDER BY (SELECT MIN(sequence) FROM messages WHERE taskId = t.id) DESC LIMIT 1`,
      )
      .get(threadId) as { id: string } | undefined;
    return task?.id ?? null;
  }

  /**
   * The thread's context revision. Link rows are never deleted, so each link, revoke and task
   * raises it, and a replay that inserts or revokes nothing leaves it. A move out takes a task
   * and its moved links away, so it counts them back and one more; a move in already raises it
   * by the task it brings. Anything that later closes a thread's own task must raise it too: a
   * stop counts once in the thread it happened in, even after the task moves on, and a replaced
   * finding counts once as a cancelled finding task here. Moving a cancelled finding task out
   * would take that count away, so each move out of one counts it back.
   */
  private contextRevision(threadId: string): number {
    const { revision } = this.db
      .prepare(
        `SELECT 1
          + (SELECT COUNT(*) + COUNT(revokedAt) FROM context_links WHERE threadId = ?)
          + (SELECT COUNT(*) FROM tasks WHERE threadId = ?)
          + (SELECT COALESCE(SUM(2 + movedLinks), 0) FROM task_moves WHERE fromThreadId = ?)
          + (SELECT COUNT(*) FROM task_stops WHERE threadId = ?)
          + (SELECT COUNT(*) FROM tasks t JOIN task_findings f ON f.taskId = t.id
              WHERE t.threadId = ? AND t.state = 'cancelled')
          + (SELECT COUNT(*) FROM task_moves mv JOIN tasks t ON t.id = mv.taskId
              JOIN task_findings f ON f.taskId = t.id
              WHERE mv.fromThreadId = ? AND t.state = 'cancelled') AS revision`,
      )
      .get(threadId, threadId, threadId, threadId, threadId, threadId) as {
      revision: number;
    };
    return revision;
  }

  /** Links `targetThreadId`, or returns the same live link when there is one already. */
  private insertLink(
    threadId: string,
    targetThreadId: string,
    lifetime: ContextLifetime,
    taskId: string | null,
  ): string {
    this.existingThread(targetThreadId);
    const boundTo = lifetime === "request" ? taskId : null;
    const live = this.db
      .prepare(
        "SELECT id FROM context_links WHERE threadId = ? AND targetThreadId = ? AND lifetime = ? AND taskId IS ? AND revokedAt IS NULL",
      )
      .get(threadId, targetThreadId, lifetime, boundTo) as
      | { id: string }
      | undefined;
    if (live) return live.id;
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO context_links (id, threadId, targetThreadId, lifetime, taskId, createdAt, revokedAt) VALUES (?, ?, ?, ?, ?, ?, NULL)",
      )
      .run(id, threadId, targetThreadId, lifetime, boundTo, this.now());
    return id;
  }

  /** A committed thread's response; failing to show it says nothing about the commit. */
  private async shown(threadId: string, access: AssistantAccess) {
    try {
      return await this.read(threadId, access);
    } catch {
      throw new ApiError(503, "command-outcome-unknown");
    }
  }

  /** Reads a thread without writing; message text is redacted with current exclusions. */
  async read(
    threadId: string,
    access: AssistantAccess,
    clock = this.clock(),
  ): Promise<AssistantThreadResponse> {
    const thread = this.db
      .prepare(
        "SELECT id, title, createdAt, archivedAt, snoozedUntil, pinnedAt FROM threads WHERE id = ?",
      )
      .get(threadId) as
      | {
          id: string;
          title: string;
          createdAt: number;
          archivedAt: number | null;
          snoozedUntil: number | null;
          pinnedAt: number | null;
        }
      | undefined;
    if (!thread) throw new ApiError(404, "not-found");
    // Read with the thread row, before any await, so archivedAt and the gap are one moment.
    const watchGap = this.options.watchGaps?.().get(threadId);
    const findingAskedAt = this.findingAskedAt(threadId);
    const stored = this.db
      .prepare(
        "SELECT id, author, text, createdAt, taskId, runId FROM messages WHERE threadId = ? ORDER BY sequence",
      )
      .all(threadId) as {
      id: string;
      author: "operator" | "agent";
      text: string;
      createdAt: number;
      taskId: string;
      runId: string | null;
    }[];
    // An outside task has no message: it joins the thread's tasks after those that do.
    const outsideTasks = (
      this.db
        .prepare(
          "SELECT o.taskId FROM outside_tasks o JOIN tasks t ON t.id = o.taskId WHERE t.threadId = ? ORDER BY o.createdAt, o.rowid",
        )
        .all(threadId) as { taskId: string }[]
    ).map((row) => row.taskId);
    const taskIds = [
      ...new Set([...stored.map((m) => m.taskId), ...outsideTasks]),
    ];
    // One status per decision, so a task waits on exactly the decisions this read shows open. A
    // Notice asks nothing, so nothing waits on it.
    const rows = this.questionRows("t.threadId = ?", threadId).map((row) => ({
      row,
      status: this.status(row, clock.now),
    }));
    const asking = new Set(
      rows
        .filter((d) => d.status === "open" && !d.row.notice)
        .map((d) => d.row.taskId),
    );
    // Statuses and links come from the same synchronous snapshot as the messages: a run that
    // completes while exclusions are prepared would otherwise read as done without its reply,
    // and a link could name a task this read does not show.
    const tasks = taskIds.map((taskId) =>
      this.task(taskId, asking.has(taskId)),
    );
    const moveRows = this.moveRows(threadId);
    const live = liveLinks(this.db, threadId);
    // One snapshot with the links: a client keeps the newest revision and never merges two.
    const revision = this.contextRevision(threadId);
    const requestTaskId = this.requestTask(threadId);
    const excluded = new Map(
      await Promise.all(
        taskIds.map(async (id) => [id, await access.exclusions(id)] as const),
      ),
    );
    const lineage = new Map(
      await Promise.all(
        [...new Set(rows.map(({ row }) => row.taskId))].map(
          async (id) => [id, await this.lineage(id, access, clock)] as const,
        ),
      ),
    );
    const decisions = rows.map(({ row, status }) =>
      decision(
        row,
        this.shownQuestion(row, excluded.get(row.taskId)),
        status,
        clock,
        lineage.get(row.taskId),
      ),
    );
    // Next steps are the agent's text: one not intact under the current exclusions is left out.
    const offered = new Map<string, AssistantNextStep[]>();
    for (const step of liveSteps(this.db, { threadId }, (taskId) =>
      asking.has(taskId),
    ))
      if (intact([step.label, step.prompt], excluded.get(step.taskId)))
        offered.set(step.messageId, [
          ...(offered.get(step.messageId) ?? []),
          { id: step.id, label: step.label, prompt: step.prompt },
        ]);
    const chosen = new Map(
      (
        this.db
          .prepare(
            "SELECT s.messageId, s.prompt, m.taskId FROM next_steps s JOIN messages m ON m.id = s.messageId WHERE m.threadId = ?",
          )
          .all(threadId) as {
          messageId: string;
          prompt: string;
          taskId: string;
        }[]
      ).map((step) => [
        step.messageId,
        intact([step.prompt], excluded.get(step.taskId)) ? step.prompt : null,
      ]),
    );
    const messages = stored.map((message) => {
      const values = excluded.get(message.taskId);
      const text = values && sanitizeText(message.text, values);
      // Withheld rather than cut: a cut could split a redaction or misquote the agent.
      return {
        ...message,
        text:
          text !== undefined && text.length <= assistantTextLimit ? text : null,
        ...(offered.has(message.id)
          ? { nextSteps: offered.get(message.id) }
          : {}),
        ...(chosen.has(message.id)
          ? { chosenStep: { prompt: chosen.get(message.id) } }
          : {}),
      };
    });
    // Other threads' titles, shown as their own reads show them.
    const titles = new Map(
      await Promise.all(
        [
          ...new Set(
            tasks.flatMap((task) => [
              ...(task.origin ? [task.origin.threadId] : []),
              ...task.runs.flatMap((run) =>
                (run.created ?? []).map((c) => c.threadId),
              ),
            ]),
          ),
        ].map(async (id) => [id, await this.shownTitle(id, access)] as const),
      ),
    );
    const titled = (id: string) => titles.get(id) ?? null;
    const moves = await Promise.all(
      moveRows.map(async ({ text, ...move }) => ({
        ...move,
        threadTitle: await this.shownTitle(move.threadId, access),
        taskTitle: shownLine(text, await access.exclusions(move.taskId)),
      })),
    );
    // The stored title predates current exclusions, so the shown one comes from the shown text.
    const movedOut = moves.find((m) => m.direction === "out");
    const firstOperator = stored.find((m) => m.author === "operator");
    const first =
      firstOperator && !this.isWatchOccurrence(firstOperator.taskId)
        ? messages.find((m) => m.author === "operator")?.text
        : // Every request moved out: the earliest one moved out names it, as `firstLine` does.
          !firstOperator && movedOut
          ? movedOut.taskTitle
          : // No request, as an outside decision's new thread, or only a watch occurrence's,
            // which is not the operator's own words: its stored title.
            shownLine(thread.title, await access.exclusions(threadId));
    // Usability follows the line a run would quote, under the lifetime it would use.
    const effective = effectiveLifetimes(live);
    const links = await Promise.all(
      live.map(async (link) => {
        const target = await this.linkedThread(
          link.targetThreadId,
          effective.get(link.targetThreadId) ?? link.lifetime,
          access,
        );
        return {
          id: link.id,
          threadId: link.targetThreadId,
          title: target.title,
          lifetime: link.lifetime,
          taskId: link.taskId,
          createdAt: link.createdAt,
          usable: !target.withheld,
          ...(target.withheld ? { reason: target.withheld } : {}),
        };
      }),
    );
    return validated(assistantThreadResponseSchema, {
      apiVersion: assistantApiVersion,
      thread: {
        ...thread,
        ...(watchGap ? { watchGap } : {}),
        ...(findingAskedAt !== null ? { findingAskedAt } : {}),
        snoozedUntil: snoozing(thread.snoozedUntil, clock.now)
          ? thread.snoozedUntil
          : null,
        title: first ? threadTitle(first) : "Untitled thread",
        messages,
        tasks: tasks.map(({ origin, runs, ...task }) => ({
          ...task,
          ...(origin
            ? {
                origin: {
                  runId: origin.runId,
                  taskId: origin.taskId,
                  threadId: origin.threadId,
                  threadTitle: titled(origin.threadId),
                  ...(origin.watchId ? { watchId: origin.watchId } : {}),
                  runAt: origin.runAt,
                },
              }
            : {}),
          runs: runs.map(({ created, ...run }) => ({
            ...run,
            ...(created
              ? {
                  created: created.map((c) => ({
                    ...c,
                    title: titled(c.threadId),
                  })),
                }
              : {}),
          })),
        })),
        decisions,
        context: {
          revision,
          requestTaskId,
          wiki: { status: this.runner.wiki().status },
          links,
        },
        moves,
      },
    });
  }

  /**
   * A linked thread's title, shown as its own read shows it, or null when it cannot be; and why
   * the next run would quote nothing from it, by the same rule the run applies.
   */
  async linkedThread(
    threadId: string,
    lifetime: QuotedLifetime,
    access: AssistantAccess,
  ): Promise<{ title: string | null; withheld?: Withheld }> {
    const { title, excluded } = await this.firstLine(threadId, access);
    const { withheld } = quotedLink(this.db, threadId, lifetime, excluded);
    return { title, ...(withheld ? { withheld } : {}) };
  }

  /** Another thread's title, shown as its own read shows it, or null when it cannot be. */
  async shownTitle(threadId: string, access: AssistantAccess) {
    return (await this.firstLine(threadId, access)).title;
  }

  /**
   * The thread's shown title from its first operator message; a thread every request moved out
   * of takes the earliest one moved out instead.
   */
  private async firstLine(threadId: string, access: AssistantAccess) {
    const own = this.db
      .prepare(
        "SELECT text, taskId FROM messages WHERE threadId = ? AND author = 'operator' ORDER BY sequence LIMIT 1",
      )
      .get(threadId) as { text: string; taskId: string } | undefined;
    const first = ((own
      ? this.isWatchOccurrence(own.taskId)
        ? undefined
        : own
      : this.db
          .prepare(
            `SELECT m.text, m.taskId FROM task_moves mv JOIN messages m ON m.taskId = mv.taskId AND m.author = 'operator'
          WHERE mv.fromThreadId = ? ORDER BY mv.rowid, m.sequence LIMIT 1`,
          )
          .get(threadId)) ??
      // No request at all, as an outside decision's new thread, or only a watch occurrence's,
      // which is not the operator's own words: its stored title. Exclusions are the
      // installation's, so the thread stands in for a task.
      this.db
        .prepare("SELECT title AS text, id AS taskId FROM threads WHERE id = ?")
        .get(threadId)) as { text: string; taskId: string } | undefined;
    const excluded = first && (await access.exclusions(first.taskId));
    return { excluded, title: first ? shownLine(first.text, excluded) : null };
  }

  /** Whether the task is a watch occurrence: its message is the watch's instruction, not the operator's words. */
  private isWatchOccurrence(taskId: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM watch_occurrences WHERE taskId = ?")
      .get(taskId);
  }

  /** The thread's moved-to and moved-from entries, oldest first, from one snapshot. */
  private moveRows(threadId: string) {
    return (
      this.db
        .prepare(
          `SELECT mv.id, mv.taskId, mv.fromThreadId, mv.toThreadId, mv.createdAt AS movedAt,
            (SELECT text FROM messages WHERE taskId = mv.taskId AND author = 'operator' ORDER BY sequence LIMIT 1) AS text,
            CASE WHEN mv.fromThreadId = ?1 THEN
              (SELECT id FROM messages WHERE threadId = ?1 AND sequence >= mv.fromSequence ORDER BY sequence LIMIT 1)
            END AS beforeMessageId,
            CASE WHEN mv.fromThreadId = ?1 THEN mv.fromSequence END AS position
          FROM task_moves mv WHERE mv.fromThreadId = ?1 OR mv.toThreadId = ?1 ORDER BY mv.rowid`,
        )
        .all(threadId) as {
        id: string;
        taskId: string;
        fromThreadId: string;
        toThreadId: string;
        movedAt: number;
        text: string;
        beforeMessageId: string | null;
        position: number | null;
      }[]
    ).map(({ fromThreadId, toThreadId, ...row }) => {
      const out = fromThreadId === threadId;
      return {
        ...row,
        direction: out ? ("out" as const) : ("in" as const),
        threadId: out ? toThreadId : fromThreadId,
      };
    });
  }

  /**
   * One row per thread in the Inbox, newest activity first, with its count of open decisions;
   * with `archived` or `snoozed`, the archived or snoozed threads instead.
   */
  async inbox(
    access: AssistantAccess,
    view: "inbox" | "archived" | "snoozed" = "inbox",
  ): Promise<AssistantInboxResponse> {
    const clock = this.clock();
    const gaps = this.options.watchGaps?.() ?? new Map<string, WatchGap>();
    const row = this.inboxRow(gaps);
    const rows = (
      await this.all(access, clock, (thread) =>
        view === "archived"
          ? thread.archivedAt !== null
          : view === "snoozed"
            ? snoozing(thread.snoozedUntil, clock.now)
            : inboxVisible(
                thread,
                clock.now,
                gaps.get(thread.id)?.since ?? null,
                () => this.findingAskedAt(thread.id),
              ),
      )
    )
      .map(row)
      .sort(newestFirst);
    return validated(assistantInboxResponseSchema, {
      apiVersion: assistantApiVersion,
      rows,
    });
  }

  /**
   * Every thread, archived and snoozed ones included, whose shown title or shown message text
   * holds `query`, ignoring case; newest activity first, at most 50. Withheld text never
   * matches, and redacted text matches only as shown, so an excluded value never makes a thread
   * match or appears in an excerpt.
   */
  async search(
    query: string,
    access: AssistantAccess,
  ): Promise<AssistantSearchResponse> {
    const needle = fold(query).text;
    const row = this.inboxRow(this.options.watchGaps?.() ?? new Map());
    const results = (await this.all(access, this.clock()))
      .flatMap((thread) => {
        let excerpt: string | null = null;
        for (const message of thread.messages) {
          excerpt = message.text ? excerptOf(message.text, needle) : null;
          if (excerpt) break;
        }
        if (!excerpt && !fold(thread.title).text.includes(needle)) return [];
        return [{ ...row(thread), excerpt, parentPath: [] }];
      })
      .sort(newestFirst)
      .slice(0, assistantSearchResultLimit);
    return validated(assistantSearchResponseSchema, {
      apiVersion: assistantApiVersion,
      results,
    });
  }

  /**
   * Pins or unpins a thread. A state, not a command: pinning a pinned thread keeps when it was
   * first pinned, and unpinning an unpinned one succeeds. `authorized` runs in its transaction.
   */
  pin(
    threadId: string,
    input: unknown,
    authorized: () => void,
  ): AssistantPinResponse {
    const { pinned } = assistantPinSchema.parse(input);
    const pinnedAt = transaction(this.db, () => {
      authorized();
      const row = this.db
        .prepare(
          "UPDATE threads SET pinnedAt = CASE WHEN ? THEN coalesce(pinnedAt, ?) END WHERE id = ? RETURNING pinnedAt",
        )
        .get(pinned ? 1 : 0, this.now(), threadId) as
        | { pinnedAt: number | null }
        | undefined;
      if (!row) throw new ApiError(404, "not-found");
      return row.pinnedAt;
    });
    return validated(assistantPinResponseSchema, {
      apiVersion: assistantApiVersion,
      threadId,
      pinnedAt,
    });
  }

  /** A thread's Inbox row, given each home thread's watch gap. */
  private inboxRow(gaps: ReadonlyMap<string, WatchGap>) {
    const routine = this.occurrenceTasks();
    return (thread: AssistantThreadResponse["thread"]) => {
      const gap = gaps.get(thread.id);
      return {
        threadId: thread.id,
        title: thread.title,
        // A watch's routine runs never move a row; only its persistent gap does.
        updatedAt: Math.max(
          thread.createdAt,
          ...thread.messages
            .filter((m) => !routine.has(m.taskId))
            .map((m) => m.createdAt),
          ...thread.decisions.map((d) => d.disposedAt ?? d.createdAt),
          // A task moved out or in is activity in both threads.
          ...thread.moves.map((m) => m.movedAt),
          gap?.since ?? 0,
        ),
        pinnedAt: thread.pinnedAt,
        openDecisions: thread.decisions.filter(
          (d) => d.status === "open" && d.kind !== "notice",
        ).length,
        ...(gap ? { watchGap: gap } : {}),
      };
    };
  }

  /**
   * The threads `today` shows something from: an open question, a failed reply not marked done,
   * an answer in the sent window, or an agent message for the reading list. It may select more
   * than are shown (a native question whose turn has ended), never fewer.
   */
  private todayThreadIds(now: number): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT t.threadId FROM questions q JOIN tasks t ON t.id = q.taskId
          WHERE (q.status = 'open' AND q.dismissedAt IS NULL AND t.state = 'open' AND ${unexpired})
            OR (q.status = 'answered' AND q.answeredAt > ?)
            OR q.id IN (SELECT decisionId FROM replies WHERE status = 'failed' AND acknowledgedAt IS NULL)
        UNION SELECT threadId FROM messages WHERE author = 'agent'`,
      )
      .all(now, now - sentWindowMs) as { threadId: string }[];
    return new Set(rows.map((row) => row.threadId));
  }

  /**
   * Every open decision no snooze hides, oldest first, including archived threads' and those at
   * risk despite a snooze; then the snoozed ones with when they wake; and each thread's latest
   * shown reply to read; and the answers given in the last 24 hours, newest first.
   */
  async today(access: AssistantAccess): Promise<AssistantTodayResponse> {
    const clock = this.clock();
    const wanted = this.todayThreadIds(clock.now);
    const threads = await this.all(access, clock, (t) => wanted.has(t.id));
    // Questions asked in the same millisecond keep the order they were asked, across threads.
    const asked = new Map(
      (
        this.db.prepare("SELECT id FROM questions ORDER BY rowid").all() as {
          id: string;
        }[]
      ).map(({ id }, index) => [id, index]),
    );
    const open = threads
      .flatMap((thread) =>
        thread.decisions.map((decision) => ({
          decision,
          until: wakesAt(
            {
              snoozedUntil: decision.snoozedUntil,
              threadSnoozedUntil: thread.snoozedUntil,
            },
            clock.now,
          ),
        })),
      )
      .filter(({ decision }) => decision.status === "open")
      .sort(
        (a, b) =>
          a.decision.createdAt - b.decision.createdAt ||
          (asked.get(a.decision.id) ?? 0) - (asked.get(b.decision.id) ?? 0),
      );
    const inThread = new Map(threads.map((t) => [t.id, t.decisions]));
    // A snooze in force hides a decision from the list unless it is at risk.
    const decisions = open
      .filter(({ decision, until }) => until === null || decision.atRisk)
      .map(({ decision }) => ({
        ...decision,
        ...earlier(decision, inThread.get(decision.threadId) ?? []),
      }));
    const snoozed = open.flatMap(({ decision, until }) =>
      until !== null && !decision.atRisk ? [{ decision, until }] : [],
    );
    // A failed reply brings its settled decision back until the operator marks it done.
    const failedReplies = (
      this.db
        .prepare(
          "SELECT decisionId FROM replies WHERE status = 'failed' AND acknowledgedAt IS NULL ORDER BY failedAt, rowid",
        )
        .all() as { decisionId: string }[]
    ).map((row) => row.decisionId);
    const byId = new Map(
      threads.flatMap((thread) => thread.decisions.map((d) => [d.id, d])),
    );
    const undelivered = failedReplies.flatMap((id) => {
      const decision = byId.get(id);
      return decision ? [decision] : [];
    });
    // Answers from the last day, newest first, a failed reply's excepted: it stays in undelivered.
    const sent = [...byId.values()]
      .filter(
        (d) =>
          d.status === "answered" &&
          d.disposedAt !== null &&
          clock.now - d.disposedAt < sentWindowMs &&
          d.reply?.status !== "failed",
      )
      .sort((a, b) => b.disposedAt! - a.disposedAt!)
      .slice(0, sentLimit);
    const routine = this.occurrenceTasks();
    // A finding version a newer one replaced: its late reply is obsolete advice. One the operator
    // stopped keeps its earlier reply until a newer version of its event is filed.
    const replaced = new Set(
      (
        this.db
          .prepare(
            `SELECT f.taskId FROM task_findings f JOIN tasks t ON t.id = f.taskId
              WHERE (t.state = 'cancelled' AND f.taskId NOT IN (SELECT taskId FROM task_stops))
                OR EXISTS (SELECT 1 FROM task_findings n
                  WHERE n.watchId = f.watchId AND n.eventKey = f.eventKey AND n.rowid > f.rowid)`,
          )
          .all() as { taskId: string }[]
      ).map((row) => row.taskId),
    );
    const reading = threads
      .flatMap((thread) => {
        // A watch's routine replies are read in Automations, not Today. The newest by time, ties by
        // position: a task moved in brings its older replies after the thread's own.
        const reply = thread.messages
          .filter(
            (m) =>
              m.author === "agent" &&
              m.text !== null &&
              !routine.has(m.taskId) &&
              !replaced.has(m.taskId),
          )
          .reduce<(typeof thread.messages)[number] | undefined>(
            (newest, m) =>
              !newest || m.createdAt >= newest.createdAt ? m : newest,
            undefined,
          );
        return reply
          ? [
              {
                threadId: thread.id,
                title: thread.title,
                messageId: reply.id,
                text: reply.text!,
                createdAt: reply.createdAt,
                ...(reply.nextSteps ? { nextSteps: reply.nextSteps } : {}),
              },
            ]
          : [];
      })
      .sort((a, b) => b.createdAt - a.createdAt);
    // Each listed or snoozed decision's thread, titled as its own read shows it; null when withheld.
    const threadTitles = Object.fromEntries(
      await Promise.all(
        [...new Set(open.map(({ decision }) => decision.threadId))].map(
          async (id) => [id, await this.shownTitle(id, access)] as const,
        ),
      ),
    );
    const repositories = await this.options.repositories?.(access);
    return validated(assistantTodayResponseSchema, {
      apiVersion: assistantApiVersion,
      ...(repositories?.length ? { repositories } : {}),
      decisions,
      snoozed,
      undelivered,
      sent,
      reading,
      nextCheckInAt: this.options.nextCheckIn?.(clock.now) ?? null,
      threadTitles,
    });
  }

  /**
   * Answers an open decision. `authorized` checks the caller's authority again just before the
   * write. A replay returns the decision as it now stands.
   */
  async answer(
    decisionId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<AssistantDecisionResponse> {
    const request = assistantDecisionAnswerSchema.parse(input);
    const located = this.located(decisionId);
    const shown = this.shownQuestion(
      located,
      await access.exclusions(located.taskId),
    );
    const applied = this.command(
      decisionId,
      "answer",
      request,
      authorized,
      () => {
        if (located.notice)
          throw new ApiError(
            400,
            "invalid-input",
            "A Notice asks nothing, so it takes no answer.",
          );
        // An answer the operator could not see is refused.
        if (!shown.form) throw new ApiError(403, "forbidden");
        validateQuestionAnswers(shown.form, request.answers);
        if (shown.source === "plain" && !request.answers.answer?.text.trim())
          throw new ApiError(400, "invalid-input");
        // The recorded answers carry the revision; the native turn gets them once committed.
        return (revision, now) => {
          const result = this.db
            .prepare(
              `UPDATE questions SET status = 'answered', answers = ?, answeredAt = ?, revision = revision + 1 WHERE id = ? AND status = 'open' AND dismissedAt IS NULL AND revision = ? AND ${unexpired}`,
            )
            .run(
              JSON.stringify(request.answers),
              now,
              decisionId,
              revision,
              now,
            );
          // Only the operator's answer gives a standing instruction, in this same commit.
          if (Number(result.changes) === 1)
            grantStandingInstruction(this.db, {
              decisionId,
              answers: request.answers,
              grantedBy: actor(access),
              now,
            });
          return result;
        };
      },
    );
    if (applied)
      try {
        if (shown.source === "native")
          this.runner.deliverNative(
            decisionId,
            nativeQuestionAnswers(shown.form!, request.answers),
          );
        else this.runner.schedule(located.taskId);
      } catch {
        // The answer was recorded, but handing it to its agent failed.
        throw new ApiError(503, "command-outcome-unknown");
      }
    return this.disposed(decisionId, access);
  }

  /**
   * Chooses a live next step: records the choice as an operator message on the offering task,
   * which then continues on its session and workspace. Keyed like a message by its `commandId`,
   * which `receipts` shares. A replay returns the thread; a retired step conflicts, and one
   * not intact under the current exclusions is refused as an unshown question is.
   */
  async chooseNextStep(
    threadId: string,
    stepId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<AssistantThreadResponse> {
    const request = assistantThreadCommandSchema.parse(input);
    // Recovery records the replies a crash left unrecorded: a choice before it would precede them.
    if (!this.runner.recovered) throw new ApiError(503, "unavailable");
    const found = this.db
      .prepare(
        "SELECT r.taskId, t.threadId FROM next_steps s JOIN runs r ON r.id = s.runId JOIN tasks t ON t.id = r.taskId WHERE s.id = ?",
      )
      .get(stepId) as { taskId: string; threadId: string } | undefined;
    if (found?.threadId !== threadId) throw new ApiError(404, "not-found");
    const excluded = await access.exclusions(found.taskId);
    const payloadHash = digest({ threadId, stepId, action: "next-step" });
    const applied = transaction(this.db, () => {
      authorized();
      const prior = this.db
        .prepare("SELECT payloadHash FROM messages WHERE commandId = ?")
        .get(request.commandId) as { payloadHash: string } | undefined;
      if (prior) {
        if (prior.payloadHash !== payloadHash)
          throw new ApiError(409, "conflict");
        return false;
      }
      if (
        this.db
          .prepare("SELECT 1 FROM receipts WHERE commandId = ?")
          .get(request.commandId)
      )
        throw new ApiError(409, "conflict");
      const [step] = liveSteps(this.db, { stepId }, (taskId) =>
        this.questionRows("q.taskId = ?", taskId).some(
          (row) => this.status(row) === "open",
        ),
      );
      if (!step) throw new ApiError(409, "conflict");
      if (!intact([step.label, step.prompt], excluded))
        throw new ApiError(403, "forbidden");
      const messageId = randomUUID();
      this.db
        .prepare(
          `INSERT INTO messages (id, threadId, sequence, author, text, taskId, runId, commandId, payloadHash, createdAt) VALUES (?, ?, ${lastSequence("?")} + 1, 'operator', ?, ?, NULL, ?, ?, ?)`,
        )
        .run(
          messageId,
          threadId,
          threadId,
          threadId,
          step.label,
          step.taskId,
          request.commandId,
          payloadHash,
          this.now(),
        );
      this.db
        .prepare("UPDATE next_steps SET messageId = ? WHERE id = ?")
        .run(messageId, stepId);
      return true;
    });
    if (applied)
      try {
        this.runner.schedule(found.taskId);
      } catch {
        // The choice was recorded, but starting its run failed; recovery starts it.
        throw new ApiError(503, "command-outcome-unknown");
      }
    return this.shown(threadId, access);
  }

  /** Dismisses an open decision: it records the disposition only, with no answer. */
  async dismiss(
    decisionId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<AssistantDecisionResponse> {
    const request = assistantDecisionDismissSchema.parse(input);
    this.command(
      decisionId,
      "dismiss",
      request,
      authorized,
      () => (revision, now) =>
        this.db
          .prepare(
            `UPDATE questions SET dismissedAt = ?, revision = revision + 1 WHERE id = ? AND status = 'open' AND dismissedAt IS NULL AND revision = ? AND ${unexpired}`,
          )
          .run(now, decisionId, revision, now),
    );
    // A native turn waiting on it goes on without an answer. Both follow the dismissal on every
    // apply and replay, so a failure after the commit is repaired by retrying; both are idempotent.
    this.runner.releaseNative(decisionId);
    this.options.dismissed?.(this.located(decisionId).taskId);
    return this.disposed(decisionId, access);
  }

  /**
   * Marks a decision's failed reply done: it leaves Today and keeps its failed reply in history.
   * A state, not a command: acknowledging again succeeds. A decision with no failed reply conflicts.
   */
  async acknowledgeReply(
    decisionId: string,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<AssistantDecisionResponse> {
    transaction(this.db, () => {
      authorized();
      this.located(decisionId);
      const result = this.db
        .prepare(
          "UPDATE replies SET acknowledgedAt = coalesce(acknowledgedAt, ?) WHERE decisionId = ? AND status = 'failed'",
        )
        .run(this.now(), decisionId);
      if (Number(result.changes) !== 1) throw new ApiError(409, "conflict");
    });
    return this.shownDecision(decisionId, access);
  }

  /**
   * Binds `commandId` to the whole request and applies its effect in one transaction, so a replay
   * repeats nothing. A changed request under the key, a key another command used, or a decision
   * not open at `expectedRevision` conflicts. `prepare` runs only for a fresh command: it checks
   * the request and returns the effect. `authorized` checks the caller's authority inside the
   * write transaction, so no revocation commits between the check and the write. Returns
   * whether the effect was applied now.
   */
  private command(
    decisionId: string,
    action: "answer" | "dismiss",
    request: { commandId: string; expectedRevision: number },
    authorized: () => void,
    prepare: () => (
      revision: number,
      now: number,
    ) => { changes: number | bigint },
  ): boolean {
    const payloadHash = digest({ decisionId, action, request });
    const applied = transaction(this.db, () => {
      authorized();
      const prior = this.db
        .prepare("SELECT payloadHash, result FROM receipts WHERE commandId = ?")
        .get(request.commandId) as
        | { payloadHash: string; result: string }
        | undefined;
      if (this.startedBy(request.commandId))
        throw new ApiError(409, "conflict");
      if (prior) {
        if (prior.payloadHash !== payloadHash)
          throw new ApiError(409, "conflict");
        receiptResult(prior.result);
        return false;
      }
      const row = this.located(decisionId);
      // One clock for the check and the write: an expiry between them cannot slip through.
      const now = this.now();
      if (
        this.status(row, now) !== "open" ||
        decisionRevision(row, "open") !== request.expectedRevision
      )
        throw new ApiError(409, "conflict");
      const effect = prepare();
      if (Number(effect(row.revision, now).changes) !== 1)
        throw new ApiError(409, "conflict");
      // An outside task holds only this decision: settling it closes the task, and owes its asker
      // a reply in the same commit.
      this.db
        .prepare(
          "UPDATE tasks SET state = 'done' WHERE id = ? AND state = 'open' AND id IN (SELECT taskId FROM outside_tasks)",
        )
        .run(row.taskId);
      enqueueReply(
        this.db,
        decisionId,
        action === "answer" ? "answered" : "dismissed",
        now,
      );
      this.db
        .prepare(
          "INSERT INTO receipts (commandId, payloadHash, result, createdAt) VALUES (?, ?, ?, ?)",
        )
        .run(
          request.commandId,
          payloadHash,
          JSON.stringify({ decisionId, revision: row.revision }),
          now,
        );
      return true;
    });
    if (applied) this.options.settled?.();
    return applied;
  }

  /** A recorded command's decision; failing to show it says nothing about the record. */
  private async disposed(
    decisionId: string,
    access: AssistantAccess,
  ): Promise<AssistantDecisionResponse> {
    try {
      return await this.shownDecision(decisionId, access);
    } catch {
      throw new ApiError(503, "command-outcome-unknown");
    }
  }

  /** One decision as reads show it. */
  private async shownDecision(
    decisionId: string,
    access: AssistantAccess,
  ): Promise<AssistantDecisionResponse> {
    const { taskId } = this.located(decisionId);
    const excluded = await access.exclusions(taskId);
    const row = this.located(decisionId);
    const clock = this.clock();
    return validated(assistantDecisionResponseSchema, {
      apiVersion: assistantApiVersion,
      decision: decision(
        row,
        this.shownQuestion(row, excluded),
        this.status(row, clock.now),
        clock,
        await this.lineage(row.taskId, access, clock),
      ),
    });
  }

  /**
   * An agent outside cab, holding the bearer credential `credentialId`, asks the operator a
   * decision (ADR-1044), or posts a Notice, which asks nothing. It goes in its own outside task, which never runs, in the thread named,
   * the subject's thread or a new one. The ask tool's rules apply, and a question holding a
   * secret is refused rather than stored withheld. `commandId` keys the request and the
   * credential, so only that credential's replay returns the decision; `authorized` checks the
   * credential again inside the write transaction.
   */
  async askFromOutside(
    credentialId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<{ created: boolean; response: AssistantDecisionResponse }> {
    assertNoticeBlocksNothing(input);
    const parsed = assistantOutsideDecisionCreateSchema.safeParse(input);
    if (!parsed.success)
      throw new z.ZodError(refusalIssues(parsed.error.issues));
    const request = parsed.data;
    const question = outsideQuestion(request);
    if (!question) throw new ApiError(400, "invalid-input");
    if (
      question.notice &&
      request.source?.app === "web" &&
      request.source.replyWebhook !== undefined
    )
      throw new ApiError(
        400,
        "invalid-input",
        "A Notice sends no reply, so its source takes no replyWebhook.",
      );
    // Exclusions are the installation's: the decision has no task yet to name.
    const excluded = await access.exclusions(request.commandId);
    const { applied, result } = receipted(
      this.db,
      this.now,
      request.commandId,
      { action: "outside-decision", credentialId, request },
      authorized,
      () => {
        if (!excluded) throw new ApiError(503, "unavailable");
        // Read after a replay returns, so apps narrowed since never refuse a recorded ask's replay.
        this.assertSourceAllowed(credentialId, request.source);
        if (
          !intact(
            [
              ...question.strings,
              ...(request.subject ? [request.subject] : []),
              ...sourceStrings(request.source),
              // As sent too: the canonical form can lowercase or encode a secret away.
              ...sourceStrings(
                (input as AssistantOutsideDecisionCreateInput | null)?.source,
              ),
            ],
            excluded,
          )
        )
          throw new ApiError(400, "invalid-input");
        const now = this.now(),
          times = outsideTimes(request, now);
        if (!times) throw expiryRefused(question.notice);
        const repositoryTaskId =
          "repositoryTaskId" in request ? request.repositoryTaskId : undefined;
        assertMergeHasTask(question, repositoryTaskId);
        if (
          repositoryTaskId !== undefined &&
          !this.db
            .prepare(
              `SELECT 1 FROM repository_tasks t JOIN repositories r ON r.id = t.repositoryId
                WHERE t.id = ? AND r.removedAt IS NULL`,
            )
            .get(repositoryTaskId)
        )
          throw new ApiError(
            400,
            "invalid-input",
            "cab has no such repository task. List the repository's tasks for its id.",
          );
        let threadId = outsideThread(this.db, credentialId, request);
        if (threadId === undefined) {
          threadId = randomUUID();
          this.db
            .prepare(
              "INSERT INTO threads (id, title, createdAt) VALUES (?, ?, ?)",
            )
            // Never the subject: it is the asker's private key, never shown.
            .run(threadId, taskTitle(question.headline), now);
        } else this.existingThread(threadId);
        return {
          decisionId: insertOutsideDecision(this.db, {
            threadId,
            credentialId,
            subject: request.subject,
            source: request.source,
            repositoryTaskId,
            title: taskTitle(question.headline),
            question,
            times,
            now,
          }),
        };
      },
    );
    if (applied && "deadline" in request) this.options.attentionChanged?.();
    return {
      created: applied,
      response: await this.disposed(result.decisionId ?? "", access),
    };
  }

  /**
   * A decision the credential `credentialId` asked from outside cab, as it now stands. Any other
   * decision, or none, is the same not-found.
   */
  async outsideDecision(
    decisionId: string,
    credentialId: string,
    access: AssistantAccess,
  ): Promise<AssistantDecisionResponse> {
    this.assertAskedBy(decisionId, credentialId);
    return this.shownDecision(decisionId, access);
  }

  /** Any decision the credential did not ask from outside cab, or none, is the same not-found. */
  private assertAskedBy(decisionId: string, credentialId: string): void {
    if (
      !this.db
        .prepare(
          "SELECT 1 FROM questions q JOIN outside_tasks o ON o.taskId = q.taskId WHERE q.id = ? AND o.credentialId = ?",
        )
        .get(decisionId, credentialId)
    )
      throw new ApiError(404, "not-found");
  }

  /**
   * The decisions the credential `credentialId` asked from outside cab, as reads show them, newest
   * first: open ones, or all with `status=all`, under `subject` or in `threadId` when given.
   * `hasMore` when more matched than `limit`. No other decision is ever listed.
   */
  async outsideDecisions(
    credentialId: string,
    input: unknown,
    access: AssistantAccess,
  ): Promise<AssistantDecisionListResponse> {
    const query = assistantDecisionListQuerySchema.parse(input);
    const filters = [
      ["ot.credentialId = ?", credentialId],
      ["ot.subject = ?", query.subject],
      ["t.threadId = ?", query.threadId],
    ].filter((f): f is [string, string] => f[1] !== undefined);
    // Status is derived below; the stored one only narrows what can still be open.
    if (query.status === "open") filters.push(["q.status = ?", "open"]);
    const clock = this.clock();
    const matched: QuestionRow[] = [];
    // Insertion order breaks ties: the clock can go back.
    for (const row of this.db
      .prepare(
        `${questionSelect} WHERE ${filters.map(([where]) => where).join(" AND ")}
          ORDER BY q.createdAt DESC, q.rowid DESC`,
      )
      .iterate(...filters.map(([, value]) => value)) as Iterable<QuestionRow>) {
      if (query.status === "open" && this.status(row, clock.now) !== "open")
        continue;
      matched.push(row);
      if (matched.length > query.limit) break;
    }
    const decisions: AssistantDecision[] = [];
    for (const row of matched.slice(0, query.limit))
      decisions.push(await this.shownRow(row, access, clock));
    return validated(assistantDecisionListResponseSchema, {
      apiVersion: assistantApiVersion,
      decisions,
      hasMore: matched.length > query.limit,
    });
  }

  /** One outside decision's row as reads show it. */
  private async shownRow(
    row: QuestionRow,
    access: AssistantAccess,
    clock: Clock,
  ) {
    return decision(
      row,
      this.shownQuestion(row, await access.exclusions(row.taskId)),
      this.status(row, clock.now),
      clock,
      await this.lineage(row.taskId, access, clock),
    );
  }

  /** The open, answered and dismissed questions about a repository's tasks, oldest first. */
  async repositoryQuestions(
    repositoryId: string,
    access: AssistantAccess,
  ): Promise<AssistantDecision[]> {
    const clock = this.clock();
    const rows = this.questionRows("rr.id = ?", repositoryId);
    const shown = await Promise.all(
      rows.map((row) => this.shownRow(row, access, clock)),
    );
    return shown.filter((d) => d.status !== "withdrawn");
  }

  /**
   * The credential `credentialId` withdraws a decision it asked from outside cab, optionally saying
   * why in one line, which the secret check covers as the question did. An open decision becomes
   * withdrawn and its outside task closes; a settled or expired one is returned as it stands, its
   * answer and disposition untouched. Keyed by `commandId` like the outside ask; any decision the
   * credential did not ask, or none, is the same not-found.
   */
  async withdrawFromOutside(
    decisionId: string,
    credentialId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<AssistantDecisionResponse> {
    const request = assistantOutsideDecisionWithdrawSchema.parse(input);
    this.assertAskedBy(decisionId, credentialId);
    const excluded =
      request.reason === undefined
        ? undefined
        : await access.exclusions(this.located(decisionId).taskId);
    const { applied } = receipted(
      this.db,
      this.now,
      request.commandId,
      { action: "outside-withdraw", credentialId, decisionId, request },
      authorized,
      () => {
        this.assertAskedBy(decisionId, credentialId);
        if (request.reason !== undefined) {
          if (!excluded) throw new ApiError(503, "unavailable");
          if (!intact([request.reason], excluded))
            throw new ApiError(400, "invalid-input");
        }
        const row = this.located(decisionId),
          now = this.now();
        if (this.status(row, now) !== "open") return {};
        this.db
          .prepare(
            `UPDATE questions SET status = 'cancelled', cancelledAt = ?, withdrawReason = ?, revision = revision + 1
              WHERE id = ? AND status = 'open' AND dismissedAt IS NULL AND ${unexpired}`,
          )
          .run(now, request.reason ?? null, decisionId, now);
        this.db
          .prepare(
            "UPDATE tasks SET state = 'done' WHERE id = ? AND state = 'open'",
          )
          .run(row.taskId);
        return {};
      },
    );
    if (applied) this.options.attentionChanged?.();
    return this.disposed(decisionId, access);
  }

  /** Refuses a source whose app credential `credentialId` may not name, saying how to allow it. */
  private assertSourceAllowed(
    credentialId: string,
    source: OutsideSource | undefined,
  ): void {
    if (
      source &&
      !new CredentialStore(this.db).apps(credentialId).includes(source.app)
    )
      throw new ApiError(
        403,
        "source-not-allowed",
        `This credential may not name ${source.app} as a source. Let it name ${source.app} in cab's Settings › Connected agents.`,
      );
  }

  /**
   * The credential `credentialId` replaces the content of an open decision it asked, or Notice it
   * posted, from outside cab, under the ask's own rules and secret check. The decision keeps its id, thread, subject,
   * source and snooze; a new revision refuses an answer to the old content, and no reply is owed.
   * A settled or expired one is refused, as is a question for a Notice or the reverse. Keyed by `commandId` like the outside ask; any decision
   * the credential did not ask, or none, is the same not-found.
   */
  async updateFromOutside(
    decisionId: string,
    credentialId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<AssistantDecisionResponse> {
    assertNoticeBlocksNothing(input);
    const parsed = assistantOutsideDecisionUpdateSchema.safeParse(input);
    if (!parsed.success)
      throw new z.ZodError(refusalIssues(parsed.error.issues));
    const request = parsed.data;
    const question = outsideQuestion(request);
    if (!question) throw new ApiError(400, "invalid-input");
    this.assertAskedBy(decisionId, credentialId);
    const excluded = await access.exclusions(this.located(decisionId).taskId);
    const { applied } = receipted(
      this.db,
      this.now,
      request.commandId,
      { action: "outside-update", credentialId, decisionId, request },
      authorized,
      () => {
        this.assertAskedBy(decisionId, credentialId);
        const row = this.located(decisionId),
          now = this.now(),
          status = this.status(row, now);
        if (question.notice !== !!row.notice)
          throw new ApiError(
            400,
            "invalid-input",
            row.notice
              ? "This is a Notice, not a decision: update it with `notice`, as cab_notify and cab-assistant notify do."
              : "This is a decision, not a Notice: update it with `question` or `form`, as cab_update and cab-assistant ask do.",
          );
        if (status !== "open")
          throw new ApiError(
            409,
            "conflict",
            `This ${row.notice ? "Notice" : "decision"} ${status === "withdrawn" && row.cancelledAt === null && lapsed(row, now) ? "has expired" : `was ${status}`}, so it can't be updated. ${row.notice ? "Post a new Notice" : "Ask a new decision"} instead.`,
          );
        if (!excluded) throw new ApiError(503, "unavailable");
        // The card keeps its source, so its app must still be one the credential may name.
        this.assertSourceAllowed(credentialId, storedSource(row));
        if (!intact(question.strings, excluded))
          throw new ApiError(400, "invalid-input");
        assertMergeHasTask(question, row.repositoryTaskId);
        const times = outsideTimes(request, now);
        if (!times) throw expiryRefused(question.notice);
        updateOutsideDecision(this.db, { decisionId, question, times, now });
        return {};
      },
    );
    if (applied) this.options.attentionChanged?.();
    return this.disposed(decisionId, access);
  }

  /**
   * Where a task's decisions come from: the decision a finding task's decisions replace, as
   * recorded when it was filed, in the thread its task is in now and shown as its own read
   * shows it; and the watch whose run or finding started the task, its instruction redacted as
   * the watch read redacts it.
   */
  private async lineage(
    taskId: string,
    access: AssistantAccess,
    clock: Clock,
  ): Promise<Lineage> {
    const [prior] = this.questionRows(
      "q.id = (SELECT followsDecisionId FROM task_findings WHERE taskId = ?)",
      taskId,
    );
    const status = prior && this.status(prior, clock.now);
    const watch = this.db
      .prepare(
        `SELECT id, instruction FROM watches WHERE id IN
          (SELECT watchId FROM task_findings WHERE taskId = ?1
            UNION SELECT watchId FROM watch_occurrences WHERE taskId = ?1)`,
      )
      .get(taskId) as { id: string; instruction: string } | undefined;
    const lineage: Lineage = {};
    if (prior && status) {
      const shown = decision(
        prior,
        this.shownQuestion(prior, await access.exclusions(prior.taskId)),
        status,
        clock,
      );
      lineage.follows = {
        decisionId: shown.id,
        threadId: shown.threadId,
        status: shown.status,
        disposedAt: shown.disposedAt,
        form: shown.form,
        answers: shown.answers,
      };
    }
    if (watch) {
      // Exclusions are the installation's: a watch has no task of its own to name.
      const excluded = await access.exclusions(watch.id);
      const instruction = excluded && sanitizeText(watch.instruction, excluded);
      lineage.watch = {
        id: watch.id,
        instruction:
          instruction !== undefined && instruction.length <= assistantTextLimit
            ? instruction
            : null,
      };
    }
    return lineage;
  }

  /** The tasks watch occurrences started: routine work, kept out of Inbox activity and Today reading. */
  private occurrenceTasks(): Set<string> {
    return new Set(
      (
        this.db.prepare("SELECT taskId FROM watch_occurrences").all() as {
          taskId: string;
        }[]
      ).map((row) => row.taskId),
    );
  }

  /** Every thread `keep` selects by its archive and snooze, read as `read` shows it. */
  private async all(
    access: AssistantAccess,
    clock: Clock,
    keep: (thread: {
      id: string;
      archivedAt: number | null;
      snoozedUntil: number | null;
    }) => boolean = () => true,
  ) {
    // shortcut: reads every kept thread in full, search included; index shown text once threads number in the thousands.
    const ids = (
      this.db
        .prepare(
          "SELECT id, archivedAt, snoozedUntil FROM threads ORDER BY createdAt, rowid",
        )
        .all() as {
        id: string;
        archivedAt: number | null;
        snoozedUntil: number | null;
      }[]
    )
      .filter(keep)
      .map((row) => row.id);
    return (
      await Promise.all(ids.map((id) => this.read(id, access, clock)))
    ).map((response) => response.thread);
  }

  /**
   * When a finding task now in the thread last asked a decision that is not withdrawn, as the
   * thread read shows it (a native one only while its turn waits), or null if none has: a later
   * one than the thread's archive brings it back to the Inbox. A replaced version's turn can
   * still ask after its task closed; that one never counts.
   */
  private findingAskedAt(threadId: string): number | null {
    const findings = new Set(
      (
        this.db
          .prepare(
            "SELECT f.taskId FROM task_findings f JOIN tasks t ON t.id = f.taskId WHERE t.threadId = ?",
          )
          .all(threadId) as { taskId: string }[]
      ).map((row) => row.taskId),
    );
    if (!findings.size) return null;
    const asked = this.questionRows("t.threadId = ?", threadId)
      .filter(
        (row) => findings.has(row.taskId) && this.status(row) !== "withdrawn",
      )
      .map((row) => row.createdAt);
    return asked.length ? Math.max(...asked) : null;
  }

  /** A task with its runs; `asking` is whether it has an open decision. */
  private task(taskId: string, asking: boolean) {
    const created = createdByRun(this.db, "sourceTaskId", taskId);
    const stop = this.db
      .prepare("SELECT stoppedAt, runId FROM task_stops WHERE taskId = ?")
      .get(taskId) as { stoppedAt: number; runId: string | null } | undefined;
    const stored = this.db
      .prepare(
        // Insertion order: the clock can go back, and the latest run decides the status. An
        // outside task's placeholder run is never shown.
        "SELECT id, state, createdAt, finishedAt FROM runs WHERE taskId = ? AND taskId NOT IN (SELECT taskId FROM outside_tasks) ORDER BY rowid",
      )
      .all(taskId) as {
      id: string;
      state: string;
      createdAt: number;
      finishedAt: number | null;
    }[];
    const runs = stored.map((run) => ({
      id: run.id,
      status: runStatus(run.state),
      // Only the run in flight at the stop is the one it ended: one that had already failed keeps
      // its own failure.
      ...(stop && run.id === stop.runId ? { stoppedAt: stop.stoppedAt } : {}),
      startedAt: run.createdAt,
      finishedAt: run.finishedAt,
      ...(created.has(run.id) ? { created: created.get(run.id)! } : {}),
    }));
    const origin = this.db
      .prepare(
        // The thread the source task is in now: `sourceThreadId` records where it was, and it may have moved since.
        `SELECT o.runId, o.sourceTaskId AS taskId, s.threadId, o.watchId, r.createdAt AS runAt
          FROM task_origins o JOIN runs r ON r.id = o.runId JOIN tasks s ON s.id = o.sourceTaskId WHERE o.taskId = ?`,
      )
      .get(taskId) as
      | {
          runId: string;
          taskId: string;
          threadId: string;
          watchId: string | null;
          runAt: number;
        }
      | undefined;
    const task = this.db
      .prepare("SELECT state FROM tasks WHERE id = ?")
      .get(taskId) as { state: string } | undefined;
    const owed = !!this.db
      .prepare(
        `SELECT 1 WHERE EXISTS (SELECT 1 FROM questions WHERE taskId = ?1 AND ${owedAnswers})
          OR EXISTS (SELECT 1 FROM next_steps s JOIN runs r ON r.id = s.runId WHERE r.taskId = ?1 AND ${owedSteps})`,
      )
      .get(taskId);
    const watch = this.db
      .prepare("SELECT watchId FROM watch_occurrences WHERE taskId = ?")
      .get(taskId) as { watchId: string } | undefined;
    const agentStop = stop && this.runner.stopState(taskId);
    return {
      id: taskId,
      ...(stop ? { stoppedAt: stop.stoppedAt } : {}),
      ...(agentStop ? { agentStop } : {}),
      ...(watch ? { watchId: watch.watchId } : {}),
      ...(origin ? { origin } : {}),
      status: taskStatus(
        // An outside task never runs: once its decision is no longer open (it expired), it is done.
        task?.state === "open" &&
          !asking &&
          this.db
            .prepare("SELECT 1 FROM outside_tasks WHERE taskId = ?")
            .get(taskId)
          ? "done"
          : (task?.state ?? "cancelled"),
        runs.map((run) => run.status),
        asking,
        owed,
        () => this.runner.admissible(),
      ),
      runs,
    };
  }

  private questionRows(where: string, value: string): QuestionRow[] {
    return this.db
      .prepare(`${questionSelect} WHERE ${where} ORDER BY q.createdAt, q.rowid`)
      .all(value) as unknown as QuestionRow[];
  }

  private located(decisionId: string): QuestionRow {
    const [row] = this.questionRows("q.id = ?", decisionId);
    if (!row) throw new ApiError(404, "not-found");
    return row;
  }

  /** Where a decision stands at `now`. */
  private status(row: QuestionRow, now = this.now()): DecisionStatus {
    return decisionStatus(row, this.askable(row), now);
  }

  private askable(row: QuestionRow): boolean {
    // A native question can take an answer only while its turn waits for one.
    return row.kind !== "native" || this.runner.nativeLive(row.id);
  }

  /**
   * The question as the current exclusions let it be shown: its form and answers whole, or
   * none when they cannot be shown safely or the question cannot be shown as a form at all.
   */
  private shownQuestion(
    row: QuestionRow,
    excluded: readonly string[] | undefined,
  ): Shown {
    const withdrawReason =
      row.withdrawReason !== null && intact([row.withdrawReason], excluded)
        ? row.withdrawReason
        : null;
    const source = this.shownSource(row, excluded);
    const reply = replyState(row, excluded);
    const withheld = {
      source: row.kind,
      form: null,
      answers: null,
      evidence: [],
      stopped: null,
      holdsUp: null,
      withdrawReason,
      ...(source ? { outsideSource: source } : {}),
      ...(reply ? { reply: { ...reply, text: null } } : {}),
    };
    // It held a secret when it was captured, whatever the exclusions are now.
    if (row.withheld) return withheld;
    let form: QuestionForm;
    let answers: QuestionAnswers | null;
    let evidence: Evidence;
    let stopped: string | null;
    let holdsUp: string[] | null;
    try {
      form =
        row.kind === "plain"
          ? plainForm(row.prompt ?? "")
          : row.kind === "form"
            ? questionFormSchema.parse(JSON.parse(row.form ?? "null"))
            : nativeQuestionForm(
                structuredQuestionSetSchema.parse(
                  JSON.parse(row.request ?? "null"),
                ),
              );
      answers =
        row.answers === null
          ? null
          : questionAnswersSchema.parse(JSON.parse(row.answers));
      evidence =
        row.evidence === null
          ? []
          : evidenceSchema.parse(JSON.parse(row.evidence));
      stopped = row.stopped === null ? null : stoppedSchema.parse(row.stopped);
      holdsUp =
        row.holdsUp === null
          ? null
          : holdsUpSchema.parse(JSON.parse(row.holdsUp));
    } catch {
      // An agent's question too large to show as a form, or an unreadable stored answer:
      // withheld, never a failed read.
      return withheld;
    }
    // A plain question is its prompt; its form's own label and id are cab's.
    const asked = row.kind === "plain" ? [row.prompt ?? ""] : formStrings(form);
    return intact(
      [
        ...asked,
        ...evidenceStrings(evidence),
        ...blockStrings(stopped, holdsUp),
        ...answerStrings(answers),
      ],
      excluded,
    )
      ? {
          source: row.kind,
          form,
          answers,
          evidence,
          stopped,
          holdsUp,
          withdrawReason,
          ...(row.approvesMerge === null
            ? {}
            : { approvesMerge: row.approvesMerge }),
          ...(source ? { outsideSource: source } : {}),
          ...(row.repositoryTaskId !== null &&
          row.repositoryName !== null &&
          intact([row.repositoryName], excluded)
            ? {
                repositoryTask: {
                  id: row.repositoryTaskId,
                  repository: row.repositoryName,
                },
              }
            : {}),
          ...(reply ? { reply } : {}),
        }
      : withheld;
  }

  /** The source an outside asker named, when it is readable and can be shown safely. */
  private shownSource(
    row: QuestionRow,
    excluded: readonly string[] | undefined,
  ): AssistantDecision["source"] {
    const source = storedSource(row);
    if (!source) return undefined;
    const shown = shownSource(source, this.options.t3WebUrl?.());
    // The links too: the T3 one holds the configured origin.
    return intact(
      [
        ...sourceStrings(source),
        ...[shown.links.app, shown.links.web].filter((link) => link !== null),
      ],
      excluded,
    )
      ? shown
      : undefined;
  }
}

/** Refuses a Notice's `stopped` or `holdsUp` by name, which the schema's own refusal leaves out. */
function assertNoticeBlocksNothing(input: unknown): void {
  if (typeof input !== "object" || input === null || !("notice" in input))
    return;
  const field = (["stopped", "holdsUp"] as const).find((key) => key in input);
  if (field)
    throw new ApiError(
      400,
      "invalid-input",
      `A Notice asks nothing, so it takes no ${field}.`,
    );
}

/** Refuses a marked option on a question about no repository task, so no merge could follow. */
function assertMergeHasTask(
  question: OutsideQuestion,
  repositoryTaskId: string | null | undefined,
): void {
  if (question.approvesMerge !== null && !repositoryTaskId)
    throw new ApiError(
      400,
      "invalid-input",
      "approvesMerge needs the repository task whose merge it approves.",
    );
}

/** The refusal of an outside request's expiry; a Notice's says its own limit. */
const expiryRefused = (notice: boolean) =>
  new ApiError(
    400,
    "invalid-input",
    notice
      ? "A Notice's expiresAt must be later than now and at most 7 days ahead."
      : undefined,
  );

/** The source an outside asker named; undefined without one, or when it is unreadable. */
function storedSource(row: QuestionRow): OutsideSource | undefined {
  if (row.outsideSource === null) return undefined;
  try {
    return outsideSourceSchema.parse(JSON.parse(row.outsideSource));
  } catch {
    return undefined;
  }
}

/** What was last answered among `inThread` before `asked` was asked, for its Today card. */
function earlier(
  asked: AssistantDecision,
  inThread: readonly AssistantDecision[],
): Pick<AssistantDecision, "earlier"> {
  if (asked.follows || asked.kind === "notice") return {};
  const last = inThread.reduce<AssistantDecision | undefined>(
    (latest, d) =>
      d.status === "answered" &&
      d.disposedAt !== null &&
      d.disposedAt <= asked.createdAt &&
      d.disposedAt >= (latest?.disposedAt ?? 0)
        ? d
        : latest,
    undefined,
  );
  // A withheld answer shows nothing, never an older one as if it were the last.
  if (!last?.form || !last.answers || last.disposedAt === null) return {};
  return {
    earlier: {
      decisionId: last.id,
      disposedAt: last.disposedAt,
      form: last.form,
      answers: last.answers,
    },
  };
}

type Lineage = Pick<AssistantDecision, "follows" | "watch">;

/** A decision as shown: the question's redacted form and answers, the row's disposition. */
function decision(
  row: QuestionRow,
  shown: Shown,
  status: DecisionStatus,
  { now, nextCheckAt }: Clock,
  lineage: Lineage = {},
): AssistantDecision {
  const first = shown.form?.questions[0];
  return {
    id: row.id,
    threadId: row.threadId,
    taskId: row.taskId,
    revision: decisionRevision(row, status),
    status,
    kind: row.notice ? "notice" : row.kind,
    // A plain question's text is its one field's description.
    question:
      (row.kind === "plain" ? first?.description : first?.label) ?? null,
    // A Notice is stored as a question is, but has nothing to answer.
    ...(row.notice && row.kind === "form" && first?.description
      ? { context: first.description }
      : {}),
    form: row.notice ? null : shown.form,
    answers: shown.form && shown.answers,
    evidence: shown.evidence,
    ...(shown.stopped === null ? {} : { stopped: shown.stopped }),
    ...(shown.holdsUp === null ? {} : { holdsUp: shown.holdsUp }),
    ...(shown.approvesMerge === undefined || row.notice
      ? {}
      : { approvesMerge: shown.approvesMerge }),
    createdAt: row.createdAt,
    ...(row.updatedAt === null ? {} : { updatedAt: row.updatedAt }),
    disposedAt:
      status === "answered"
        ? row.answeredAt
        : status === "dismissed"
          ? row.dismissedAt
          : status === "withdrawn"
            ? // An explicit withdrawal, else its expiry once it lapsed.
              (row.cancelledAt ?? (lapsed(row, now) ? row.expiresAt : null))
            : null,
    snoozedUntil: snoozing(row.snoozedUntil, now) ? row.snoozedUntil : null,
    snoozeRevision: row.snoozeRevision,
    deadline: row.deadline,
    preparationMinutes: Math.floor(row.preparationMs / 60_000),
    atRisk: status === "open" && atRisk(row, now, nextCheckAt),
    expiresAt: row.expiresAt,
    withdrawReason: shown.withdrawReason,
    ...lineage,
    ...(row.outsideCredentialId !== null && row.outsideName !== null
      ? {
          outside: {
            credentialId: row.outsideCredentialId,
            name: row.outsideName,
          },
        }
      : {}),
    ...(shown.repositoryTask ? { repositoryTask: shown.repositoryTask } : {}),
    ...(shown.outsideSource ? { source: shown.outsideSource } : {}),
    ...(shown.reply ? { reply: shown.reply } : {}),
  };
}

/**
 * The reply a decision owes its outside asker, if any: where delivery stands, and for a failed one
 * the reply as cab would send it, each value redacted with the read's exclusions as it is when
 * sent (null when it cannot be shown safely).
 */
function replyState(
  row: QuestionRow,
  excluded: readonly string[] | undefined,
): AssistantDecision["reply"] {
  if (row.replyStatus === null || row.replyOutcome === null) return undefined;
  let text: string | null = null;
  if (row.replyStatus === "failed" && excluded)
    try {
      text = storedReply({ ...row, outcome: row.replyOutcome }, excluded);
    } catch {
      text = null;
    }
  return {
    status: row.replyStatus,
    failure: row.replyFailure,
    deliveredAt: row.replyDeliveredAt,
    // A frame past the read limit is left out, as other long text is, so the decision still reads.
    text: text !== null && text.length <= assistantTextLimit ? text : null,
  };
}

function newestFirst(
  a: { updatedAt: number; threadId: string },
  b: { updatedAt: number; threadId: string },
) {
  return b.updatedAt - a.updatedAt || a.threadId.localeCompare(b.threadId);
}

/**
 * `text` lowercased as a whole, so context rules such as Greek final sigma apply the same way to
 * text and query, and where each of its characters starts in the result.
 */
function fold(text: string): {
  chars: string[];
  starts: number[];
  text: string;
} {
  const chars = Array.from(text);
  const starts: number[] = [];
  let length = 0;
  for (const char of chars) {
    starts.push(length);
    length += char.toLocaleLowerCase().length;
  }
  const folded = text.toLocaleLowerCase();
  // Offsets hold only while lowering in context keeps each character's length; otherwise
  // match the text lowered a character at a time, whose offsets they are.
  return {
    chars,
    starts,
    text:
      folded.length === length
        ? folded
        : chars.map((char) => char.toLocaleLowerCase()).join(""),
  };
}

/** Up to 160 characters of `text` around the first match of folded `needle`, or null without one. */
function excerptOf(text: string, needle: string): string | null {
  const folded = fold(text);
  const at = folded.text.indexOf(needle);
  if (at < 0) return null;
  // The characters the match starts and ends in.
  const first = folded.starts.findLastIndex((start) => start <= at);
  const after = folded.starts.findIndex((start) => start >= at + needle.length);
  const end = after < 0 ? folded.chars.length : after;
  const room = Math.max(0, assistantSearchExcerptLimit - (end - first));
  const from = Math.max(
    0,
    Math.min(
      first - Math.floor(room / 2),
      folded.chars.length - assistantSearchExcerptLimit,
    ),
  );
  return folded.chars.slice(from, from + assistantSearchExcerptLimit).join("");
}

/** A snooze's end: null ends it; a set one must be later than now. */
function snoozeEnd(request: { until: number | null }, now: number) {
  if (request.until !== null && request.until <= now)
    throw new ApiError(400, "invalid-input");
  return request.until;
}

/** A subscription command's recorded id; malformed stored data is a service fault. */
/** The canonical endpoint a revoke or status names, or null when it is no push endpoint. */
function pushEndpointOf(input: unknown): string | null {
  const { endpoint } = assistantPushEndpointSchema.parse(input);
  try {
    return canonicalEndpoint(endpoint);
  } catch (error) {
    if (error instanceof InvalidSubscription) return null;
    throw error;
  }
}

/** Names a subscription to the web app without giving away its endpoint, which is secret. */
const subscriptionId = (endpoint: string) =>
  createHash("sha256").update(endpoint).digest("base64url");

function pushState(active: boolean): AssistantPushSubscriptionResponse {
  return validated(assistantPushSubscriptionResponseSchema, {
    apiVersion: assistantApiVersion,
    subscription: { active },
  });
}

type DecisionStatus = AssistantDecision["status"];

/**
 * Where a decision stands at `now`. An answer and a dismissal outlive the task. `askable` is
 * whether the question's requesting turn can still take an answer; an open one past its expiry
 * reads withdrawn.
 */
function decisionStatus(
  row: QuestionRow,
  askable: boolean,
  now: number,
): DecisionStatus {
  if (row.status === "answered") return "answered";
  if (row.status !== "open") return "withdrawn";
  if (row.dismissedAt !== null) return "dismissed";
  return row.taskState === "open" && askable && !expired(row, now)
    ? "open"
    : "withdrawn";
}

/** Whether an open question's expiry has passed at `now`; nothing is written when it does. */
const expired = (row: Pick<QuestionRow, "expiresAt">, now: number) =>
  row.expiresAt !== null && row.expiresAt <= now;

/** Whether an open question expired at `now` before its task was stopped, which withdrew it first. */
const lapsed = (
  row: Pick<QuestionRow, "expiresAt" | "stoppedAt">,
  now: number,
) =>
  expired(row, now) &&
  (row.stoppedAt === null || row.stoppedAt >= row.expiresAt!);

/** SQL true while an open question has not expired at the bound `now`. */
const unexpired = "(expiresAt IS NULL OR expiresAt > ?)";

/**
 * One opaque revision for the question and whether it is withdrawn. The question's revision
 * only increases, so the decision's changes when it is answered or dismissed; the low bit
 * changes when it is withdrawn, which can happen without the question changing.
 */
function decisionRevision(row: QuestionRow, status: DecisionStatus): number {
  return 2 * row.revision + (status === "withdrawn" ? 1 : 0);
}

/** A stored receipt; malformed stored data is a service fault, not invalid input. */
function receiptResult(result: string) {
  try {
    return receiptSchema.parse(JSON.parse(result));
  } catch {
    throw new Error("Stored assistant decision receipt is malformed");
  }
}

/** `text`'s shown first line once redacted with `excluded`; null when it cannot be shown safely. */
function shownLine(
  text: string,
  excluded: readonly string[] | undefined,
): string | null {
  const shown = excluded && sanitizeText(text, excluded);
  return shown && shown.length <= assistantTextLimit
    ? threadTitle(shown) || null
    : null;
}

/** A thread's shown title: the first non-empty line of its shown first message, at most 120 characters. */
export function threadTitle(text: string): string {
  const line =
    text
      .split(/\r?\n/)
      .map((part) => part.trim())
      .find(Boolean) ?? "";
  const characters = [...line];
  return characters.length <= 120
    ? line
    : `${characters.slice(0, 119).join("").trimEnd()}…`;
}

function runStatus(state: string): RunStatus {
  return state === "running" || state === "done" || state === "failed"
    ? state
    : "queued";
}

/**
 * A task's status: closed tasks keep their own state; an open task with an open decision is
 * waiting; otherwise it follows its latest run. With no run, or with a finished run and an
 * answer its agent is still owed, it is queued when an agent is configured, otherwise waiting.
 */
function taskStatus(
  taskState: string,
  runs: readonly RunStatus[],
  asking: boolean,
  owed: boolean,
  /** Reads the configuration, so it is asked only for an open task owed a run. */
  admissible: () => boolean,
): TaskStatus {
  if (taskState === "done") return "done";
  if (taskState === "cancelled") return "cancelled";
  if (asking) return "waiting";
  const latest = runs.at(-1);
  if (latest === undefined || (latest === "done" && owed))
    return admissible() ? "queued" : "waiting";
  return latest;
}

/** A task's stored title: the text when it is already a whole title, never a cut of it. */
export function taskTitle(text: string): string {
  // Never a cut: exclusions match whole values, so a fragment of one would escape them.
  return !/[\r\n]/.test(text) && text === text.trim() && [...text].length <= 120
    ? text
    : "Thread request";
}

/**
 * Records an operator message in an existing thread and the open task it starts, keyed by
 * `commandId`: the one way a task begins, for a start, a follow-up and a watch occurrence.
 * Runs inside the caller's transaction; the caller hands the task to the runner once it commits.
 */
export function insertTask(
  db: Database,
  message: {
    threadId: string;
    text: string;
    commandId: string;
    payloadHash: string;
    now: number;
  },
): string {
  const taskId = randomUUID();
  db.prepare(
    "INSERT INTO tasks (id, threadId, title, state, runtime, sessionId, createdAt) VALUES (?, ?, ?, 'open', NULL, NULL, ?)",
  ).run(taskId, message.threadId, taskTitle(message.text), message.now);
  db.prepare(
    `INSERT INTO messages (id, threadId, sequence, author, text, taskId, runId, commandId, payloadHash, createdAt) VALUES (?, ?, ${lastSequence("?")} + 1, 'operator', ?, ?, NULL, ?, ?, ?)`,
  ).run(
    randomUUID(),
    message.threadId,
    message.threadId,
    message.threadId,
    message.text,
    taskId,
    message.commandId,
    message.payloadHash,
    message.now,
  );
  return taskId;
}

/**
 * Applies a command once: `commandId` and a digest of the whole request go in `receipts`
 * with the effect's result, in one transaction with the authority check. A replay applies
 * nothing and returns the recorded result; the same key with another request, or a key a
 * message used, conflicts.
 */
export function receipted(
  db: Database,
  now: () => number,
  commandId: string,
  request: unknown,
  authorized: () => void,
  effect: () => Record<string, string>,
): { applied: boolean; result: Record<string, string> } {
  const payloadHash = digest(request);
  return transaction(db, () => {
    authorized();
    const prior = db
      .prepare("SELECT payloadHash, result FROM receipts WHERE commandId = ?")
      .get(commandId) as { payloadHash: string; result: string } | undefined;
    if (
      prior ||
      db.prepare("SELECT 1 FROM messages WHERE commandId = ?").get(commandId)
    ) {
      if (!prior || prior.payloadHash !== payloadHash)
        throw new ApiError(409, "conflict");
      return { applied: false, result: storedReceipt(prior.result) };
    }
    const result = effect();
    db.prepare(
      "INSERT INTO receipts (commandId, payloadHash, result, createdAt) VALUES (?, ?, ?, ?)",
    ).run(commandId, payloadHash, JSON.stringify(result), now());
    return { applied: true, result };
  });
}

/** A stored receipt's result; malformed stored data is a service fault, not invalid input. */
function storedReceipt(result: string): Record<string, string> {
  try {
    return z.record(z.string(), z.string()).parse(JSON.parse(result));
  } catch {
    throw new Error("Stored command receipt is malformed");
  }
}

/** Not a ZodError: a response that fails its own contract is a service fault, not bad input. */
export function validated<T>(
  schema: { safeParse(value: unknown): { success: boolean; data?: T } },
  value: unknown,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error("Assistant response failed validation");
  return parsed.data as T;
}

/** A digest of `value` independent of key order, so a retry with reordered keys is the same request. */
export function digest(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, field]) => field !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, field]) => `${JSON.stringify(key)}:${canonical(field)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
