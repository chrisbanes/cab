import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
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
import { writeAtomic } from "./config-file.js";
import {
  allowedDomainsSchema,
  type AssistantCheckInSettings,
  type AssistantCredentialIssued,
  type AssistantHostConnection,
  assistantApiVersion,
  assistantCheckInUpdateSchema,
  assistantHostConnectionRequestSchema,
  assistantHostDisconnectRequestSchema,
  checkInsSchema,
  type CheckIns,
  CREDENTIAL_TOKEN_PATTERN,
  credentialAppsUpdateSchema,
  credentialDeliveryUpdateSchema,
  secureUrl,
  vapidSubjectSchema,
} from "./contracts.js";
import {
  type ClientOptions,
  connectClient,
  disconnectClient,
  tokenFile,
} from "./connect.js";
import { resolveOnPath } from "./executable.js";
import {
  clientExecutables,
  type McpClient,
  mcpClients,
  mcpSetup,
  shellWord,
} from "./mcp-setup.js";
import { type Database, openDatabase, transaction } from "./db.js";
import {
  redactionExclusionLimits,
  withinRedactionLimits,
} from "./redaction.js";
import { fetchPushTransport, type PushTransport } from "./push.js";
import { Replies } from "./replies.js";
import { Repositories } from "./repositories.js";
import { RepositoryFacts } from "./repository-facts.js";
import { Runner } from "./runner.js";
import { type Agent, agentSchema, type Runtime } from "./runtime.js";
import { StandingInstructions } from "./standing-instructions.js";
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
 * decision is measured against the next check-in.
 * `attention.vapidSubject` is the contact push services see (RFC 8292): a `mailto:` address or an
 * `https:` URL on a public host name. Without it no alert is sent or recorded and browsers cannot
 * subscribe.
 * `network.allowedDomains` are the hosts a run may reach; none when empty or missing.
 * `readOnlyDirectories` are further directories every run may read in place, never change.
 * `sources.t3.webUrl` is the https origin T3 serves its threads at, such as its `tailscale serve`
 * address: a T3-sourced decision links there on an iPhone. Without it, only the T3 app link.
 * `sources.t3.executable` is the absolute path of the `t3` command replies are sent with (`t3` on
 * the service's PATH when omitted); `sources.t3.baseDir` is the T3 base directory it is passed as
 * `--base-dir` (T3's own default, `T3CODE_HOME` or `~/.t3`, when omitted).
 * `sources.github.executable` is the absolute path of the `gh` command that says whether a
 * repository task's pull request has merged (`gh` on the service's PATH when omitted).
 * An invalid file stops the service starting. One that breaks while the service runs holds runs
 * and leaves everything else on the last valid settings, with a warning in Today.
 */
export const configSchema = z
  .object({
    agent: agentSchema.optional(),
    attention: z
      .object({
        checkIntervalMinutes: z.number().int().min(15).max(1440).optional(),
        checkIns: checkInsSchema.optional(),
        vapidSubject: vapidSubjectSchema.optional(),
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
        allowedDomains: allowedDomainsSchema.optional(),
      })
      .strict()
      .optional(),
    sources: z
      .object({
        t3: z
          .object({
            webUrl: secureUrl(false)
              .refine((href) => {
                const url = new URL(href);
                return href === `${url.origin}/`;
              }, "must be an https: origin, with no path, query, fragment or credentials")
              .transform((href) => new URL(href).origin)
              .optional(),
            executable: z
              .string()
              .min(1)
              .max(4096)
              .refine(isAbsolute, { error: "is not an absolute path" })
              .optional(),
            baseDir: z
              .string()
              .min(1)
              .max(4096)
              .refine(isAbsolute, { error: "is not an absolute path" })
              .optional(),
          })
          .strict()
          .optional(),
        github: z
          .object({
            executable: z
              .string()
              .min(1)
              .max(4096)
              .refine(isAbsolute, { error: "is not an absolute path" })
              .optional(),
          })
          .strict()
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
  /** How Settings runs coding agents' CLIs on this host; tests pass a throwaway HOME and fakes. */
  clients?: Pick<ClientOptions, "home" | "resolve" | "run">;
}

/** Why `config.json` is not in use: `entry` carries no value from it, `message` none of its secrets. */
interface ConfigProblem {
  entry: string;
  message: string;
}

/** The assistant service (ADR-1042): its own data directory, database and runtimes. */
export class AssistantService {
  readonly assistant: Assistant;
  readonly attention: Attention;
  readonly replies: Replies;
  readonly repositories: Repositories;
  private readonly facts: RepositoryFacts;
  readonly watches: Watches;
  readonly standingInstructions: StandingInstructions;
  readonly credentials: CredentialStore;
  readonly authFile: string;
  readonly runner: Runner;
  private readonly runtimes = new Map<Agent["runtime"], Runtime>();
  /** Saves outside the database that `changeKey` also marks: check-in settings, token files. */
  private savedOutside = 0;
  /** The last problem logged, so a broken file is reported once and not at every read. */
  private loggedProblem: string | undefined;
  /** Host connects and disconnects, one at a time: each reads, then changes, the same files. */
  private hostWork: Promise<unknown> = Promise.resolve();

  private constructor(
    readonly db: Database,
    private readonly lock: DatabaseSync,
    private readonly options: ServiceOptions,
    /** The last valid configuration read. */
    private lastGood: Config,
  ) {
    this.authFile = join(options.dataDir, "auth.json");
    this.credentials = new CredentialStore(db);
    const now = options.now ?? Date.now;
    // The run path takes only the file as it is now, so an invalid one holds runs.
    const fileNow = () => (this.readNow() ? undefined : this.lastGood);
    const checkIntervalMs = () =>
      (this.config().attention?.checkIntervalMinutes ??
        defaultCheckIntervalMinutes) * 60_000;
    const configuredCheckIn = (at: number) => {
      const checkIns = this.config().attention?.checkIns;
      return checkIns ? nextCheckIn(at, checkIns) : null;
    };
    const vapidSubject = () => this.config().attention?.vapidSubject;
    this.attention = new Attention({
      db,
      now,
      vapidSubject,
      checkIntervalMs,
      nextCheckIn: configuredCheckIn,
      keyFile: join(options.dataDir, "push-vapid.json"),
      transport: options.pushTransport ?? fetchPushTransport,
    });
    const attentionChanged = () => void this.attention.evaluate();
    this.replies = new Replies({
      db,
      now,
      exclusions: () => this.exclusions(),
      t3: () => this.config().sources?.t3 ?? {},
      tick: () => this.repositories.tick(),
    });
    this.facts = new RepositoryFacts({
      now,
      t3: () => this.config().sources?.t3 ?? {},
      gh: () => this.config().sources?.github?.executable,
    });
    this.repositories = new Repositories({
      db,
      now,
      facts: this.facts,
      t3WebUrl: () => this.config().sources?.t3?.webUrl,
      exclusions: () => this.exclusions(),
      questions: (id, access) => this.assistant.repositoryQuestions(id, access),
      woke: () => void this.replies.deliver(),
    });
    this.runner = new Runner({
      db,
      dataDir: options.dataDir,
      configured: () => fileNow() !== undefined,
      agent: () => fileNow()?.agent,
      secrets: () => fileNow()?.secrets ?? {},
      exclusions: () => {
        try {
          return this.exclusions();
        } catch {
          return undefined;
        }
      },
      runtime: (name) => this.runtime(name),
      wiki: () => fileNow()?.wiki,
      allowedDomains: () => fileNow()?.network?.allowedDomains ?? [],
      readOnlyDirectories: () => fileNow()?.readOnlyDirectories ?? [],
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
      settled: () => void this.replies.deliver(),
      vapidSubject,
      t3WebUrl: () => this.config().sources?.t3?.webUrl,
      dismissed: (taskId) => this.watches.finished(taskId),
      watchGaps: () => this.watches.gaps(),
      repositories: (access) => this.repositories.overview(access),
    });
    this.watches = new Watches({
      db,
      runner: this.runner,
      assistant: this.assistant,
      now,
    });
    this.standingInstructions = new StandingInstructions(db, now);
  }

  /**
   * Opens the data directory as its only service. No run starts until `start`. Maintenance
   * commands open the database alone and take the lock only to apply a pending migration.
   */
  static async open(options: ServiceOptions): Promise<AssistantService> {
    await mkdir(options.dataDir, { recursive: true, mode: 0o700 });
    const config = refuseInvalidConfig(options.dataDir);
    const lock = acquire(join(options.dataDir, "service.lock"));
    try {
      return new AssistantService(
        openDatabase(join(options.dataDir, "assistant.sqlite")),
        lock,
        options,
        config,
      );
    } catch (error) {
      lock.close();
      throw error;
    }
  }

  /**
   * Recovers and starts runs (in-flight runs failed, finished replies recorded, owed runs
   * started, then waiting ones every 30 seconds), then starts due watches and evaluates
   * attention and delivers owed replies, now and every 30 seconds.
   */
  start(): void {
    this.runner.recover();
    this.watches.start();
    this.attention.start();
    this.replies.start();
  }

  /**
   * The configuration in force: `config.json`'s, or the last valid one while the file is
   * unreadable or invalid, which is logged once per distinct problem.
   */
  config(): Config {
    this.readNow();
    return this.lastGood;
  }

  /** What Today says while `config.json` is not in use; undefined once it is valid again. */
  configWarning(): string | undefined {
    const problem = this.readNow();
    return problem && `${problem.entry}. cab is using the previous settings.`;
  }

  private readNow(): ConfigProblem | undefined {
    const { config, problem } = loadConfig(this.options.dataDir);
    if (config) this.lastGood = config;
    else if (problem.message !== this.loggedProblem)
      console.warn(
        `cab-assistant: ${problem.message}; using the previous settings`,
      );
    this.loggedProblem = problem?.message;
    return problem;
  }

  /** Settings: the check-in times in config.json; `config-invalid` when it is unreadable or invalid. */
  checkInSettings(): AssistantCheckInSettings {
    const config = readConfig(this.options.dataDir);
    if (!config) throw new ApiError(409, "config-invalid");
    return checkInSettings(config.attention?.checkIns);
  }

  /**
   * Sets or clears (`null`) `attention.checkIns` in config.json, keeping every other key, then
   * evaluates attention again. Refuses `config-invalid`, writing nothing, when the file is
   * unreadable or invalid. `authorized` runs just before the write.
   */
  async setCheckIns(
    input: unknown,
    authorized: () => void,
  ): Promise<AssistantCheckInSettings> {
    const { checkIns } = assistantCheckInUpdateSchema.parse(input);
    const file = join(this.options.dataDir, "config.json");
    // Read afresh as JSON, not through the schema, so every other key is written back as it was.
    const json = await readFile(file, "utf8").then(
      (text) => {
        try {
          return JSON.parse(text) as unknown;
        } catch {
          return undefined;
        }
      },
      (error: NodeJS.ErrnoException) =>
        error.code === "ENOENT" ? {} : undefined,
    );
    if (!configSchema.safeParse(json).success)
      throw new ApiError(409, "config-invalid");
    const next = { ...(json as Record<string, unknown>) };
    const attention = { ...(next.attention as object | undefined) } as Record<
      string,
      unknown
    >;
    if (checkIns) attention.checkIns = checkIns;
    else delete attention.checkIns;
    if (Object.keys(attention).length) next.attention = attention;
    else delete next.attention;
    configSchema.parse(next);
    authorized();
    await writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
    this.savedOutside++;
    void this.attention.evaluate();
    return checkInSettings(checkIns ?? undefined);
  }

  /**
   * Issues a bearer credential; its token is in this response only. A read-write one also gets
   * where to save its token and the setup connecting Claude Code and Codex at `origin`.
   */
  issueCredential(
    input: unknown,
    origin: string,
    authorized: () => void,
  ): AssistantCredentialIssued {
    const { credential, token } = transaction(this.db, () => {
      authorized();
      return this.credentials.issue(input);
    });
    const tokenFile = join(
      this.options.dataDir,
      "tokens",
      `${credential.id}.token`,
    );
    return {
      apiVersion: assistantApiVersion,
      credential,
      token,
      ...(credential.scope === "read-write"
        ? {
            setup: {
              tokenFile,
              claude: mcpSetup("claude", tokenFile, origin),
              codex: mcpSetup("codex", tokenFile, origin),
            },
          }
        : {}),
    };
  }

  /**
   * The credential id in `client`'s token file on this host. A missing file holds none, and so
   * does one cab can't read, which is logged.
   */
  private async heldCredentialId(client: McpClient) {
    const file = tokenFile(this.options.dataDir, client);
    const text = await readFile(file, "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR")
          console.warn(
            `cab-assistant: could not read ${file} (${error.code ?? error.message})`,
          );
        return "";
      },
    );
    return CREDENTIAL_TOKEN_PATTERN.exec(text.split(/\r?\n/)[0]!)?.[1];
  }

  /**
   * The agents connected on this host: each token file's credential, when cab knows it. A token
   * file that is missing, unreadable, or holds no known credential, connects nothing.
   */
  async hostConnections(): Promise<
    { client: McpClient; credentialId: string }[]
  > {
    const clients = Object.keys(mcpClients) as McpClient[];
    const held = await Promise.all(
      clients.map(async (client) => ({
        client,
        credentialId: await this.heldCredentialId(client),
      })),
    );
    const known = new Set(this.credentials.list().map((c) => c.id));
    return held.filter(
      (c): c is { client: McpClient; credentialId: string } =>
        c.credentialId !== undefined && known.has(c.credentialId),
    );
  }

  /**
   * Runs `cab-assistant connect` or `disconnect`'s steps for a coding agent on this host, as the
   * service's user and without asking: the operator confirmed in the browser. The request names
   * the client, and a disconnect also the credential it confirmed, which the client's token file
   * must still hold; the MCP entry points at `url`. An agent whose executable is not on PATH
   * changes nothing, and it or a failed step gets the command to run instead. `authorized` is
   * checked again when the queued work starts, so a session that ended while it waited changes
   * nothing.
   */
  async hostConnection(
    action: "connect" | "disconnect",
    input: unknown,
    url: string,
    authorized: () => void,
  ): Promise<AssistantHostConnection> {
    const {
      client,
      credentialId,
    }: { client: McpClient; credentialId?: string } =
      action === "connect"
        ? assistantHostConnectionRequestSchema.parse(input)
        : assistantHostDisconnectRequestSchema.parse(input);
    authorized();
    // The service's own data directory and address, so the command acts on this cab.
    const command = [
      "cab-assistant",
      action,
      client,
      ...(action === "connect" ? ["--url", url] : []),
      "--data-dir",
      this.options.dataDir,
    ]
      .map(shellWord)
      .join(" ");
    const work = this.hostWork.then(async () => {
      authorized();
      const steps: string[] = [];
      const options: ClientOptions = {
        dataDir: this.options.dataDir,
        database: async (use) => use(this.db),
        out: (line = "") => {
          if (line) steps.push(line);
        },
        ...this.options.clients,
      };
      // Only compared: the page confirmed disconnecting this credential, not whatever is there now.
      const confirm = async () => {
        if (
          credentialId !== undefined &&
          (await this.heldCredentialId(client)) !== credentialId
        )
          throw new ApiError(409, "conflict");
      };
      // First, so a stale page gets no fallback command that disconnects the newer credential.
      await confirm();
      const exe = await (options.resolve ?? resolveOnPath)(
        clientExecutables[client],
      ).catch(() => undefined);
      if (!exe)
        return {
          outcome: "not-found" as const,
          steps: [
            `${clientExecutables[client]} is not on the PATH cab runs with, so nothing changed.`,
          ],
          command,
        };
      // Again: the connection can change while cab looks for the executable.
      await confirm();
      // Resolved once: connect and disconnect run the executable found here.
      options.resolve = async () => exe;
      let code: number;
      try {
        code =
          action === "connect"
            ? await connectClient(client, { ...options, url, yes: true })
            : await disconnectClient(client, options);
      } catch (error) {
        steps.push(
          `Could not ${action} ${mcpClients[client]}: ${error instanceof Error ? error.message : String(error)}`,
        );
        code = 1;
      } finally {
        this.savedOutside++;
      }
      return code
        ? { outcome: "failed" as const, steps, command }
        : { outcome: "done" as const, steps };
    });
    this.hostWork = work.catch(() => {});
    return { apiVersion: assistantApiVersion, client, ...(await work) };
  }

  /** Revokes a credential: irreversible, recovered by issuing a replacement. */
  revokeCredential(id: string, input: unknown, authorized: () => void) {
    z.object({}).strict().parse(input);
    const credential = transaction(this.db, () => {
      authorized();
      return this.credentials.revoke(id);
    });
    if (!credential) throw new ApiError(404, "not-found");
    return { apiVersion: assistantApiVersion, credential };
  }

  /**
   * Sets the apps an active credential's asks may name; its token is unchanged, and setting
   * them again reverses it. A revoked or expired credential is `409 conflict`.
   */
  setCredentialApps(id: string, input: unknown, authorized: () => void) {
    const { apps } = credentialAppsUpdateSchema.parse(input);
    const credential = transaction(this.db, () => {
      authorized();
      return this.credentials.setApps(id, apps);
    });
    if (!credential) throw new ApiError(404, "not-found");
    if (credential.state !== "active") throw new ApiError(409, "conflict");
    return { apiVersion: assistantApiVersion, credential };
  }

  /**
   * Sets how an active credential's at-risk asks reach the operator; its token is unchanged, and
   * setting it again reverses it. A revoked or expired credential is `409 conflict`.
   */
  setCredentialDelivery(id: string, input: unknown, authorized: () => void) {
    const { delivery } = credentialDeliveryUpdateSchema.parse(input);
    const credential = transaction(this.db, () => {
      authorized();
      return this.credentials.setDelivery(id, delivery);
    });
    if (!credential) throw new ApiError(404, "not-found");
    if (credential.state !== "active") throw new ApiError(409, "conflict");
    // Switching back to Time-Sensitive alerts a still-open risk now, not at the next tick.
    void this.attention.evaluate();
    return { apiVersion: assistantApiVersion, credential };
  }

  /** What every operation reads exclusions through: the configured secret values. */
  access(): AssistantAccess {
    return { exclusions: async () => this.exclusions() };
  }

  private exclusions(): string[] | undefined {
    const config = this.config();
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

  /**
   * A key that changes with every write to the database: this connection's writes, commits by
   * another connection (such as `cab-assistant watch import`), every check-in settings save,
   * every decision expiry, which writes nothing, and every change to `config.json`. Its parts
   * are kept apart, so a change in one can never cancel a change in another.
   */
  changeKey(): string {
    const total = this.db.prepare("SELECT total_changes() AS n").get();
    const version = this.db.prepare("PRAGMA data_version").get();
    // A decision expiring writes nothing: count the expired ones, so one passing is a change.
    const expired = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM questions WHERE status = 'open' AND dismissedAt IS NULL AND expiresAt <= ?",
      )
      .get(this.assistant.now());
    // A hand edit that breaks or mends the file must reach an open Today.
    let edited: number | undefined;
    try {
      edited = statSync(join(this.options.dataDir, "config.json"), {
        throwIfNoEntry: false,
      })?.ctimeMs;
    } catch {
      edited = undefined;
    }
    return `${total?.n}:${version?.data_version}:${this.savedOutside}:${expired?.n}:${edited}`;
  }

  async close(): Promise<void> {
    // No watch starts an occurrence once closing begins; the runner stops starting turns next;
    // then alert and reply sends settle and the runtimes end the turns in flight, all before the database
    // closes.
    this.watches.stop();
    const stopping = this.runner.stop();
    await Promise.allSettled([
      this.attention.stop(),
      this.replies.stop(),
      this.facts.stop(),
      ...[...this.runtimes.values()].map((runtime) => runtime.stop()),
    ]);
    await stopping;
    // A host connection in flight finishes before the database it writes closes.
    await this.hostWork;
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

function checkInSettings(
  checkIns: CheckIns | undefined,
): AssistantCheckInSettings {
  return {
    apiVersion: assistantApiVersion,
    checkIns: checkIns ?? null,
    systemTimeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

/** `dataDir`'s configuration: empty when there is no `config.json`, undefined when it is unreadable or invalid. */
export function readConfig(dataDir: string): Config | undefined {
  return loadConfig(dataDir).config;
}

function loadConfig(
  dataDir: string,
):
  | { config: Config; problem?: undefined }
  | { config?: undefined; problem: ConfigProblem } {
  const broken = (entry: string, message = entry) => ({
    problem: { entry, message },
  });
  let text: string;
  try {
    text = readFileSync(join(dataDir, "config.json"), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { config: {} }
      : broken("config.json cannot be read");
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // The parse error quotes the file, which can hold secrets.
    return broken("config.json is not valid JSON");
  }
  const parsed = configSchema.safeParse(json);
  if (parsed.success) return { config: parsed.data };
  const issue = parsed.error.issues[0]!;
  const unknown = issue.code === "unrecognized_keys";
  const keys = unknown ? [...issue.path, issue.keys[0]!] : [...issue.path];
  const secret = keys[0] === "secrets";
  // A secrets key that is no variable name may itself be a pasted secret.
  if (secret && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(keys[1])))
    keys.length = 1;
  const path = keys
    .map((key, i) =>
      typeof key === "number" ? `[${key}]` : `${i ? "." : ""}${String(key)}`,
    )
    .join("");
  const name = path ? `config.json ${path}` : "config.json";
  if (unknown) return broken(`${name} is not a known setting`);
  let value: unknown = json;
  for (const key of issue.path)
    value = (value as Record<PropertyKey, unknown> | undefined)?.[key];
  // A URL can carry a password before its `@`.
  const shown =
    path &&
    !secret &&
    (value === null ||
      ["string", "number", "boolean"].includes(typeof value)) &&
    !/^(?!mailto:).*@/is.test(String(value));
  return broken(
    `${name} is invalid`,
    `${name}: ${shown ? `${JSON.stringify(value)} ` : ""}${issue.message}`,
  );
}

/**
 * The configuration the service starts on. Throws, naming the entry, when config.json is
 * unreadable or invalid, or a read-only directory cannot be granted: one whose real path is
 * missing, not a directory, one a permission rule would read as a pattern, overlapping the data
 * directory, or unreadable.
 */
function refuseInvalidConfig(dataDir: string): Config {
  const { config, problem } = loadConfig(dataDir);
  if (!config) throw new Error(problem.message);
  for (const [i, dir] of (config.readOnlyDirectories ?? []).entries()) {
    const reason = readOnlyProblem(dir, dataDir);
    if (reason)
      throw new Error(
        `config.json readOnlyDirectories[${i}]: ${JSON.stringify(dir)} ${reason}`,
      );
  }
  return config;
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
