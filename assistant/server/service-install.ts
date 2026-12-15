import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  access,
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  link,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { canonicalLoopbackOrigin } from "./auth.js";
import { acquire } from "./service.js";

export interface LaunchctlResult {
  status: number;
  stdout: string;
  stderr: string;
}
/** Runs `launchctl` with these arguments; tests pass a fake. */
export type Launchctl = (args: string[]) => Promise<LaunchctlResult>;

export interface ServiceCommandOptions {
  dataDir: string;
  /** Install only: the job's label, port and public origin. */
  label?: string | undefined;
  port?: number | undefined;
  origin?: string | undefined;
  launchctl?: Launchctl;
  /** Where the activation plist goes; `~/Library/LaunchAgents` by default. */
  agentsDir?: string;
  uid?: number;
  platform?: NodeJS.Platform;
  /** The package to stage; by default the one this file was loaded from. */
  packageRoot?: string;
  node?: string;
  /** The PATH the job runs with, so `claude` and `codex` resolve under launchd. */
  path?: string;
  readyTimeoutMs?: number;
  stopTimeoutMs?: number;
  /** The longest any one launchctl call may take; a slower one counts as unknown. */
  launchctlTimeoutMs?: number;
  print?: (line: string) => void;
}

/** What the data directory's plist says the job runs. */
export interface LaunchJob {
  label: string;
  node: string;
  cli: string;
  dataDir: string;
  port: number;
  origin: string;
  path: string;
  stdout: string;
  stderr: string;
}

export const defaultLabel = "local.cab.assistant";
const LABEL =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

const launchctlTimeoutMs = 15_000;
const heldMessage = "service.lock is held";

const runLaunchctl: Launchctl = (args) =>
  new Promise((done) =>
    execFile(
      "/bin/launchctl",
      args,
      { timeout: launchctlTimeoutMs },
      (error, stdout, stderr) =>
        done({
          // A killed or unstartable launchctl (no numeric exit code) is an unknown result.
          status: error
            ? typeof error.code === "number"
              ? error.code
              : -1
            : 0,
          stdout,
          stderr,
        }),
    ),
  );

/**
 * What launchd says about a label: `loaded` is undefined when launchctl gave no answer,
 * which never counts as stopped or as running.
 */
interface JobState {
  loaded: boolean | undefined;
  pid?: number;
  program?: string;
}

function xml(value: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it rejects
  if (/[\u0000-\u001f\u007f]/.test(value))
    throw new Error(`A LaunchAgent value has a control character: ${value}`);
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function unxml(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

/** The LaunchAgent plist: `serve` with explicit paths, and PATH as its only environment. */
export function launchAgentPlist(job: LaunchJob): string {
  const string = (value: string) => `<string>${xml(value)}</string>`;
  const args = [
    job.node,
    job.cli,
    "serve",
    "--data-dir",
    job.dataDir,
    "--port",
    String(job.port),
    "--origin",
    job.origin,
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${string(job.label)}
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    ${string(arg)}`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    ${string(job.path)}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  ${string(job.stdout)}
  <key>StandardErrorPath</key>
  ${string(job.stderr)}
</dict>
</plist>
`;
}

/** Reads back a plist `launchAgentPlist` wrote. */
export function parseLaunchAgentPlist(text: string): LaunchJob {
  const value = (key: string) => {
    const match = new RegExp(
      `<key>${key}</key>\\s*<string>([^<]*)</string>`,
    ).exec(text);
    if (!match) throw new Error(`The service plist has no ${key}`);
    return unxml(match[1]!);
  };
  const array =
    /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text);
  const args = [
    ...(array?.[1] ?? "").matchAll(/<string>([^<]*)<\/string>/g),
  ].map((match) => unxml(match[1]!));
  if (args.length !== 9 || args[2] !== "serve")
    throw new Error("The service plist does not run cab-assistant serve");
  return {
    label: value("Label"),
    node: args[0]!,
    cli: args[1]!,
    dataDir: args[4]!,
    port: Number(args[6]),
    origin: args[8]!,
    path: value("PATH"),
    stdout: value("StandardOutPath"),
    stderr: value("StandardErrorPath"),
  };
}

class ServiceCommand {
  readonly launchctl: Launchctl;
  readonly uid: number;
  readonly serviceDir: string;
  readonly versionsDir: string;
  readonly plistFile: string;
  readonly failureFile: string;
  readonly print: (line: string) => void;

  constructor(readonly options: ServiceCommandOptions) {
    this.launchctl = options.launchctl ?? runLaunchctl;
    this.uid = options.uid ?? process.getuid!();
    this.serviceDir = join(options.dataDir, "service");
    this.versionsDir = join(this.serviceDir, "versions");
    this.plistFile = join(this.serviceDir, "launchagent.plist");
    this.failureFile = join(this.serviceDir, "last-failure.txt");
    this.print = options.print ?? console.log;
  }

  activationFile(label: string): string {
    return join(
      this.options.agentsDir ?? join(homedir(), "Library", "LaunchAgents"),
      `${label}.plist`,
    );
  }

  target(label: string): string {
    return `gui/${this.uid}/${label}`;
  }

  /** Runs launchctl, giving up as unknown (status -1) at the timeout or the deadline. */
  async call(args: string[], deadline = Infinity): Promise<LaunchctlResult> {
    const ms = Math.min(
      this.options.launchctlTimeoutMs ?? launchctlTimeoutMs,
      deadline - Date.now(),
    );
    const unknown = { status: -1, stdout: "", stderr: "launchctl timed out" };
    if (ms <= 0) return unknown;
    const timer = new AbortController();
    try {
      return await Promise.race([
        this.launchctl(args),
        delay(ms, unknown, { signal: timer.signal, ref: false }),
      ]);
    } finally {
      timer.abort();
    }
  }

  /** Whether launchd has the label loaded, with its pid when running and its program. */
  async inspect(label: string, deadline?: number): Promise<JobState> {
    const result = await this.call(["print", this.target(label)], deadline);
    // 113: launchd has no such service.
    if (result.status === 113) return { loaded: false };
    if (result.status !== 0) return { loaded: undefined };
    const pid = /^\s*pid = (\d+)$/m.exec(result.stdout)?.[1];
    const program = /^\s*program = (.+)$/m.exec(result.stdout)?.[1];
    return {
      loaded: true,
      ...(pid ? { pid: Number(pid) } : {}),
      ...(program ? { program } : {}),
    };
  }

  async installed(): Promise<LaunchJob | undefined> {
    let text: string;
    try {
      text = await readFile(this.plistFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const job = parseLaunchAgentPlist(text);
    // Act only on this data directory's own job, never on another holding the same label.
    const activation = await readFile(
      this.activationFile(job.label),
      "utf8",
    ).catch(() => undefined);
    if (activation !== undefined && activation !== text)
      throw new Error(
        `${this.activationFile(job.label)} is not the plist this data directory installed; remove or rename one of the two jobs first`,
      );
    return job;
  }

  /** Copies the package and Node into a new version directory, whole or not at all. */
  async stage(): Promise<string> {
    const root = await realpath(
      this.options.packageRoot ??
        // dist/assistant/server/service-install.js sits three levels below the package root.
        fileURLToPath(new URL("../../../", import.meta.url)),
    );
    if (!root.endsWith(`${sep}node_modules${sep}@chrisbanes${sep}cab`))
      throw new Error(
        `${root} is not an installed @chrisbanes/cab package: install it with npm i -g, then run this command from that install`,
      );
    const pkg = JSON.parse(
      await readFile(join(root, "package.json"), "utf8"),
    ) as {
      version: string;
      dependencies?: Record<string, string>;
    };
    if (
      typeof pkg.version !== "string" ||
      !/^[0-9A-Za-z.+-]+$/.test(pkg.version)
    )
      throw new Error(`${root} has an invalid version ${pkg.version}`);
    for (const name of Object.keys(pkg.dependencies ?? {}))
      await access(join(root, "node_modules", name, "package.json")).catch(
        () => {
          throw new Error(
            `${name} is not installed in ${root}: reinstall the package with npm i -g`,
          );
        },
      );
    await mkdir(this.versionsDir, { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(this.versionsDir, ".staging-"));
    try {
      await copyFile(
        await realpath(this.options.node ?? process.execPath),
        join(staging, "node"),
      );
      await chmod(join(staging, "node"), 0o755);
      for (const entry of [
        "package.json",
        "LICENSE",
        "README.md",
        join("dist", "assistant"),
        "node_modules",
      ]) {
        const from = join(root, entry);
        if (entry === "LICENSE" || entry === "README.md")
          if (!(await stat(from).catch(() => undefined))) continue;
        await cp(from, join(staging, "package", entry), {
          recursive: true,
          verbatimSymlinks: true,
          errorOnExist: true,
          force: false,
        });
      }
      const name = `${pkg.version}-${new Date().toISOString().replace(/[:.]/g, "")}`;
      await rename(staging, join(this.versionsDir, name));
      return name;
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      throw error;
    }
  }

  job(
    version: string,
    { label, port, origin }: Pick<LaunchJob, "label" | "port" | "origin">,
  ): LaunchJob {
    const dir = join(this.versionsDir, version);
    const logs = join(this.options.dataDir, "logs");
    return {
      label,
      node: join(dir, "node"),
      cli: join(dir, "package", "dist", "assistant", "server", "cli.js"),
      dataDir: this.options.dataDir,
      port,
      origin,
      path: this.options.path ?? process.env.PATH ?? "/usr/bin:/bin",
      stdout: join(logs, "service.out.log"),
      stderr: join(logs, "service.err.log"),
    };
  }

  /**
   * Writes the data directory's plist by rename, then creates the activation copy without
   * replacing any file there, so a job that claimed the label meanwhile is never overwritten.
   */
  async writePlists(job: LaunchJob): Promise<void> {
    const text = launchAgentPlist(job);
    await writeAtomic(this.plistFile, text);
    const activation = this.activationFile(job.label);
    await mkdir(dirname(activation), { recursive: true });
    const temp = `${activation}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, text, { mode: 0o600 });
      await link(temp, activation).catch((error: NodeJS.ErrnoException) => {
        throw error.code === "EEXIST"
          ? new Error(`${activation} was created by another job meanwhile`)
          : error;
      });
    } finally {
      await rm(temp, { force: true });
    }
  }

  /** Removes the activation plist only while it is this data directory's own. */
  async removeActivation(label: string): Promise<void> {
    const activation = this.activationFile(label);
    const current = await readFile(activation, "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      },
    );
    if (current === undefined) return;
    if (current !== (await readFile(this.plistFile, "utf8")))
      throw new Error(
        `${activation} now belongs to another job, so it was kept`,
      );
    await rm(activation);
  }

  /** Whether something holds the data directory's service lock, or why that is unknown. */
  lockState(): "held" | "free" | Error {
    try {
      acquire(join(this.options.dataDir, "service.lock"), heldMessage).close();
      return "free";
    } catch (error) {
      return (error as Error).message === heldMessage
        ? "held"
        : (error as Error);
    }
  }

  /** Refuses to start a job that could not serve, or whose readiness another server would fake. */
  async assertFree(port: number): Promise<void> {
    const lock = this.lockState();
    if (lock === "held")
      throw new Error(
        `Another cab-assistant is serving ${this.options.dataDir}: stop it first`,
      );
    if (lock instanceof Error)
      throw new Error(
        `Could not check ${join(this.options.dataDir, "service.lock")}: ${lock.message}`,
      );
    if (!(await portFree(port)))
      throw new Error(`Port ${port} is in use: stop what listens on it first`);
  }

  /** Starts the job and waits for it to serve; returns a diagnostic when it does not. */
  async start(job: LaunchJob): Promise<string | undefined> {
    await mkdir(dirname(job.stderr), { recursive: true, mode: 0o700 });
    const offset = (await stat(job.stderr).catch(() => undefined))?.size ?? 0;
    const failed = async (reason: string) =>
      `${reason}${await tail(job.stderr, offset)}`;
    const timeout = this.options.readyTimeoutMs ?? 60_000;
    const deadline = Date.now() + timeout;
    const boot = await this.call(
      ["bootstrap", `gui/${this.uid}`, this.activationFile(job.label)],
      deadline,
    );
    if (boot.status !== 0)
      return failed(
        `launchctl bootstrap exited ${boot.status}: ${boot.stderr.trim()}`,
      );
    while (Date.now() < deadline) {
      const { pid } = await this.inspect(job.label, deadline);
      const remaining = deadline - Date.now();
      if (pid !== undefined && remaining > 0) {
        const response = await fetch(
          `http://127.0.0.1:${job.port}/api/session`,
          { signal: AbortSignal.timeout(Math.min(2000, remaining)) },
        ).catch(() => undefined);
        // Ready only if the job outlived the answer and holds the lock: a job that lost the
        // lock or the port to another server exits, and must not pass on that server's answer.
        if (
          response?.status === 200 &&
          response.headers.get("content-type")?.includes("application/json") &&
          (await this.inspect(job.label, deadline)).pid === pid &&
          this.lockState() === "held"
        )
          return undefined;
      }
      await delay(Math.max(0, Math.min(200, deadline - Date.now())));
    }
    return failed(
      `The service did not answer http://127.0.0.1:${job.port}/api/session within ${timeout / 1000}s`,
    );
  }

  /**
   * Unloads the job and confirms it stopped: launchd says it no longer has the label, its
   * last pid is gone, and the data directory's service lock is free. Refuses, changing
   * nothing, when launchd runs the label from outside this data directory.
   */
  async stop(label: string): Promise<boolean> {
    const deadline = Date.now() + (this.options.stopTimeoutMs ?? 30_000);
    const { loaded, pid, program } = await this.inspect(label, deadline);
    if (loaded && !program?.startsWith(`${this.versionsDir}${sep}`))
      throw new Error(
        `launchd runs ${label} from ${program ?? "an unknown program"}, not from ${this.versionsDir}: it is another job, so it was left alone`,
      );
    await this.call(["bootout", this.target(label)], deadline);
    for (;;) {
      if (
        (await this.inspect(label, deadline)).loaded === false &&
        !(pid && alive(pid)) &&
        this.lockState() === "free"
      )
        return true;
      if (Date.now() > deadline) return false;
      await delay(200);
    }
  }

  async fail(message: string): Promise<never> {
    await writeFile(
      this.failureFile,
      `${new Date().toISOString()} ${message}\n`,
      { mode: 0o600 },
    );
    throw new Error(message);
  }

  async install(): Promise<void> {
    const label = this.options.label ?? defaultLabel;
    if (!LABEL.test(label)) throw new Error(`Invalid label ${label}`);
    const port = this.options.port ?? 8788;
    if (!Number.isInteger(port) || port < 1 || port > 65_535)
      throw new Error(`Invalid port ${this.options.port}`);
    const origin = this.options.origin ?? `http://127.0.0.1:${port}`;
    let canonical: URL | undefined;
    try {
      canonical = canonicalLoopbackOrigin(origin);
    } catch {}
    if (!canonical)
      throw new Error(
        `Invalid origin ${origin}: use http://127.0.0.1:<port> or an https:// origin with no path`,
      );
    if (await this.installed())
      throw new Error(
        `A service is already installed for ${this.options.dataDir}: use upgrade, or uninstall first`,
      );
    if (await stat(this.activationFile(label)).catch(() => undefined))
      throw new Error(`${this.activationFile(label)} already exists`);
    const state = await this.inspect(label);
    if (state.loaded !== false)
      throw new Error(
        state.loaded
          ? `launchd already has ${label} loaded`
          : `launchctl could not say whether ${label} is loaded`,
      );
    await this.assertFree(port);
    // serve cannot start without a password, so a missing one would only fail readiness.
    if (
      !(await stat(join(this.options.dataDir, "auth.json")).catch(
        () => undefined,
      ))
    )
      throw new Error(
        "No sign-in password is set: run cab-assistant password first, then install",
      );
    const version = await this.stage();
    const job = this.job(version, { label, port, origin });
    let failure: string | undefined;
    try {
      await this.writePlists(job);
      failure = await this.start(job);
    } catch (error) {
      failure = (error as Error).message;
    }
    if (failure === undefined) {
      await rm(this.failureFile, { force: true });
      this.print(`Installed ${label} serving ${origin}`);
      return;
    }
    if (!(await this.stop(label))) {
      await this.removeActivation(label).catch(() => {});
      await this.fail(
        `Install failed and the service could not be confirmed stopped; run cab-assistant service uninstall: ${failure}`,
      );
    }
    // The plist goes last, so a crash part-way leaves it for uninstall to find.
    await this.removeActivation(label);
    await rm(join(this.versionsDir, version), { recursive: true, force: true });
    await rm(this.plistFile, { force: true });
    throw new Error(`Install failed and was undone: ${failure}`);
  }

  async status(): Promise<void> {
    const job = await this.installed();
    const failure = await readFile(this.failureFile, "utf8").catch(() => "");
    if (!job) this.print("Installed: no");
    else {
      const state = await this.inspect(job.label);
      const version = await readFile(
        join(dirname(job.cli), "../../../package.json"),
        "utf8",
      )
        .then((text) => (JSON.parse(text) as { version: string }).version)
        .catch(() => "unknown (staged package missing)");
      this.print(`Installed: yes, label ${job.label}`);
      this.print(
        `Starts at login: ${(await stat(this.activationFile(job.label)).catch(() => undefined)) ? "yes" : "no"}`,
      );
      this.print(
        `Running: ${state.pid !== undefined ? `yes, pid ${state.pid}` : state.loaded ? "loaded, not running" : state.loaded === false ? "no" : "unknown (launchctl gave no answer)"}`,
      );
      this.print(`Version: ${version} (${basename(dirname(job.node))})`);
      this.print(`URL: ${job.origin}`);
    }
    if (failure) this.print(`Last failure: ${failure.trimEnd()}`);
  }

  async upgrade(): Promise<void> {
    const old = await this.installed();
    if (!old)
      throw new Error(
        `No service is installed for ${this.options.dataDir}: run cab-assistant service install`,
      );
    // Staging happens while the old version still runs, so a failed copy changes nothing.
    const version = await this.stage();
    const job = this.job(version, old);
    const activation = this.activationFile(old.label);
    const failed = async (stage: string, confirmed: boolean, cause = "") => {
      const kept = await this.removeActivation(old.label).then(
        () => "",
        (error: Error) => error.message,
      );
      await this.fail(
        `Upgrade to ${version} failed while ${stage}; the service is ${confirmed ? "stopped" : "not confirmed stopped"} and ${kept ? `${activation} was not removed (${kept}), so login may start the job it names` : "will not start at login"}. Run cab-assistant service upgrade again once the cause is fixed.${cause && `\n${cause}`}`,
      );
    };
    if (!(await this.stop(old.label)))
      await failed("stopping the running version", false);
    // From here every state has no activation or one matching the data directory's plist,
    // whose version is fully staged; any failure leaves the job stopped.
    let failure: string | undefined;
    try {
      await this.removeActivation(old.label);
      await this.assertFree(job.port);
      await this.writePlists(job);
      failure = await this.start(job);
    } catch (error) {
      failure = (error as Error).message;
    }
    if (failure !== undefined)
      await failed(
        "starting it",
        await this.stop(old.label).catch(() => false),
        failure,
      );
    // The new version serves and starts at login: cleanup failing from here is only reported.
    await rm(this.failureFile, { force: true }).catch(() => {});
    const kept: string[] = [];
    for (const name of await readdir(this.versionsDir).catch(() => []))
      if (name !== version)
        await rm(join(this.versionsDir, name), {
          recursive: true,
          force: true,
        }).catch((error: Error) => kept.push(`${name} (${error.message})`));
    this.print(`Upgraded ${job.label} to ${version}, serving ${job.origin}`);
    if (kept.length)
      this.print(
        `Could not remove the old staged ${kept.join(", ")}; the next upgrade or uninstall removes it`,
      );
  }

  async uninstall(): Promise<void> {
    const found = await this.installed();
    if (!found) {
      // Sweep staged copies an interrupted install left without a plist.
      await rm(this.versionsDir, { recursive: true, force: true });
      this.print(`No service is installed for ${this.options.dataDir}`);
      return;
    }
    const { label } = found;
    if (!(await this.stop(label)))
      throw new Error(
        `${label} could not be confirmed stopped, so nothing was removed; stop it, then run uninstall again`,
      );
    await this.removeActivation(label);
    await rm(this.failureFile, { force: true });
    await rm(this.versionsDir, { recursive: true, force: true });
    await rm(this.plistFile, { force: true });
    this.print(
      `Uninstalled ${label}; the data directory, password, snapshots and logs are kept`,
    );
  }
}

async function writeAtomic(file: string, text: string): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, text, { mode: 0o600 });
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

async function portFree(port: number): Promise<boolean> {
  const server = createServer();
  return new Promise((done) => {
    server.once("error", () => done(false));
    server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The last lines the job wrote to stderr since `offset`. */
async function tail(file: string, offset: number): Promise<string> {
  // Best effort: reading the log must never replace the failure it explains.
  const handle = await open(file).catch(() => undefined);
  if (!handle) return "";
  try {
    const { size } = await handle.stat();
    // A log truncated since `offset` is read from its start.
    const start = Math.max(offset > size ? 0 : offset, size - 4096);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    const text = buffer.toString("utf8").trim();
    return text ? `\nLast service error output:\n${text}` : "";
  } catch {
    return "";
  } finally {
    await handle.close().catch(() => {});
  }
}

export const serviceActions = ["install", "status", "upgrade", "uninstall"];

/** Runs `cab-assistant service <action>`; returns the exit code. */
export async function serviceCommand(
  action: string,
  options: ServiceCommandOptions,
): Promise<number> {
  if ((options.platform ?? process.platform) !== "darwin") {
    console.error(
      "cab-assistant service runs on macOS only; a Linux systemd user unit is planned",
    );
    return 2;
  }
  if ((options.uid ?? process.getuid!()) === 0) {
    console.error(
      "cab-assistant service does not run as root: run it as the account the service serves",
    );
    return 2;
  }
  if (!serviceActions.includes(action)) {
    console.error(`Unknown service command ${action}`);
    return 2;
  }
  const command = new ServiceCommand(options);
  if (
    action === "status" &&
    !(await stat(command.serviceDir).catch(() => undefined))
  ) {
    command.print("Installed: no");
    return 0;
  }
  await mkdir(command.serviceDir, { recursive: true, mode: 0o700 });
  const lock = acquire(
    join(command.serviceDir, "command.lock"),
    "Another cab-assistant service command is running for this data directory",
  );
  try {
    if (action === "install") await command.install();
    else if (action === "status") await command.status();
    else if (action === "upgrade") await command.upgrade();
    else if (action === "uninstall") await command.uninstall();
    return 0;
  } finally {
    lock.close();
  }
}
