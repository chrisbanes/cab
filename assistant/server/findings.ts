import { z } from "zod";
import { digest } from "./assistant.js";
import { briefSchema, titleSchema, wellFormed } from "./contracts.js";
import { type Database, transaction } from "./db.js";
import {
  briefProblems,
  issues,
  originSource,
  refused,
  secretRefusal,
  startOriginTask,
  startRefusal,
} from "./origins.js";

const identity = wellFormed.min(1).max(512);

/** `cab_file_finding`: files a watch run's finding as a task, placed by cab. */
export const fileFindingToolArgumentsSchema = z
  .object({
    subjects: z.array(identity).min(1).max(16),
    event: identity,
    change: identity,
    title: titleSchema,
    brief: briefSchema,
  })
  .strict();

export type FileFindingResult = {
  text: string;
  success: boolean;
  /** The task this call started; absent on a replay or refusal, which start nothing. */
  created?: string;
  /** The event's earlier finding tasks this call closed. */
  superseded: string[];
};

/**
 * Files a watch run's finding as a task with its origin, in one transaction. Event and subject
 * keys are compared within the watch alone, exactly:
 *
 * - the same event and change already filed: a replay, which writes nothing;
 * - a known event with a new change: the event's open finding tasks close as cancelled, and the
 *   new one starts in the thread the event's latest finding is in now, as its successor;
 * - a new event: it starts in the one thread that now holds an earlier finding of the watch
 *   sharing a subject key, or in a new top-level thread when none or several do.
 *
 * Nothing links any thread to another, and the result names only the task and thread.
 */
export function fileFinding(
  db: Database,
  call: {
    runId: string;
    taskId: string;
    input: unknown;
    /** The values the run's text is checked against; undefined when they cannot be prepared. */
    excluded: readonly string[] | undefined;
    now: number;
  },
): FileFindingResult {
  const refuse = (text: string) => ({ ...refused(text), superseded: [] });
  const parsed = fileFindingToolArgumentsSchema.safeParse(call.input);
  if (!parsed.success) return refuse(issues(parsed.error));
  const { subjects, event, change, title, brief } = parsed.data;
  const problems = briefProblems(title, brief);
  if (problems.length) return refuse(problems.join(" "));
  const text = `${title}\n\n${brief}`;
  const secret = secretRefusal(
    text,
    [...subjects, event, change, title, brief],
    call.excluded,
    "subjects, event, change, title or brief",
  );
  if (secret) return refuse(secret);
  return transaction(db, () => {
    const source = originSource(db, call.taskId);
    // A task a watch run created is not a watch run, so its origin's watch does not count.
    const watch = db
      .prepare(
        "SELECT o.watchId, w.homeThreadId FROM watch_occurrences o JOIN watches w ON w.id = o.watchId WHERE o.taskId = ?",
      )
      .get(call.taskId) as
      | { watchId: string; homeThreadId: string }
      | undefined;
    if (!watch) return refuse("Only a watch's run can file a finding.");
    // Before the replay check: a closed task's run is refused even for a finding already filed.
    if (source.state !== "open") return refuse("This task is no longer open.");
    const { watchId } = watch;
    const prior = db
      .prepare(
        `SELECT f.taskId, t.threadId FROM task_findings f JOIN tasks t ON t.id = f.taskId
          WHERE f.watchId = ? AND f.eventKey = ? AND f.changeKey = ?`,
      )
      .get(watchId, event, change) as
      | { taskId: string; threadId: string }
      | undefined;
    if (prior)
      return {
        success: true,
        superseded: [],
        text: `This finding was already filed as task ${prior.taskId} in thread ${prior.threadId}; nothing changed.`,
      };
    const refusal = startRefusal(db, source);
    if (refusal) return refuse(refusal);
    // The event's latest version, where it is now.
    const latest = db
      .prepare(
        `SELECT f.taskId, t.threadId FROM task_findings f JOIN tasks t ON t.id = f.taskId
          WHERE f.watchId = ? AND f.eventKey = ? ORDER BY f.rowid DESC LIMIT 1`,
      )
      .get(watchId, event) as { taskId: string; threadId: string } | undefined;
    let threadId: string | null = null;
    let superseded: string[] = [];
    if (latest) {
      superseded = (
        db
          .prepare(
            `UPDATE tasks SET state = 'cancelled' WHERE state = 'open' AND id IN
              (SELECT taskId FROM task_findings WHERE watchId = ? AND eventKey = ?) RETURNING id`,
          )
          .all(watchId, event) as { id: string }[]
      ).map((row) => row.id);
    }
    // Where the event's latest version is now; one in the home thread is placed by subject instead.
    if (latest && latest.threadId !== watch.homeThreadId)
      threadId = latest.threadId;
    else {
      const keys = [...new Set(subjects)];
      // Each earlier finding's thread now, so a move teaches cab where a subject lives.
      // The home thread is never a candidate (see below), so a finding moved there is not one either.
      const threads = db
        .prepare(
          `SELECT DISTINCT t.threadId FROM finding_subjects s JOIN tasks t ON t.id = s.taskId
            WHERE s.watchId = ? AND t.threadId != ? AND s.subjectKey IN (${keys.map(() => "?").join(", ")})`,
        )
        .all(watchId, watch.homeThreadId, ...keys) as { threadId: string }[];
      // Ambiguity never merges: only one matching thread is a clear match.
      threadId = threads.length === 1 ? threads[0]!.threadId : null;
    }
    // Never the watch's own home thread: a task there would get the home thread's kept links,
    // including any the operator excluded for this watch's runs.
    if (threadId === watch.homeThreadId) threadId = null;
    const started = startOriginTask(db, {
      threadId,
      text,
      // Not a UUID, so it never meets a client's command id; unique as the finding is.
      commandId: `finding:${watchId}:${digest({ event, change })}`,
      payloadHash: digest({ title, brief }),
      runId: call.runId,
      source,
      now: call.now,
    });
    // The latest version's latest decision, or the one it replaced when it asked none. Fixed
    // now, so a replaced version's still-running turn asking later never changes it.
    const follows = latest
      ? ((
          db
            .prepare(
              `SELECT COALESCE(
                (SELECT id FROM questions WHERE taskId = ?1 ORDER BY rowid DESC LIMIT 1),
                (SELECT followsDecisionId FROM task_findings WHERE taskId = ?1)) AS id`,
            )
            .get(latest.taskId) as { id: string | null }
        ).id ?? null)
      : null;
    db.prepare(
      "INSERT INTO task_findings (taskId, watchId, eventKey, changeKey, previousTaskId, followsDecisionId, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      started.taskId,
      watchId,
      event,
      change,
      latest?.taskId ?? null,
      follows,
      call.now,
    );
    const subject = db.prepare(
      "INSERT INTO finding_subjects (taskId, watchId, subjectKey) VALUES (?, ?, ?)",
    );
    for (const key of new Set(subjects))
      subject.run(started.taskId, watchId, key);
    const placed = latest
      ? `replacing this event's earlier version, in ${threadId === null ? "new " : ""}thread ${started.threadId}`
      : threadId === null
        ? `in new thread ${started.threadId}`
        : `in thread ${started.threadId}, where its subject is filed`;
    return {
      success: true,
      created: started.taskId,
      superseded,
      text: `Finding filed as task ${started.taskId}, ${placed}. It runs on its own; nothing from it reaches this task.`,
    };
  });
}
