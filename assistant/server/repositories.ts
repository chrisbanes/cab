import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  ApiError,
  type AssistantAccess,
  receipted,
  threadTitle,
  validated,
} from "./assistant.js";
import {
  type AssistantDecision,
  type AssistantRepository,
  type AssistantRepositoryTask,
  type AssistantRepositoryTaskActionResponse,
  type AssistantRepositoryTaskMayResponse,
  type AssistantRepositoryTasks,
  type AssistantRepositoryTasksResponse,
  assistantApiVersion,
  assistantRepositoryCreateSchema,
  assistantRepositoryListResponseSchema,
  assistantRepositoryResponseSchema,
  assistantRepositoryTaskActionResponseSchema,
  assistantRepositoryTaskCreateSchema,
  assistantRepositoryTaskMayResponseSchema,
  assistantRepositoryTaskMaySchema,
  assistantRepositoryTaskNewSchema,
  assistantRepositoryTaskStartSchema,
  assistantRepositoryTaskResponseSchema,
  assistantRepositoryTasksResponseSchema,
  assistantRepositoryTaskUpdateSchema,
  assistantRepositoryUpdateSchema,
  assistantT3ThreadListResponseSchema,
  type MayReason,
  mayReasonCodeSchema,
  type RepositoryTaskStage,
  type TaskWake,
  t3IdSchema,
  repositoryTaskChangesSchema,
  repositoryTaskFilesSchema,
  repositoryTaskWaitsForSchema,
  type ThreadFact,
  underWayStages,
} from "./contracts.js";
import { type Database, transaction } from "./db.js";
import { questionAnswersSchema } from "./questions.js";
import { shownSource } from "./outside.js";
import { intact, sanitizeText } from "./redaction.js";
import type { RepositoryFacts } from "./repository-facts.js";
import {
  type ControlTask,
  dropPendingWakes,
  enqueueWake,
  filesClash,
  mayI,
  type Reason,
  standing,
  type WakeReason,
  usesSlot,
} from "./task-control.js";

/** How long a lead and its tasks' threads may be still before the lead reads quiet. */
export const quietAfterMs = 60 * 60_000;
/** How long a delivered wake may go unanswered before a task says so. */
const silentAfterMs = 10 * 60_000;
/** How long a finished task is still listed. */
const finishedListedMs = 7 * 24 * 60 * 60_000;
/** How long an agent's list waits for GitHub and T3; it reads once, where Today polls. */
const factsWaitMs = 15_000;

const withheld = "(withheld: it can't be shown safely)";
const notInCab =
  "That repository is not in cab. The operator adds it in Settings › Repositories or with `cab-assistant repository add` on the cab machine.";

interface RepositoryRow {
  id: string;
  name: string;
  leadThread: string;
  slots: number;
  mergeWithoutAsking: 0 | 1;
  t3Project: string | null;
  displayName: string | null;
  removedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

interface TaskRow {
  id: string;
  repositoryId: string;
  title: string;
  stage: RepositoryTaskStage;
  note: string | null;
  issue: number | null;
  pr: number | null;
  waitsFor: string;
  files: string;
  thread: string | null;
  control: "stopped" | "held" | null;
  resumeStage: RepositoryTaskStage | null;
  stoppingSince: number | null;
  startApprovedAt: number | null;
  slotsOverride: 0 | 1;
  mergeRefusal: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

/** A task's own fields, as an event records the ones that changed. */
type Changes = AssistantRepositoryTask["history"][number]["changes"];
const changeable = [
  "title",
  "stage",
  "note",
  "issue",
  "pr",
  "waitsFor",
  "files",
  "thread",
] as const;

const finished = (stage: RepositoryTaskStage) =>
  stage === "done" || stage === "cancelled";

export interface RepositoriesOptions {
  db: Database;
  now: () => number;
  facts: RepositoryFacts;
  /** `config.json`'s `sources.t3.webUrl`. */
  t3WebUrl: () => string | undefined;
  /** The configured secret values; undefined while they cannot be read. */
  exclusions: () => readonly string[] | undefined;
  /** The questions about a repository's tasks. */
  questions: (
    repositoryId: string,
    access: AssistantAccess,
  ) => Promise<AssistantDecision[]>;
  /** A wake was recorded, to be delivered now rather than at the next tick. */
  woke?: () => void;
}

function named(db: Database, name: string): RepositoryRow | undefined {
  return db.prepare("SELECT * FROM repositories WHERE name = ?").get(name) as
    | RepositoryRow
    | undefined;
}

/**
 * Adds a repository and gives its id; one removed earlier comes back with its tasks and these
 * settings. The operator's, from Settings or the local CLI.
 */
export function addRepository(
  db: Database,
  now: () => number,
  request: z.output<typeof assistantRepositoryCreateSchema>,
  authorized: () => void = () => {},
): string {
  return transaction(db, () => {
    authorized();
    const prior = named(db, request.name);
    if (prior && prior.removedAt === null)
      throw new ApiError(409, "conflict", `${prior.name} is already in cab.`);
    const id = prior?.id ?? randomUUID(),
      at = now();
    db.prepare(
      `INSERT INTO repositories (id, name, leadThread, slots, mergeWithoutAsking, t3Project, displayName, removedAt, createdAt, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
        ON CONFLICT (id) DO UPDATE SET name = excluded.name, leadThread = excluded.leadThread,
          slots = excluded.slots, mergeWithoutAsking = excluded.mergeWithoutAsking,
          t3Project = excluded.t3Project, displayName = excluded.displayName, removedAt = NULL, updatedAt = excluded.updatedAt`,
    ).run(
      id,
      request.name,
      request.leadThread,
      request.slots,
      request.mergeWithoutAsking ? 1 : 0,
      request.t3Project,
      request.displayName,
      at,
      at,
    );
    return id;
  });
}

/**
 * The repositories the operator added and the record agents keep of their tasks (CONTEXT.md,
 * Repository task). cab runs none of them: it stores what agents report, and reads pull requests
 * and T3 threads itself. Only the operator adds, changes or removes a repository.
 */
export class Repositories {
  constructor(private readonly options: RepositoriesOptions) {}

  async list(access: AssistantAccess) {
    const excluded = await access.exclusions("");
    return validated(assistantRepositoryListResponseSchema, {
      apiVersion: assistantApiVersion,
      repositories: this.added().map((row) => ({
        ...shownRepository(row, excluded),
        leadThread: safe(row.leadThread, excluded),
      })),
    });
  }

  add(input: unknown, authorized: () => void) {
    const request = assistantRepositoryCreateSchema.parse(input);
    this.checkSettings(request);
    const { db, now } = this.options;
    return this.response(addRepository(db, now, request, authorized));
  }

  update(id: string, input: unknown, authorized: () => void) {
    const request = assistantRepositoryUpdateSchema.parse(input);
    this.checkSettings(request);
    const { db, now } = this.options;
    this.changing(id, () => {
      authorized();
      const prior = db
        .prepare("SELECT leadThread FROM repositories WHERE id = ?")
        .get(id) as Pick<RepositoryRow, "leadThread"> | undefined;
      const { changes } = db
        .prepare(
          "UPDATE repositories SET leadThread = ?, slots = ?, mergeWithoutAsking = ?, t3Project = ?, displayName = ?, updatedAt = ? WHERE id = ? AND removedAt IS NULL",
        )
        .run(
          request.leadThread,
          request.slots,
          request.mergeWithoutAsking ? 1 : 0,
          request.t3Project,
          request.displayName,
          now(),
          id,
        );
      if (!changes) throw new ApiError(404, "not-found");
      if (prior?.leadThread !== request.leadThread) {
        // An unsent one would reach the new lead twice.
        db.prepare(
          "DELETE FROM task_wakes WHERE repositoryId = ? AND reason = 'lead' AND status = 'pending'",
        ).run(id);
        enqueueWake(
          db,
          { repositoryId: id, taskId: null, thread: null, reason: "lead" },
          now(),
        );
      }
    });
    return this.response(id);
  }

  /** Hides a repository and its tasks; adding its name again reverses it. Safe to repeat. */
  remove(id: string, input: unknown, authorized: () => void) {
    z.object({}).strict().parse(input);
    const { db, now } = this.options;
    transaction(db, () => {
      authorized();
      db.prepare(
        "UPDATE repositories SET removedAt = ? WHERE id = ? AND removedAt IS NULL",
      ).run(now(), id);
    });
    return this.response(id);
  }

  /** The credential `credentialId` adds a task. `commandId` keys it, so a retry adds it once. */
  async addTask(
    credentialId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ) {
    const request = assistantRepositoryTaskCreateSchema.parse(input);
    const excluded = await access.exclusions(request.commandId);
    const { db, now } = this.options;
    const { applied, result } = receipted(
      db,
      now,
      request.commandId,
      { action: "repository-task-add", credentialId, request },
      authorized,
      () => {
        const repository = this.named(request.repository);
        if (!repository || repository.removedAt !== null)
          throw new ApiError(404, "not-found", notInCab);
        const id = randomUUID();
        const task = {
          title: request.title,
          stage: request.stage,
          note: request.note ?? null,
          issue: request.issue ?? null,
          pr: request.pr ?? null,
          waitsFor: request.waitsFor,
          files: request.files,
          thread:
            request.thread ??
            adopted(repository, request.stage, request.caller) ??
            null,
        };
        this.check(id, repository.id, task, request.caller, excluded);
        const at = now();
        db.prepare(
          `INSERT INTO repository_tasks (id, repositoryId, title, stage, note, issue, pr, waitsFor, files, thread, createdAt, updatedAt, finishedAt)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          repository.id,
          task.title,
          task.stage,
          task.note,
          task.issue,
          task.pr,
          JSON.stringify(task.waitsFor),
          JSON.stringify(task.files),
          task.thread,
          at,
          at,
          finished(task.stage) ? at : null,
        );
        this.record(
          id,
          credentialId,
          request.caller,
          // What it starts with; an empty field is no news.
          Object.fromEntries(
            Object.entries(task).filter(
              ([, value]) =>
                value !== null && !(Array.isArray(value) && !value.length),
            ),
          ),
          at,
        );
        return { taskId: id };
      },
    );
    return {
      created: applied,
      response: await this.taskResponse(result.taskId ?? "", access),
    };
  }

  /** The credential `credentialId` changes a task: the last update wins, and no change records nothing. */
  async updateTask(
    taskId: string,
    credentialId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ) {
    const { caller, ...given } =
      assistantRepositoryTaskUpdateSchema.parse(input);
    const excluded = await access.exclusions(taskId);
    const { db, now } = this.options;
    this.changing(this.task(taskId).repositoryId, () => {
      authorized();
      const row = this.task(taskId);
      const before = stored(row);
      const after = {
        ...before,
        ...(Object.fromEntries(
          Object.entries(given).filter(([, value]) => value !== undefined),
        ) as Partial<typeof before>),
      };
      if (given.thread === undefined && after.thread === null)
        after.thread = adopted(this.repository(row), after.stage, caller);
      const changes = Object.fromEntries(
        changeable
          .filter(
            (field) =>
              JSON.stringify(before[field]) !== JSON.stringify(after[field]),
          )
          .map((field) => [field, after[field]]),
      ) as Changes;
      if (!Object.keys(changes).length) return;
      if (row.control !== null && changes.stage !== undefined)
        throw new ApiError(
          409,
          "conflict",
          row.control === "stopped"
            ? "The operator stopped this task in cab. Its stage can't change until they resume it."
            : "The operator held this task in cab. Its stage can't change until they release it.",
        );
      // "Stopping…" ends when this thread is seen idle, so no agent may swap it for another.
      if (row.stoppingSince !== null && changes.thread !== undefined)
        throw new ApiError(
          409,
          "conflict",
          "The operator stopped this task in cab. Its thread can't change until that thread has stopped.",
        );
      this.check(taskId, row.repositoryId, changes, caller, excluded);
      const at = now();
      db.prepare(
        `UPDATE repository_tasks SET title = ?, stage = ?, note = ?, issue = ?, pr = ?, waitsFor = ?, files = ?,
          thread = ?, updatedAt = ?, finishedAt = ?, mergeRefusal = iif(?, NULL, mergeRefusal) WHERE id = ?`,
      ).run(
        after.title,
        after.stage,
        after.note,
        after.issue,
        after.pr,
        JSON.stringify(after.waitsFor),
        JSON.stringify(after.files),
        after.thread,
        at,
        finished(after.stage) ? (row.finishedAt ?? at) : null,
        changes.stage === undefined ? 0 : 1,
        taskId,
      );
      this.record(taskId, credentialId, caller, changes, at);
    });
    return this.taskResponse(taskId, access);
  }

  /** Whether an agent may start or merge a task now. A no is an answer, not an error. */
  may(
    taskId: string,
    input: unknown,
    authorized: () => void,
  ): AssistantRepositoryTaskMayResponse {
    const request = assistantRepositoryTaskMaySchema.parse(input);
    authorized();
    const row = this.task(taskId);
    const approved =
      request.approval !== undefined && this.approves(request.approval, taskId);
    const tasks = this.all(row.repositoryId);
    const reasons = mayI(
      controlled(row),
      settings(this.repository(row)),
      tasks.map(controlled),
      request.action,
      approved,
    );
    if (request.action === "merge")
      this.options.db
        .prepare("UPDATE repository_tasks SET mergeRefusal = ? WHERE id = ?")
        .run(
          reasons.length
            ? JSON.stringify({ at: this.options.now(), reasons })
            : null,
          taskId,
        );
    const excluded = this.options.exclusions();
    return validated(assistantRepositoryTaskMayResponseSchema, {
      apiVersion: assistantApiVersion,
      allowed: !reasons.length,
      reasons: reasons.map((reason) => shownReason(reason, tasks, excluded)),
    });
  }

  /** Whether `decisionId` is about this task and answered with exactly the option marked as approving its merge. */
  private approves(decisionId: string, taskId: string): boolean {
    const row = this.options.db
      .prepare(
        `SELECT q.approvesMerge, q.answers FROM questions q JOIN outside_tasks o ON o.taskId = q.taskId
          WHERE q.id = ? AND o.repositoryTaskId = ? AND o.notice = 0 AND q.status = 'answered'
            AND q.approvesMerge IS NOT NULL`,
      )
      .get(decisionId, taskId) as
      | { approvesMerge: string; answers: string }
      | undefined;
    if (!row) return false;
    const [answer, ...others] = Object.values(
      questionAnswersSchema.parse(JSON.parse(row.answers)),
    );
    return (
      !others.length &&
      !answer?.text &&
      answer?.optionIds.length === 1 &&
      answer.optionIds[0] === row.approvesMerge
    );
  }

  /** The operator's Start, which approves it and wakes the lead; refused with reasons. */
  start(
    taskId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ) {
    const { anyway } = assistantRepositoryTaskStartSchema.parse(input);
    return this.act(taskId, access, authorized, (row) => {
      if (row.stage !== "queued" || row.control !== null) return moved;
      const reasons = standing(
        mayI(
          controlled(row),
          settings(this.repository(row)),
          this.all(row.repositoryId).map(controlled),
          "start",
        ),
      );
      const full = reasons.length === 1 && reasons[0]?.code === "slots-full";
      if (reasons.length && !(anyway && full)) return reasons;
      const at = this.options.now();
      this.options.db
        .prepare(
          "UPDATE repository_tasks SET startApprovedAt = ?, slotsOverride = MAX(slotsOverride, ?), updatedAt = ? WHERE id = ?",
        )
        .run(at, anyway && full ? 1 : 0, at, taskId);
      this.record(
        taskId,
        null,
        undefined,
        { approval: anyway && full ? "start-anyway" : "start" },
        at,
      );
      this.wake(row, "start");
      return [];
    });
  }

  /** The operator's "Start a task": a queued task already approved, and the lead woken. */
  async startNew(
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<AssistantRepositoryTaskActionResponse> {
    const request = assistantRepositoryTaskNewSchema.parse(input);
    const excluded = await access.exclusions("");
    const { db, now } = this.options;
    const id = randomUUID();
    transaction(db, () => {
      authorized();
      const repository = this.named(request.repository);
      if (!repository || repository.removedAt !== null)
        throw new ApiError(404, "not-found");
      const title = request.title ?? `Issue #${request.issue}`;
      if (
        request.issue !== undefined &&
        db
          .prepare(
            "SELECT 1 FROM repository_tasks WHERE repositoryId = ? AND issue = ? AND finishedAt IS NULL",
          )
          .get(repository.id, request.issue)
      )
        throw new ApiError(
          409,
          "conflict",
          `cab already has a task for issue #${request.issue}.`,
        );
      this.check(id, repository.id, { title }, undefined, excluded);
      const at = now();
      db.prepare(
        `INSERT INTO repository_tasks (id, repositoryId, title, stage, issue, waitsFor, files, startApprovedAt, createdAt, updatedAt)
          VALUES (?, ?, ?, 'queued', ?, '[]', '[]', ?, ?, ?)`,
      ).run(id, repository.id, title, request.issue ?? null, at, at, at);
      this.record(
        id,
        null,
        undefined,
        {
          title,
          stage: "queued",
          ...(request.issue === undefined ? {} : { issue: request.issue }),
          approval: "start",
        },
        at,
      );
      this.wake(this.task(id), "start");
    });
    this.options.woke?.();
    return this.actionResponse(id, [], access);
  }

  /** Holds a queued task until it is released. */
  hold(
    taskId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ) {
    z.object({}).strict().parse(input);
    return this.act(taskId, access, authorized, (row) => {
      if (row.stage !== "queued") return moved;
      this.move(row, "held", { control: "held" });
      // A Start given before the Hold, "anyway" included, no longer stands, nor does its message.
      this.options.db
        .prepare(
          "UPDATE repository_tasks SET startApprovedAt = NULL, slotsOverride = 0 WHERE id = ?",
        )
        .run(taskId);
      dropPendingWakes(this.options.db, taskId);
      return [];
    });
  }

  release(
    taskId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ) {
    z.object({}).strict().parse(input);
    return this.act(taskId, access, authorized, (row) => {
      if (row.stage !== "held") return moved;
      this.move(row, "queued", { control: null });
      this.wake(row, "released");
      return [];
    });
  }

  /** Stops a task under way: "may I?" is no from here on, and its agent is told. */
  stop(
    taskId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ) {
    z.object({}).strict().parse(input);
    return this.act(taskId, access, authorized, (row) => {
      if (!underWayStages.has(row.stage)) return moved;
      this.move(row, "stopped", {
        control: "stopped",
        resumeStage: row.stage,
        // Without a thread there is no agent to wait for.
        stoppingSince: row.thread === null ? null : this.options.now(),
      });
      this.wake(row, "stopped", row.thread);
      return [];
    });
  }

  resume(
    taskId: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ) {
    z.object({}).strict().parse(input);
    return this.act(taskId, access, authorized, (row) => {
      if (row.control !== "stopped") return moved;
      // Its files may have been handed to another task since the Stop.
      const clashes = this.all(row.repositoryId)
        .map(controlled)
        .filter(
          (other) =>
            other.id !== taskId &&
            usesSlot(other) &&
            filesClash(controlled(row).files, other.files),
        );
      if (clashes.length)
        return [{ code: "files-clash", tasks: clashes.map(({ id }) => id) }];
      this.move(row, row.resumeStage ?? "queued", { control: null });
      this.wake(row, "resumed", row.thread);
      return [];
    });
  }

  /**
   * Ends "Stopping…" for each task whose thread T3 has read idle since the Stop. Run before each
   * delivery pass; a slot or files it frees wake the lead as any other change does.
   */
  tick(): void {
    const { db, facts } = this.options;
    this.dropStaleWakes();
    const stopping = db
      .prepare("SELECT * FROM repository_tasks WHERE stoppingSince IS NOT NULL")
      .all() as unknown as TaskRow[];
    for (const row of stopping)
      if (
        row.thread === null ||
        facts.thread(row.thread, row.stoppingSince!).state === "idle"
      )
        this.changing(row.repositoryId, () => {
          db.prepare(
            "UPDATE repository_tasks SET stoppingSince = NULL WHERE id = ? AND stoppingSince = ?",
          ).run(row.id, row.stoppingSince);
        });
  }

  /** Drops an unsent "now free" wake for a task that has since started or been blocked again. */
  private dropStaleWakes(): void {
    const { db } = this.options;
    const pending = db
      .prepare(
        `SELECT w.id, w.taskId, w.repositoryId, t.stage FROM task_wakes w JOIN repository_tasks t ON t.id = w.taskId
          WHERE w.status = 'pending' AND w.reason = 'free'`,
      )
      .all() as unknown as (Pick<TaskRow, "repositoryId" | "stage"> & {
      id: number;
      taskId: string;
    })[];
    for (const wake of pending)
      if (
        wake.stage !== "queued" ||
        this.blocked(wake.repositoryId).has(wake.taskId)
      )
        db.prepare("DELETE FROM task_wakes WHERE id = ?").run(wake.id);
  }

  /** Every repository in cab with its tasks, for Today: what GitHub and T3 said last, at once. */
  async overview(access: AssistantAccess): Promise<AssistantRepositoryTasks[]> {
    const environmentId = await this.environmentId();
    const excluded = await access.exclusions("");
    const webUrl = this.options.t3WebUrl();
    return this.added().map((row) =>
      this.shown(row, excluded, environmentId, webUrl),
    );
  }

  /**
   * One repository by name with everything a lead needs to carry on, its questions included. `wait`
   * holds it until GitHub and T3 have been read, for a caller that reads once.
   */
  async read(
    name: string,
    access: AssistantAccess,
    wait: boolean,
  ): Promise<AssistantRepositoryTasksResponse> {
    const find = () => {
      const row = this.named(name);
      if (!row || row.removedAt !== null)
        throw new ApiError(404, "not-found", notInCab);
      return row;
    };
    const environmentId = await this.environmentId();
    if (wait) {
      // Reading it starts the refreshes; the second read below has their results.
      this.shown(find(), [], environmentId, undefined);
      await this.options.facts.settled(factsWaitMs);
    }
    const excluded = await access.exclusions("");
    const row = find();
    const questions = await this.options.questions(row.id, access);
    const repository = this.shown(
      find(),
      excluded,
      environmentId,
      this.options.t3WebUrl(),
    );
    const listed = new Set(repository.tasks.map((task) => task.id));
    return validated(assistantRepositoryTasksResponseSchema, {
      apiVersion: assistantApiVersion,
      repository,
      questions: questions.filter(
        (q) => q.repositoryTask && listed.has(q.repositoryTask.id),
      ),
    });
  }

  /**
   * The open threads of the T3 project holding `project`, a folder on this machine, that Settings
   * offers as a repository's lead, with titles safe to show; one whose id or link holds a secret, or
   * whose id isn't one a lead may be, is left out.
   */
  async t3Threads(project: string, access: AssistantAccess) {
    const [environmentId, listing] = await Promise.all([
      this.environmentId(),
      this.options.facts.openThreads(project),
    ]);
    const unavailable = (reason: "no-project" | "unavailable") =>
      validated(assistantT3ThreadListResponseSchema, {
        apiVersion: assistantApiVersion,
        available: false,
        reason,
        threads: [],
      });
    if (listing === "no-project") return unavailable(listing);
    // Without the exclusions no title or link can be checked, so none is offered.
    const excluded =
      environmentId !== undefined && listing !== "unavailable"
        ? await access.exclusions("")
        : undefined;
    if (!excluded || typeof listing === "string")
      return unavailable("unavailable");
    const webUrl = this.options.t3WebUrl();
    return validated(assistantT3ThreadListResponseSchema, {
      apiVersion: assistantApiVersion,
      available: true,
      threads: listing.flatMap(({ threadId, title }) =>
        t3IdSchema.safeParse(threadId).success &&
        this.links(threadId, excluded, environmentId, webUrl)
          ? [{ threadId, title: listedTitle(title, threadId, excluded) }]
          : [],
      ),
    });
  }

  /** Refuses settings text holding a secret, as a task's text is refused. */
  private checkSettings({
    t3Project,
    displayName,
  }: {
    t3Project: string | null;
    displayName: string | null;
  }): void {
    if (t3Project === null && displayName === null) return;
    const excluded = this.options.exclusions();
    if (!excluded) throw new ApiError(503, "unavailable");
    for (const [text, what] of [
      [t3Project, "T3 project folder"],
      [displayName, "display name"],
    ] as const)
      if (text !== null && !intact([text], excluded))
        throw new ApiError(
          400,
          "invalid-input",
          `A repository's ${what} may not hold a secret.`,
        );
  }

  /**
   * One button: `apply` changes the record, or gives the reasons it was refused. `moved` says the
   * task is no longer where the button applies.
   */
  private async act(
    taskId: string,
    access: AssistantAccess,
    authorized: () => void,
    apply: (row: TaskRow) => Reason[],
  ): Promise<AssistantRepositoryTaskActionResponse> {
    const { repositoryId } = this.task(taskId);
    const refusal = this.changing(
      repositoryId,
      () => {
        authorized();
        const reasons = apply(this.task(taskId));
        if (reasons === moved)
          throw new ApiError(
            409,
            "conflict",
            "The task has changed since it was shown.",
          );
        return reasons;
      },
      taskId,
    );
    this.options.woke?.();
    return this.actionResponse(taskId, refusal, access);
  }

  /**
   * Runs `change` in a transaction, then wakes the lead for each queued task it freed: one that
   * waited, clashed or found no slot, and no longer does. `pressed` is the task of a button, which
   * sends its own wake.
   */
  private changing<T>(
    repositoryId: string,
    change: () => T,
    pressed?: string,
  ): T {
    const { db } = this.options;
    let woke = false;
    const result = transaction(db, () => {
      const before = this.blocked(repositoryId);
      const result = change();
      const after = this.blocked(repositoryId);
      for (const row of this.all(repositoryId))
        if (
          row.id !== pressed &&
          before.has(row.id) &&
          !after.has(row.id) &&
          row.stage === "queued"
        ) {
          this.wake(row, "free");
          woke = true;
        }
      return result;
    });
    if (woke) this.options.woke?.();
    return result;
  }

  /** The queued tasks something other than a missing file list keeps from starting. */
  private blocked(repositoryId: string): Set<string> {
    const repository = this.options.db
      .prepare("SELECT * FROM repositories WHERE id = ? AND removedAt IS NULL")
      .get(repositoryId) as RepositoryRow | undefined;
    if (!repository) return new Set();
    const tasks = this.all(repositoryId).map(controlled);
    return new Set(
      tasks
        .filter(
          (task) =>
            task.stage === "queued" &&
            standing(mayI(task, settings(repository), tasks, "start")).length,
        )
        .map(({ id }) => id),
    );
  }

  /** Records a wake for `thread`, the task's own, or else its repository's lead when sent. */
  private wake(
    row: TaskRow,
    reason: WakeReason,
    thread: string | null = null,
  ): void {
    enqueueWake(
      this.options.db,
      {
        repositoryId: row.repositoryId,
        taskId: row.id,
        thread,
        reason,
      },
      this.options.now(),
    );
  }

  /** The operator moves a task, and the history says so. */
  private move(
    row: TaskRow,
    stage: RepositoryTaskStage,
    set: {
      control: TaskRow["control"];
      resumeStage?: RepositoryTaskStage;
      stoppingSince?: number | null;
    },
  ): void {
    const at = this.options.now();
    this.options.db
      .prepare(
        "UPDATE repository_tasks SET stage = ?, control = ?, resumeStage = ?, stoppingSince = ?, mergeRefusal = NULL, updatedAt = ? WHERE id = ?",
      )
      .run(
        stage,
        set.control,
        set.resumeStage ?? null,
        set.stoppingSince ?? null,
        at,
        row.id,
      );
    this.record(row.id, null, undefined, { stage }, at);
  }

  private all(repositoryId: string): TaskRow[] {
    return this.options.db
      .prepare(
        "SELECT * FROM repository_tasks WHERE repositoryId = ? ORDER BY createdAt, rowid",
      )
      .all(repositoryId) as unknown as TaskRow[];
  }

  private async actionResponse(
    id: string,
    refusal: readonly Reason[],
    access: AssistantAccess,
  ): Promise<AssistantRepositoryTaskActionResponse> {
    const { task } = await this.taskResponse(id, access);
    const tasks = this.all(this.task(id).repositoryId);
    const excluded = await access.exclusions(id);
    return validated(assistantRepositoryTaskActionResponseSchema, {
      apiVersion: assistantApiVersion,
      task,
      refusal: refusal.map((reason) => shownReason(reason, tasks, excluded)),
    });
  }

  private environmentId() {
    return this.options.facts.environmentId();
  }

  private added(): RepositoryRow[] {
    return this.options.db
      .prepare(
        "SELECT * FROM repositories WHERE removedAt IS NULL ORDER BY name",
      )
      .all() as unknown as RepositoryRow[];
  }

  private named(name: string): RepositoryRow | undefined {
    return named(this.options.db, name);
  }

  private repository(task: TaskRow): RepositoryRow {
    return this.options.db
      .prepare("SELECT * FROM repositories WHERE id = ?")
      .get(task.repositoryId) as unknown as RepositoryRow;
  }

  private response(id: string) {
    const row = this.options.db
      .prepare("SELECT * FROM repositories WHERE id = ?")
      .get(id) as RepositoryRow | undefined;
    if (!row) throw new ApiError(404, "not-found");
    return validated(assistantRepositoryResponseSchema, {
      apiVersion: assistantApiVersion,
      // Both texts were checked as they were saved; one saved earlier is shown as every read shows it.
      repository: shownRepository(
        row,
        row.t3Project === null && row.displayName === null
          ? undefined
          : this.options.exclusions(),
      ),
    });
  }

  /** A task whose repository is in cab. */
  private task(id: string): TaskRow {
    const row = this.options.db
      .prepare(
        `SELECT t.* FROM repository_tasks t JOIN repositories r ON r.id = t.repositoryId
          WHERE t.id = ? AND r.removedAt IS NULL`,
      )
      .get(id) as TaskRow | undefined;
    if (!row) throw new ApiError(404, "not-found");
    return row;
  }

  private async taskResponse(id: string, access: AssistantAccess) {
    const environmentId = await this.environmentId();
    const excluded = await access.exclusions(id);
    const row = this.task(id);
    return validated(assistantRepositoryTaskResponseSchema, {
      apiVersion: assistantApiVersion,
      task: this.shownTask(
        row,
        this.repository(row),
        this.all(row.repositoryId),
        excluded,
        environmentId,
        this.options.t3WebUrl(),
      ),
    });
  }

  /** Refuses text holding a secret, and a wait for itself or for another repository's task. */
  private check(
    taskId: string,
    repositoryId: string,
    changes: Changes,
    caller: string | undefined,
    excluded: readonly string[] | undefined,
  ): void {
    if (!excluded) throw new ApiError(503, "unavailable");
    const strings = [
      changes.title,
      changes.note,
      changes.thread,
      caller,
      ...(changes.files ?? []),
    ].filter((s) => typeof s === "string");
    if (!intact(strings, excluded))
      throw new ApiError(
        400,
        "invalid-input",
        "A task may not hold a secret. Leave it out.",
      );
    for (const id of changes.waitsFor ?? [])
      if (
        id === taskId ||
        !this.options.db
          .prepare(
            "SELECT 1 FROM repository_tasks WHERE id = ? AND repositoryId = ?",
          )
          .get(id, repositoryId)
      )
        throw new ApiError(
          400,
          "invalid-input",
          "waitsFor takes the ids of other tasks in the same repository.",
        );
  }

  private record(
    taskId: string,
    credentialId: string | null,
    caller: string | undefined,
    changes: Changes,
    at: number,
  ): void {
    this.options.db
      .prepare(
        "INSERT INTO repository_task_events (taskId, credentialId, thread, changes, createdAt) VALUES (?, ?, ?, ?, ?)",
      )
      .run(taskId, credentialId, caller ?? null, JSON.stringify(changes), at);
  }

  private shown(
    row: RepositoryRow,
    excluded: readonly string[] | undefined,
    environmentId: string | undefined,
    webUrl: string | undefined,
  ): AssistantRepositoryTasks {
    const { db, now, facts } = this.options;
    const tasks = db
      .prepare(
        "SELECT * FROM repository_tasks WHERE repositoryId = ? AND (finishedAt IS NULL OR finishedAt > ?) ORDER BY createdAt, rowid",
      )
      .all(row.id, now() - finishedListedMs) as unknown as TaskRow[];
    const underWay = tasks.filter((task) => underWayStages.has(task.stage));
    const all = this.all(row.id);
    // An idle lead is normal, so nothing is asked about it.
    const lead = underWay.length ? facts.thread(row.leadThread) : null;
    return {
      ...shownRepository(row, excluded),
      leadThread: safe(row.leadThread, excluded),
      lead: {
        status: lead
          ? leadStatus(
              [
                lead,
                ...underWay.flatMap(({ thread }) =>
                  thread === null ? [] : [facts.thread(thread)],
                ),
              ],
              now(),
            )
          : "idle",
        lastActiveAt: lead?.lastActiveAt ?? null,
        links: this.links(row.leadThread, excluded, environmentId, webUrl),
      },
      tasks: tasks.map((task) =>
        this.shownTask(task, row, all, excluded, environmentId, webUrl),
      ),
    };
  }

  private shownTask(
    row: TaskRow,
    repository: RepositoryRow,
    all: readonly TaskRow[],
    excluded: readonly string[] | undefined,
    environmentId: string | undefined,
    webUrl: string | undefined,
  ): AssistantRepositoryTask {
    const { db, facts } = this.options;
    const shown = (text: string) => safe(text, excluded);
    const maybe = (text: string | null) => (text === null ? null : shown(text));
    const task = stored(row);
    const events = db
      .prepare(
        `SELECT e.createdAt, e.thread, e.changes, c.name FROM repository_task_events e
          LEFT JOIN credentials c ON c.id = e.credentialId WHERE e.taskId = ? ORDER BY e.id`,
      )
      .all(row.id) as {
      createdAt: number;
      thread: string | null;
      changes: string;
      name: string | null;
    }[];
    return {
      id: row.id,
      title: shown(task.title),
      stage: task.stage,
      note: maybe(task.note),
      issue: task.issue,
      pr: task.pr,
      prFact:
        task.pr === null ? null : facts.pullRequest(repository.name, task.pr),
      waitsFor: task.waitsFor.map((id) => {
        const { title, stage } = db
          .prepare("SELECT title, stage FROM repository_tasks WHERE id = ?")
          .get(id) as Pick<TaskRow, "title" | "stage">;
        return { id, title: shown(title), stage };
      }),
      files: task.files.map(shown),
      thread: maybe(task.thread),
      threadLinks:
        task.thread === null
          ? null
          : this.links(task.thread, excluded, environmentId, webUrl),
      threadFact:
        task.thread === null || finished(task.stage)
          ? null
          : facts.thread(task.thread),
      control: row.control,
      stoppingSince: row.stoppingSince,
      startApprovedAt: row.startApprovedAt,
      blockers:
        task.stage === "queued"
          ? mayI(
              controlled(row),
              settings(repository),
              all.map(controlled),
              "start",
            ).map((reason) => shownReason(reason, all, excluded))
          : [],
      mergeRefused: shownRefusal(row, all, excluded),
      wake: this.shownWake(row, excluded, environmentId, webUrl),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      finishedAt: row.finishedAt,
      history: events.map((event) => {
        const changes: Changes = validated(
          repositoryTaskChangesSchema,
          JSON.parse(event.changes),
        );
        return {
          at: event.createdAt,
          by: event.name ?? "You",
          thread: maybe(event.thread),
          changes: {
            ...changes,
            ...(changes.title === undefined
              ? {}
              : { title: shown(changes.title) }),
            ...(changes.note === undefined
              ? {}
              : { note: maybe(changes.note) }),
            ...(changes.files === undefined
              ? {}
              : { files: changes.files.map(shown) }),
            ...(changes.thread === undefined
              ? {}
              : { thread: maybe(changes.thread) }),
          },
        };
      }),
    };
  }

  /** The latest wake about an unfinished task. */
  private shownWake(
    row: TaskRow,
    excluded: readonly string[] | undefined,
    environmentId: string | undefined,
    webUrl: string | undefined,
  ): TaskWake | null {
    if (finished(row.stage)) return null;
    const { db, now, facts } = this.options;
    const wake = db
      .prepare(
        `SELECT COALESCE(w.thread, r.leadThread) AS thread, w.reason, w.status, w.createdAt, w.deliveredAt
          FROM task_wakes w JOIN repositories r ON r.id = w.repositoryId
          WHERE w.taskId = ? ORDER BY w.id DESC LIMIT 1`,
      )
      .get(row.id) as
      | (Pick<TaskWake, "reason" | "status" | "deliveredAt"> & {
          thread: string;
          createdAt: number;
        })
      | undefined;
    if (!wake) return null;
    const { deliveredAt } = wake;
    let silent = false;
    if (
      deliveredAt !== null &&
      now() - deliveredAt > silentAfterMs &&
      // A change an agent recorded since is a reaction too.
      !db
        .prepare(
          "SELECT 1 FROM repository_task_events WHERE taskId = ? AND credentialId IS NOT NULL AND createdAt > ?",
        )
        .get(row.id, deliveredAt)
    ) {
      const fact = facts.thread(wake.thread);
      silent =
        fact.state === "idle" &&
        fact.lastActiveAt !== null &&
        fact.lastActiveAt <= deliveredAt;
    }
    return {
      reason: wake.reason,
      at: wake.createdAt,
      status: wake.status,
      deliveredAt,
      silent,
      links: this.links(wake.thread, excluded, environmentId, webUrl),
    };
  }

  /**
   * The links that open a T3 thread; null while T3's environment id cannot be read, or when one
   * holds a secret, as a thread stored before it became one does.
   */
  private links(
    threadId: string,
    excluded: readonly string[] | undefined,
    environmentId: string | undefined,
    webUrl: string | undefined,
  ) {
    if (environmentId === undefined) return null;
    const { links } = shownSource(
      { app: "t3", environmentId, threadId },
      webUrl,
    );
    return intact(
      [threadId, links.app, links.web].filter((link) => link !== null),
      excluded,
    )
      ? links
      : null;
  }
}

/** The answer of a button pressed on a task that has since moved. */
const moved: Reason[] = [];

function controlled(row: TaskRow): ControlTask {
  const { id, stage, control, stoppingSince } = row;
  const { waitsFor, files } = stored(row);
  return {
    id,
    stage,
    control,
    stoppingSince,
    slotsOverride: row.slotsOverride === 1,
    waitsFor,
    files,
  };
}

const settings = (row: RepositoryRow) => ({
  slots: row.slots,
  mergeWithoutAsking: row.mergeWithoutAsking === 1,
});

/** A reason as reads show it, the tasks it names by their redacted titles. */
function shownReason(
  reason: Reason,
  tasks: readonly TaskRow[],
  excluded: readonly string[] | undefined,
): MayReason {
  return {
    code: reason.code,
    tasks: reason.tasks.map((id) => ({
      id,
      title: safe(tasks.find((t) => t.id === id)!.title, excluded),
    })),
  };
}

const mergeRefusalSchema = z
  .object({
    at: z.number().int(),
    reasons: z.array(
      z
        .object({
          code: mayReasonCodeSchema,
          tasks: z.array(z.string().uuid()),
        })
        .strict(),
    ),
  })
  .strict();

function shownRefusal(
  row: TaskRow,
  tasks: readonly TaskRow[],
  excluded: readonly string[] | undefined,
) {
  if (row.mergeRefusal === null) return null;
  const { at, reasons } = validated(
    mergeRefusalSchema,
    JSON.parse(row.mergeRefusal),
  );
  return {
    at,
    reasons: reasons.map((reason) => shownReason(reason, tasks, excluded)),
  };
}

/** Stored text as it may be shown, against the exclusions; none read means none of it may. */
function safe(text: string, excluded: readonly string[] | undefined): string {
  return (excluded && sanitizeText(text, excluded)) ?? withheld;
}

/**
 * A T3 thread's title as Settings may show it: redacted, on one line without control or bidi-control
 * characters, and cut as a thread's title is. The cut comes after redaction, so it can't leave part
 * of a secret that redaction would no longer recognize.
 */
function listedTitle(
  title: string,
  threadId: string,
  excluded: readonly string[],
): string {
  // Redacted as T3 gave it, then again once cleaned, as a secret split by a stripped character is whole
  // again only then.
  const plain = safe(title, excluded)
    .replace(/\p{Bidi_Control}/gu, "")
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim();
  return threadTitle(safe(plain || threadId, excluded));
}

/**
 * Whether a lead with tasks under way has gone quiet, from its thread and theirs. One active thread
 * is enough to say it has not; otherwise one cab couldn't read means it cannot say.
 */
export function leadStatus(
  threads: readonly ThreadFact[],
  now: number,
): "active" | "quiet" | "checking" | "unavailable" {
  if (
    threads.some(
      ({ state, lastActiveAt }) =>
        state === "running" ||
        (lastActiveAt !== null && now - lastActiveAt < quietAfterMs),
    )
  )
    return "active";
  for (const unknown of ["checking", "unavailable"] as const)
    if (threads.some(({ state }) => state === unknown)) return unknown;
  return "quiet";
}

/**
 * The calling thread, when it is taken as the task's own: the task is under way, and the caller is
 * not the lead, which reports on tasks it handed to others.
 */
function adopted(
  repository: RepositoryRow,
  stage: RepositoryTaskStage,
  caller: string | undefined,
): string | null {
  return caller !== undefined &&
    caller !== repository.leadThread &&
    underWayStages.has(stage)
    ? caller
    : null;
}

function stored(row: TaskRow) {
  const { title, stage, note, issue, pr, thread } = row;
  return {
    title,
    stage,
    note,
    issue,
    pr,
    waitsFor: validated(repositoryTaskWaitsForSchema, JSON.parse(row.waitsFor)),
    files: validated(repositoryTaskFilesSchema, JSON.parse(row.files)),
    thread,
  } satisfies z.infer<typeof assistantRepositoryTaskUpdateSchema>;
}

/** A repository as reads show it; its T3 project folder redacted, or withheld without exclusions. */
function shownRepository(
  row: RepositoryRow,
  excluded: readonly string[] | undefined,
): AssistantRepository {
  return {
    id: row.id,
    name: row.name,
    leadThread: row.leadThread,
    slots: row.slots,
    mergeWithoutAsking: row.mergeWithoutAsking === 1,
    t3Project: row.t3Project === null ? null : safe(row.t3Project, excluded),
    displayName:
      row.displayName === null ? null : safe(row.displayName, excluded),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
