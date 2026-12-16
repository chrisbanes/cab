import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  contextBlock,
  type WikiState,
  wikiOverlaps,
  wikiState,
} from "./context.js";
import { type Database, lastSequence, transaction } from "./db.js";
import {
  nativeQuestionAnswers,
  nativeQuestionForm,
  type QuestionAnswers,
  type QuestionForm,
  questionAnswersSchema,
  questionFormSchema,
  questionToolArgumentsSchema,
  questionToolRefusal,
  expiryRefusal,
  refusalIssues,
  setDeadlineToolArgumentsSchema,
  type StructuredQuestionAnswers,
  structuredQuestionSetSchema,
} from "./questions.js";
import {
  askStandingInstructionToolArgumentsSchema,
  listStandingInstructionsToolArgumentsSchema,
  reportCheckFailedToolArgumentsSchema,
} from "./contracts.js";
import { fileFinding } from "./findings.js";
import { chosenStepPrompt, offerNextSteps, owedSteps } from "./next-steps.js";
import {
  createTask,
  issues,
  originSource,
  refused,
  secretRefusal,
} from "./origins.js";
import {
  evidenceStrings,
  formStrings,
  intact,
  nativeStrings,
  sanitizeText,
} from "./redaction.js";
import {
  type Agent,
  agentSchema,
  type RunUsage,
  type Runtime,
  type TurnHooks,
  type TurnItem,
  type TurnOutcome,
} from "./runtime.js";
import {
  StandingInstructions,
  standingInstructionForm,
} from "./standing-instructions.js";

const sweepEveryMs = 30_000;

/**
 * A task's plain and form answers its agent is still owed (SQL over `questions`): never
 * carried, or carried by a run that failed before dispatching it.
 */
export const owedAnswers =
  "kind != 'native' AND status = 'answered' AND (deliveredRunId IS NULL OR deliveredRunId IN (SELECT id FROM runs WHERE state = 'failed' AND dispatchedAt IS NULL))";

export interface RunnerOptions {
  db: Database;
  /** Each task's agent works in `workspaces/<taskId>` under this directory. */
  dataDir: string;
  /** Whether config.json is readable and valid; no run starts without it. */
  configured: () => boolean;
  /** The configured agent, or undefined when none is configured (new tasks then wait). */
  agent: () => Agent | undefined;
  /** Secret values passed to the agent as environment variables. */
  secrets: () => Readonly<Record<string, string>>;
  /** The values redacted from agent text as it is captured; undefined when unavailable. */
  exclusions: () => readonly string[] | undefined;
  runtime: (name: Agent["runtime"]) => Runtime;
  /** The configured wiki directory, or undefined when none is configured. */
  wiki: () => string | undefined;
  /** The configured read-only directories; empty for none. */
  readOnlyDirectories: () => readonly string[];
  /** The hosts a turn may reach; empty for none. */
  allowedDomains: () => readonly string[];
  now?: () => number;
  /** A decision's deadline was set or moved: its attention needs evaluating. */
  deadlineChanged?: () => void;
  /** A task's run finished and its state committed, after any next run was started. */
  finished?: (taskId: string) => void;
  /**
   * A watch occurrence's task's latest run failed: called inside the transaction that records
   * the failure, and at startup for each such open task, before any run starts. A task it
   * closes is never run again. Other tasks never reach it.
   */
  failed?: (taskId: string) => void;
}

/** The turn waiting on a native question; a retransmitted request adds a waiter. */
interface NativeWaiter {
  runId: string;
  waiters: {
    resolve: (answers: StructuredQuestionAnswers) => void;
    reject: (error: Error) => void;
  }[];
}

/**
 * Runs a thread's task on the configured agent: one run at a time per task, each one turn
 * of the task's agent session. A run starts for the task's first message, and again to carry
 * answers to the agent's plain and form questions. Work that could not start, as while no agent
 * was configured, starts at the next sweep. Every write happens before the first await.
 */
export class Runner {
  private readonly natives = new Map<string, NativeWaiter>();
  private readonly running = new Set<Promise<void>>();
  /** Each task's run in flight, aborted when the operator stops the task. */
  private readonly inFlight = new Map<string, AbortController>();
  /**
   * Stopped tasks whose agent's work has not been confirmed ended: `ending` while cab is ending
   * it, `unconfirmed` once it could not confirm that. In memory: a restart ends every agent.
   */
  private readonly agentStops = new Map<string, "ending" | "unconfirmed">();
  private readonly now: () => number;
  /** No run starts before `recover` or after `stop`. */
  private stopped = true;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly options: RunnerOptions) {
    this.now = options.now ?? Date.now;
  }

  private get db() {
    return this.options.db;
  }

  /**
   * Startup: runs in flight when the service stopped have failed; each finished run's reply a
   * crash kept from being recorded is recorded now; tasks still owed a run get one. Then sweeps
   * every 30 seconds until `stop`.
   */
  recover(): void {
    const now = this.now();
    // Replies are recorded in the order their runs finished, before any run starts.
    transaction(this.db, () => {
      this.db
        .prepare(
          "UPDATE runs SET state = 'failed', finishedAt = ? WHERE state IN ('queued','running')",
        )
        .run(now);
      for (const { id } of this.db
        .prepare(
          "SELECT id FROM runs WHERE state = 'done' AND id NOT IN (SELECT runId FROM messages WHERE runId IS NOT NULL) ORDER BY finishedAt, rowid",
        )
        .all() as { id: string }[])
        this.recordReply(id);
      // Watch runs failed now, and any watch run failure a crash kept from settling, closed
      // before any run starts.
      for (const { id } of this.db
        .prepare(
          "SELECT id FROM tasks WHERE state = 'open' AND id IN (SELECT taskId FROM watch_occurrences) AND (SELECT state FROM runs WHERE taskId = tasks.id ORDER BY rowid DESC LIMIT 1) = 'failed' ORDER BY rowid",
        )
        .all() as { id: string }[])
        this.options.failed?.(id);
    });
    // Only once recovery has committed: a failed one leaves thread writes refused.
    this.stopped = false;
    for (const { id } of this.db
      .prepare("SELECT id FROM tasks WHERE state = 'open' ORDER BY rowid")
      .all() as { id: string }[])
      this.schedule(id);
    clearInterval(this.timer);
    this.timer = setInterval(() => this.sweep(), sweepEveryMs);
    this.timer.unref();
  }

  /**
   * Starts the work of open tasks that is still waiting for a run, as when no agent was
   * configured or config.json was invalid: a first message never run, answers or chosen next
   * steps never carried. Work a failed run carried waits for the next message or restart, so a
   * failing run is not retried every sweep.
   */
  sweep(): void {
    if (this.stopped || !this.options.configured()) return;
    // Called from a timer: a failure is reported, and the next sweep tries again.
    try {
      for (const { id } of this.db
        .prepare(
          `SELECT id FROM tasks t WHERE state = 'open'
            AND NOT EXISTS (SELECT 1 FROM runs WHERE taskId = t.id AND state IN ('queued','running'))
            AND (NOT EXISTS (SELECT 1 FROM runs WHERE taskId = t.id)
              OR EXISTS (SELECT 1 FROM questions WHERE taskId = t.id AND kind != 'native' AND status = 'answered' AND deliveredRunId IS NULL)
              OR EXISTS (SELECT 1 FROM next_steps s JOIN runs r ON r.id = s.runId WHERE r.taskId = t.id AND s.messageId IS NOT NULL AND s.deliveredRunId IS NULL))
            ORDER BY rowid`,
        )
        .all() as { id: string }[])
        try {
          this.schedule(id);
        } catch {
          console.warn("cab-assistant: a waiting task could not be started");
        }
    } catch {
      console.warn("cab-assistant: waiting tasks could not be checked");
    }
  }

  /**
   * Whether recovery has run and the runner has not stopped. Before then a new message could be
   * ordered ahead of a reply recovery has yet to record, and its task would get no run.
   */
  get recovered(): boolean {
    return !this.stopped;
  }

  /** Whether a task with no run can get one: an agent is configured. */
  admissible(): boolean {
    return this.options.agent() !== undefined;
  }

  /** The configured wiki as a read reports it: against the data directory and every workspace. */
  wiki(): WikiState {
    return wikiState(this.options.wiki(), [
      this.options.dataDir,
      join(this.options.dataDir, "workspaces"),
    ]);
  }

  /** Whether a native question's turn is still waiting for its answer. */
  nativeLive(questionId: string): boolean {
    return this.natives.has(questionId);
  }

  /** Hands a recorded native answer to the turn waiting for it. */
  deliverNative(questionId: string, answers: StructuredQuestionAnswers): void {
    const native = this.natives.get(questionId);
    if (!native) throw new Error("Native question is no longer waiting");
    this.natives.delete(questionId);
    for (const waiter of native.waiters) waiter.resolve(answers);
  }

  /** Lets the turn waiting on a native question go on without an answer, as a dismissal does. */
  releaseNative(questionId: string, reason = "Dismissed"): void {
    const native = this.natives.get(questionId);
    this.natives.delete(questionId);
    for (const waiter of native?.waiters ?? [])
      waiter.reject(new Error(reason));
  }

  /** Lets turns waiting on a native question of these closed tasks go on without an answer. */
  private releaseClosed(taskIds: readonly string[]): void {
    for (const taskId of taskIds)
      for (const { id } of this.db
        .prepare(
          "SELECT id FROM questions WHERE taskId = ? AND kind = 'native' AND status = 'open'",
        )
        .all(taskId) as { id: string }[])
        this.releaseNative(id, "Cancelled");
  }

  /**
   * Starts the task's next run when it is open, has none in flight and is owed one: its first
   * message, or answers its agent has not received.
   */
  schedule(taskId: string): void {
    if (this.stopped || !this.options.configured()) return;
    const configured = this.options.agent();
    const scheduled = transaction(this.db, () => {
      const task = this.db
        .prepare("SELECT state, agent FROM tasks WHERE id = ?")
        .get(taskId) as { state: string; agent: string | null } | undefined;
      if (task?.state !== "open") return undefined;
      // A started task answers on its stored agent; only a task with none needs one configured.
      if (task.agent === null && !configured) return undefined;
      if (
        this.db
          .prepare(
            "SELECT 1 FROM runs WHERE taskId = ? AND state IN ('queued','running')",
          )
          .get(taskId)
      )
        return undefined;
      const ran = this.db
        .prepare("SELECT 1 FROM runs WHERE taskId = ?")
        .get(taskId);
      let prompt: string;
      let answered: { id: string; prompt: string }[] = [];
      let chosen: { id: string; prompt: string }[] = [];
      if (!ran)
        prompt = (
          this.db
            .prepare(
              "SELECT text FROM messages WHERE taskId = ? AND author = 'operator' ORDER BY sequence LIMIT 1",
            )
            .get(taskId) as { text: string }
        ).text;
      else {
        answered = (
          this.db
            .prepare(
              `SELECT id, kind, prompt, form, answers FROM questions WHERE taskId = ? AND ${owedAnswers} ORDER BY createdAt, rowid`,
            )
            .all(taskId) as {
            id: string;
            kind: string;
            prompt: string | null;
            form: string | null;
            answers: string;
          }[]
        ).map((row) => ({
          id: row.id,
          prompt: answerText(
            row.form === null
              ? plainForm(row.prompt ?? "")
              : questionFormSchema.parse(JSON.parse(row.form)),
            questionAnswersSchema.parse(JSON.parse(row.answers)),
          ),
        }));
        chosen = (
          this.db
            .prepare(
              `SELECT s.id, s.label, s.prompt FROM next_steps s JOIN runs r ON r.id = s.runId
                WHERE r.taskId = ? AND ${owedSteps} ORDER BY s.rowid`,
            )
            .all(taskId) as { id: string; label: string; prompt: string }[]
        ).map((row) => ({
          id: row.id,
          prompt: chosenStepPrompt(row.label, row.prompt),
        }));
        if (!answered.length && !chosen.length) return undefined;
        prompt = [
          ...(answered.length
            ? [
                `The operator answered your ${answered.length === 1 ? "question" : "questions"}:\n\n${answered.map((a) => a.prompt).join("\n\n")}`,
              ]
            : []),
          ...chosen.map((c) => c.prompt),
        ].join("\n\n");
      }
      const id = randomUUID();
      this.db
        .prepare(
          "INSERT INTO runs (id, taskId, state, prompt, turnId, createdAt, finishedAt) VALUES (?, ?, 'queued', ?, NULL, ?, NULL)",
        )
        .run(id, taskId, prompt, this.now());
      for (const { id: questionId } of answered)
        this.db
          .prepare("UPDATE questions SET deliveredRunId = ? WHERE id = ?")
          .run(id, questionId);
      for (const { id: stepId } of chosen)
        this.db
          .prepare("UPDATE next_steps SET deliveredRunId = ? WHERE id = ?")
          .run(id, stepId);
      return id;
    });
    if (!scheduled) return;
    const run = this.execute(scheduled, taskId, configured).finally(() =>
      this.running.delete(run),
    );
    this.running.add(run);
  }

  /**
   * cab never grants the wiki or a read-only directory as writable: a turn whose writable
   * directory overlaps one fails. `readOnly` is the list the caller will grant from.
   */
  private refuseReadOnly(
    dirs: readonly string[],
    readOnly = this.options.readOnlyDirectories(),
  ): void {
    if (wikiOverlaps(this.options.wiki(), dirs))
      throw new Error("A writable directory of the turn overlaps the wiki");
    if (readOnly.some((dir) => wikiOverlaps(dir, dirs)))
      throw new Error(
        "A writable directory of the turn overlaps a read-only directory",
      );
  }

  /**
   * Ends the task's run in flight, as best its runtime can, after a stop committed: its turn is
   * aborted and its native questions go unanswered. No-op when nothing is in flight.
   */
  interrupt(taskId: string): void {
    const controller = this.inFlight.get(taskId);
    if (!controller) return;
    this.agentStops.set(taskId, "ending");
    controller.abort();
    for (const [id, native] of [...this.natives])
      if (
        this.db
          .prepare("SELECT 1 FROM runs WHERE id = ? AND taskId = ?")
          .get(native.runId, taskId)
      )
        this.releaseNative(id, "Stopped");
  }

  /** A stopped task's agent still ending, or not confirmed stopped; undefined once it stopped. */
  stopState(taskId: string): "ending" | "unconfirmed" | undefined {
    return this.agentStops.get(taskId);
  }

  /** Stops starting turns and waits for runs in flight; the caller then stops the runtimes. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    for (const id of [...this.natives.keys()])
      this.releaseNative(id, "Service stopped");
    await Promise.allSettled([...this.running]);
  }

  /**
   * A created task's first request, an agent's brief, redacted with the exclusions in force as
   * it is handed over; it may have waited for an agent while they changed. Others are as sent.
   */
  private firstCreatedRequest(
    taskId: string,
    request: string,
    exclusions: readonly string[] | undefined,
  ): string {
    const { created, runs } = this.db
      .prepare(
        "SELECT EXISTS (SELECT 1 FROM task_origins WHERE taskId = ?1) AS created, (SELECT COUNT(*) FROM runs WHERE taskId = ?1) AS runs",
      )
      .get(taskId) as { created: number; runs: number };
    // runs = 1 marks the first-message run only while an undispatched failed first run is never retried.
    if (!created || runs !== 1) return request;
    const redacted = exclusions && sanitizeText(request, exclusions);
    if (redacted === undefined)
      throw new Error("The created task's request could not be redacted");
    return redacted;
  }

  private async execute(
    runId: string,
    taskId: string,
    configured: Agent | undefined,
  ): Promise<void> {
    const task = this.db
      .prepare("SELECT runtime, sessionId, agent FROM tasks WHERE id = ?")
      .get(taskId) as {
      runtime: string | null;
      sessionId: string | null;
      agent: string | null;
    };
    const { prompt: request } = this.db
      .prepare("SELECT prompt FROM runs WHERE id = ?")
      .get(runId) as { prompt: string };
    this.db
      .prepare("UPDATE runs SET state = 'running' WHERE id = ?")
      .run(runId);
    let outcome: TurnOutcome = "failed";
    // The latest the runtime reported, written only with the state that ends the run.
    let usage: RunUsage | undefined;
    const env = this.options.secrets();
    const controller = new AbortController();
    this.inFlight.set(taskId, controller);
    const halt = (result: "ended" | "unconfirmed") => {
      if (!controller.signal.aborted) return;
      if (result === "ended") this.agentStops.delete(taskId);
      else this.agentStops.set(taskId, "unconfirmed");
    };
    try {
      // A task keeps the agent its session started on; the configured one is for new tasks.
      const agent =
        task.agent === null
          ? configured
          : agentSchema.parse(JSON.parse(task.agent));
      if (!agent) throw new Error("No agent is configured");
      const workspace = join(this.options.dataDir, "workspaces", taskId);
      this.refuseReadOnly([workspace]);
      await mkdir(workspace, { recursive: true, mode: 0o700 });
      if (this.stopped) throw new Error("Service stopped");
      outcome = await this.options.runtime(agent.runtime).runTurn(
        {
          // A session belongs to its runtime: a task started before agents were kept may
          // change runtime, and the new runtime starts its own.
          sessionId: task.runtime === agent.runtime ? task.sessionId : null,
          workspace,
          // The runtime calls this as it hands the prompt over, so what was revoked, withheld
          // or closed until then is gone, and the run's prompt is what the agent receives.
          prompt: (writable) =>
            transaction(this.db, () => {
              const { state } = this.db
                .prepare("SELECT state FROM tasks WHERE id = ?")
                .get(taskId) as { state: string };
              if (state !== "open") throw new Error("Task is no longer open");
              // One read of the list, so what is granted is what was checked.
              const configured = this.options.readOnlyDirectories();
              // Checked again: a directory may have been swapped since it was created.
              this.refuseReadOnly([workspace, ...writable], configured);
              const wiki = wikiState(this.options.wiki(), [
                this.options.dataDir,
              ]);
              const exclusions = this.options.exclusions();
              const text = `${contextBlock(this.db, taskId, wiki, exclusions)}\n\n${this.firstCreatedRequest(taskId, request, exclusions)}`;
              this.db
                .prepare("UPDATE runs SET prompt = ? WHERE id = ?")
                .run(text, runId);
              // Resolved again now: what no longer resolves to a usable directory is not granted.
              const readOnly = configured
                .map((dir) => wikiState(dir, [this.options.dataDir]))
                .flatMap((dir) =>
                  dir.status === "available" ? [dir.path] : [],
                );
              return {
                text,
                ...(wiki.status === "available" ? { wiki: wiki.path } : {}),
                ...(readOnly.length ? { readOnly } : {}),
              };
            }),
          agent,
          env,
          allowedDomains: this.options.allowedDomains(),
          signal: controller.signal,
        },
        {
          ...this.hooks(runId, taskId, agent, Object.values(env)),
          usage: (report) => {
            usage = report;
          },
          halted: halt,
        },
      );
    } catch {
      outcome = "failed";
    } finally {
      this.inFlight.delete(taskId);
    }
    const { dispatchedAt } = this.db
      .prepare("SELECT dispatchedAt FROM runs WHERE id = ?")
      .get(runId) as { dispatchedAt: number | null };
    // A runtime that ended a stopped turn without reporting: an undispatched prompt reached no agent.
    if (this.agentStops.get(taskId) === "ending")
      halt(dispatchedAt === null ? "ended" : "unconfirmed");
    for (const [id, native] of [...this.natives])
      if (native.runId === runId) this.releaseNative(id, "Turn ended");
    transaction(this.db, () => {
      // A task the operator stopped before this commits gets no reply: its run failed, and it
      // is no watch failure. Whichever commits first wins.
      const stopped = this.operatorStopped(taskId);
      if (stopped) outcome = "failed";
      // A run that completed but reported its check failed settles failed, with its reply kept.
      const occurrence = this.db
        .prepare("SELECT checkFailure FROM watch_occurrences WHERE taskId = ?")
        .get(taskId) as { checkFailure: string | null } | undefined;
      const reported =
        outcome === "completed" && typeof occurrence?.checkFailure === "string";
      this.db
        .prepare(
          "UPDATE runs SET state = ?, finishedAt = ?, usage = ? WHERE id = ? AND state = 'running'",
        )
        .run(
          outcome === "completed" && !reported ? "done" : "failed",
          this.now(),
          usage ? JSON.stringify(usage) : null,
          runId,
        );
      if (stopped) return;
      if (outcome === "completed") this.recordReply(runId);
      if (occurrence && (outcome !== "completed" || reported))
        this.options.failed?.(taskId);
    });
    // Answers that arrived during the run go to the agent next. A run that failed before
    // dispatching keeps its own answers owed, not retried in a loop; only an answer no run
    // carried yet (it arrived mid-run) schedules one, which then carries every owed answer.
    if (
      outcome === "completed" ||
      dispatchedAt !== null ||
      this.db
        .prepare(
          `SELECT 1 FROM questions WHERE taskId = ? AND deliveredRunId IS NULL AND ${owedAnswers}`,
        )
        .get(taskId)
    )
      this.schedule(taskId);
    this.options.finished?.(taskId);
  }

  private hooks(
    runId: string,
    taskId: string,
    agent: Agent,
    /** The secret values the turn was given, redacted even after they are rotated away. */
    given: readonly string[],
  ): Omit<TurnHooks, "usage" | "halted"> {
    // The turn's secrets and those now in force; undefined when they cannot be prepared.
    const capturing = () => {
      const current = this.options.exclusions();
      return current && [...new Set([...current, ...given.filter(Boolean)])];
    };
    return {
      writable: (dirs) => this.refuseReadOnly(dirs),
      dispatched: () => {
        this.db
          .prepare("UPDATE runs SET dispatchedAt = ? WHERE id = ?")
          .run(this.now(), runId);
      },
      started: ({ sessionId, turnId }) => {
        transaction(this.db, () => {
          this.db
            .prepare(
              "UPDATE tasks SET runtime = ?, sessionId = ?, agent = ? WHERE id = ?",
            )
            .run(agent.runtime, sessionId, JSON.stringify(agent), taskId);
          this.db
            .prepare("UPDATE runs SET turnId = ? WHERE id = ?")
            .run(turnId, runId);
        });
      },
      item: (captured) => {
        // Redacted as captured, with the turn's secrets and those now in force; reads redact again.
        const excluded = capturing();
        const text =
          captured.kind === "completed" && excluded
            ? sanitizeText(captured.text, excluded)
            : undefined;
        const item: TurnItem =
          captured.kind === "omitted"
            ? captured
            : text === undefined
              ? {
                  itemId: captured.itemId,
                  kind: "omitted",
                  reason: "redaction-unavailable",
                }
              : { ...captured, text };
        this.db
          .prepare(
            "INSERT INTO run_items (runId, itemId, lifecycle, text, omissionReason, createdAt) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(runId, itemId) DO NOTHING",
          )
          .run(
            runId,
            item.itemId,
            item.kind,
            item.kind === "completed" ? item.text : null,
            item.kind === "omitted" ? item.reason : null,
            this.now(),
          );
      },
      ask: (input) => {
        if (this.operatorStopped(taskId)) return stoppedRefusal;
        const parsed = questionToolArgumentsSchema.safeParse(input);
        if (!parsed.success)
          return {
            success: false,
            text: `Request refused. ${refusalIssues(parsed.error.issues)
              .map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`)
              .join("; ")}`,
          };
        const refusal = questionToolRefusal(parsed.data);
        if (refusal) return { success: false, text: refusal };
        const args = parsed.data;
        if (args.preparationMinutes !== undefined && !args.deadline)
          return {
            success: false,
            text: "Request refused. `preparationMinutes` needs a `deadline`.",
          };
        const expiry = expiryRefusal(
          args.deadline ? Date.parse(args.deadline) : null,
          args.expiresAt ? Date.parse(args.expiresAt) : null,
          this.now(),
        );
        if (expiry) return { success: false, text: expiry };
        // A plain question with context is stored as a one-question form, as legacy did.
        const form: QuestionForm | undefined =
          "form" in args
            ? args.form
            : args.context
              ? {
                  version: 1,
                  questions: [
                    {
                      id: "answer",
                      kind: "free-text",
                      label: args.question,
                      description: args.context,
                      required: true,
                      minLength: 1,
                    },
                  ],
                }
              : undefined;
        const prompt = "question" in args && !form ? args.question : null;
        let id: string;
        try {
          id = this.insertQuestion(taskId, runId, {
            kind: form ? "form" : "plain",
            prompt,
            form: form ? JSON.stringify(form) : null,
            request: null,
            // Fail closed: a question holding a secret, or captured without exclusions, is withheld.
            withheld: !intact(
              [
                ...(form ? formStrings(form) : [prompt ?? ""]),
                ...evidenceStrings(args.evidence ?? []),
              ],
              capturing(),
            ),
            evidence: args.evidence?.length
              ? JSON.stringify(args.evidence)
              : null,
            ...(args.deadline
              ? {
                  deadline: Date.parse(args.deadline),
                  preparationMs: (args.preparationMinutes ?? 0) * 60_000,
                }
              : {}),
            ...(args.expiresAt
              ? { expiresAt: Date.parse(args.expiresAt) }
              : {}),
          });
        } catch {
          // A storage failure stays inside the tool call; no argument or error text is logged.
          console.warn("cab-assistant: a question could not be recorded");
          return {
            success: false,
            text: "Request refused. The question couldn't be recorded; try again later.",
          };
        }
        if (args.deadline) this.options.deadlineChanged?.();
        return {
          success: true,
          text: `Question recorded as decision ${id}. The operator's answer arrives in a later message; end your turn when you have nothing else to do.`,
        };
      },
      setDeadline: (input) => {
        const parsed = setDeadlineToolArgumentsSchema.safeParse(input);
        if (!parsed.success)
          return {
            success: false,
            text: `Request refused. ${parsed.error.issues.map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`).join("; ")}`,
          };
        const { decisionId, deadline, preparationMinutes, expiresAt } =
          parsed.data;
        if (!deadline && preparationMinutes !== undefined)
          return {
            success: false,
            text: "Request refused. `preparationMinutes` needs a `deadline`.",
          };
        const notOpen = {
          success: false,
          text: "Request refused. That is not an open decision this task asked.",
        };
        // Only an open, unexpired plain or form decision this task asked; native questions take neither.
        let result: { success: boolean; text: string };
        try {
          result = transaction(this.db, () => {
            const now = this.now();
            const row = this.db
              .prepare(
                `SELECT q.deadline, q.expiresAt FROM questions q JOIN tasks t ON t.id = q.taskId
                WHERE q.id = ? AND q.taskId = ? AND q.kind != 'native' AND q.status = 'open'
                  AND q.dismissedAt IS NULL AND t.state = 'open' AND (q.expiresAt IS NULL OR q.expiresAt > ?)`,
              )
              .get(decisionId, taskId, now) as
              | { deadline: number | null; expiresAt: number | null }
              | undefined;
            if (!row) return notOpen;
            // An omitted field keeps its value; null clears it.
            const at = (
              value: string | null | undefined,
              kept: number | null,
            ) =>
              value === undefined
                ? kept
                : value === null
                  ? null
                  : Date.parse(value);
            const nextDeadline = at(deadline, row.deadline),
              nextExpiry = at(expiresAt, row.expiresAt);
            const refusal = expiryRefusal(nextDeadline, nextExpiry, now);
            if (refusal) return { success: false, text: refusal };
            this.db
              .prepare(
                `UPDATE questions SET deadline = ?, expiresAt = ?, preparationMs = CASE
                  WHEN ? IS NOT NULL THEN ? WHEN ? IS NULL THEN 0 ELSE preparationMs END
                WHERE id = ?`,
              )
              .run(
                nextDeadline,
                nextExpiry,
                preparationMinutes ?? null,
                (preparationMinutes ?? 0) * 60_000,
                nextDeadline,
                decisionId,
              );
            return {
              success: true,
              text: [
                deadline === undefined
                  ? null
                  : deadline === null
                    ? "Deadline cleared."
                    : `Deadline set to ${deadline}.`,
                expiresAt === undefined
                  ? null
                  : expiresAt === null
                    ? "Expiry cleared."
                    : `Expires at ${expiresAt}.`,
              ]
                .filter(Boolean)
                .join(" "),
            };
          });
        } catch {
          console.warn("cab-assistant: a deadline could not be recorded");
          return {
            success: false,
            text: "Request refused. The deadline couldn't be recorded; try again later.",
          };
        }
        if (result.success) this.options.deadlineChanged?.();
        return result;
      },
      offerNextSteps: (input) => {
        if (this.operatorStopped(taskId)) return stoppedRefusal;
        // A storage failure stays inside the tool call: it must never end the service.
        try {
          return offerNextSteps(this.db, {
            runId,
            taskId,
            input,
            excluded: capturing(),
            now: this.now(),
          });
        } catch {
          console.warn("cab-assistant: next steps could not be recorded");
          return {
            success: false,
            text: "Request refused. The next steps couldn't be recorded; try again later.",
          };
        }
      },
      createTask: (input) => {
        if (this.operatorStopped(taskId)) return stoppedRefusal;
        // A storage failure stays inside the tool call: it must never end the service.
        let result: ReturnType<typeof createTask>;
        try {
          result = createTask(this.db, {
            runId,
            taskId,
            input,
            excluded: capturing(),
            now: this.now(),
          });
        } catch {
          console.warn("cab-assistant: a task could not be recorded");
          return {
            success: false,
            text: "Request refused. The task couldn't be recorded; try again later.",
          };
        }
        // After commit, and only for a new task: a replay writes nothing, and a committed task
        // that got no run starts at the next recovery, as an operator's start does.
        if (result.created)
          try {
            this.schedule(result.created);
          } catch {
            console.warn(
              "cab-assistant: a created task's run could not be started",
            );
          }
        return { success: result.success, text: result.text };
      },
      fileFinding: (input) => {
        // A storage failure stays inside the tool call: it must never end the service.
        let result: ReturnType<typeof fileFinding>;
        try {
          result = fileFinding(this.db, {
            runId,
            taskId,
            input,
            excluded: capturing(),
            now: this.now(),
          });
        } catch {
          console.warn("cab-assistant: a finding could not be recorded");
          return {
            success: false,
            text: "Request refused. The finding couldn't be recorded; try again later.",
          };
        }
        // After commit: the replaced versions' waiting turns go on without an answer, and only
        // a new task is started; a committed one that got no run starts at the next recovery.
        try {
          this.releaseClosed(result.superseded);
          // Withdrawn decisions leave the alert schedule.
          if (result.superseded.length) this.options.deadlineChanged?.();
        } catch {
          console.warn(
            "cab-assistant: a replaced finding's questions could not be released",
          );
        }
        if (result.created)
          try {
            this.schedule(result.created);
          } catch {
            console.warn(
              "cab-assistant: a filed finding's run could not be started",
            );
          }
        return { success: result.success, text: result.text };
      },
      reportCheckFailed: (input) => {
        if (this.operatorStopped(taskId)) return stoppedRefusal;
        // A storage failure stays inside the tool call: it must never end the service.
        try {
          return reportCheckFailure(this.db, {
            taskId,
            input,
            excluded: capturing(),
          });
        } catch {
          console.warn("cab-assistant: a check failure could not be recorded");
          return {
            success: false,
            text: "Request refused. The report couldn't be recorded; try again later.",
          };
        }
      },
      askStandingInstruction: (input) => {
        if (this.operatorStopped(taskId)) return stoppedRefusal;
        const parsed =
          askStandingInstructionToolArgumentsSchema.safeParse(input);
        if (!parsed.success)
          return {
            success: false,
            text: `Request refused. ${refusalIssues(parsed.error.issues)
              .map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`)
              .join("; ")}`,
          };
        const text = parsed.data.text.trim();
        const form = standingInstructionForm(text);
        let id: string;
        try {
          id = this.insertQuestion(taskId, runId, {
            kind: "form",
            prompt: null,
            form: JSON.stringify(form),
            request: null,
            // Fail closed, as any question: a request holding a secret can only be dismissed.
            withheld: !intact(formStrings(form), capturing()),
            standingInstruction: text,
          });
        } catch {
          console.warn(
            "cab-assistant: a standing instruction request could not be recorded",
          );
          return {
            success: false,
            text: "Request refused. The request couldn't be recorded; try again later.",
          };
        }
        return {
          success: true,
          text: `Request recorded as decision ${id}. Only the operator can give it; their answer arrives in a later message. End your turn when you have nothing else to do.`,
        };
      },
      listStandingInstructions: (input) => {
        if (
          !listStandingInstructionsToolArgumentsSchema.safeParse(input).success
        )
          return {
            success: false,
            text: "Request refused. arguments: takes no arguments",
          };
        try {
          return new StandingInstructions(this.db, this.now).active(
            capturing(),
          );
        } catch {
          console.warn(
            "cab-assistant: standing instructions could not be listed",
          );
          return {
            success: false,
            text: "Request refused. Standing instructions couldn't be read; try again later.",
          };
        }
      },
      native: ({ itemId, questions }) => {
        const prior = this.db
          .prepare(
            "SELECT id, status, request, answers, dismissedAt FROM questions WHERE runId = ? AND requestItemId = ?",
          )
          .get(runId, itemId) as
          | {
              id: string;
              status: string;
              request: string;
              answers: string | null;
              dismissedAt: number | null;
            }
          | undefined;
        const request = JSON.stringify(
          structuredQuestionSetSchema.parse(questions),
        );
        // A retransmitted request is the question first stored for its item; a changed one
        // never changes what was asked or answered.
        if (prior && prior.request !== request)
          console.warn(
            `cab-assistant: native request ${itemId} was retransmitted with a different question; keeping the first`,
          );
        if (prior?.status === "answered" && prior.answers !== null)
          return Promise.resolve(
            nativeQuestionAnswers(
              nativeQuestionForm(
                structuredQuestionSetSchema.parse(JSON.parse(prior.request)),
              ),
              questionAnswersSchema.parse(JSON.parse(prior.answers)),
            ),
          );
        if (prior && (prior.status !== "open" || prior.dismissedAt !== null))
          return Promise.reject(new Error("Question settled without answer"));
        // A closed task, such as a cancelled watch run, takes no answer: nobody could give one.
        const { state } = this.db
          .prepare("SELECT state FROM tasks WHERE id = ?")
          .get(taskId) as { state: string };
        if (state !== "open")
          return Promise.reject(new Error("Task is no longer open"));
        const id =
          prior?.id ??
          this.insertQuestion(taskId, runId, {
            kind: "native",
            prompt: null,
            form: null,
            request,
            requestItemId: itemId,
            withheld: !intact(nativeStrings(questions), capturing()),
          });
        return new Promise((resolve, reject) => {
          const native = this.natives.get(id) ?? { runId, waiters: [] };
          native.waiters.push({ resolve, reject });
          this.natives.set(id, native);
        });
      },
      nativeResolved: (itemId) => {
        const row = this.db
          .prepare(
            "SELECT id FROM questions WHERE runId = ? AND requestItemId = ?",
          )
          .get(runId, itemId) as { id: string } | undefined;
        if (!row) return;
        this.db
          .prepare(
            "UPDATE questions SET status = 'cancelled', cancelledAt = ? WHERE id = ? AND status = 'open' AND dismissedAt IS NULL",
          )
          .run(this.now(), row.id);
        this.releaseNative(row.id, "Resolved by the runtime");
      },
    };
  }

  /** Whether the operator stopped the task: its turn may still be ending. */
  private operatorStopped(taskId: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM task_stops WHERE taskId = ?")
      .get(taskId);
  }

  private insertQuestion(
    taskId: string,
    runId: string,
    question: {
      kind: "plain" | "form" | "native";
      prompt: string | null;
      form: string | null;
      request: string | null;
      requestItemId?: string;
      withheld: boolean;
      evidence?: string | null;
      deadline?: number;
      preparationMs?: number;
      expiresAt?: number;
      /** Marks the question as a request for this standing instruction. */
      standingInstruction?: string;
    },
  ): string {
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO questions (id, taskId, runId, kind, prompt, form, request, requestItemId, withheld, status, answers, revision, deliveredRunId, createdAt, deadline, preparationMs, evidence, standingInstruction, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, 1, NULL, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        taskId,
        runId,
        question.kind,
        question.prompt,
        question.form,
        question.request,
        question.requestItemId ?? null,
        question.withheld ? 1 : 0,
        this.now(),
        question.deadline ?? null,
        question.preparationMs ?? 0,
        question.evidence ?? null,
        question.standingInstruction ?? null,
        question.expiresAt ?? null,
      );
    return id;
  }

  /** Records the run's final agent item once, if it completed: an omitted final answer adds none. */
  private recordReply(runId: string): void {
    const item = this.db
      .prepare(
        "SELECT r.taskId AS taskId, i.lifecycle AS lifecycle, i.text AS text FROM run_items i JOIN runs r ON r.id = i.runId WHERE i.runId = ? ORDER BY i.sequence DESC LIMIT 1",
      )
      .get(runId) as
      | { taskId: string; lifecycle: string; text: string | null }
      | undefined;
    if (item?.lifecycle !== "completed" || item.text === null) return;
    this.db
      .prepare(
        `INSERT INTO messages
          (id, threadId, sequence, author, text, taskId, runId, commandId, payloadHash, createdAt)
        SELECT ?, t.threadId,
          ${lastSequence("t.threadId")} + 1,
          'agent', ?, ?, ?, NULL, NULL, ?
        FROM tasks t WHERE t.id = ?
        ON CONFLICT(runId) DO NOTHING`,
      )
      .run(
        randomUUID(),
        item.text,
        item.taskId,
        runId,
        this.now(),
        item.taskId,
      );
  }
}

/** A tool call from a turn whose task the operator stopped: it writes nothing. */
const stoppedRefusal = {
  success: false,
  text: "Request refused. The task was stopped.",
};

/**
 * `cab_report_check_failed`: stores the reason on the open watch occurrence of `taskId`, at call
 * time, so a crash before the turn settles keeps it. The first report wins; a repeat changes nothing.
 */
function reportCheckFailure(
  db: Database,
  call: {
    taskId: string;
    input: unknown;
    /** The values the run's text is checked against; undefined when they cannot be prepared. */
    excluded: readonly string[] | undefined;
  },
): { text: string; success: boolean } {
  const parsed = reportCheckFailedToolArgumentsSchema.safeParse(call.input);
  if (!parsed.success) return refused(issues(parsed.error));
  const { reason } = parsed.data;
  const secret = secretRefusal(reason, [reason], call.excluded, "reason");
  if (secret) return refused(secret);
  return transaction(db, () => {
    const source = originSource(db, call.taskId);
    if (!source.watchId)
      return refused("Only a watch's run can report a failed check.");
    if (source.state !== "open") return refused("This task is no longer open.");
    db.prepare(
      "UPDATE watch_occurrences SET checkFailure = ? WHERE taskId = ? AND checkFailure IS NULL",
    ).run(reason, call.taskId);
    return {
      success: true,
      text: "Check failure recorded. End your turn now.",
    };
  });
}

/** The one-question form a plain question is shown and answered as. */
export function plainForm(prompt: string): QuestionForm {
  return {
    version: 1,
    questions: [
      {
        id: "answer",
        kind: "free-text",
        label: "Answer",
        description: prompt,
        required: true,
        minLength: 1,
      },
    ],
  };
}

/** An answered form as the agent reads it: each question, then the chosen options and text. */
function answerText(form: QuestionForm, answers: QuestionAnswers): string {
  return form.questions
    .map((q) => {
      const answer = answers[q.id];
      const chosen = [
        ...(q.kind === "free-text"
          ? []
          : (answer?.optionIds ?? []).map((id) => {
              // Options may share a label, so each names its id and description too.
              const option = q.options.find((o) => o.id === id);
              if (!option) return id;
              return `${option.label} [${id}${option.description ? `: ${option.description}` : ""}]`;
            })),
        ...(answer?.text ? [answer.text] : []),
      ];
      const asked =
        (q.id === "answer" && q.label === "Answer" ? q.description : q.label) ??
        q.label;
      // Two questions with one label still read apart by their descriptions.
      const context =
        q.description && q.description !== asked
          ? `\nContext: ${q.description}`
          : "";
      return `Question: ${asked}${context}\nAnswer: ${chosen.join("; ") || "(no answer)"}`;
    })
    .join("\n\n");
}
