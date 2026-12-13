import type { Database } from "./store.js";

/**
 * Decisions (ADR-1041): the questions a subject thread's tasks asked the operator. They are the
 * coordination questions themselves, read with their Inbox lifecycle; nothing here writes.
 */
export interface AssistantDecisionRow {
  id: string;
  threadId: string;
  taskId: string;
  taskState: string;
  interactionStatus: string;
  interactionRevision: number;
  lifecycleStatus: string;
  lifecycleRevision: number;
  obsolete: boolean;
  /** Milliseconds since the epoch. */
  createdAt: number;
  answeredAt: number;
  dismissedAt: number | null;
  resolvedAt: number | null;
}

// A thread holds a task through its operator message; the lifecycle row is written with the question.
const select = `SELECT i.interactionId AS id, m.subjectThreadId AS threadId, i.taskId AS taskId,
    t.state AS taskState, i.status AS interactionStatus, i.revision AS interactionRevision,
    l.status AS lifecycleStatus, l.revision AS lifecycleRevision, l.obsolete AS obsolete,
    i.createdAt * 1000 AS createdAt, i.updatedAt * 1000 AS answeredAt,
    l.dismissedAt AS dismissedAt, l.resolvedAt AS resolvedAt
  FROM coordination_interactions i
  JOIN (SELECT DISTINCT taskId, subjectThreadId FROM assistant_messages WHERE author = 'operator') m
    ON m.taskId = i.taskId
  JOIN domain_tasks t ON t.id = i.taskId
  JOIN inbox_lifecycle l ON l.id = i.interactionId
  WHERE i.kind = 'question'`;

function parsed(row: Record<string, unknown>): AssistantDecisionRow {
  return {
    ...(row as unknown as AssistantDecisionRow),
    obsolete: row.obsolete === 1,
  };
}

export function assistantDecisionRows(
  db: Database,
  subjectThreadId: string,
): AssistantDecisionRow[] {
  return (
    db
      .prepare(
        `${select} AND m.subjectThreadId = ? ORDER BY i.createdAt, i.rowid`,
      )
      .all(subjectThreadId) as Record<string, unknown>[]
  ).map(parsed);
}

export function assistantDecisionRow(
  db: Database,
  decisionId: string,
): AssistantDecisionRow | undefined {
  const row = db.prepare(`${select} AND i.interactionId = ?`).get(decisionId) as
    | Record<string, unknown>
    | undefined;
  return row && parsed(row);
}

/** Every subject thread's id. */
export function assistantThreadIds(db: Database): string[] {
  return (
    db
      .prepare("SELECT id FROM assistant_threads ORDER BY createdAt, rowid")
      .all() as { id: string }[]
  ).map((row) => row.id);
}

/**
 * Where a decision stands. An answer outlives the task; a dismissal stays recorded after the
 * task closes resolves its Inbox item. `askable` is whether the question can still take an
 * answer from its requesting work.
 */
export function assistantDecisionStatus(
  row: AssistantDecisionRow,
  askable: boolean,
): "open" | "answered" | "dismissed" | "withdrawn" {
  if (row.interactionStatus === "answered") return "answered";
  if (row.interactionStatus !== "open") return "withdrawn";
  // shortcut: a dismissal later restored from the task Inbox and then resolved reads as dismissed; record restores if that matters.
  if (row.dismissedAt !== null && row.lifecycleStatus !== "actionable")
    return "dismissed";
  return row.taskState === "open" &&
    row.lifecycleStatus === "actionable" &&
    !row.obsolete &&
    askable
    ? "open"
    : "withdrawn";
}

export function assistantDecisionDisposedAt(
  row: AssistantDecisionRow,
  status: ReturnType<typeof assistantDecisionStatus>,
): number | null {
  return status === "answered"
    ? row.answeredAt
    : status === "dismissed"
      ? row.dismissedAt
      : status === "withdrawn"
        ? row.resolvedAt
        : null;
}

// The question's revision changes when it is answered; its Inbox item's when it is dismissed.
const lifecycleSpan = 2 ** 20;

/** One opaque revision for both, so a client needs one value; see `assistantRevisionParts`. */
export function assistantDecisionRevision(row: AssistantDecisionRow): number {
  return row.interactionRevision * lifecycleSpan + row.lifecycleRevision;
}

/** The question and Inbox revisions a decision revision names; a pure function, so a replay sends the same. */
export function assistantRevisionParts(revision: number) {
  return {
    interaction: Math.floor(revision / lifecycleSpan),
    lifecycle: revision % lifecycleSpan,
  };
}

/**
 * The receipt scopes that already hold a command key: the coordination answer commands and the
 * Inbox lifecycle ("inbox").
 */
export function assistantCommandScopes(
  db: Database,
  commandId: string,
): string[] {
  return [
    ...(
      db
        .prepare(
          "SELECT scope FROM coordination_operator_receipts WHERE commandKey = ?",
        )
        .all(commandId) as { scope: string }[]
    ).map((row) => row.scope),
    ...(db
      .prepare("SELECT 1 FROM inbox_lifecycle_receipts WHERE key = ?")
      .get(commandId)
      ? ["inbox"]
      : []),
  ];
}
