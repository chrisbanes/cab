import { randomUUID } from "node:crypto";
import type { Database } from "./store.js";

/** The statuses assistant API v1 shows; the operator contract validates the same values. */
type RunStatus = "queued" | "running" | "waiting" | "done" | "failed";
type TaskStatus = RunStatus | "cancelled";

/** A stored thread message, as assistant API v1 reads it before redaction. */
export interface AssistantMessageRow {
  id: string;
  author: "operator" | "agent";
  text: string;
  createdAt: number;
  taskId: string;
  runId: string | null;
}

/**
 * Subject threads (ADR-1041): the lasting conversation that outlives its tasks and agent
 * sessions. `subjectThreadId` names a subject thread; elsewhere `threadId` is a runtime
 * conversation. Additive tables, created idempotently.
 */
export class AssistantThreadStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS assistant_threads (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      createdAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS assistant_messages (
      id TEXT PRIMARY KEY,
      subjectThreadId TEXT NOT NULL REFERENCES assistant_threads(id),
      sequence INTEGER NOT NULL,
      author TEXT NOT NULL CHECK(author IN ('operator','agent')),
      text TEXT NOT NULL,
      taskId TEXT NOT NULL,
      runId TEXT UNIQUE,
      commandId TEXT UNIQUE,
      payloadHash TEXT,
      createdAt INTEGER NOT NULL,
      UNIQUE(subjectThreadId, sequence),
      CHECK ((author = 'operator') = (commandId IS NOT NULL AND payloadHash IS NOT NULL)),
      CHECK ((author = 'agent') = (runId IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS assistant_messages_task
      ON assistant_messages(taskId);`);
  }

  /** The thread an operator command started or wrote to, and the payload it carried. */
  command(
    commandId: string,
  ): { subjectThreadId: string; payloadHash: string } | undefined {
    const row = this.db
      .prepare(
        "SELECT subjectThreadId, payloadHash FROM assistant_messages WHERE commandId = ?",
      )
      .get(commandId) as
      | { subjectThreadId: string; payloadHash: string }
      | undefined;
    return row && { ...row };
  }

  /** Records a new thread and its first operator message; run inside the task's transaction. */
  start(input: {
    subjectThreadId: string;
    messageId: string;
    title: string;
    text: string;
    taskId: string;
    commandId: string;
    payloadHash: string;
  }): void {
    const now = this.now();
    this.db
      .prepare(
        "INSERT INTO assistant_threads (id, title, createdAt) VALUES (?, ?, ?)",
      )
      .run(input.subjectThreadId, input.title, now);
    this.db
      .prepare(
        "INSERT INTO assistant_messages (id, subjectThreadId, sequence, author, text, taskId, runId, commandId, payloadHash, createdAt) VALUES (?, ?, 1, 'operator', ?, ?, NULL, ?, ?, ?)",
      )
      .run(
        input.messageId,
        input.subjectThreadId,
        input.text,
        input.taskId,
        input.commandId,
        input.payloadHash,
        now,
      );
  }

  /** Appends a run's reply to the thread that holds its task; a run replies at most once. */
  recordReply(input: { taskId: string; runId: string; text: string }): void {
    this.db
      .prepare(
        `INSERT INTO assistant_messages
          (id, subjectThreadId, sequence, author, text, taskId, runId, commandId, payloadHash, createdAt)
        SELECT ?, t.subjectThreadId,
          (SELECT MAX(sequence) + 1 FROM assistant_messages WHERE subjectThreadId = t.subjectThreadId),
          'agent', ?, ?, ?, NULL, NULL, ?
        FROM (SELECT subjectThreadId FROM assistant_messages
          WHERE taskId = ? AND author = 'operator' ORDER BY sequence LIMIT 1) t
        WHERE true
        ON CONFLICT(runId) DO NOTHING`,
      )
      .run(
        randomUUID(),
        input.text,
        input.taskId,
        input.runId,
        this.now(),
        input.taskId,
      );
  }

  /** Whether a thread holds the task; an indexed lookup. */
  holds(taskId: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM assistant_messages WHERE taskId = ? LIMIT 1")
      .get(taskId);
  }

  /** Every task a thread holds. */
  taskIds(): string[] {
    return (
      this.db
        .prepare("SELECT DISTINCT taskId FROM assistant_messages")
        .all() as { taskId: string }[]
    ).map((row) => row.taskId);
  }

  /** Whether a run's reply is already on record. */
  replied(runId: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM assistant_messages WHERE runId = ?")
      .get(runId);
  }

  thread(subjectThreadId: string):
    | {
        id: string;
        title: string;
        createdAt: number;
        messages: AssistantMessageRow[];
      }
    | undefined {
    const thread = this.db
      .prepare(
        "SELECT id, title, createdAt FROM assistant_threads WHERE id = ?",
      )
      .get(subjectThreadId) as
      | { id: string; title: string; createdAt: number }
      | undefined;
    if (!thread) return undefined;
    const messages = this.db
      .prepare(
        "SELECT id, author, text, createdAt, taskId, runId FROM assistant_messages WHERE subjectThreadId = ? ORDER BY sequence",
      )
      .all(subjectThreadId) as AssistantMessageRow[];
    return { ...thread, messages: messages.map((m) => ({ ...m })) };
  }
}

/** A thread's shown title: the first non-empty line of its shown first message, at most 120 characters. */
export function assistantThreadTitle(text: string): string {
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

/** A run's status from its execution intent state. */
export function assistantRunStatus(intentState: string): RunStatus {
  switch (intentState) {
    case "running":
      return "running";
    case "held":
      return "waiting";
    case "completed":
    case "reconciled":
      return "done";
    case "resolved-failed":
      return "failed";
    default:
      // ready, capacity-waiting and submitting have not started a turn.
      return "queued";
  }
}

/**
 * A task's status: closed tasks keep their own state; an open task follows its latest run.
 * With no run it is queued when admission allows one, otherwise waiting; after a finished
 * run an open task waits for the operator.
 */
export function assistantTaskStatus(
  taskState: string,
  runs: readonly RunStatus[],
  admissible: boolean,
): TaskStatus {
  if (taskState === "done") return "done";
  if (taskState === "cancelled") return "cancelled";
  const latest = runs.at(-1);
  if (latest === undefined) return admissible ? "queued" : "waiting";
  return latest === "done" ? "waiting" : latest;
}
