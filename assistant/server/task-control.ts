import { posix } from "node:path";
import {
  type MayReasonCode,
  type RepositoryTaskStage,
  underWayStages,
} from "./contracts.js";
import type { Database } from "./db.js";

/** What "may I?" and the operator's buttons judge a task by. */
export interface ControlTask {
  id: string;
  stage: RepositoryTaskStage;
  control: "stopped" | "held" | null;
  stoppingSince: number | null;
  slotsOverride: boolean;
  waitsFor: readonly string[];
  files: readonly string[];
}

export interface Reason {
  code: MayReasonCode;
  /** The ids of the tasks waited for, or clashed with. */
  tasks: string[];
}

/** Whether a task takes a slot, and holds its files: under way, or stopped but maybe still running. */
export const usesSlot = (task: Pick<ControlTask, "stage" | "stoppingSince">) =>
  underWayStages.has(task.stage) || task.stoppingSince !== null;

/** A listed file as a path from the repository's root, which is "". */
const path = (file: string) =>
  posix.normalize(`/${file}`).replace(/^\/|\/$/g, "");

/** Whether two lists of files share one, or a directory holding one. */
export function filesClash(a: readonly string[], b: readonly string[]) {
  const others = b.map(path);
  return a
    .map(path)
    .some((x) =>
      others.some(
        (y) =>
          x === y ||
          x === "" ||
          y === "" ||
          x.startsWith(`${y}/`) ||
          y.startsWith(`${x}/`),
      ),
    );
}

/**
 * Why `task` may not be started, or merged, now; none means it may. `tasks` are its repository's,
 * and `approved` says the merge question named is about this task and answered with exactly the
 * option marked as approving it.
 */
export function mayI(
  task: ControlTask,
  repository: { slots: number; mergeWithoutAsking: boolean },
  tasks: readonly ControlTask[],
  action: "start" | "merge",
  approved = false,
): Reason[] {
  const reasons: Reason[] = [];
  const no = (code: MayReasonCode, ids: string[] = []) =>
    reasons.push({ code, tasks: ids });
  if (task.stage === "done" || task.stage === "cancelled") no("finished");
  if (task.control === "stopped" || task.stage === "stopped") no("stopped");
  if (task.control === "held" || task.stage === "held") no("held");
  if (action === "merge") {
    if (!repository.mergeWithoutAsking && !approved) no("needs-approval");
    return reasons;
  }
  const others = tasks.filter((other) => other.id !== task.id);
  const running = others.filter(usesSlot);
  if (running.length >= repository.slots && !task.slotsOverride)
    no("slots-full");
  const waiting = others.filter(
    (other) => task.waitsFor.includes(other.id) && other.stage !== "done",
  );
  if (waiting.length)
    no(
      "waiting-for",
      waiting.map(({ id }) => id),
    );
  const clashes = running.filter((other) =>
    filesClash(task.files, other.files),
  );
  if (clashes.length)
    no(
      "files-clash",
      clashes.map(({ id }) => id),
    );
  if (!task.files.length) no("no-files");
  return reasons;
}

/**
 * The reasons that stand against a start the operator asks for, or that keep a queued task from
 * being free: not `no-files`, which the lead settles by listing them before it asks "may I?".
 */
export const standing = (reasons: readonly Reason[]) =>
  reasons.filter(({ code }) => code !== "no-files");

export type WakeReason =
  "start" | "released" | "resumed" | "stopped" | "free" | "lead";

/** Forgets the messages about a task not yet sent. */
export function dropPendingWakes(db: Database, taskId: string): void {
  db.prepare(
    "DELETE FROM task_wakes WHERE taskId = ? AND status = 'pending'",
  ).run(taskId);
}

/**
 * Records a message owed to a T3 thread, inside the caller's transaction. A button's replaces any
 * unsent one about the task, so an old "stop" can't arrive after a Resume.
 */
export function enqueueWake(
  db: Database,
  wake: {
    repositoryId: string;
    taskId: string | null;
    /** Null for the repository's lead at the time of sending. */
    thread: string | null;
    reason: WakeReason;
  },
  now: number,
): void {
  if (wake.taskId !== null && wake.reason !== "free")
    dropPendingWakes(db, wake.taskId);
  db.prepare(
    `INSERT INTO task_wakes (repositoryId, taskId, thread, reason, nextAttemptAt, createdAt)
      VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(wake.repositoryId, wake.taskId, wake.thread, wake.reason, now, now);
}
