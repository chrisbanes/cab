import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { ApiError, Assistant, type AssistantAccess } from "./assistant.js";
import { Attention, defaultCheckIntervalMinutes } from "./attention.js";
import { ClaudeRuntime } from "./claude.js";
import { CodexRuntime } from "./codex.js";
import { CredentialStore } from "./credentials.js";
import { type Database, openDatabase } from "./db.js";
import {
  redactionExclusionLimits,
  withinRedactionLimits,
} from "./redaction.js";
import { fetchPushTransport, type PushTransport } from "./push.js";
import { Runner } from "./runner.js";
import { type Agent, agentSchema, type Runtime } from "./runtime.js";
import { Watches } from "./watches.js";

/**
 * `config.json` in the data directory, read on every use so edits apply without a restart.
 * `agent` is the one agent every task runs on; `secrets` are environment variables passed to it,
 * and their values are redacted from everything the assistant shows. `wiki` is a directory every
 * run may read in place, never change. `attention.checkIntervalMinutes` is how often the operator
 * routinely checks cab: a decision whose deadline would pass before then alerts them.
 */
export const configSchema = z
  .object({
    agent: agentSchema.optional(),
    attention: z
      .object({
        checkIntervalMinutes: z.number().int().min(15).max(1440).optional(),
      })
      .strict()
      .optional(),
    secrets: z
      .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string())
      .optional(),
    wiki: z.string().min(1).max(4096).refine(isAbsolute).optional(),
  })
  .strict();
export type Config = z.infer<typeof configSchema>;

export interface ServiceOptions {
  dataDir: string;
  /** The runtime for each agent runtime name; tests pass a fake. */
  runtime?: (name: Agent["runtime"]) => Runtime;
  now?: () => number;
  /** Where alerts are posted; tests pass a recording one. */
  pushTransport?: PushTransport;
}

/** The assistant service (ADR-1042): its own data directory, database and runtimes. */
export class AssistantService {
  readonly assistant: Assistant;
  readonly attention: Attention;
  readonly watches: Watches;
  readonly credentials: CredentialStore;
  readonly authFile: string;
  private readonly runner: Runner;
  private readonly runtimes = new Map<Agent["runtime"], Runtime>();

  private constructor(
    readonly db: Database,
    private readonly lock: DatabaseSync,
    private readonly options: ServiceOptions,
  ) {
    this.authFile = join(options.dataDir, "auth.json");
    this.credentials = new CredentialStore(db);
    const now = options.now ?? Date.now;
    const checkIntervalMs = () =>
      (this.config()?.attention?.checkIntervalMinutes ??
        defaultCheckIntervalMinutes) * 60_000;
    this.attention = new Attention({
      db,
      now,
      checkIntervalMs,
      keyFile: join(options.dataDir, "push-vapid.json"),
      transport: options.pushTransport ?? fetchPushTransport,
    });
    const attentionChanged = () => void this.attention.evaluate();
    this.runner = new Runner({
      db,
      dataDir: options.dataDir,
      agent: () => this.config()?.agent,
      secrets: () => this.config()?.secrets ?? {},
      exclusions: () => {
        try {
          return this.exclusions();
        } catch {
          return undefined;
        }
      },
      runtime: (name) => this.runtime(name),
      wiki: () => this.config()?.wiki,
      now,
      deadlineChanged: attentionChanged,
      finished: (taskId) => {
        // After a run: a failure here is reported, and the next start settles the task.
        try {
          this.watches.finished(taskId);
        } catch {
          console.warn("cab-assistant: a watch run could not be settled");
        }
      },
      failed: (taskId) => this.watches.closeFailed(taskId),
    });
    this.assistant = new Assistant(db, this.runner, {
      now,
      checkIntervalMs,
      attentionChanged,
      dismissed: (taskId) => this.watches.finished(taskId),
      watchGaps: () => this.watches.gaps(),
    });
    this.watches = new Watches({
      db,
      runner: this.runner,
      assistant: this.assistant,
      now,
    });
  }

  /**
   * Opens the data directory as its only service. No run starts until `start`. Maintenance
   * commands open the database alone and never take the lock.
   */
  static async open(options: ServiceOptions): Promise<AssistantService> {
    await mkdir(options.dataDir, { recursive: true, mode: 0o700 });
    const lock = acquire(join(options.dataDir, "service.lock"));
    try {
      return new AssistantService(
        openDatabase(join(options.dataDir, "assistant.sqlite")),
        lock,
        options,
      );
    } catch (error) {
      lock.close();
      throw error;
    }
  }

  /**
   * Recovers and starts runs (in-flight runs failed, finished replies recorded, owed runs
   * started), then starts due watches and evaluates attention, now and every 30 seconds.
   */
  start(): void {
    this.runner.recover();
    this.watches.start();
    this.attention.start();
  }

  /** The current configuration, or undefined when `config.json` is unreadable or invalid. */
  config(): Config | undefined {
    let text: string;
    try {
      text = readFileSync(join(this.options.dataDir, "config.json"), "utf8");
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT"
        ? {}
        : undefined;
    }
    try {
      return configSchema.parse(JSON.parse(text));
    } catch {
      return undefined;
    }
  }

  /** What every operation reads exclusions through: the configured secret values. */
  access(): AssistantAccess {
    return { exclusions: async () => this.exclusions() };
  }

  private exclusions(): string[] | undefined {
    const config = this.config();
    if (!config) return undefined;
    const values = [
      ...new Set(Object.values(config.secrets ?? {}).filter(Boolean)),
    ];
    // A value past the per-value bound withholds text rather than failing the read.
    if (
      values.some(
        (v) => Buffer.byteLength(v) > redactionExclusionLimits.valueBytes,
      )
    )
      return undefined;
    if (!withinRedactionLimits(values))
      throw new ApiError(503, "redaction-limit");
    return values;
  }

  async close(): Promise<void> {
    // No watch starts an occurrence once closing begins; the runner stops starting turns next;
    // then alert sends settle and the runtimes end the turns in flight, all before the database
    // closes.
    this.watches.stop();
    const stopping = this.runner.stop();
    const [, ...stops] = await Promise.allSettled([
      this.attention.stop(),
      ...[...this.runtimes.values()].map((runtime) => runtime.stop()),
    ]);
    await stopping;
    this.db.close();
    // A runtime that could not end its process keeps the lock; the OS releases it at exit.
    const failed = stops.find((stop) => stop.status === "rejected");
    if (failed) throw failed.reason;
    this.lock.close();
  }

  private runtime(name: Agent["runtime"]): Runtime {
    let runtime = this.runtimes.get(name);
    if (!runtime) {
      runtime =
        this.options.runtime?.(name) ??
        (name === "claude" ? new ClaudeRuntime() : new CodexRuntime());
      this.runtimes.set(name, runtime);
    }
    return runtime;
  }
}

/**
 * Holds `file` for this process: an exclusive SQLite lock the OS releases when the process
 * exits, however it exits. Another holder makes this throw.
 */
function acquire(file: string): DatabaseSync {
  const lock = new DatabaseSync(file);
  try {
    lock.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");
    return lock;
  } catch (error) {
    lock.close();
    if ((error as { errcode?: number }).errcode === 5)
      throw new Error("Another cab-assistant is serving this data directory");
    throw error;
  }
}
