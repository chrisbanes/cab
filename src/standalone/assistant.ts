import { createHash, randomUUID } from "node:crypto";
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
  DomainPolicyError,
} from "../core/domain-errors.js";
import { builtInProject } from "../core/project-names.js";
import type { Database } from "../core/store.js";
import {
  assistantApiVersion,
  assistantTextLimit,
  assistantThreadResponseSchema,
  assistantThreadStartSchema,
  type AssistantThreadResponse,
} from "../operator/assistant-contracts.js";
import { sanitizeConversationText } from "./conversation-history.js";
import { OperatorApiError } from "./operator-api.js";

/** The task's current redaction exclusions, or undefined when they cannot be prepared safely. */
export type TaskExclusions = (
  taskId: string,
) => Promise<readonly string[] | undefined>;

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
    exclusions: TaskExclusions,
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
        response: await this.shown(prior.subjectThreadId, exclusions),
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
      response: await this.shown(subjectThreadId, exclusions),
    };
  }

  /** A committed thread's response; failing to show it says nothing about the commit. */
  private async shown(subjectThreadId: string, exclusions: TaskExclusions) {
    try {
      return await this.read(subjectThreadId, exclusions);
    } catch {
      throw new OperatorApiError(503, "command-outcome-unknown");
    }
  }

  /** Reads a thread without writing; message text is redacted with current exclusions. */
  async read(
    subjectThreadId: string,
    exclusions: TaskExclusions,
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
        taskIds.map(async (id) => [id, await exclusions(id)] as const),
      ),
    );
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
      },
    });
    // Not a ZodError: a response that fails its own contract is a service fault, not bad input.
    if (!parsed.success) throw new Error("Assistant thread failed validation");
    return parsed.data;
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
