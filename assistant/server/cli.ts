#!/usr/bin/env node
import { readFileSync } from "node:fs";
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

const usage = `Usage: cab-assistant <command> [--data-dir DIR]
       cab-assistant --version

Commands:
  serve [--port N] [--origin URL]   Serve the assistant on 127.0.0.1 (default port 8788)
  password                          Set the sign-in password, read from stdin
  credential issue --name NAME --scope read|read-write
  credential revoke --id ID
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
  // which `credential` applies only while holding the data-directory lock.
  if (command === "password") {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await PasswordAuth.initialize(join(dataDir, "auth.json"), await stdin());
    console.log("Password set.");
    return 0;
  }
  if (command === "credential" && (action === "issue" || action === "revoke")) {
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
      } finally {
        db.close();
      }
    } finally {
      lock?.close();
    }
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
