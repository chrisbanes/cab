import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";
import { resolveOnPath } from "./executable.js";
import {
  questionToolArgumentsSchema,
  structuredQuestionSetSchema,
} from "./questions.js";
import {
  askQuestionTool,
  type Runtime,
  type TurnHooks,
  type TurnInput,
  type TurnOutcome,
} from "./runtime.js";

const maxLineBytes = 16 * 1024 * 1024;
const requestTimeoutMs = 60_000;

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

/** The turn a thread is running: its hooks and how it ends. */
interface ActiveTurn {
  turnId: string | undefined;
  hooks: TurnHooks;
  /** Notifications that arrived before `turn/start` answered with the turn's id. */
  early: { method: string; params: unknown }[];
  settle: (outcome: TurnOutcome) => void;
}

/**
 * Codex through its App Server, trimmed from the legacy runtime to thread turns: one App
 * Server process, one Codex thread per task, `cab_ask_question` as a dynamic tool and native
 * `request_user_input` questions. Every other server request is denied.
 */
export class CodexRuntime implements Runtime {
  private child: ChildProcessWithoutNullStreams | undefined;
  private starting: Promise<ChildProcessWithoutNullStreams> | undefined;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly turns = new Map<string, ActiveTurn>();
  private stopped = false;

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
    const active: ActiveTurn = { turnId: undefined, hooks, early: [], settle };
    this.turns.set(threadId, active);
    try {
      active.turnId = turnSchema.parse(
        await this.request("turn/start", {
          threadId,
          cwd: input.workspace,
          input: [{ type: "text", text: input.prompt }],
          approvalPolicy: "never",
          sandboxPolicy: {
            type: "workspaceWrite",
            writableRoots: [input.workspace],
            networkAccess: false,
            excludeSlashTmp: true,
            excludeTmpdirEnvVar: true,
          },
          ...(input.agent.model ? { model: input.agent.model } : {}),
        }),
      ).turn.id;
    } catch (error) {
      this.turns.delete(threadId);
      throw error;
    }
    hooks.started({ sessionId: threadId, turnId: active.turnId });
    for (const { method, params } of active.early.splice(0))
      this.notify(method, params);
    try {
      return await done;
    } finally {
      if (this.turns.get(threadId) === active) this.turns.delete(threadId);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.fail(new Error("Runtime stopped"));
  }

  private ensureStarted(): Promise<ChildProcessWithoutNullStreams> {
    if (this.child) return Promise.resolve(this.child);
    this.starting ??= this.start().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async start(): Promise<ChildProcessWithoutNullStreams> {
    const executable = await resolveOnPath("codex");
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
    return child;
  }

  /** Ends the App Server and every turn and request in flight; the next turn starts a new one. */
  private fail(error: Error): void {
    const child = this.child;
    this.child = undefined;
    if (child && child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      pending.reject(error);
    }
    for (const [threadId, turn] of this.turns) {
      this.turns.delete(threadId);
      turn.settle("failed");
    }
  }

  private send(message: unknown): void {
    if (!this.child) throw new Error("Runtime unavailable");
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private request(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, requestTimeoutMs);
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

  /** The turn a message names, once its id is known; earlier messages wait for it. */
  private turn(params: unknown, method: string): ActiveTurn | undefined {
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
      active.early.push({ method, params });
      return undefined;
    }
    return active.turnId === turnId ? active : undefined;
  }

  private notify(method: string, params: unknown): void {
    if (method === "item/completed") {
      const parsed = itemCompletedSchema.safeParse(params);
      if (!parsed.success || parsed.data.item.type !== "agentMessage") return;
      const active = this.turn(params, method);
      if (!active) return;
      const { item } = parsed.data;
      active.hooks.item(
        typeof item.text === "string"
          ? { itemId: item.id, kind: "completed", text: item.text }
          : { itemId: item.id, kind: "omitted", reason: "missing-text" },
      );
    }
    if (method === "turn/completed") {
      const parsed = turnCompletedSchema.safeParse(params);
      const active = parsed.success ? this.turn(params, method) : undefined;
      if (!parsed.success || !active) return;
      this.turns.delete(parsed.data.threadId);
      active.settle(
        parsed.data.turn.status === "completed" ? "completed" : "failed",
      );
    }
  }

  private serverRequest(
    id: string | number,
    method: string,
    params: unknown,
  ): void {
    const reply = (result: unknown) => {
      try {
        this.send({ id, result });
      } catch {
        // The App Server is gone; its turns already failed.
      }
    };
    const deny = () => {
      try {
        this.send({
          id,
          error: {
            code: -32601,
            message: "cab denies unexpected server request",
          },
        });
      } catch {
        // As above.
      }
    };
    if (method === "item/tool/call") {
      const call = toolCallSchema.safeParse(params);
      const active = call.success ? this.turn(params, method) : undefined;
      if (!call.success || !active || call.data.tool !== askQuestionTool.name) {
        reply({
          contentItems: [{ type: "inputText", text: "not authorized" }],
          success: false,
        });
        return;
      }
      const answer = active.hooks.ask(call.data.arguments);
      reply({
        contentItems: [{ type: "inputText", text: answer.text }],
        success: answer.success,
      });
      return;
    }
    if (method === "item/tool/requestUserInput") {
      const request = userInputSchema.safeParse(params);
      const active = request.success ? this.turn(params, method) : undefined;
      if (!request.success || !active) {
        deny();
        return;
      }
      active.hooks
        .native({
          itemId: request.data.itemId,
          questions: request.data.questions,
        })
        .then(
          (answers) => reply({ answers }),
          () => deny(),
        );
      return;
    }
    // Approvals and every other request: cab grants nothing it did not offer.
    if (
      method === "item/commandExecution/requestApproval" ||
      method === "item/fileChange/requestApproval"
    )
      reply({ decision: "cancel" });
    else deny();
  }
}
