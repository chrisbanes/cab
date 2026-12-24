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
  type AssistantRepositoryTasks,
  type AssistantRepositoryTasksResponse,
  assistantApiVersion,
  assistantRepositoryCreateSchema,
  assistantRepositoryListResponseSchema,
  assistantRepositoryResponseSchema,
  assistantRepositoryTaskCreateSchema,
  assistantRepositoryTaskResponseSchema,
  assistantRepositoryTasksResponseSchema,
  assistantRepositoryTaskUpdateSchema,
  assistantRepositoryUpdateSchema,
  assistantT3ThreadListResponseSchema,
  type RepositoryTaskStage,
  t3IdSchema,
  repositoryTaskChangesSchema,
  repositoryTaskFilesSchema,
  repositoryTaskWaitsForSchema,
  type ThreadFact,
  underWayStages,
} from "./contracts.js";
import { type Database, transaction } from "./db.js";
import { shownSource } from "./outside.js";
import { intact, sanitizeText } from "./redaction.js";
import type { RepositoryFacts } from "./repository-facts.js";

/** How long a lead and its tasks' threads may be still before the lead reads quiet. */
export const quietAfterMs = 60 * 60_000;
/** How long a finished task is still listed. */
const finishedListedMs = 7 * 24 * 60 * 60_000;
/** How long an agent's list waits for GitHub and T3; it reads once, where Today polls. */
const factsWaitMs = 15_000;

const withheld = "(withheld: it can't be shown safely)";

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
    transaction(db, () => {
      authorized();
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
          throw new ApiError(
            404,
            "not-found",
            "That repository is not in cab. The operator adds it in Settings.",
          );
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
    transaction(db, () => {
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
      this.check(taskId, row.repositoryId, changes, caller, excluded);
      const at = now();
      db.prepare(
        `UPDATE repository_tasks SET title = ?, stage = ?, note = ?, issue = ?, pr = ?, waitsFor = ?, files = ?,
          thread = ?, updatedAt = ?, finishedAt = ? WHERE id = ?`,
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
        taskId,
      );
      this.record(taskId, credentialId, caller, changes, at);
    });
    return this.taskResponse(taskId, access);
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
        throw new ApiError(
          404,
          "not-found",
          "That repository is not in cab. The operator adds it in Settings.",
        );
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
        this.repository(row).name,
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
    credentialId: string,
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
        this.shownTask(task, row.name, excluded, environmentId, webUrl),
      ),
    };
  }

  private shownTask(
    row: TaskRow,
    repository: string,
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
          JOIN credentials c ON c.id = e.credentialId WHERE e.taskId = ? ORDER BY e.id`,
      )
      .all(row.id) as {
      createdAt: number;
      thread: string | null;
      changes: string;
      name: string;
    }[];
    return {
      id: row.id,
      title: shown(task.title),
      stage: task.stage,
      note: maybe(task.note),
      issue: task.issue,
      pr: task.pr,
      prFact: task.pr === null ? null : facts.pullRequest(repository, task.pr),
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
          by: event.name,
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
