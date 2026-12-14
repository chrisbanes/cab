import { randomUUID } from "node:crypto";
import { z } from "zod";
import { digest, insertTask, taskTitle } from "./assistant.js";
import { briefSchema, titleSchema, wellFormed } from "./contracts.js";
import { type Database, transaction } from "./db.js";
import { headlineProblems } from "./questions.js";
import { intact, sanitizeText } from "./redaction.js";

/** The most tasks agents may create under one root task, counting every generation. */
export const createdTaskCap = 20;

/** `cab_create_task`: starts a task in a new top-level thread. */
export const createTaskToolArgumentsSchema = z
  .object({
    key: wellFormed.min(1).max(128),
    title: titleSchema,
    brief: briefSchema,
  })
  .strict();

export type CreateTaskResult = {
  text: string;
  success: boolean;
  /** The task this call created; absent on a replay, which writes and schedules nothing. */
  created?: string;
};

export const refused = (text: string) => ({
  success: false as const,
  text: `Request refused. ${text}`,
});

/** The schema's issues as one refusal reason. */
export function issues(error: z.ZodError): string {
  return error.issues
    .map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`)
    .join("; ");
}

/** Why a created task's title or brief is refused; empty when it is not. */
export function briefProblems(title: string, brief: string): string[] {
  return [
    ...headlineProblems("title", title, 120),
    ...(title.trim() === title ? [] : ["`title` has surrounding spaces."]),
    ...(brief.trim() ? [] : ["`brief` is blank."]),
  ];
}

/**
 * Why the agent's `values`, and the `text` stored from them, are refused for holding a secret,
 * or undefined when they hold none. Fail closed: text that can't be checked is refused too. The
 * joined text is checked whole, so a pattern can't span two fields unseen. `fields` names them.
 */
export function secretRefusal(
  text: string,
  values: readonly string[],
  excluded: readonly string[] | undefined,
  fields: string,
): string | undefined {
  const checked = excluded && sanitizeText(text, excluded);
  if (checked === undefined)
    return `The ${fields} can't be checked for secrets right now; try again later.`;
  // Values only: a field's name is never the agent's text.
  if (checked !== text || !intact(values, excluded))
    return `The ${fields} holds a secret or something that looks like one: a private value, or text such as \`token:\`, \`password=\`, \`api_key=\`, \`Authorization:\`, \`bearer …\` or a URL with credentials. Leave it out.`;
  return undefined;
}

/** The calling task as an origin names it: its thread, state, watch and root task. */
export interface OriginSource {
  taskId: string;
  threadId: string;
  state: string;
  watchId: string | null;
  rootTaskId: string;
}

export function originSource(db: Database, taskId: string): OriginSource {
  return {
    ...(db
      .prepare(
        `SELECT t.threadId, t.state, o.watchId,
          COALESCE((SELECT rootTaskId FROM task_origins WHERE taskId = t.id), t.id) AS rootTaskId
        FROM tasks t LEFT JOIN watch_occurrences o ON o.taskId = t.id WHERE t.id = ?`,
      )
      .get(taskId) as Omit<OriginSource, "taskId">),
    taskId,
  };
}

/** Why the source may start no more tasks, or undefined when it may. */
export function startRefusal(
  db: Database,
  source: OriginSource,
): string | undefined {
  if (source.state !== "open") return "This task is no longer open.";
  const { count } = db
    .prepare("SELECT COUNT(*) AS count FROM task_origins WHERE rootTaskId = ?")
    .get(source.rootTaskId) as { count: number };
  if (count >= createdTaskCap)
    return `This work has already started ${createdTaskCap} tasks, the most it may.`;
  return undefined;
}

/**
 * Starts a run's task with its origin, inside the caller's transaction: in `threadId`, or in a
 * new top-level thread when it is null. The text's first line is a new thread's title.
 */
export function startOriginTask(
  db: Database,
  start: {
    threadId: string | null;
    text: string;
    commandId: string;
    payloadHash: string;
    runId: string;
    source: OriginSource;
    now: number;
  },
): { taskId: string; threadId: string } {
  const threadId = start.threadId ?? randomUUID();
  if (start.threadId === null)
    db.prepare(
      "INSERT INTO threads (id, title, createdAt) VALUES (?, ?, ?)",
    ).run(threadId, taskTitle(start.text), start.now);
  const taskId = insertTask(db, {
    threadId,
    text: start.text,
    commandId: start.commandId,
    payloadHash: start.payloadHash,
    now: start.now,
  });
  db.prepare(
    "INSERT INTO task_origins (taskId, runId, sourceTaskId, sourceThreadId, watchId, rootTaskId, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(
    taskId,
    start.runId,
    start.source.taskId,
    start.source.threadId,
    start.source.watchId,
    start.source.rootTaskId,
    start.now,
  );
  return { taskId, threadId };
}

/**
 * Starts the task a run asked for in a new top-level thread, with its origin, in one
 * transaction. The first message is keyed `origin:<runId>:<key>`, so a replayed call returns
 * the same task; a changed one writes nothing. Nothing links either thread to the other: the
 * origin is shown to the operator only, never put in a prompt.
 */
export function createTask(
  db: Database,
  call: {
    runId: string;
    taskId: string;
    input: unknown;
    /** The values the run's text is checked against; undefined when they cannot be prepared. */
    excluded: readonly string[] | undefined;
    now: number;
  },
): CreateTaskResult {
  const parsed = createTaskToolArgumentsSchema.safeParse(call.input);
  if (!parsed.success) return refused(issues(parsed.error));
  const { key, title, brief } = parsed.data;
  const problems = briefProblems(title, brief);
  if (problems.length) return refused(problems.join(" "));
  // Not a UUID, so it never meets a client's command id.
  const commandId = `origin:${call.runId}:${key}`;
  const payloadHash = digest({ title, brief });
  const text = `${title}\n\n${brief}`;
  return transaction(db, () => {
    const prior = db
      .prepare(
        "SELECT taskId, threadId, payloadHash FROM messages WHERE commandId = ?",
      )
      .get(commandId) as
      | { taskId: string; threadId: string; payloadHash: string }
      | undefined;
    if (prior)
      return prior.payloadHash === payloadHash
        ? started(prior.taskId, prior.threadId)
        : refused(
            "This key already started a task with a different title or brief; use a new key for a new task.",
          );
    // The key is stored as the message's command id, so it is checked too.
    const secret = secretRefusal(
      text,
      [key, title, brief],
      call.excluded,
      "key, title or brief",
    );
    if (secret) return refused(secret);
    const source = originSource(db, call.taskId);
    const refusal = startRefusal(db, source);
    if (refusal) return refused(refusal);
    const { taskId, threadId } = startOriginTask(db, {
      threadId: null,
      text,
      commandId,
      payloadHash,
      runId: call.runId,
      source,
      now: call.now,
    });
    return { ...started(taskId, threadId), created: taskId };
  });
}

function started(taskId: string, threadId: string): CreateTaskResult {
  return {
    success: true,
    text: `Task ${taskId} started in new thread ${threadId}. It runs on its own; nothing from it reaches this task.`,
  };
}
/** The tasks runs created, oldest first, keyed by run: of one source task, or of one watch's runs. */
export function createdByRun(
  db: Database,
  by: "sourceTaskId" | "watchId",
  id: string,
): Map<string, { taskId: string; threadId: string }[]> {
  const created = new Map<string, { taskId: string; threadId: string }[]>();
  for (const { runId, ...task } of db
    .prepare(
      `SELECT o.runId, o.taskId, t.threadId FROM task_origins o JOIN tasks t ON t.id = o.taskId
        WHERE o.${by} = ? ORDER BY o.rowid`,
    )
    .all(id) as { runId: string; taskId: string; threadId: string }[])
    created.set(runId, [...(created.get(runId) ?? []), task]);
  return created;
}
