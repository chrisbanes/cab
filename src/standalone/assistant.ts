import { createHash, randomUUID } from "node:crypto";
import {
  assistantCommandScopes,
  assistantDecisionIntentSchema,
  assistantDecisionIntentScope as intentScope,
  assistantDecisionDisposedAt,
  assistantDecisionRevision,
  assistantDecisionRow,
  assistantDecisionRows,
  assistantDecisionStatus,
  assistantThreadIds,
  type AssistantDecisionRow,
} from "../core/assistant-decisions.js";
import {
  AssistantThreadStore,
  assistantRunStatus,
  assistantTaskStatus,
  assistantThreadTitle,
} from "../core/assistant-threads.js";
import type { DomainStore } from "../core/domain.js";
import {
  DomainConflictError,
  DomainNotFoundError,
  DomainOperationError,
  DomainPolicyError,
} from "../core/domain-errors.js";
import { materialDigest } from "../core/delivery.js";
import { InboxLifecycle } from "../core/inbox-lifecycle.js";
import { builtInProject } from "../core/project-names.js";
import {
  nativeQuestionAnswers,
  nativeQuestionForm,
  validateQuestionAnswers,
  type QuestionAnswers,
} from "../core/question-forms.js";
import type { Database } from "../core/store.js";
import {
  assistantApiVersion,
  assistantDecisionAnswerSchema,
  assistantDecisionDismissSchema,
  assistantDecisionResponseSchema,
  assistantInboxResponseSchema,
  assistantTextLimit,
  assistantThreadResponseSchema,
  assistantThreadStartSchema,
  assistantTodayResponseSchema,
  type AssistantDecision,
  type AssistantDecisionResponse,
  type AssistantInboxResponse,
  type AssistantThreadResponse,
  type AssistantTodayResponse,
} from "../operator/assistant-contracts.js";
import type { QuestionRead } from "../operator/contracts.js";
import { sanitizeConversationText } from "./conversation-history.js";
import type { CoordinationView } from "./coordination-view.js";
import { OperatorApiError } from "./operator-api.js";

/** The task's current redaction exclusions, or undefined when they cannot be prepared safely. */
export type TaskExclusions = (
  taskId: string,
) => Promise<readonly string[] | undefined>;

/** What the operator API lends the assistant: the reads and commands task pages use. */
export interface AssistantAccess {
  exclusions: TaskExclusions;
  /** The task question read: its exact form and answers, or null when they cannot be shown safely. */
  question: (
    taskId: string,
    interactionId: string,
  ) => Promise<QuestionRead["data"]>;
  coordination: () => CoordinationView;
}

// The coordination receipt scope of each question kind's answer command.
const answerScopes = {
  plain: "answer-question",
  cab: "answer-question-form",
  native: "answer-runtime-question",
} as const;

/**
 * The operations behind assistant API v1: start a subject thread, read it, and record each
 * finished run's reply. Clients reach storage and execution only through these.
 */
export class Assistant {
  private readonly threads: AssistantThreadStore;

  constructor(
    private readonly db: Database,
    private readonly domain: () => DomainStore,
  ) {
    this.threads = new AssistantThreadStore(db);
  }

  /**
   * Starts a thread with one task in the built-in project. The command id keys the task's
   * creation and the thread records in one transaction, so a replay returns the same thread
   * and a crash leaves either everything or nothing. Every write happens before the first
   * await, so callers check authority immediately before calling.
   */
  async start(
    input: unknown,
    access: AssistantAccess,
  ): Promise<{ created: boolean; response: AssistantThreadResponse }> {
    const { commandId, text } = assistantThreadStartSchema.parse(input);
    const payloadHash = createHash("sha256")
      .update(JSON.stringify({ text }))
      .digest("hex");
    const prior = this.threads.command(commandId);
    if (prior) {
      if (prior.payloadHash !== payloadHash)
        throw new OperatorApiError(409, "conflict");
      return {
        created: false,
        response: await this.shown(prior.subjectThreadId, access),
      };
    }
    const subjectThreadId = randomUUID(),
      taskId = randomUUID(),
      // Never a cut: exclusions match whole values, so a fragment of one would escape them.
      title =
        !/[\r\n]/.test(text) && text === text.trim() && [...text].length <= 120
          ? text
          : "Thread request";
    try {
      this.domain().execute(
        {
          type: "task.create",
          key: commandId,
          actor: "operator",
          projectId: builtInProject.id,
          taskId,
          title,
          outcome: text,
          ready: true,
        },
        () =>
          this.threads.start({
            subjectThreadId,
            messageId: randomUUID(),
            title,
            text,
            taskId,
            commandId,
            payloadHash,
          }),
      );
    } catch (error) {
      // A key the operator API already used for another command conflicts like a changed payload.
      if (error instanceof DomainConflictError)
        throw new OperatorApiError(409, "conflict");
      if (error instanceof DomainNotFoundError)
        throw new OperatorApiError(404, "not-found");
      if (error instanceof DomainPolicyError)
        throw new OperatorApiError(
          error.code === "forbidden" ? 403 : 400,
          error.code,
        );
      throw error;
    }
    return {
      created: true,
      response: await this.shown(subjectThreadId, access),
    };
  }

  /** A committed thread's response; failing to show it says nothing about the commit. */
  private async shown(subjectThreadId: string, access: AssistantAccess) {
    try {
      return await this.read(subjectThreadId, access);
    } catch {
      throw new OperatorApiError(503, "command-outcome-unknown");
    }
  }

  /** Reads a thread without writing; message text is redacted with current exclusions. */
  async read(
    subjectThreadId: string,
    access: AssistantAccess,
  ): Promise<AssistantThreadResponse> {
    const thread = this.threads.thread(subjectThreadId);
    if (!thread) throw new OperatorApiError(404, "not-found");
    const taskIds = [...new Set(thread.messages.map((m) => m.taskId))];
    // Statuses come from the same synchronous snapshot as the messages: a run that completes
    // while exclusions are prepared would otherwise read as done without its reply.
    const tasks = taskIds.map((taskId) => {
      const runs = this.runs(taskId);
      const task = this.db
        .prepare("SELECT state FROM domain_tasks WHERE id = ?")
        .get(taskId) as { state: string } | undefined;
      return {
        id: taskId,
        status: assistantTaskStatus(
          task?.state ?? "cancelled",
          runs.map((run) => run.status),
          task?.state === "open" && this.domain().admission(taskId).eligible,
        ),
        runs,
      };
    });
    const excluded = new Map(
      await Promise.all(
        taskIds.map(async (id) => [id, await access.exclusions(id)] as const),
      ),
    );
    const decisions = await this.decisions(subjectThreadId, access);
    const messages = thread.messages.map((message) => {
      const values = excluded.get(message.taskId);
      const text =
        values && sanitizeConversationText(message.text ?? "", values);
      // Withheld rather than cut: a cut could split a redaction or misquote the agent.
      return {
        ...message,
        text:
          text !== undefined && text.length <= assistantTextLimit ? text : null,
      };
    });
    // The stored title predates current exclusions, so the shown one comes from the shown text.
    const first = messages.find((m) => m.author === "operator")?.text;
    const parsed = assistantThreadResponseSchema.safeParse({
      apiVersion: assistantApiVersion,
      thread: {
        ...thread,
        title: first ? assistantThreadTitle(first) : "Untitled thread",
        messages,
        tasks,
        decisions,
      },
    });
    // Not a ZodError: a response that fails its own contract is a service fault, not bad input.
    if (!parsed.success) throw new Error("Assistant thread failed validation");
    return parsed.data;
  }

  /** A thread's decisions, oldest first; statuses come from rows read after the questions. */
  private async decisions(
    subjectThreadId: string,
    access: AssistantAccess,
  ): Promise<AssistantDecision[]> {
    const asked = assistantDecisionRows(this.db, subjectThreadId);
    if (!asked.length) return [];
    const shown = await Promise.all(asked.map((row) => readable(access, row)));
    const current = new Map(
      assistantDecisionRows(this.db, subjectThreadId).map((row) => [
        row.id,
        row,
      ]),
    );
    const view = access.coordination();
    return asked.map((row, index) =>
      decision(current.get(row.id) ?? row, shown[index]!, view),
    );
  }

  /** Every thread, read as `read` shows it. */
  private async all(access: AssistantAccess) {
    // shortcut: reads every thread in full; list from an index once listing and search land (#1923).
    return (
      await Promise.all(
        assistantThreadIds(this.db).map((id) => this.read(id, access)),
      )
    ).map((response) => response.thread);
  }

  /** One row per thread, newest activity first, with its count of open decisions. */
  async inbox(access: AssistantAccess): Promise<AssistantInboxResponse> {
    const rows = (await this.all(access))
      .map((thread) => ({
        threadId: thread.id,
        title: thread.title,
        updatedAt: Math.max(
          thread.createdAt,
          ...thread.messages.map((m) => m.createdAt),
          ...thread.decisions.map((d) => d.disposedAt ?? d.createdAt),
        ),
        openDecisions: thread.decisions.filter((d) => d.status === "open")
          .length,
      }))
      .sort(
        (a, b) =>
          b.updatedAt - a.updatedAt || a.threadId.localeCompare(b.threadId),
      );
    return validated(assistantInboxResponseSchema, {
      apiVersion: assistantApiVersion,
      rows,
    });
  }

  /** Every open decision, oldest first, and each thread's latest shown reply to read. */
  async today(access: AssistantAccess): Promise<AssistantTodayResponse> {
    const threads = await this.all(access);
    const decisions = threads
      .flatMap((thread) => thread.decisions)
      .filter((d) => d.status === "open")
      // Stable: questions asked in the same second keep the order they were asked.
      .sort((a, b) => a.createdAt - b.createdAt);
    const reading = threads
      .flatMap((thread) => {
        const reply = thread.messages.findLast(
          (m) => m.author === "agent" && m.text !== null,
        );
        return reply
          ? [
              {
                threadId: thread.id,
                title: thread.title,
                messageId: reply.id,
                text: reply.text!,
                createdAt: reply.createdAt,
              },
            ]
          : [];
      })
      .sort((a, b) => b.createdAt - a.createdAt);
    return validated(assistantTodayResponseSchema, {
      apiVersion: assistantApiVersion,
      decisions,
      reading,
    });
  }

  /**
   * Answers an open decision through its question's coordination command. `authorized` checks
   * the caller's authority again just before the write. A replay returns the decision as it
   * now stands.
   */
  async answer(
    decisionId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<AssistantDecisionResponse> {
    const request = assistantDecisionAnswerSchema.parse(input);
    const located = this.located(decisionId);
    const shown =
      (await readable(access, located)) ?? withheldQuestion(located);
    const view = access.coordination();
    authorized();
    // Nothing awaits from here to the answer's write, so no other command or revocation lands between.
    const revisions = this.intend(
      decisionId,
      "answer",
      request,
      answerScopes[shown.source],
      view,
      () => {
        // An answer the operator could not see is refused, as on the task page.
        if (!shown.form) throw new OperatorApiError(403, "forbidden");
        validateQuestionAnswers(shown.form, request.answers);
        // The plain answer command refuses blank text; refuse it before the intent binds the key.
        if (shown.source === "plain" && !request.answers.answer?.text.trim())
          throw new OperatorApiError(400, "invalid-input");
      },
    );
    try {
      await this.record(view, shown.source, {
        taskId: located.taskId,
        key: request.commandId,
        interactionId: decisionId,
        expectedRevision: revisions.interaction,
        answers: request.answers,
      });
    } catch (error) {
      throw commandError(error);
    }
    return this.disposed(decisionId, access);
  }

  /**
   * Dismisses an open decision through its Inbox item: no answer, approval or delivery. The
   * question must still be unanswered at the revision the command recorded.
   */
  async dismiss(
    decisionId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<AssistantDecisionResponse> {
    const request = assistantDecisionDismissSchema.parse(input);
    authorized();
    const revisions = this.intend(
      decisionId,
      "dismiss",
      request,
      "inbox",
      access.coordination(),
    );
    try {
      new InboxLifecycle(this.db).command(
        {
          type: "inbox.dismiss",
          key: request.commandId,
          itemId: decisionId,
          expectedRevision: revisions.lifecycle,
        },
        () => {
          const current = this.located(decisionId);
          if (
            current.interactionStatus !== "open" ||
            current.interactionRevision !== revisions.interaction
          )
            throw new DomainConflictError("Decision changed");
        },
      );
    } catch (error) {
      throw commandError(error);
    }
    return this.disposed(decisionId, access);
  }

  private located(decisionId: string): AssistantDecisionRow {
    const row = assistantDecisionRow(this.db, decisionId);
    if (!row) throw new OperatorApiError(404, "not-found");
    return row;
  }

  /**
   * Binds `commandId` to the whole request before its effect (coding standard 1), and returns
   * the question and Inbox revisions the effect is sent with: those first recorded, so a replay
   * resends exactly what the first attempt sent. A changed request under the key, or a key
   * another command used, conflicts; so does a fresh command on a decision that is not open at
   * `expectedRevision`.
   */
  private intend(
    decisionId: string,
    action: "answer" | "dismiss",
    request: { commandId: string; expectedRevision: number },
    scope: string,
    view: CoordinationView,
    fresh: () => void = () => {},
  ): { interaction: number; lifecycle: number } {
    const payloadHash = materialDigest({ decisionId, action, request });
    const prior = this.db
      .prepare(
        "SELECT payloadHash, result FROM coordination_operator_receipts WHERE scope = ? AND commandKey = ?",
      )
      .get(intentScope, request.commandId) as
      | { payloadHash: string; result: string }
      | undefined;
    if (prior && prior.payloadHash !== payloadHash)
      throw new OperatorApiError(409, "conflict");
    const held = assistantCommandScopes(this.db, request.commandId).filter(
      (other) => other !== intentScope,
    );
    if (held.some((other) => other !== scope) || (!prior && held.length))
      throw new OperatorApiError(409, "conflict");
    const recorded = prior && intentRevisions(prior.result);
    if (recorded && held.length) return recorded;
    // A fresh command, or one whose intent a crash left without its effect, is checked now.
    const row = this.located(decisionId);
    if (
      assistantDecisionStatus(row, askable(row, view)) !== "open" ||
      assistantDecisionRevision(row, "open") !== request.expectedRevision
    )
      throw new OperatorApiError(409, "conflict");
    fresh();
    if (recorded) return recorded;
    const revisions = {
      decisionId,
      interaction: row.interactionRevision,
      lifecycle: row.lifecycleRevision,
    };
    this.db
      .prepare(
        "INSERT INTO coordination_operator_receipts (scope, commandKey, payloadHash, result) VALUES (?, ?, ?, ?)",
      )
      .run(
        intentScope,
        request.commandId,
        payloadHash,
        JSON.stringify(revisions),
      );
    return revisions;
  }

  /** Starts the answer command for the question's kind; it writes before it first awaits. */
  private record(
    view: CoordinationView,
    source: QuestionRead["data"]["source"],
    command: {
      taskId: string;
      key: string;
      interactionId: string;
      expectedRevision: number;
      answers: QuestionAnswers;
    },
  ): Promise<unknown> {
    const { answers, ...rest } = command;
    if (source === "plain")
      return view.answerQuestion({
        ...rest,
        answer: answers.answer?.text ?? "",
      });
    if (source === "cab") return view.answerQuestionForm(command);
    // The stored native request, not the shown form: a replay must resend the same answers.
    const native = view
      .readTask(command.taskId)
      .runtimeQuestions?.find((q) => q.interactionId === command.interactionId);
    if (!native) throw new OperatorApiError(404, "not-found");
    return view.answerRuntimeQuestion({
      ...rest,
      answers: nativeQuestionAnswers(
        nativeQuestionForm(native.request.questions),
        answers,
      ),
    });
  }

  /** A recorded command's decision; failing to show it says nothing about the record. */
  private async disposed(
    decisionId: string,
    access: AssistantAccess,
  ): Promise<AssistantDecisionResponse> {
    try {
      const shown = await readable(access, this.located(decisionId));
      return validated(assistantDecisionResponseSchema, {
        apiVersion: assistantApiVersion,
        decision: decision(
          this.located(decisionId),
          shown,
          access.coordination(),
        ),
      });
    } catch {
      throw new OperatorApiError(503, "command-outcome-unknown");
    }
  }

  /** The completion hook: records a finished run's reply when a thread holds its task. */
  runFinished(workId: string): void {
    const binding = this.db
      .prepare("SELECT taskId FROM task_execution_bindings WHERE workId = ?")
      .get(workId) as { taskId: string } | undefined;
    if (binding && this.threads.holds(binding.taskId))
      this.recordReply(binding.taskId, workId);
  }

  /** Startup recovery: records replies a crash kept the completion hook from recording. */
  recoverReplies(): void {
    for (const taskId of this.threads.taskIds())
      for (const run of this.runs(taskId))
        if (run.status === "done") this.recordReply(taskId, run.id);
  }

  /** Records the run's final agent item once, if it completed: an omitted final answer adds none. */
  private recordReply(taskId: string, runId: string): void {
    if (this.threads.replied(runId)) return;
    const item = this.db
      .prepare(
        "SELECT lifecycle, text FROM conversation_history_items WHERE workId = ? ORDER BY sequence DESC LIMIT 1",
      )
      .get(runId) as { lifecycle: string; text: string | null } | undefined;
    if (item?.lifecycle === "completed" && item.text !== null)
      this.threads.recordReply({ taskId, runId, text: item.text });
  }

  private runs(taskId: string) {
    return (
      this.db
        .prepare(
          "SELECT b.workId AS id, i.state AS state FROM task_execution_bindings b JOIN execution_intents i ON i.workId = b.workId WHERE b.taskId = ? ORDER BY b.rowid",
        )
        .all(taskId) as { id: string; state: string }[]
    ).map((run) => ({ id: run.id, status: assistantRunStatus(run.state) }));
  }
}

// The receipt scope that binds a decision command's id to its whole request.
/** The revisions a decision command's intent recorded; malformed stored data is a service fault, not invalid input. */
function intentRevisions(result: string) {
  try {
    return assistantDecisionIntentSchema.parse(JSON.parse(result));
  } catch {
    throw new Error("Stored assistant decision intent is malformed");
  }
}

/**
 * Whether the question's requesting work can still take an answer, as the task's question read
 * decides it but regardless of what privacy lets it show. Reads and writes use the same rule.
 */
function askable(row: AssistantDecisionRow, view: CoordinationView): boolean {
  // The same checks the answer command applies, so a decision shown open can be answered.
  if (row.nativeState !== null) return view.runtimeQuestionEligibility(row.id);
  return (
    (row.formState ?? "available") === "available" &&
    view.ownQuestionEligibility(row.id)
  );
}

/**
 * The question read for a decision, or null when it cannot be read (an agent's question too
 * large to show as a form, say): the decision is then withheld, so it never fails other reads.
 */
async function readable(
  access: AssistantAccess,
  row: AssistantDecisionRow,
): Promise<QuestionRead["data"] | null> {
  return access.question(row.taskId, row.id).catch((error: unknown) => {
    // A refused read (a privacy race, a missing task) keeps its meaning.
    if (error instanceof OperatorApiError) throw error;
    return null;
  });
}

/** A decision whose question cannot be shown: no form, so it can be dismissed but not answered. */
function withheldQuestion(row: AssistantDecisionRow) {
  return {
    source:
      row.nativeState !== null
        ? ("native" as const)
        : row.formState !== null
          ? ("cab" as const)
          : ("plain" as const),
    form: null,
    answers: null,
  };
}

/** A decision as shown: the question read's redacted form and answers, the row's disposition. */
function decision(
  row: AssistantDecisionRow,
  read: QuestionRead["data"] | null,
  view: CoordinationView,
): AssistantDecision {
  const status = assistantDecisionStatus(row, askable(row, view));
  // An unreadable question is withheld, as one the current exclusions cannot show whole.
  const shown = read ?? withheldQuestion(row);
  const first = shown.form?.questions[0];
  return {
    id: row.id,
    threadId: row.threadId,
    taskId: row.taskId,
    revision: assistantDecisionRevision(row, status),
    status,
    kind: shown.source === "cab" ? "form" : shown.source,
    // A plain question's text is its one field's description.
    question:
      (shown.source === "plain" ? first?.description : first?.label) ?? null,
    form: shown.form,
    answers: shown.form && shown.answers,
    createdAt: row.createdAt,
    disposedAt: assistantDecisionDisposedAt(row, status),
  };
}

/** Not a ZodError: a response that fails its own contract is a service fault, not bad input. */
function validated<T>(
  schema: { safeParse(value: unknown): { success: boolean; data?: T } },
  value: unknown,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error("Assistant response failed validation");
  return parsed.data as T;
}

/**
 * A refused decision command. A conflict is a key reused with a changed payload, or a
 * decision that changed since the client read it; the client rereads to tell which.
 */
function commandError(error: unknown): unknown {
  if (error instanceof DomainConflictError)
    return new OperatorApiError(409, "conflict");
  if (error instanceof DomainNotFoundError)
    return new OperatorApiError(404, "not-found");
  if (error instanceof DomainPolicyError)
    return new OperatorApiError(
      error.code === "forbidden" ? 403 : 400,
      error.code,
    );
  // The answer was recorded, but waking its agent failed.
  if (error instanceof DomainOperationError)
    return new OperatorApiError(503, "command-outcome-unknown");
  return error;
}
