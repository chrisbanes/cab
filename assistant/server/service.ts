import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { ApiError, Assistant, type AssistantAccess } from "./assistant.js";
import {
  Attention,
  defaultCheckIntervalMinutes,
  nextCheckIn,
} from "./attention.js";
import { literalPath, resolveReal, wikiOverlaps } from "./context.js";
import { ClaudeRuntime } from "./claude.js";
import { CodexRuntime } from "./codex.js";
import { CredentialStore } from "./credentials.js";
import { canonicalTimeZone, watchDailyTimePattern } from "./contracts.js";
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
 * `attention.checkIns` instead names the operator's local check-in times: `weekdays` Monday to
 * Friday, `weekends` on Saturday and Sunday (the weekday times when omitted, none when `[]`), in
 * `timeZone` (the system's when omitted). When set, it replaces `checkIntervalMinutes`, and a
 * decision is measured against the next check-in. An invalid `checkIns` stops the service starting.
 * `network.allowedDomains` are the hosts a run may reach; none when empty or missing.
 * `readOnlyDirectories` are further directories every run may read in place, never change.
 */
/**
 * An exact lowercase host name: dot-separated letter-digit-hyphen labels, at least two, the last
 * not all digits. No scheme, path, port, wildcard, IP address, `localhost` or trailing dot.
 */
const hostName =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?=[a-z0-9-]*[a-z-])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const checkInTimes = (min: number) =>
  z
    .array(
      z.string().regex(watchDailyTimePattern, {
        error: "is not an HH:MM time",
      }),
    )
    .min(min, { error: "needs at least one time" })
    .max(24, { error: "lists more than 24 times" })
    .refine((times) => new Set(times).size === times.length, {
      error: "lists a time twice",
    });

export const configSchema = z
  .object({
    agent: agentSchema.optional(),
    attention: z
      .object({
        checkIntervalMinutes: z.number().int().min(15).max(1440).optional(),
        checkIns: z
          .object({
            weekdays: checkInTimes(1),
            weekends: checkInTimes(0).optional(),
            timeZone: z
              .string()
              .refine((zone) => canonicalTimeZone(zone) !== undefined, {
                error: "is not an IANA time zone",
              })
              .optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    secrets: z
      .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string())
      .optional(),
    wiki: z.string().min(1).max(4096).refine(isAbsolute).optional(),
    readOnlyDirectories: z
      .array(
        z
          .string()
          .min(1)
          .max(4096)
          .refine(isAbsolute, { error: "is not an absolute path" }),
      )
      .max(20)
      .optional(),
    network: z
      .object({
        allowedDomains: z
          .array(
            z
              .string()
              // The WHATWG check refuses what a URL reads as another host, such as `0x7f.0x1`.
              .refine(
                (h) =>
                  hostName.test(h) && URL.parse(`https://${h}`)?.hostname === h,
                { error: "is not a host name" },
              ),
          )
          .max(100)
          .optional(),
      })
      .strict()
      .optional(),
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
  readonly runner: Runner;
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
    const configuredCheckIn = (at: number) => {
      const checkIns = this.config()?.attention?.checkIns;
      return checkIns ? nextCheckIn(at, checkIns) : null;
    };
    this.attention = new Attention({
      db,
      now,
      checkIntervalMs,
      nextCheckIn: configuredCheckIn,
      keyFile: join(options.dataDir, "push-vapid.json"),
      transport: options.pushTransport ?? fetchPushTransport,
    });
    const attentionChanged = () => void this.attention.evaluate();
    this.runner = new Runner({
      db,
      dataDir: options.dataDir,
      configured: () => this.config() !== undefined,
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
      allowedDomains: () => this.config()?.network?.allowedDomains ?? [],
      readOnlyDirectories: () => this.config()?.readOnlyDirectories ?? [],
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
      nextCheckIn: configuredCheckIn,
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
   * commands open the database alone and take the lock only to apply a pending migration.
   */
  static async open(options: ServiceOptions): Promise<AssistantService> {
    await mkdir(options.dataDir, { recursive: true, mode: 0o700 });
    refuseInvalidConfig(options.dataDir);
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
   * started, then waiting ones every 30 seconds), then starts due watches and evaluates
   * attention, now and every 30 seconds.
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
    await Promise.allSettled([
      this.attention.stop(),
      ...[...this.runtimes.values()].map((runtime) => runtime.stop()),
    ]);
    await stopping;
    this.db.close();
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
 * Throws, naming the entry, when config.json parses but its `network`, `readOnlyDirectories` or
 * `attention.checkIns` is invalid: the service does not start on a list it would not apply. A read-only directory is
 * refused when its real path is missing, not a directory, one a permission rule would read as a
 * pattern, overlapping the data directory, or unreadable. Other invalid config only holds runs.
 */
function refuseInvalidConfig(dataDir: string): void {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8"));
  } catch {
    return;
  }
  const parsed = configSchema.safeParse(json);
  const issue = parsed.error?.issues.find(
    (i) =>
      i.path[0] === "network" ||
      i.path[0] === "readOnlyDirectories" ||
      (i.path[0] === "attention" && i.path[1] === "checkIns"),
  );
  if (!issue) {
    // Checked even when another key is invalid, so startup still names a bad entry.
    const dirs = configSchema.shape.readOnlyDirectories.safeParse(
      (json as { readOnlyDirectories?: unknown } | null)?.readOnlyDirectories,
    ).data;
    for (const [i, dir] of (dirs ?? []).entries()) {
      const problem = readOnlyProblem(dir, dataDir);
      if (problem)
        throw new Error(
          `config.json readOnlyDirectories[${i}]: ${JSON.stringify(dir)} ${problem}`,
        );
    }
    return;
  }
  let entry: unknown = json;
  for (const key of issue.path)
    entry = (entry as Record<PropertyKey, unknown> | undefined)?.[key];
  const path = issue.path
    .map((key, i) =>
      typeof key === "number" ? `[${key}]` : `${i ? "." : ""}${String(key)}`,
    )
    .join("");
  throw new Error(
    `config.json ${path}: ${entry === null || ["string", "number", "boolean"].includes(typeof entry) ? `${JSON.stringify(entry)} ${issue.message}` : issue.message}`,
  );
}

/** Why a configured read-only directory cannot be granted, or undefined when it can. */
function readOnlyProblem(dir: string, dataDir: string): string | undefined {
  let real: string;
  try {
    real = resolveReal(dir);
    if (!statSync(real).isDirectory()) return "is not a directory";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? "does not exist"
      : "cannot be resolved";
  }
  if (!literalPath(real)) return "is not a literal path";
  if (wikiOverlaps(real, [dataDir])) return "overlaps the data directory";
  try {
    accessSync(real, constants.R_OK | constants.X_OK);
  } catch {
    return "cannot be read";
  }
  return undefined;
}

/**
 * Holds `file` for this process: an exclusive SQLite lock the OS releases when the process
 * exits, however it exits. Another holder makes this throw `held`.
 */
export function acquire(
  file: string,
  held = "Another cab-assistant is serving this data directory",
): DatabaseSync {
  const lock = new DatabaseSync(file);
  try {
    lock.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");
    return lock;
  } catch (error) {
    lock.close();
    if ((error as { errcode?: number }).errcode === 5) throw new Error(held);
    throw error;
  }
}
