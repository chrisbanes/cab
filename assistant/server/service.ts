import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ApiError, Assistant, type AssistantAccess } from "./assistant.js";
import { ClaudeRuntime } from "./claude.js";
import { CodexRuntime } from "./codex.js";
import { CredentialStore } from "./credentials.js";
import { type Database, openDatabase } from "./db.js";
import {
  redactionExclusionLimits,
  withinRedactionLimits,
} from "./redaction.js";
import { Runner } from "./runner.js";
import { type Agent, agentSchema, type Runtime } from "./runtime.js";

/**
 * `config.json` in the data directory, read on every use so edits apply without a restart.
 * `agent` is the one agent every task runs on; `secrets` are environment variables passed to it,
 * and their values are redacted from everything the assistant shows.
 */
export const configSchema = z
  .object({
    agent: agentSchema.optional(),
    secrets: z
      .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string())
      .optional(),
  })
  .strict();
export type Config = z.infer<typeof configSchema>;

export interface ServiceOptions {
  dataDir: string;
  /** The runtime for each agent runtime name; tests pass a fake. */
  runtime?: (name: Agent["runtime"]) => Runtime;
  now?: () => number;
}

/** The assistant service (ADR-1042): its own data directory, database and runtimes. */
export class AssistantService {
  readonly assistant: Assistant;
  readonly credentials: CredentialStore;
  readonly authFile: string;
  private readonly runner: Runner;
  private readonly runtimes = new Map<Agent["runtime"], Runtime>();

  private constructor(
    readonly db: Database,
    private readonly options: ServiceOptions,
  ) {
    this.authFile = join(options.dataDir, "auth.json");
    this.credentials = new CredentialStore(db);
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
      ...(options.now ? { now: options.now } : {}),
    });
    this.assistant = new Assistant(db, this.runner, options.now);
  }

  /**
   * Opens the data directory as its only service and recovers: in-flight runs failed, finished
   * replies recorded. Maintenance commands open the database alone and never run this.
   */
  static async open(options: ServiceOptions): Promise<AssistantService> {
    await mkdir(options.dataDir, { recursive: true, mode: 0o700 });
    const lock = join(options.dataDir, "service.lock");
    acquire(lock);
    try {
      const service = new AssistantService(
        openDatabase(join(options.dataDir, "assistant.sqlite")),
        options,
      );
      service.runner.recover();
      return service;
    } catch (error) {
      release(lock);
      throw error;
    }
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
    // The runner stops starting turns before the runtimes end the ones in flight.
    const stopping = this.runner.stop();
    await Promise.allSettled(
      [...this.runtimes.values()].map((runtime) => runtime.stop()),
    );
    await stopping;
    this.db.close();
    release(join(this.options.dataDir, "service.lock"));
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

/** Takes `file` for this process, replacing a lock whose process has exited. */
function acquire(file: string): void {
  for (;;) {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx", mode: 0o600 });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const pid = Number(readFileSync(file, "utf8"));
    if (Number.isInteger(pid) && pid > 0 && alive(pid))
      throw new Error(
        `Another cab-assistant (pid ${pid}) is serving this data directory`,
      );
    rmSync(file, { force: true });
  }
}

function release(file: string): void {
  try {
    if (readFileSync(file, "utf8") === String(process.pid)) rmSync(file);
  } catch {
    // Already gone.
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
