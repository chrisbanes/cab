import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { resolveOnPath } from "./executable.js";
import {
  askStandingInstructionToolArgumentsSchema,
  listStandingInstructionsToolArgumentsSchema,
  reportCheckFailedToolArgumentsSchema,
} from "./contracts.js";
import { fileFindingToolArgumentsSchema } from "./findings.js";
import { offerNextStepsToolArgumentsSchema } from "./next-steps.js";
import { createTaskToolArgumentsSchema } from "./origins.js";
import {
  questionToolArgumentsSchema,
  setDeadlineToolArgumentsSchema,
  structuredQuestionSetSchema,
  type StructuredQuestionAnswers,
} from "./questions.js";
import {
  askQuestionTool,
  askStandingInstructionTool,
  createTaskTool,
  fileFindingTool,
  listStandingInstructionsTool,
  offerNextStepsTool,
  reportCheckFailedTool,
  setDeadlineTool,
  type Runtime,
  type TurnHooks,
  type TurnInput,
  type TurnOutcome,
} from "./runtime.js";

const maxLineBytes = 16 * 1024 * 1024;
const requestTimeoutMs = 60_000;
/** How often a stop lists the thread's background terminals while they end. */
const listIntervalMs = 100;
// Bounds on a reply rebuilt from streamed deltas, as legacy capture had.
const maxItemBytes = 64 * 1024;
const maxItemFragments = 4096;
const maxPendingItems = 64;

const rpcSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
const threadSchema = z.object({ thread: z.object({ id: z.string().min(1) }) });
const turnSchema = z.object({ turn: z.object({ id: z.string().min(1) }) });
const turnIdentitySchema = z.object({
  threadId: z.string().min(1),
  turnId: z.string().min(1),
});
const turnCompletedSchema = z.object({
  threadId: z.string().min(1),
  turn: z.object({ id: z.string().min(1), status: z.string() }),
});
const itemCompletedSchema = turnIdentitySchema.extend({
  item: z.object({
    type: z.string(),
    id: z.string().min(1),
    text: z.string().optional(),
  }),
});
const toolCallSchema = turnIdentitySchema.extend({
  callId: z.string().min(1),
  tool: z.string().min(1).max(128),
  arguments: z.record(z.string(), z.unknown()),
});
const userInputSchema = turnIdentitySchema.extend({
  itemId: z.string().min(1),
  questions: structuredQuestionSetSchema,
});
const deltaSchema = turnIdentitySchema.extend({
  itemId: z.string().min(1),
  delta: z.string(),
});
const threadRefSchema = z.object({ threadId: z.string().min(1) });
const resolvedSchema = z.object({
  threadId: z.string().min(1),
  requestId: z.union([z.string(), z.number()]),
});
const terminalsCleanedSchema = z.object({});
const terminalsSchema = z.object({ data: z.array(z.unknown()) });

/** A request Codex never answered: it may still have acted on it. */
class RequestTimeout extends Error {}

type RpcId = string | number;

/**
 * A stopped thread's turns Codex has completed since the stop, kept until the stop is reported:
 * the turn may complete after its run settled, or before `turn/start`'s reply is handled.
 */
interface StopWatch {
  done: Set<string>;
  /** Checks again whether what the stop waits for happened. */
  wake: () => void;
}

/** The turn a thread is running: its hooks and how it ends. */
interface ActiveTurn {
  turnId: string | undefined;
  hooks: TurnHooks;
  /** Messages that arrived before `turn/start` answered with the turn's id; requests keep theirs. */
  early: { id?: RpcId; method: string; params: unknown }[];
  /** Agent message text streamed so far, by item; a reply past the bounds is omitted. */
  texts: Map<string, { chunks: string[]; bytes: number } | "size-limit">;
  /**
   * Each cab tool call's result by tool and `callId`: a replay of the same call gets it again,
   * applied once; another tool under that `callId` is a new call.
   */
  calls: Map<string, { text: string; success: boolean }>;
  settle: (outcome: TurnOutcome) => void;
}

/**
 * Codex through its App Server, trimmed from the legacy runtime to thread turns: one App
 * Server process, one Codex thread per task, `cab_ask_question`, `cab_set_deadline` and `cab_create_task` as dynamic tools and native
 * `request_user_input` questions. Every other server request is denied.
 */
export class CodexRuntime implements Runtime {
  /** The App Server process, from spawn; `ready` once its handshake completed. */
  private child: ChildProcessWithoutNullStreams | undefined;
  private ready: ChildProcessWithoutNullStreams | undefined;
  private starting: Promise<ChildProcessWithoutNullStreams> | undefined;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly turns = new Map<string, ActiveTurn>();
  /** Server requests awaiting cab's reply, by RPC id; a retransmission is ignored. */
  private readonly requests = new Map<string, { resolved?: () => void }>();
  private stopped = false;
  /** Terminated App Servers that have not exited yet. */
  private readonly exits = new Set<Promise<boolean>>();
  /** Each terminated App Server's exit: false when it had to be killed with SIGKILL. */
  private readonly exited = new WeakMap<
    ChildProcessWithoutNullStreams,
    Promise<boolean>
  >();
  private readonly watched = new Map<string, StopWatch>();

  /** `executable` replaces `codex` on the PATH; tests pass a fake App Server. */
  constructor(
    private readonly executable?: string,
    private readonly options: {
      exitGraceMs?: number;
      /** How long a stopped turn may take to end before it settles failed here. */
      interruptGraceMs?: number;
      /** How long a request may go unanswered before it fails as timed out. */
      requestTimeoutMs?: number;
    } = {},
  ) {}

  async runTurn(input: TurnInput, hooks: TurnHooks): Promise<TurnOutcome> {
    if (this.stopped) throw new Error("Runtime stopped");
    await this.ensureStarted();
    const config = {
      ...(Object.keys(input.env).length
        ? { "shell_environment_policy.set": input.env }
        : {}),
      ...(input.agent.instructions
        ? { developer_instructions: input.agent.instructions }
        : {}),
    };
    const thread = {
      cwd: input.workspace,
      approvalPolicy: "never",
      sandbox: "workspace-write",
      ...(input.agent.model ? { model: input.agent.model } : {}),
      ...(Object.keys(config).length ? { config } : {}),
      dynamicTools: [
        {
          type: "function",
          name: askQuestionTool.name,
          description: askQuestionTool.description,
          inputSchema: z.toJSONSchema(questionToolArgumentsSchema),
        },
        {
          type: "function",
          name: setDeadlineTool.name,
          description: setDeadlineTool.description,
          inputSchema: z.toJSONSchema(setDeadlineToolArgumentsSchema),
        },
        {
          type: "function",
          name: createTaskTool.name,
          description: createTaskTool.description,
          inputSchema: z.toJSONSchema(createTaskToolArgumentsSchema),
        },
        {
          type: "function",
          name: offerNextStepsTool.name,
          description: offerNextStepsTool.description,
          inputSchema: z.toJSONSchema(offerNextStepsToolArgumentsSchema),
        },
        {
          type: "function",
          name: fileFindingTool.name,
          description: fileFindingTool.description,
          inputSchema: z.toJSONSchema(fileFindingToolArgumentsSchema),
        },
        {
          type: "function",
          name: reportCheckFailedTool.name,
          description: reportCheckFailedTool.description,
          inputSchema: z.toJSONSchema(reportCheckFailedToolArgumentsSchema),
        },
        {
          type: "function",
          name: askStandingInstructionTool.name,
          description: askStandingInstructionTool.description,
          inputSchema: z.toJSONSchema(
            askStandingInstructionToolArgumentsSchema,
          ),
        },
        {
          type: "function",
          name: listStandingInstructionsTool.name,
          description: listStandingInstructionsTool.description,
          inputSchema: z.toJSONSchema(
            listStandingInstructionsToolArgumentsSchema,
          ),
        },
      ],
    };
    const threadId = threadSchema.parse(
      input.sessionId
        ? await this.request("thread/resume", {
            threadId: input.sessionId,
            ...thread,
          })
        : await this.request("thread/start", { ...thread, ephemeral: false }),
    ).thread.id;
    if (input.sessionId && threadId !== input.sessionId)
      throw new Error("Resumed thread identity mismatch");
    if (this.turns.has(threadId)) throw new Error("Thread is already running");
    let settle!: (outcome: TurnOutcome) => void;
    const done = new Promise<TurnOutcome>((resolve) => {
      settle = resolve;
    });
    const active: ActiveTurn = {
      turnId: undefined,
      hooks,
      early: [],
      texts: new Map(),
      calls: new Map(),
      settle,
    };
    this.turns.set(threadId, active);
    // The operator's stop: once the turn has its id, `halt` ends it and its commands. The turn
    // settles failed after a grace period if Codex never completes it.
    const server = this.child;
    // The stop's watch, from the abort until its outcome is reported; `late` once a late
    // `turn/start` reply will report it.
    const stop: { watch?: StopWatch; late: boolean } = { late: false };
    let halting: Promise<void> | undefined;
    const interrupt = () => {
      if (active.turnId === undefined || halting || !stop.watch) return;
      halting = this.halt(threadId, active.turnId, hooks, server, stop.watch);
    };
    let grace: ReturnType<typeof setTimeout> | undefined;
    const stopTurn = () => {
      stop.watch = this.watch(threadId);
      interrupt();
      grace = setTimeout(() => {
        if (this.turns.get(threadId) !== active) return;
        this.turns.delete(threadId);
        // Still waiting for `turn/start`: the turn may be running, unknown to cab.
        if (active.turnId === undefined) hooks.halted("unconfirmed");
        active.settle("failed");
      }, this.graceMs);
    };
    input.signal?.addEventListener("abort", stopTurn, { once: true });
    try {
      return await this.dispatch(
        input,
        threadId,
        active,
        done,
        interrupt,
        stop,
      );
    } finally {
      input.signal?.removeEventListener("abort", stopTurn);
      clearTimeout(grace);
      await halting;
      // No halt or late reply took the watch over.
      if (stop.watch && !halting && !stop.late)
        this.unwatch(threadId, stop.watch);
    }
  }

  private watch(threadId: string): StopWatch {
    const watch: StopWatch = { done: new Set(), wake: () => {} };
    this.watched.set(threadId, watch);
    return watch;
  }

  private unwatch(threadId: string, watch: StopWatch): void {
    if (this.watched.get(threadId) === watch) this.watched.delete(threadId);
  }

  private get graceMs(): number {
    return this.options.interruptGraceMs ?? 10_000;
  }

  /**
   * Ends a stopped turn and every command it started, and reports whether that is confirmed:
   * Codex must complete the turn, and since it keeps a command running past `turn/interrupt`
   * as a background terminal of the thread, the thread's terminals are cleaned and then listed,
   * which must be empty.
   */
  private async halt(
    threadId: string,
    turnId: string,
    hooks: TurnHooks,
    server: ChildProcessWithoutNullStreams | undefined,
    watch: StopWatch,
  ): Promise<void> {
    try {
      // Its answer decides nothing: only the turn's completion shows the turn ended.
      this.request("turn/interrupt", { threadId, turnId }, this.graceMs).catch(
        () => {},
      );
      const ended = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), this.graceMs);
        watch.wake = () => {
          const lost = this.child !== server;
          if (!lost && !watch.done.has(turnId)) return;
          clearTimeout(timer);
          resolve(!lost);
        };
        watch.wake();
      });
      await this.clean(threadId, hooks, server, ended);
    } finally {
      this.unwatch(threadId, watch);
    }
  }

  private async clean(
    threadId: string,
    hooks: TurnHooks,
    server: ChildProcessWithoutNullStreams | undefined,
    ended: boolean,
  ): Promise<void> {
    if (!ended) {
      // Unconfirmed whatever the terminals show: clean once, without a second grace period.
      this.request(
        "thread/backgroundTerminals/clean",
        { threadId },
        this.graceMs,
      ).catch(() => {});
      if (this.child !== server) return this.lost(hooks, server);
      return hooks.halted("unconfirmed");
    }
    // `clean` answers at once but ends the terminals after: list until none is left, within
    // the grace period, cleaning again after a failed request.
    const deadline = Date.now() + this.graceMs;
    let clean = true;
    let cleaned = false;
    while (!cleaned && this.child === server) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      try {
        if (clean)
          terminalsCleanedSchema.parse(
            await this.request(
              "thread/backgroundTerminals/clean",
              { threadId },
              left,
            ),
          );
        clean = false;
        // A slow `clean` may have used up the grace period.
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        cleaned =
          terminalsSchema.parse(
            await this.request(
              "thread/backgroundTerminals/list",
              { threadId },
              remaining,
            ),
          ).data.length === 0;
      } catch {
        clean = true;
      }
      if (!cleaned) await delay(listIntervalMs);
    }
    // The App Server was lost meanwhile: its exit ends what it ran.
    if (this.child !== server) return this.lost(hooks, server);
    hooks.halted(cleaned ? "ended" : "unconfirmed");
  }

  /**
   * A stopped turn's App Server is gone: its exit ends what it ran, unless it had to be killed
   * with SIGKILL, which leaves its commands running.
   */
  private async lost(
    hooks: TurnHooks,
    server: ChildProcessWithoutNullStreams | undefined,
  ): Promise<void> {
    const exit = server && this.exited.get(server);
    hooks.halted(exit && (await exit) ? "ended" : "unconfirmed");
  }

  private async dispatch(
    input: TurnInput,
    threadId: string,
    active: ActiveTurn,
    done: Promise<TurnOutcome>,
    interrupt: () => void,
    stop: { watch?: StopWatch; late: boolean },
  ): Promise<TurnOutcome> {
    const { hooks } = active;
    try {
      // A transport lost since the thread call, or a stop, is a failure before dispatch.
      if (!this.child) throw new Error("Runtime unavailable");
      if (input.signal?.aborted) throw new Error("Turn stopped");
      // Codex is given no wiki or read-only directories: its sandbox already reads anywhere and
      // writes only here.
      const { text } = input.prompt([input.workspace]);
      hooks.dispatched();
      const starting = this.request("turn/start", {
        threadId,
        cwd: input.workspace,
        input: [{ type: "text", text }],
        approvalPolicy: "never",
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: [input.workspace],
          // Off whatever `allowedDomains` lists: Codex can only open every domain, not some.
          networkAccess: false,
          excludeSlashTmp: true,
          excludeTmpdirEnvVar: true,
        },
        ...(input.agent.model ? { model: input.agent.model } : {}),
      });
      // A stop's grace period settles the turn without waiting out `turn/start`; a late reply
      // is still halted, and a late refusal means no turn started.
      const server = this.child;
      const settled = Symbol();
      let started: unknown;
      try {
        started = await Promise.race([starting, done.then(() => settled)]);
      } catch (error) {
        if (input.signal?.aborted) await this.refused(error, hooks, server);
        throw error;
      }
      if (started === settled) {
        const watch = stop.watch;
        stop.late = !!watch;
        if (watch)
          starting.then(
            (value) => {
              const late = turnSchema.safeParse(value);
              if (late.success)
                void this.halt(
                  threadId,
                  late.data.turn.id,
                  hooks,
                  server,
                  watch,
                );
              else {
                this.unwatch(threadId, watch);
                hooks.halted("unconfirmed");
              }
            },
            (error) => {
              this.unwatch(threadId, watch);
              void this.refused(error, hooks, server);
            },
          );
        return "failed";
      }
      active.turnId = turnSchema.parse(started).turn.id;
    } catch (error) {
      this.turns.delete(threadId);
      throw error;
    }
    // Stopped while `turn/start` was answering: interrupt it now it has an id.
    if (input.signal?.aborted) interrupt();
    hooks.started({ sessionId: threadId, turnId: active.turnId });
    for (const { id, method, params } of active.early.splice(0))
      if (id === undefined) this.notify(method, params);
      else this.serverRequest(id, method, params);
    try {
      const outcome = await done;
      return input.signal?.aborted ? "failed" : outcome;
    } finally {
      if (this.turns.get(threadId) === active) this.turns.delete(threadId);
    }
  }

  /** A stopped turn's `turn/start` failed: no turn started, unless its reply never came. */
  private async refused(
    error: unknown,
    hooks: TurnHooks,
    server: ChildProcessWithoutNullStreams | undefined,
  ): Promise<void> {
    if (error instanceof RequestTimeout) hooks.halted("unconfirmed");
    else if (this.child !== server) await this.lost(hooks, server);
    else hooks.halted("ended");
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.fail(new Error("Runtime stopped"));
    await Promise.all(this.exits);
  }

  /** The App Server once initialized; no request but the handshake goes to it before then. */
  private ensureStarted(): Promise<ChildProcessWithoutNullStreams> {
    if (this.ready) return Promise.resolve(this.ready);
    this.starting ??= this.start().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async start(): Promise<ChildProcessWithoutNullStreams> {
    const executable = this.executable ?? (await resolveOnPath("codex"));
    if (this.stopped) throw new Error("Runtime stopped");
    const child = spawn(
      executable,
      [
        "app-server",
        "-c",
        "approval_policy=never",
        "-c",
        "sandbox_mode=workspace-write",
        "-c",
        "features.multi_agent=false",
        // Search results and queries would cross the network outside any list cab keeps.
        "-c",
        "web_search=disabled",
      ],
      { stdio: "pipe", env: process.env },
    );
    this.child = child;
    const lost = (error: Error) => {
      if (this.child === child) this.fail(error);
    };
    child.on("error", lost);
    child.on("exit", () => lost(new Error("Codex App Server exited")));
    child.stdin.on("error", lost);
    // Diagnostics may contain private data; drain without keeping them.
    child.stderr.resume();
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      if (this.child !== child) return;
      if (Buffer.byteLength(line) > maxLineBytes)
        return lost(new Error("Codex App Server line too long"));
      this.receive(line);
    });
    try {
      await this.request("initialize", {
        clientInfo: { name: "cab-assistant", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      });
      this.send({ method: "initialized" });
    } catch (error) {
      lost(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
    if (this.child !== child) throw new Error("Codex App Server exited");
    this.ready = child;
    return child;
  }

  /** Ends the App Server and every turn and request in flight; the next turn starts a new one. */
  private fail(error: Error): void {
    const child = this.child;
    this.child = undefined;
    this.ready = undefined;
    this.requests.clear();
    if (child) {
      const exit = this.terminate(child);
      this.exited.set(child, exit);
      this.exits.add(exit);
      void exit.finally(() => this.exits.delete(exit));
    }
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      pending.reject(error);
    }
    for (const [threadId, turn] of this.turns) {
      this.turns.delete(threadId);
      turn.settle("failed");
    }
    // A stop waiting on this server need wait no longer.
    for (const watch of this.watched.values()) watch.wake();
  }

  /**
   * SIGTERM, then SIGKILL after the grace period; resolves once the process has exited, with
   * whether it ended as asked: with code 0 on the SIGTERM, as Codex's App Server does. Any other
   * exit, a crash, SIGKILL or an unhandled SIGTERM (a launcher that does not forward it, say),
   * may leave the commands it ran running, as does a process that had already exited.
   */
  private terminate(child: ChildProcessWithoutNullStreams): Promise<boolean> {
    // No pid means the spawn failed, so there is nothing to wait for.
    if (child.pid === undefined) return Promise.resolve(true);
    if (child.exitCode !== null || child.signalCode !== null)
      return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => child.kill("SIGKILL"),
        this.options.exitGraceMs ?? 5000,
      );
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code === 0);
      });
      child.kill("SIGTERM");
    });
  }

  private send(message: unknown): void {
    if (!this.child) throw new Error("Runtime unavailable");
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private request(
    method: string,
    params: unknown,
    timeoutMs = this.options.requestTimeoutMs ?? requestTimeoutMs,
  ): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RequestTimeout(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        this.send({ id, method, params });
      } catch (error) {
        this.pending.get(id)?.reject(error as Error);
        this.pending.delete(id);
      }
    });
  }

  private receive(line: string): void {
    let message: z.infer<typeof rpcSchema>;
    try {
      message = rpcSchema.parse(JSON.parse(line));
    } catch {
      this.fail(new Error("Malformed App Server message"));
      return;
    }
    if (message.method && message.id !== undefined) {
      this.serverRequest(message.id, message.method, message.params);
      return;
    }
    if (message.id !== undefined) {
      const pending = this.pending.get(Number(message.id));
      if (!pending) return;
      this.pending.delete(Number(message.id));
      if (message.error !== undefined)
        pending.reject(new Error(JSON.stringify(message.error)));
      else pending.resolve(message.result);
      return;
    }
    if (message.method) this.notify(message.method, message.params);
  }

  /**
   * The turn a message names, once its id is known. Earlier messages wait for it, requests with
   * their RPC id, and are `deferred` until then.
   */
  private turn(
    params: unknown,
    method: string,
    id?: RpcId,
  ): ActiveTurn | "deferred" | undefined {
    const at = turnIdentitySchema.safeParse(params);
    const completed = turnCompletedSchema.safeParse(params);
    const threadId = at.success
      ? at.data.threadId
      : completed.success
        ? completed.data.threadId
        : undefined;
    const turnId = at.success
      ? at.data.turnId
      : completed.success
        ? completed.data.turn.id
        : undefined;
    const active = threadId ? this.turns.get(threadId) : undefined;
    if (!active) return undefined;
    if (active.turnId === undefined) {
      active.early.push({
        ...(id === undefined ? {} : { id }),
        method,
        params,
      });
      return "deferred";
    }
    return active.turnId === turnId ? active : undefined;
  }

  /** A hook that throws fails its turn, never the process. */
  private notify(method: string, params: unknown): void {
    try {
      this.handleNotification(method, params);
    } catch {
      console.warn("cab-assistant: a Codex notification could not be handled");
      const at = threadRefSchema.safeParse(params);
      const turn = at.success ? this.turns.get(at.data.threadId) : undefined;
      if (at.success && turn) {
        this.turns.delete(at.data.threadId);
        turn.settle("failed");
      }
    }
  }

  private handleNotification(method: string, params: unknown): void {
    if (method === "serverRequest/resolved") {
      // Codex settled the request itself: cab must not answer it, and its question is withdrawn.
      const parsed = resolvedSchema.safeParse(params);
      if (!parsed.success) return;
      const key = String(parsed.data.requestId);
      const pending = this.requests.get(key);
      if (!pending) {
        // Its request may still wait for the turn's id: resolve it after, in order.
        const active = this.turns.get(parsed.data.threadId);
        if (active && active.turnId === undefined)
          active.early.push({ method, params });
        return;
      }
      this.requests.delete(key);
      pending.resolved?.();
      return;
    }
    if (method === "item/agentMessage/delta") {
      const parsed = deltaSchema.safeParse(params);
      const active = parsed.success ? this.turn(params, method) : undefined;
      if (!parsed.success || typeof active !== "object") return;
      const { itemId, delta } = parsed.data;
      const text = active.texts.get(itemId);
      if (text === "size-limit" || !delta) return;
      // An item missing a fragment is omitted whole; its marker holds no text.
      if (!text && active.texts.size >= maxPendingItems) {
        active.texts.set(itemId, "size-limit");
        return;
      }
      const captured = text ?? { chunks: [], bytes: 0 };
      captured.bytes += Buffer.byteLength(delta);
      captured.chunks.push(delta);
      active.texts.set(
        itemId,
        captured.bytes > maxItemBytes ||
          captured.chunks.length > maxItemFragments
          ? "size-limit"
          : captured,
      );
      return;
    }
    if (method === "item/completed") {
      const parsed = itemCompletedSchema.safeParse(params);
      if (!parsed.success || parsed.data.item.type !== "agentMessage") return;
      const active = this.turn(params, method);
      if (typeof active !== "object") return;
      const { item } = parsed.data;
      const streamed = active.texts.get(item.id);
      active.texts.delete(item.id);
      active.hooks.item(
        typeof item.text === "string"
          ? { itemId: item.id, kind: "completed", text: item.text }
          : streamed === "size-limit"
            ? { itemId: item.id, kind: "omitted", reason: "size-limit" }
            : streamed
              ? {
                  itemId: item.id,
                  kind: "completed",
                  text: streamed.chunks.join(""),
                }
              : { itemId: item.id, kind: "omitted", reason: "missing-text" },
      );
    }
    if (method === "turn/completed") {
      const parsed = turnCompletedSchema.safeParse(params);
      const watch = parsed.success
        ? this.watched.get(parsed.data.threadId)
        : undefined;
      if (parsed.success && watch) {
        watch.done.add(parsed.data.turn.id);
        watch.wake();
      }
      const active = parsed.success ? this.turn(params, method) : undefined;
      if (!parsed.success || typeof active !== "object") return;
      this.turns.delete(parsed.data.threadId);
      active.settle(
        parsed.data.turn.status === "completed" ? "completed" : "failed",
      );
    }
  }

  private serverRequest(id: RpcId, method: string, params: unknown): void {
    const key = String(id);
    // A retransmission of a request still awaiting cab's reply is the same request.
    if (this.requests.has(key)) return;
    const send = (message: object) => {
      // Answered once, and never after Codex resolved it.
      if (!this.requests.delete(key)) return;
      try {
        this.send({ id, ...message });
      } catch {
        // The App Server is gone; its turns already failed.
      }
    };
    const reply = (result: unknown) => send({ result });
    const deny = () =>
      send({
        error: {
          code: -32601,
          message: "cab denies unexpected server request",
        },
      });
    if (method === "item/tool/call") {
      const call = toolCallSchema.safeParse(params);
      const active = call.success ? this.turn(params, method, id) : undefined;
      if (active === "deferred") return;
      this.requests.set(key, {});
      const handler =
        call.success && active
          ? new Map<string, TurnHooks["ask"]>([
              [askQuestionTool.name, active.hooks.ask],
              [setDeadlineTool.name, active.hooks.setDeadline],
              [createTaskTool.name, active.hooks.createTask],
              [offerNextStepsTool.name, active.hooks.offerNextSteps],
              [fileFindingTool.name, active.hooks.fileFinding],
              [reportCheckFailedTool.name, active.hooks.reportCheckFailed],
              [
                askStandingInstructionTool.name,
                active.hooks.askStandingInstruction,
              ],
              [
                listStandingInstructionsTool.name,
                active.hooks.listStandingInstructions,
              ],
            ]).get(call.data.tool)
          : undefined;
      if (!call.success || !handler) {
        reply({
          contentItems: [{ type: "inputText", text: "not authorized" }],
          success: false,
        });
        return;
      }
      const callKey = JSON.stringify([call.data.tool, call.data.callId]);
      let answer = active?.calls.get(callKey);
      if (!answer) {
        try {
          answer = handler(call.data.arguments);
        } catch {
          // A throwing hook is a failed tool call, never an exception out of the message handler.
          console.warn("cab-assistant: a cab tool call could not be handled");
          answer = {
            text: "Request refused. The call couldn't be completed; try again later.",
            success: false,
          };
        }
        // The failure too, so a replay resends it instead of running the hook again.
        active?.calls.set(callKey, answer);
      }
      reply({
        contentItems: [{ type: "inputText", text: answer.text }],
        success: answer.success,
      });
      return;
    }
    if (method === "item/tool/requestUserInput") {
      const request = userInputSchema.safeParse(params);
      const active = request.success
        ? this.turn(params, method, id)
        : undefined;
      if (active === "deferred") return;
      if (!request.success || !active) {
        this.requests.set(key, {});
        deny();
        return;
      }
      const { itemId, questions } = request.data;
      this.requests.set(key, {
        resolved: () => active.hooks.nativeResolved(itemId),
      });
      // A hook that throws denies the request, as a rejected one does.
      let asked: Promise<StructuredQuestionAnswers>;
      try {
        asked = active.hooks.native({ itemId, questions });
      } catch {
        console.warn("cab-assistant: a native question could not be handled");
        asked = Promise.reject(new Error("Native question failed"));
      }
      asked.then(
        (answers) => reply({ answers }),
        // Dismissed or no longer answerable: the turn goes on without an answer.
        () => deny(),
      );
      return;
    }
    this.requests.set(key, {});
    // Approvals and every other request: cab grants nothing it did not offer.
    if (
      method === "item/commandExecution/requestApproval" ||
      method === "item/fileChange/requestApproval"
    )
      reply({ decision: "cancel" });
    else deny();
  }
}
