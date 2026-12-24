#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ApiError } from "./assistant.js";
import { PasswordAuth, servedOrigins } from "./auth.js";
import {
  type AssistantDecision,
  assistantApiVersion,
  assistantRepositoryCreateSchema,
  CREDENTIAL_TOKEN_PATTERN,
  type OutsideSource,
  outsideSourceAsSentSchema,
} from "./contracts.js";
import { CredentialStore } from "./credentials.js";
import { type Database, openDatabase, schemaVersion } from "./db.js";
import { AssistantHttp } from "./http.js";
import { InitAbort, Prompter, readText, runInit } from "./init.js";
import { serveMcp } from "./mcp.js";
import { connectClient, disconnectClient } from "./connect.js";
import { type McpClient, mcpClients } from "./mcp-setup.js";
import {
  askDecision,
  insecureOriginError,
  listDecisions,
  OutsideClientError,
  type OutsideConnection,
  outsideAsk,
  outsideCredential,
  outsideNotice,
  pollIntervalMs,
  updateDecision,
  waitForDecision,
  withdrawDecision,
} from "./outside-client.js";
import { type Evidence, evidenceSchema, refusalIssues } from "./questions.js";
import { addRepository } from "./repositories.js";
import { AssistantService, acquire, readConfig } from "./service.js";
import {
  installedJob,
  serviceActions,
  serviceCommand,
} from "./service-install.js";
import {
  formatWatchFile,
  missingDomains,
  missingDomainsNote,
  parseWatchFile,
  type WatchFile,
  WatchFileError,
  watchFileLimit,
} from "./watch-file.js";
import { exportWatch, importWatch } from "./watches.js";

const usage = `Usage: cab-assistant <command> [--data-dir DIR]
       cab-assistant --version

Commands:
  init [--runtime claude|codex] [--model M] [--install-service] [--starter NAME] [--sample]
       [--check-ins HH:MM,...|none] [--connect claude,codex,antigravity] [--port N]
       [--origin URL]...
                                    Set up the runtime, password, phone access and MCP clients
                                    (see docs/init.md)
  serve [--port N] [--origin URL]...
                                    Serve the assistant on 127.0.0.1 (default port 8788)
  connect claude|codex|antigravity [--url URL] [--print] [--yes] [--rotate]
                                    Give a coding agent cab's MCP server, through its own
                                    mcp add; Antigravity also gets the cab
                                    skill (see docs/mcp.md)
  connect claude|codex|antigravity --url URL --token-stdin [--print] [--yes]
                                    The same on another machine, with a token from cab's
                                    Settings: a masked prompt, or stdin when piped
  disconnect claude|codex|antigravity
                                    Remove them and revoke the agent's credential; with no
                                    cab database here, delete its token file only
  password                          Set or change the sign-in password: a masked prompt, or stdin when piped
  credential issue --name NAME --scope read|read-write [--app t3|github|web]...
                                    --app: an app its asks may name with ask --from
  credential revoke --id ID
  repository add OWNER/REPO --lead THREAD [--slots N] [--merge-without-asking]
                                    Add a repository, as Settings does (3 slots, asks before merging)
  watch import FILE [--active]      Add the watch FILE describes, paused unless --active
  watch export ID                   Print a watch as a watch file (see docs/watch-files.md)
  service install [--port N] [--origin URL]... [--label LABEL]
                                    Run serve as a macOS LaunchAgent or a Linux systemd user
                                    unit from a staged copy
  service status|upgrade|uninstall  Report it, move it to this package, or remove it
  ask QUESTION [--context TEXT] [--option "LABEL=WHAT CHOOSING IT CAUSES"]...
      [--fact "LABEL=VALUE"]... [--source "LABEL=URL"]... [--evidence JSON]...
      [--recommended LABEL] [--deadline ISO] [--preparation-minutes N] [--expires ISO]
      [--stopped WHY] [--holds-up WHAT]...
      [--subject TEXT] [--thread ID] [--from t3:ENV/THREAD|github:URL|web:URL
      [--reply-webhook URL]] [--command-id UUID] [--wait [--timeout SECONDS]]
                                    Ask the operator a decision in Today (see docs/ask.md)
  ask --wait --id ID [--timeout SECONDS]
                                    Wait for a decision asked earlier
  ask --update --id ID QUESTION [--context TEXT] [--option ...]... [--fact ...]...
      [--source ...]... [--evidence JSON]... [--recommended LABEL] [--deadline ISO]
      [--preparation-minutes N] [--expires ISO] [--stopped WHY] [--holds-up WHAT]...
      [--command-id UUID]
                                    Replace an open decision asked earlier, in place: what is
                                    left out is cleared
  ask --withdraw --id ID [--reason TEXT] [--command-id UUID]
                                    Withdraw a decision asked earlier that no longer matters
  ask --list [--subject TEXT] [--thread ID] [--limit N] [--all]
                                    List decisions asked earlier: open ones, newest first,
                                    at most N (default 50); --all includes settled ones
      ask takes --url URL (default $CAB_ASSISTANT_URL, else http://127.0.0.1:8788) and a
      read-write credential from $CAB_ASSISTANT_TOKEN or --token-file FILE (--list also takes
      a read one). It prints the decision, or --list's decisions, as JSON and exits 0 asked,
      answered, updated, withdraw sent or listed, 1 error, 2 usage, 3 dismissed or withdrawn, 4 timed out
  notify HEADLINE [--context TEXT] [--fact "LABEL=VALUE"]... [--source "LABEL=URL"]...
      [--evidence JSON]... [--expires ISO] [--subject TEXT] [--thread ID]
      [--from t3:ENV/THREAD|github:URL|web:URL] [--command-id UUID]
                                    Post a Notice in Today: it asks nothing, never alerts and
                                    expires, in 24 hours by default and 7 days at most
  notify --update --id ID HEADLINE [--context TEXT] [--fact ...]... [--source ...]...
      [--evidence JSON]... [--expires ISO] [--command-id UUID]
                                    Replace an open Notice in place: what is left out is cleared
      notify takes ask's --url and credential, prints the Notice as JSON and exits 0 posted or
      updated, 1 error, 2 usage; ask --withdraw and ask --list take Notices too
  mcp [--url URL] [--token-file FILE]
                                    Serve cab_ask, cab_notify, cab_wait, cab_update,
                                    cab_withdraw, cab_list_open and cab_next_check_in as an
                                    MCP server on stdio, with ask's address and credential
                                    (see docs/mcp.md)

The data directory defaults to ~/.cab-assistant. Its config.json names the agent:
  {"agent": {"runtime": "claude" | "codex", "model"?: "...", "instructions"?: "..."},
   "secrets"?: {"NAME": "value"}}`;

/**
 * Runs `use` on the data directory's database. A pending schema migration is applied only
 * while holding the data-directory lock, so this is safe while `serve` runs.
 */
async function withDatabase<T>(
  dataDir: string,
  use: (db: Database) => T,
): Promise<T> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, "assistant.sqlite");
  const probe = new DatabaseSync(file);
  const version = Number(
    (probe.prepare("PRAGMA user_version").get() as { user_version: number })
      .user_version,
  );
  probe.close();
  const lock =
    version < schemaVersion
      ? acquire(
          join(dataDir, "service.lock"),
          "A cab-assistant is serving this data directory on an older version and this command must migrate its database: restart the service on this version first",
        )
      : undefined;
  try {
    const db = openDatabase(file);
    try {
      return use(db);
    } finally {
      db.close();
    }
  } finally {
    lock?.close();
  }
}

const parse = (argv: string[]) =>
  parseArgs({
    args: argv,
    allowPositionals: true,
    // Tokens keep --fact, --source and --evidence in command-line order.
    tokens: true,
    options: {
      "data-dir": { type: "string" },
      port: { type: "string" },
      origin: { type: "string", multiple: true },
      name: { type: "string" },
      scope: { type: "string" },
      app: { type: "string", multiple: true },
      id: { type: "string" },
      lead: { type: "string" },
      slots: { type: "string" },
      "merge-without-asking": { type: "boolean" },
      label: { type: "string" },
      version: { type: "boolean" },
      active: { type: "boolean" },
      context: { type: "string" },
      option: { type: "string", multiple: true },
      fact: { type: "string", multiple: true },
      source: { type: "string", multiple: true },
      evidence: { type: "string", multiple: true },
      recommended: { type: "string" },
      deadline: { type: "string" },
      "preparation-minutes": { type: "string" },
      expires: { type: "string" },
      stopped: { type: "string" },
      "holds-up": { type: "string", multiple: true },
      update: { type: "boolean" },
      withdraw: { type: "boolean" },
      reason: { type: "string" },
      subject: { type: "string" },
      thread: { type: "string" },
      from: { type: "string" },
      "reply-webhook": { type: "string" },
      "command-id": { type: "string" },
      list: { type: "boolean" },
      all: { type: "boolean" },
      limit: { type: "string" },
      wait: { type: "boolean" },
      timeout: { type: "string" },
      url: { type: "string" },
      "token-file": { type: "string" },
      runtime: { type: "string" },
      model: { type: "string" },
      "install-service": { type: "boolean" },
      starter: { type: "string" },
      sample: { type: "boolean" },
      "check-ins": { type: "string" },
      connect: { type: "string" },
      print: { type: "boolean" },
      yes: { type: "boolean" },
      rotate: { type: "boolean" },
      "token-stdin": { type: "boolean" },
    },
  });

async function main(argv: string[]): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (error) {
    // Name the option only: its value may be a credential.
    if (!(error instanceof Error && "code" in error)) throw error;
    console.error(`${error.message}\n\n${usage}`);
    return 2;
  }
  const { values, positionals, tokens } = parsed;
  if (values.version) {
    console.log(`cab-assistant ${packageVersion()}`);
    return 0;
  }
  const dataDir = resolve(
    values["data-dir"] ?? join(homedir(), ".cab-assistant"),
  );
  const [command, action] = positionals;
  // Maintenance commands touch only what they change: never the runner or its recovery,
  // so they are safe while `serve` runs. The one exception is a pending schema migration,
  // which `credential`, `repository` and `watch` apply only while holding the data-directory lock.
  if (command === "password") {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const authFile = join(dataDir, "auth.json");
    // Decided before asking, so a setup that races a first password fails instead of replacing it.
    const replace = existsSync(authFile);
    let password: string;
    if (process.stdin.isTTY) {
      const prompter = new Prompter(process.stdin, process.stdout);
      try {
        password = await prompter.newPassword();
      } catch (error) {
        if (!(error instanceof InitAbort)) throw error;
        console.error("Cancelled.");
        return 130;
      } finally {
        prompter.close();
      }
    } else password = await readText(process.stdin);
    await PasswordAuth.initialize(authFile, password, { replace });
    console.log(
      replace
        ? "Changed the sign-in password; restart a running service to apply it."
        : "Set the sign-in password.",
    );
    return 0;
  }
  if (command === "init") {
    if (positionals.length > 1) return usageError("init takes no arguments");
    if (
      values.runtime !== undefined &&
      !["claude", "codex"].includes(values.runtime)
    )
      return usageError("--runtime takes claude or codex");
    const port = Number(values.port ?? 8788);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      return usageError("--port takes a port number");
    const connect = values.connect?.split(",").map((c) => c.trim());
    if (connect?.some((c) => !Object.hasOwn(mcpClients, c)))
      return usageError(
        "--connect takes claude, codex or antigravity, comma-separated",
      );
    try {
      servedOrigins(values.origin ?? [], port);
    } catch (error) {
      return usageError((error as Error).message);
    }
    return runInit({
      dataDir,
      port,
      origins: values.origin ?? [],
      runtime: values.runtime as "claude" | "codex" | undefined,
      model: values.model,
      installService: values["install-service"] === true,
      starter: values.starter,
      sample: values.sample === true,
      checkIns: values["check-ins"],
      connect: connect as McpClient[] | undefined,
      interactive: process.stdin.isTTY === true,
      input: process.stdin,
      output: process.stdout,
      error: process.stderr,
      database: (use) => withDatabase(dataDir, use),
    });
  }
  if (command === "connect" || command === "disconnect") {
    const client = action ?? "";
    if (positionals.length !== 2 || !Object.hasOwn(mcpClients, client))
      return usageError(
        `${command} takes one client: claude, codex or antigravity`,
      );
    const options = {
      dataDir,
      database: <T>(use: (db: Database) => T) => withDatabase(dataDir, use),
      out: (line = "") => process.stdout.write(`${line}\n`),
    };
    if (command === "disconnect") {
      if (
        values.print ||
        values.yes ||
        values.rotate ||
        values["token-stdin"] ||
        values.url !== undefined
      )
        return usageError(
          "disconnect takes no --print, --yes, --rotate, --token-stdin or --url",
        );
      return disconnectClient(client as McpClient, {
        ...options,
        // A machine connected with a given token has no database to open, or to create.
        database: existsSync(join(dataDir, "assistant.sqlite"))
          ? options.database
          : undefined,
      });
    }
    if (values.print && values.rotate)
      return usageError(
        "--rotate revokes a credential, so it needs a confirmed connect, not --print",
      );
    if (values["token-stdin"] && values.rotate)
      return usageError(
        "--rotate issues a credential here, so it takes no --token-stdin",
      );
    if (values["token-stdin"] && values.url === undefined)
      return usageError(
        "--token-stdin needs --url: the address of the cab that issued the token",
      );
    let url = values.url;
    if (url === undefined)
      url = `http://127.0.0.1:${(await installedJob(dataDir, process.platform))?.job?.port ?? 8788}`;
    else {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return usageError(`--url is not a URL: ${url}`);
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
        return usageError(`--url must be an http or https address: ${url}`);
      const insecure = insecureOriginError(parsed);
      if (insecure) return usageError(insecure);
    }
    const prompter = process.stdin.isTTY
      ? new Prompter(process.stdin, process.stdout)
      : undefined;
    try {
      let token: string | undefined;
      if (values["token-stdin"]) {
        token = (
          prompter
            ? await prompter.line("Token:", true)
            : await readText(process.stdin)
        ).trim();
        // Name the rule only: the input may be a token.
        if (!CREDENTIAL_TOKEN_PATTERN.test(token))
          return usageError("--token-stdin read no cab token");
      }
      return await connectClient(client as McpClient, {
        ...options,
        // A given token needs no database: none is opened, or made.
        database: token === undefined ? options.database : undefined,
        url,
        print: values.print,
        yes: values.yes,
        rotate: values.rotate,
        token,
        confirm: prompter && ((question) => prompter.confirm(question, true)),
      });
    } catch (error) {
      if (error instanceof InitAbort) {
        console.error("Cancelled.");
        return 130;
      }
      console.error(
        `Could not connect ${mcpClients[client as McpClient]}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 1;
    } finally {
      prompter?.close();
    }
  }
  if (command === "credential" && (action === "issue" || action === "revoke")) {
    return withDatabase(dataDir, (db) => {
      const credentials = new CredentialStore(db);
      if (action === "issue") {
        const issued = credentials.issue({
          name: values.name,
          scope: values.scope,
          apps: values.app ?? [],
        });
        console.log(issued.token);
      } else if (!credentials.revoke(values.id ?? "")) {
        console.error("No such credential.");
        return 1;
      }
      return 0;
    });
  }
  if (command === "repository" && action === "add") {
    const [, , name, ...extra] = positionals;
    if (!name || extra.length || values.lead === undefined) {
      console.error(usage);
      return 2;
    }
    const request = assistantRepositoryCreateSchema.safeParse({
      name,
      leadThread: values.lead,
      slots: values.slots === undefined ? undefined : Number(values.slots),
      mergeWithoutAsking: values["merge-without-asking"],
    });
    if (!request.success) {
      console.error(
        refusalIssues(request.error.issues)
          .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
          .join("; "),
      );
      return 1;
    }
    const { leadThread, slots, mergeWithoutAsking } = request.data;
    return withDatabase(dataDir, (db) => {
      addRepository(db, Date.now, request.data);
      console.log(
        `Added ${request.data.name}: lead ${leadThread}, ${slots} slots, merge without asking ${mergeWithoutAsking ? "on" : "off"}.`,
      );
      return 0;
    });
  }
  if (command === "watch" && (action === "import" || action === "export")) {
    const target = positionals[2];
    if (
      !target ||
      positionals.length > 3 ||
      (action === "export" && values.active)
    ) {
      console.error(usage);
      return 2;
    }
    if (action === "import") {
      let file: WatchFile;
      try {
        if (statSync(target).size > watchFileLimit)
          throw new WatchFileError(
            `The file is larger than ${watchFileLimit / 1024} KiB`,
          );
        file = parseWatchFile(readFileSync(target, "utf8"));
      } catch (error) {
        if (!(error instanceof WatchFileError)) throw error;
        console.error(error.message);
        return 1;
      }
      return withDatabase(dataDir, (db) => {
        const imported = importWatch(db, file, {
          active: values.active === true,
          now: Date.now(),
        });
        console.log(`Imported watch ${imported.watchId} (${imported.state}).`);
        if (file.requires?.length)
          console.log(`Requires: ${file.requires.join(", ")}`);
        // An unreadable config allows nothing, so the note errs toward showing.
        const missing = missingDomains(
          file,
          readConfig(dataDir)?.network?.allowedDomains ?? [],
        );
        if (missing.length) console.log(missingDomainsNote(missing));
        return 0;
      });
    }
    return withDatabase(dataDir, (db) => {
      const file = exportWatch(db, target);
      if (!file) {
        console.error("No such watch.");
        return 1;
      }
      process.stdout.write(formatWatchFile(file));
      return 0;
    });
  }
  if (command === "service" && action && serviceActions.includes(action)) {
    if (
      action !== "install" &&
      (values.label !== undefined ||
        values.port !== undefined ||
        values.origin !== undefined)
    ) {
      console.error(
        "--label, --port and --origin apply to service install only: upgrade, status and uninstall read them from the installed service",
      );
      return 2;
    }
    return serviceCommand(action, {
      dataDir,
      label: values.label,
      port: values.port === undefined ? undefined : Number(values.port),
      origins: values.origin ?? [],
    });
  }
  if (command === "ask") return ask(values, positionals.slice(1), tokens);
  if (command === "notify") return notify(values, positionals.slice(1), tokens);
  if (command === "mcp") {
    if (positionals.length > 1) return usageError("mcp takes no arguments");
    const connection = outsideConnection("mcp", values);
    if (typeof connection === "number") return connection;
    await serveMcp(connection, packageVersion());
    return 0;
  }
  if (command === "serve") {
    if (!existsSync(join(dataDir, "auth.json"))) {
      console.error("No sign-in password: run cab-assistant init");
      return 1;
    }
    if (!existsSync(join(dataDir, "config.json")))
      console.error(
        "Warning: no config.json, so tasks will not run until you run cab-assistant init",
      );
    // The lock, then the port and sign-in, and only then recovery and runs: a serve that
    // fails to start leaves no run changed and no agent started.
    const service = await AssistantService.open({ dataDir });
    let http: AssistantHttp;
    try {
      http = await AssistantHttp.start(service, {
        port: Number(values.port ?? 8788),
        origins: values.origin ?? [],
        webDir: fileURLToPath(new URL("../public", import.meta.url)),
      });
    } catch (error) {
      await service.close();
      throw error;
    }
    try {
      service.start();
    } catch (error) {
      await http.close();
      await service.close();
      throw error;
    }
    console.log(`cab-assistant serving ${http.origins.join(", ")}`);
    await new Promise<void>((done) => {
      process.once("SIGINT", done);
      process.once("SIGTERM", done);
    });
    await http.close();
    await service.close();
    return 0;
  }
  console.error(usage);
  return 2;
}

type AskValues = Partial<
  Record<
    | "context"
    | "recommended"
    | "deadline"
    | "preparation-minutes"
    | "expires"
    | "stopped"
    | "reason"
    | "subject"
    | "thread"
    | "from"
    | "reply-webhook"
    | "command-id"
    | "timeout"
    | "url"
    | "token-file"
    | "id"
    | "limit",
    string
  > & {
    option: string[];
    fact: string[];
    source: string[];
    evidence: string[];
    "holds-up": string[];
    wait: boolean;
    update: boolean;
    withdraw: boolean;
    list: boolean;
    all: boolean;
  }
>;

type ArgTokens = ReturnType<typeof parse>["tokens"];

function packageVersion(): string {
  // dist/assistant/server/cli.js sits three levels below the package root.
  return (
    JSON.parse(
      readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
    ) as { version: string }
  ).version;
}

/** The address and credential `ask` and `mcp` use, or the exit code for a problem. */
function outsideConnection(
  command: string,
  values: Pick<AskValues, "url" | "token-file">,
): OutsideConnection | number {
  const credential = outsideCredential(command, values["token-file"]);
  if ("error" in credential) {
    console.error(credential.error);
    return askExit.error;
  }
  if ("usage" in credential) return usageError(credential.usage);
  const url =
    values.url ?? process.env.CAB_ASSISTANT_URL ?? "http://127.0.0.1:8788";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return usageError(`--url is not a URL: ${url}`);
  }
  const insecure = insecureOriginError(parsed);
  if (insecure) return usageError(insecure);
  return { url, token: credential.token };
}

/** Exit codes, as docs/ask.md documents them. */
const askExit = { done: 0, error: 1, usage: 2, declined: 3, timedOut: 4 };

function usageError(message: string): number {
  console.error(`${message}\n\n${usage}`);
  return askExit.usage;
}

/** `cab-assistant ask`: asks a decision through the outside decision routes, and may wait for it. */
async function ask(
  values: AskValues,
  words: string[],
  tokens: ArgTokens,
): Promise<number> {
  const askOnly = [
    "context",
    "option",
    "fact",
    "source",
    "evidence",
    "recommended",
    "deadline",
    "preparation-minutes",
    "expires",
    "stopped",
    "holds-up",
    "subject",
    "thread",
    "from",
    "reply-webhook",
    "command-id",
  ] as const;
  if (values.list) {
    if (words.length) return usageError("--list takes no QUESTION");
    const extra = (
      [
        "id",
        "wait",
        "timeout",
        "update",
        "withdraw",
        "reason",
        ...askOnly.filter((key) => key !== "subject" && key !== "thread"),
      ] as const
    ).find((key) => values[key] !== undefined);
    if (extra) return usageError(`--list takes no --${extra}`);
    return list(values);
  }
  if (values.all || values.limit !== undefined)
    return usageError("--all and --limit need --list");
  if (values.reason !== undefined && !values.withdraw)
    return usageError("--reason needs --withdraw");
  if (values.update) {
    if (values.id === undefined) return usageError("--update needs --id");
    if (words.length !== 1 || !words[0])
      return usageError("--update takes one QUESTION");
    const extra = (
      [
        "withdraw",
        "wait",
        "timeout",
        "subject",
        "thread",
        "from",
        "reply-webhook",
      ] as const
    ).find((key) => values[key] !== undefined);
    if (extra) return usageError(`--update takes no --${extra}`);
    return update(values.id, words[0], values, tokens);
  }
  if (values.withdraw) {
    if (values.id === undefined) return usageError("--withdraw needs --id");
    if (words.length) return usageError("--withdraw takes no QUESTION");
    if (values.wait || values.timeout !== undefined)
      return usageError("--withdraw takes no --wait or --timeout");
    const extra = askOnly.find(
      (key) => key !== "command-id" && values[key] !== undefined,
    );
    if (extra) return usageError(`--${extra} applies to a new question only`);
    return withdraw(values.id, values);
  }
  if (values.id !== undefined) {
    if (!values.wait)
      return usageError("--id needs --wait, --update or --withdraw");
    if (words.length) return usageError("--id takes no QUESTION");
    const extra = askOnly.find((key) => values[key] !== undefined);
    if (extra) return usageError(`--${extra} applies to a new question only`);
  } else if (words.length !== 1 || !words[0])
    return usageError("ask takes one QUESTION");
  if (values.timeout !== undefined && !values.wait)
    return usageError("--timeout needs --wait");
  const timeoutSeconds =
    values.timeout === undefined ? undefined : Number(values.timeout);
  if (
    timeoutSeconds !== undefined &&
    !(Number.isFinite(timeoutSeconds) && timeoutSeconds > 0)
  )
    return usageError("--timeout takes a positive number of seconds");

  const connection = outsideConnection("ask", values);
  if (typeof connection === "number") return connection;
  const timeoutMs =
    timeoutSeconds === undefined ? undefined : timeoutSeconds * 1000;
  const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs;

  let id = values.id;
  let decision: AssistantDecision | null = null;
  if (id === undefined) {
    const request = askRequest(words[0]!, values, tokens);
    if (typeof request === "string") return usageError(request);
    // Every attempt in this run sends the same commandId, so the decision is recorded once.
    const retry = `retry with --command-id ${request.commandId}`;
    for (;;) {
      try {
        decision = await askDecision(connection, request, deadline);
        break;
      } catch (error) {
        if (!(error instanceof OutsideClientError)) throw error;
        const unknown = error.status === undefined || error.status >= 500;
        if (values.wait && error.retryable && Date.now() < deadline) {
          await sleep(Math.min(pollIntervalMs, deadline - Date.now()));
          continue;
        }
        console.error(unknown ? `${error.message}; ${retry}` : error.message);
        return askExit.error;
      }
    }
    if (!values.wait) {
      printDecision(decision);
      return askExit.done;
    }
    id = decision.id;
  }

  let waited: Awaited<ReturnType<typeof waitForDecision>>;
  try {
    waited = await waitForDecision(connection, id, {
      ...(timeoutMs === undefined
        ? {}
        : { timeoutMs: Math.max(0, deadline - Date.now()) }),
    });
  } catch (error) {
    if (!(error instanceof OutsideClientError)) throw error;
    console.error(error.message);
    return askExit.error;
  }
  decision = waited.decision ?? decision;
  if (decision) printDecision(decision);
  if (waited.timedOut) {
    console.error(
      decision
        ? `Decision ${id} is still open; resume with --wait --id ${id}`
        : `Could not read decision ${id} in time; resume with --wait --id ${id}`,
    );
    return askExit.timedOut;
  }
  return decision?.status === "answered" ? askExit.done : askExit.declined;
}

/** `cab-assistant ask --update`: replaces an open decision this credential asked, in place. */
async function update(
  id: string,
  question: string,
  values: AskValues,
  tokens: ArgTokens,
): Promise<number> {
  const request = askRequest(question, values, tokens);
  if (typeof request === "string") return usageError(request);
  const connection = outsideConnection("ask", values);
  if (typeof connection === "number") return connection;
  return printed(request.commandId, updateDecision(connection, id, request));
}

/** `cab-assistant notify`: posts a Notice, or with --update replaces an open one in place. */
async function notify(
  values: AskValues,
  words: string[],
  tokens: ArgTokens,
): Promise<number> {
  if (words.length !== 1 || !words[0])
    return usageError("notify takes one HEADLINE");
  const extra = (
    [
      "option",
      "recommended",
      "deadline",
      "preparation-minutes",
      "stopped",
      "holds-up",
      "reply-webhook",
      "wait",
      "timeout",
      "withdraw",
      "reason",
      "list",
      "all",
      "limit",
      ...(values.update ? (["subject", "thread", "from"] as const) : []),
    ] as const
  ).find((key) => values[key] !== undefined);
  if (extra)
    return usageError(
      `notify${values.update ? " --update" : ""} takes no --${extra}`,
    );
  if (values.update && values.id === undefined)
    return usageError("--update needs --id");
  if (values.id !== undefined && !values.update)
    return usageError("--id needs --update");
  const evidence = evidenceFrom(tokens);
  if (typeof evidence === "string") return usageError(evidence);
  const source = sourceFrom(values);
  if (typeof source === "string") return usageError(source);
  const request = outsideNotice({
    notice: words[0],
    context: values.context,
    expiresAt: values.expires,
    subject: values.subject,
    threadId: values.thread,
    commandId: values["command-id"],
    evidence,
    source,
  });
  const connection = outsideConnection("notify", values);
  if (typeof connection === "number") return connection;
  return printed(
    request.commandId,
    values.id === undefined
      ? askDecision(connection, request)
      : updateDecision(connection, values.id, request),
  );
}

/** `cab-assistant ask --withdraw`: withdraws a decision this credential asked. */
async function withdraw(id: string, values: AskValues): Promise<number> {
  const connection = outsideConnection("ask", values);
  if (typeof connection === "number") return connection;
  const commandId = values["command-id"] ?? randomUUID();
  return printed(
    commandId,
    withdrawDecision(connection, id, { commandId, reason: values.reason }),
  );
}

/** Prints the decision a command keyed by `commandId` returns, or its error and how to retry it. */
async function printed(
  commandId: string,
  sent: Promise<AssistantDecision>,
): Promise<number> {
  try {
    printDecision(await sent);
    return askExit.done;
  } catch (error) {
    if (!(error instanceof OutsideClientError)) throw error;
    const unknown = error.status === undefined || error.status >= 500;
    console.error(
      unknown
        ? `${error.message}; retry with --command-id ${commandId}`
        : error.message,
    );
    return askExit.error;
  }
}

/** `cab-assistant ask --list`: lists the decisions this credential asked, newest first. */
async function list(values: AskValues): Promise<number> {
  const limit = values.limit === undefined ? undefined : Number(values.limit);
  if (
    limit !== undefined &&
    !(/^[1-9]\d*$/.test(values.limit ?? "") && limit <= 100)
  )
    return usageError("--limit takes a whole number from 1 to 100");
  const connection = outsideConnection("ask", values);
  if (typeof connection === "number") return connection;
  try {
    console.log(
      JSON.stringify(
        await listDecisions(connection, {
          status: values.all ? "all" : undefined,
          subject: values.subject,
          threadId: values.thread,
          limit,
        }),
      ),
    );
    return askExit.done;
  } catch (error) {
    if (!(error instanceof OutsideClientError)) throw error;
    console.error(error.message);
    return askExit.error;
  }
}

function printDecision(decision: AssistantDecision) {
  console.log(JSON.stringify({ apiVersion: assistantApiVersion, decision }));
}

/** The request body `ask` sends, or a usage problem. The server checks everything else. */
function askRequest(question: string, values: AskValues, tokens: ArgTokens) {
  let preparationMinutes: number | undefined;
  if (values["preparation-minutes"] !== undefined) {
    preparationMinutes = Number(values["preparation-minutes"]);
    if (!Number.isInteger(preparationMinutes))
      return "--preparation-minutes takes a whole number";
  }
  const options: { label: string; effect: string }[] = [];
  for (const option of values.option ?? []) {
    const split = option.indexOf("=");
    const label = option.slice(0, split).trim();
    const effect = option.slice(split + 1).trim();
    if (split < 0 || !label || !effect)
      return `--option takes "LABEL=WHAT CHOOSING IT CAUSES": ${option}`;
    options.push({ label, effect });
  }
  if (values.recommended !== undefined) {
    if (!options.length) return "--recommended needs --option";
    if (!options.some((o) => o.label === values.recommended))
      return `--recommended must name an --option label: ${values.recommended}`;
  }
  const evidence = evidenceFrom(tokens);
  if (typeof evidence === "string") return evidence;
  const source = sourceFrom(values);
  if (typeof source === "string") return source;
  return outsideAsk({
    question,
    context: values.context,
    options,
    recommended: values.recommended,
    deadline: values.deadline,
    preparationMinutes,
    expiresAt: values.expires,
    stopped: values.stopped,
    holdsUp: values["holds-up"],
    subject: values.subject,
    threadId: values.thread,
    commandId: values["command-id"],
    evidence,
    source,
  });
}

/** The source --from and --reply-webhook name, or a problem; the server checks its app is allowed. */
function sourceFrom(values: AskValues): OutsideSource | undefined | string {
  const from = values.from;
  const webhook = values["reply-webhook"];
  if (from === undefined)
    return webhook === undefined
      ? undefined
      : "--reply-webhook needs --from web:URL";
  const split = from.indexOf(":");
  const app = from.slice(0, split);
  const rest = from.slice(split + 1);
  if (webhook !== undefined && app !== "web")
    return "--reply-webhook needs --from web:URL";
  const slash = rest.indexOf("/");
  const parsed = outsideSourceAsSentSchema.safeParse(
    app === "t3"
      ? {
          app,
          environmentId: rest.slice(0, slash),
          threadId: slash < 0 ? "" : rest.slice(slash + 1),
        }
      : {
          app,
          url: rest,
          ...(webhook === undefined ? {} : { replyWebhook: webhook }),
        },
  );
  if (parsed.success) return parsed.data;
  return `--from takes t3:ENVIRONMENT/THREAD, github:https://... or web:URL (https:, or http: on loopback), and --reply-webhook such a URL: ${from}`;
}

/**
 * The evidence from --fact, --source and --evidence in command-line order, or a problem. The
 * server validates it again; this refuses earlier, naming the field.
 */
function evidenceFrom(tokens: ArgTokens): Evidence | undefined | string {
  const items: unknown[] = [];
  for (const token of tokens) {
    if (token.kind !== "option" || typeof token.value !== "string") continue;
    const { name, value } = token;
    if (name === "evidence") {
      let json: unknown;
      try {
        json = JSON.parse(value);
      } catch {
        return `--evidence is not valid JSON: ${value}`;
      }
      items.push(...(Array.isArray(json) ? json : [json]));
    } else if (name === "fact" || name === "source") {
      const split = value.indexOf("=");
      const label = value.slice(0, split).trim();
      const rest = value.slice(split + 1).trim();
      if (split < 0 || !label || !rest)
        return `--${name} takes "${name === "fact" ? "LABEL=VALUE" : "LABEL=URL"}": ${value}`;
      items.push(
        name === "fact"
          ? { kind: "fact", label, value: rest }
          : { kind: "source", label, url: rest },
      );
    }
  }
  if (!items.length) return undefined;
  const parsed = evidenceSchema.safeParse(items);
  if (parsed.success) return parsed.data;
  return `The evidence is invalid: ${refusalIssues(parsed.error.issues)
    .map(
      (issue) => `${["evidence", ...issue.path].join(".")}: ${issue.message}`,
    )
    .join("; ")}`;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(
      error instanceof ApiError && error.detail
        ? error.detail
        : error instanceof Error
          ? error.message
          : String(error),
    );
    process.exitCode = 1;
  },
);
