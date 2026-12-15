#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { PasswordAuth } from "./auth.js";
import {
  type AssistantDecision,
  type AssistantOutsideDecisionCreate,
  assistantApiVersion,
} from "./contracts.js";
import { CredentialStore } from "./credentials.js";
import { openDatabase, schemaVersion } from "./db.js";
import { AssistantHttp } from "./http.js";
import {
  askDecision,
  OutsideClientError,
  type OutsideConnection,
  pollIntervalMs,
  usableToken,
  waitForDecision,
} from "./outside-client.js";
import { acquire, AssistantService } from "./service.js";
import { serviceActions, serviceCommand } from "./service-install.js";
import {
  formatWatchFile,
  parseWatchFile,
  type WatchFile,
  WatchFileError,
  watchFileLimit,
} from "./watch-file.js";
import { exportWatch, importWatch } from "./watches.js";

const usage = `Usage: cab-assistant <command> [--data-dir DIR]
       cab-assistant --version

Commands:
  serve [--port N] [--origin URL]   Serve the assistant on 127.0.0.1 (default port 8788)
  password                          Set the sign-in password, read from stdin
  credential issue --name NAME --scope read|read-write
  credential revoke --id ID
  watch import FILE [--active]      Add the watch FILE describes, paused unless --active
  watch export ID                   Print a watch as a watch file (see docs/watch-files.md)
  service install [--port N] [--origin URL] [--label LABEL]
                                    Run serve as a macOS LaunchAgent from a staged copy
  service status|upgrade|uninstall  Report it, move it to this package, or remove it
  ask QUESTION [--context TEXT] [--option "LABEL=WHAT CHOOSING IT CAUSES"]...
      [--recommended LABEL] [--deadline ISO] [--preparation-minutes N] [--subject TEXT]
      [--thread ID] [--command-id UUID] [--wait [--timeout SECONDS]]
                                    Ask the operator a decision in Today (see docs/ask.md)
  ask --wait --id ID [--timeout SECONDS]
                                    Wait for a decision asked earlier
      ask takes --url URL (default $CAB_ASSISTANT_URL, else http://127.0.0.1:8788) and a
      read-write credential from $CAB_ASSISTANT_TOKEN or --token-file FILE. It prints the
      decision as JSON and exits 0 asked or answered, 1 error, 2 usage, 3 dismissed or
      withdrawn, 4 timed out

The data directory defaults to ~/.cab-assistant. Its config.json names the agent:
  {"agent": {"runtime": "claude" | "codex", "model"?: "...", "instructions"?: "..."},
   "secrets"?: {"NAME": "value"}}`;

async function stdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks)
    .toString("utf8")
    .replace(/\r?\n$/, "");
}

/**
 * Runs `use` on the data directory's database. A pending schema migration is applied only
 * while holding the data-directory lock, so this is safe while `serve` runs.
 */
async function withDatabase(
  dataDir: string,
  use: (db: ReturnType<typeof openDatabase>) => number,
): Promise<number> {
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
    options: {
      "data-dir": { type: "string" },
      port: { type: "string" },
      origin: { type: "string" },
      name: { type: "string" },
      scope: { type: "string" },
      id: { type: "string" },
      label: { type: "string" },
      version: { type: "boolean" },
      active: { type: "boolean" },
      context: { type: "string" },
      option: { type: "string", multiple: true },
      recommended: { type: "string" },
      deadline: { type: "string" },
      "preparation-minutes": { type: "string" },
      subject: { type: "string" },
      thread: { type: "string" },
      "command-id": { type: "string" },
      wait: { type: "boolean" },
      timeout: { type: "string" },
      url: { type: "string" },
      "token-file": { type: "string" },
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
  const { values, positionals } = parsed;
  if (values.version) {
    // dist/assistant/server/cli.js sits three levels below the package root.
    const { version } = JSON.parse(
      readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    console.log(`cab-assistant ${version}`);
    return 0;
  }
  const dataDir = resolve(
    values["data-dir"] ?? join(homedir(), ".cab-assistant"),
  );
  const [command, action] = positionals;
  // Maintenance commands touch only what they change: never the runner or its recovery,
  // so they are safe while `serve` runs. The one exception is a pending schema migration,
  // which `credential` and `watch` apply only while holding the data-directory lock.
  if (command === "password") {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await PasswordAuth.initialize(join(dataDir, "auth.json"), await stdin());
    console.log("Password set.");
    return 0;
  }
  if (command === "credential" && (action === "issue" || action === "revoke")) {
    return withDatabase(dataDir, (db) => {
      const credentials = new CredentialStore(db);
      if (action === "issue") {
        const issued = credentials.issue({
          name: values.name,
          scope: values.scope,
        });
        console.log(issued.token);
      } else if (!credentials.revoke(values.id ?? "")) {
        console.error("No such credential.");
        return 1;
      }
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
        "--label, --port and --origin apply to service install only: upgrade, status and uninstall read them from the installed plist",
      );
      return 2;
    }
    return serviceCommand(action, {
      dataDir,
      label: values.label,
      port: values.port === undefined ? undefined : Number(values.port),
      origin: values.origin,
    });
  }
  if (command === "ask") return ask(values, positionals.slice(1));
  if (command === "serve") {
    // The lock, then the port and sign-in, and only then recovery and runs: a serve that
    // fails to start leaves no run changed and no agent started.
    const service = await AssistantService.open({ dataDir });
    let http: AssistantHttp;
    try {
      http = await AssistantHttp.start(service, {
        port: Number(values.port ?? 8788),
        ...(values.origin ? { origin: values.origin } : {}),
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
    console.log(`cab-assistant serving ${http.origin}`);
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
    | "subject"
    | "thread"
    | "command-id"
    | "timeout"
    | "url"
    | "token-file"
    | "id",
    string
  > & { option: string[]; wait: boolean }
>;

/** Exit codes, as docs/ask.md documents them. */
const askExit = { done: 0, error: 1, usage: 2, declined: 3, timedOut: 4 };

function usageError(message: string): number {
  console.error(`${message}\n\n${usage}`);
  return askExit.usage;
}

/** `cab-assistant ask`: asks a decision through the outside decision routes, and may wait for it. */
async function ask(values: AskValues, words: string[]): Promise<number> {
  const askOnly = [
    "context",
    "option",
    "recommended",
    "deadline",
    "preparation-minutes",
    "subject",
    "thread",
    "command-id",
  ] as const;
  if (values.id !== undefined) {
    if (!values.wait) return usageError("--id needs --wait");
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

  let token = process.env.CAB_ASSISTANT_TOKEN;
  if (values["token-file"] !== undefined) {
    try {
      token = readFileSync(values["token-file"], "utf8").split(/\r?\n/)[0];
    } catch {
      console.error(`Could not read the token file ${values["token-file"]}`);
      return askExit.error;
    }
  }
  if (!token?.trim())
    return usageError(
      "ask needs a read-write credential in CAB_ASSISTANT_TOKEN or --token-file",
    );
  if (!usableToken(token.trim()))
    return usageError(
      "The credential has characters a request header cannot carry: check CAB_ASSISTANT_TOKEN or --token-file",
    );
  const connection: OutsideConnection = {
    url: values.url ?? process.env.CAB_ASSISTANT_URL ?? "http://127.0.0.1:8788",
    token: token.trim(),
  };
  try {
    new URL(connection.url);
  } catch {
    return usageError(`--url is not a URL: ${connection.url}`);
  }
  const timeoutMs =
    timeoutSeconds === undefined ? undefined : timeoutSeconds * 1000;
  const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs;

  let id = values.id;
  let decision: AssistantDecision | null = null;
  if (id === undefined) {
    const request = askRequest(words[0]!, values);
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

function printDecision(decision: AssistantDecision) {
  console.log(JSON.stringify({ apiVersion: assistantApiVersion, decision }));
}

/** The request body `ask` sends, or a usage problem. The server checks everything else. */
function askRequest(
  question: string,
  values: AskValues,
): AssistantOutsideDecisionCreate | string {
  let preparationMinutes: number | undefined;
  if (values["preparation-minutes"] !== undefined) {
    preparationMinutes = Number(values["preparation-minutes"]);
    if (!Number.isInteger(preparationMinutes))
      return "--preparation-minutes takes a whole number";
  }
  const common = {
    commandId: values["command-id"] ?? randomUUID(),
    ...(values.deadline === undefined ? {} : { deadline: values.deadline }),
    ...(preparationMinutes === undefined ? {} : { preparationMinutes }),
    ...(values.thread === undefined ? {} : { threadId: values.thread }),
    ...(values.subject === undefined ? {} : { subject: values.subject }),
  };
  if (!values.option?.length) {
    if (values.recommended !== undefined) return "--recommended needs --option";
    return {
      ...common,
      question,
      ...(values.context === undefined ? {} : { context: values.context }),
    };
  }
  const options: { id: string; label: string; description: string }[] = [];
  for (const option of values.option) {
    const split = option.indexOf("=");
    const label = option.slice(0, split).trim();
    const description = option.slice(split + 1).trim();
    if (split < 0 || !label || !description)
      return `--option takes "LABEL=WHAT CHOOSING IT CAUSES": ${option}`;
    options.push({ id: label, label, description });
  }
  if (
    values.recommended !== undefined &&
    !options.some((o) => o.label === values.recommended)
  )
    return `--recommended must name an --option label: ${values.recommended}`;
  // The one-question form; #2089's --evidence adds to this question's description.
  return {
    ...common,
    form: {
      version: 1,
      questions: [
        {
          id: "answer",
          kind: "single-choice",
          label: question,
          ...(values.context === undefined
            ? {}
            : { description: values.context }),
          required: true,
          customAllowed: false,
          options,
          ...(values.recommended === undefined
            ? {}
            : { recommended: [values.recommended] }),
        },
      ],
    },
  };
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);
