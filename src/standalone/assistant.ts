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
  assistantThreadResponseSchema,
  assistantThreadStartSchema,
  type AssistantThreadResponse,
} from "../operator/assistant-contracts.js";
import { OperatorApiError } from "./operator-api.js";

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
   * and a crash leaves either everything or nothing.
   */
  start(input: unknown): {
    created: boolean;
    response: AssistantThreadResponse;
  } {
    const { commandId, text } = assistantThreadStartSchema.parse(input);
    const payloadHash = createHash("sha256")
      .update(JSON.stringify({ text }))
      .digest("hex");
    const prior = this.threads.command(commandId);
    if (prior) {
      if (prior.payloadHash !== payloadHash)
        throw new OperatorApiError(409, "conflict");
      return { created: false, response: this.read(prior.subjectThreadId) };
    }
    const subjectThreadId = randomUUID(),
      taskId = randomUUID(),
      title = assistantThreadTitle(text);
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
    return { created: true, response: this.read(subjectThreadId) };
  }

  read(subjectThreadId: string): AssistantThreadResponse {
    const thread = this.threads.thread(subjectThreadId);
    if (!thread) throw new OperatorApiError(404, "not-found");
    const taskIds = [...new Set(thread.messages.map((m) => m.taskId))];
    // A reply whose completion hook did not run (a crash) is recorded on the next read.
    for (const taskId of taskIds) this.recordReplies(taskId);
    const current = this.threads.thread(subjectThreadId) ?? thread;
    return assistantThreadResponseSchema.parse({
      apiVersion: assistantApiVersion,
      thread: {
        ...current,
        tasks: taskIds.map((taskId) => {
          const runs = this.runs(taskId);
          const task = this.db
            .prepare("SELECT state FROM domain_tasks WHERE id = ?")
            .get(taskId) as { state: string } | undefined;
          return {
            id: taskId,
            status: assistantTaskStatus(
              task?.state ?? "cancelled",
              runs.map((run) => run.status),
              task?.state === "open" &&
                this.domain().admission(taskId).eligible,
            ),
            runs,
          };
        }),
      },
    });
  }

  /** Records the final captured agent text of each finished run of the task, once per run. */
  recordReplies(taskId: string): void {
    for (const run of this.runs(taskId)) {
      if (run.status !== "done" || this.threads.replied(run.id)) continue;
      const item = this.db
        .prepare(
          "SELECT text FROM conversation_history_items WHERE workId = ? AND lifecycle = 'completed' ORDER BY sequence DESC LIMIT 1",
        )
        .get(run.id) as { text: string } | undefined;
      if (item)
        this.threads.recordReply({ taskId, runId: run.id, text: item.text });
    }
  }

  /** The completion hook: records the reply when the finished run belongs to a thread's task. */
  runFinished(workId: string): void {
    const binding = this.db
      .prepare("SELECT taskId FROM task_execution_bindings WHERE workId = ?")
      .get(workId) as { taskId: string } | undefined;
    if (binding) this.recordReplies(binding.taskId);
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
