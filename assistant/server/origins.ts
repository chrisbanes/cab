import { randomUUID } from "node:crypto";
import { z } from "zod";
import { digest, insertTask, taskTitle } from "./assistant.js";
import { type Database, transaction } from "./db.js";
import { headlineProblems } from "./questions.js";
import { intact, sanitizeText } from "./redaction.js";

/** The most tasks agents may create under one root task, counting every generation. */
export const createdTaskCap = 20;

// SQLite stores ill-formed UTF-16 as U+FFFD, so two such keys or texts would become one.
const wellFormed = z
  .string()
  // A lone surrogate is its own code point under the u flag; a pair is not.
  .refine((s) => !/\p{Cs}/u.test(s), "contains ill-formed Unicode");

/** `cab_create_task`: starts a task in a new top-level thread. */
export const createTaskToolArgumentsSchema = z
  .object({
    key: wellFormed.min(1).max(128),
    title: wellFormed.min(1).max(512),
    brief: wellFormed.min(1).max(16000),
  })
  .strict();

export type CreateTaskResult = {
  text: string;
  success: boolean;
  /** The task this call created; absent on a replay, which writes and schedules nothing. */
  created?: string;
};

const refused = (text: string): CreateTaskResult => ({
  success: false,
  text: `Request refused. ${text}`,
});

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
  if (!parsed.success)
    return refused(
      parsed.error.issues
        .map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`)
        .join("; "),
    );
  const { key, title, brief } = parsed.data;
  const problems = [
    ...headlineProblems("title", title, 120),
    ...(title.trim() === title ? [] : ["`title` has surrounding spaces."]),
    ...(brief.trim() ? [] : ["`brief` is blank."]),
  ];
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
    // Fail closed: a secret, or text that can't be checked, never becomes a thread. The
    // joined text is checked too, so a pattern can't span the title and brief unseen.
    const checked = call.excluded && sanitizeText(text, call.excluded);
    if (checked === undefined)
      return refused(
        "The title and brief can't be checked for secrets right now; try again later.",
      );
    // Values only: a field's name is never the agent's text.
    if (checked !== text || !intact([key, title, brief], call.excluded))
      return refused(
        "The key, title or brief holds a secret or something that looks like one: a private value, or text such as `token:`, `password=`, `api_key=`, `Authorization:`, `bearer …` or a URL with credentials. Leave it out.",
      );
    const source = db
      .prepare(
        `SELECT t.threadId, t.state, o.watchId,
          COALESCE((SELECT rootTaskId FROM task_origins WHERE taskId = t.id), t.id) AS rootTaskId
        FROM tasks t LEFT JOIN watch_occurrences o ON o.taskId = t.id WHERE t.id = ?`,
      )
      .get(call.taskId) as {
      threadId: string;
      state: string;
      watchId: string | null;
      rootTaskId: string;
    };
    if (source.state !== "open") return refused("This task is no longer open.");
    const { count } = db
      .prepare(
        "SELECT COUNT(*) AS count FROM task_origins WHERE rootTaskId = ?",
      )
      .get(source.rootTaskId) as { count: number };
    if (count >= createdTaskCap)
      return refused(
        `This work has already started ${createdTaskCap} tasks, the most it may.`,
      );
    const threadId = randomUUID();
    db.prepare(
      "INSERT INTO threads (id, title, createdAt) VALUES (?, ?, ?)",
    ).run(threadId, taskTitle(title), call.now);
    const taskId = insertTask(db, {
      threadId,
      // The first line is the thread's shown title.
      text,
      commandId,
      payloadHash,
      now: call.now,
    });
    db.prepare(
      "INSERT INTO task_origins (taskId, runId, sourceTaskId, sourceThreadId, watchId, rootTaskId, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      taskId,
      call.runId,
      call.taskId,
      source.threadId,
      source.watchId,
      source.rootTaskId,
      call.now,
    );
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
