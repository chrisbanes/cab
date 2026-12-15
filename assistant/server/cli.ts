#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { PasswordAuth } from "./auth.js";
import { CredentialStore } from "./credentials.js";
import { openDatabase, schemaVersion } from "./db.js";
import { AssistantHttp } from "./http.js";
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

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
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
    },
  });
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

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);
