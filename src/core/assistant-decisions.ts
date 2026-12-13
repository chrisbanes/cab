import { z } from "zod";
import type { Database } from "./store.js";

/** The operator receipt scope binding an assistant decision command to its whole request. */
export const assistantDecisionIntentScope = "assistant-decision";
/** What a decision command's intent records: its decision and the revisions it is sent with. */
export const assistantDecisionIntentSchema = z
  .object({
    decisionId: z.uuid(),
    interaction: z.number().int().positive(),
    lifecycle: z.number().int().positive(),
  })
  .strict();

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
  /** The status the item's latest dismiss or restore left, or null when it had none. */
  lastInboxCommand: string | null;
  /** A cab form's request state, or null for another kind of question. */
  formState: string | null;
  /** A native runtime question's request state, or null for another kind. */
  nativeState: string | null;
}

// A thread holds a task through its operator message; the lifecycle row is written with the question.
const select = `SELECT i.interactionId AS id, m.subjectThreadId AS threadId, i.taskId AS taskId,
    t.state AS taskState, i.status AS interactionStatus, i.revision AS interactionRevision,
    l.status AS lifecycleStatus, l.revision AS lifecycleRevision, l.obsolete AS obsolete,
    i.createdAt * 1000 AS createdAt, i.updatedAt * 1000 AS answeredAt,
    l.dismissedAt AS dismissedAt, l.resolvedAt AS resolvedAt,
    (SELECT json_extract(r.result, '$.status') FROM inbox_lifecycle_receipts r
      WHERE r.itemId = i.interactionId ORDER BY r.rowid DESC LIMIT 1) AS lastInboxCommand,
    f.requestState AS formState, q.requestState AS nativeState
  FROM coordination_interactions i
  JOIN (SELECT DISTINCT taskId, subjectThreadId FROM assistant_messages WHERE author = 'operator') m
    ON m.taskId = i.taskId
  JOIN domain_tasks t ON t.id = i.taskId
  JOIN inbox_lifecycle l ON l.id = i.interactionId
  LEFT JOIN coordination_question_forms f ON f.interactionId = i.interactionId
  LEFT JOIN coordination_runtime_questions q ON q.interactionId = i.interactionId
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

export type AssistantDecisionStatus =
  | "open"
  | "answered"
  | "dismissed"
  | "withdrawn";

/**
 * Where a decision stands. An answer outlives the task. A dismissal stays recorded after the
 * task closes resolves its Inbox item, unless the item was restored first. `askable` is
 * whether the question's requesting work can still take an answer.
 */
export function assistantDecisionStatus(
  row: AssistantDecisionRow,
  askable: boolean,
): AssistantDecisionStatus {
  if (row.interactionStatus === "answered") return "answered";
  if (row.interactionStatus !== "open") return "withdrawn";
  if (
    row.lifecycleStatus === "dismissed" ||
    (row.lifecycleStatus === "resolved" && row.lastInboxCommand === "dismissed")
  )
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

/**
 * One opaque revision for the question, its Inbox item and whether it is withdrawn. The
 * question and Inbox revisions only increase, so their sum changes when the decision is
 * answered, dismissed or restored; the low bit changes when it is withdrawn, which can happen
 * without either changing (its work or runtime can no longer take an answer).
 */
export function assistantDecisionRevision(
  row: AssistantDecisionRow,
  status: AssistantDecisionStatus,
): number {
  return (
    2 * (row.interactionRevision + row.lifecycleRevision) +
    (status === "withdrawn" ? 1 : 0)
  );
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
