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
import { request } from "node:http";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { canonicalLoopbackOrigin, servedOrigins } from "./auth.js";
import { acquire } from "./service.js";
import { defaultUnitDir, systemd } from "./service-systemd.js";

export interface CommandResult {
  status: number;
  stdout: string;
  stderr: string;
}
/** Runs `launchctl` with these arguments; tests pass a fake. */
export type Launchctl = (args: string[]) => Promise<CommandResult>;
/** Runs `systemctl` or `loginctl` with these arguments; tests pass a fake. */
export type Systemd = (
  command: "systemctl" | "loginctl",
  args: string[],
) => Promise<CommandResult>;

export interface ServiceCommandOptions {
  dataDir: string;
  /** Install only: the job's label, port and public origins. */
  label?: string | undefined;
  port?: number | undefined;
  origins?: readonly string[] | undefined;
  launchctl?: Launchctl;
  /** Where the activation plist goes; `~/Library/LaunchAgents` by default. */
  agentsDir?: string;
  systemd?: Systemd;
  /** Where the activation unit goes; `${XDG_CONFIG_HOME:-~/.config}/systemd/user` by default. */
  unitDir?: string;
  uid?: number;
  platform?: NodeJS.Platform;
  /** The package to stage; by default the one this file was loaded from. */
  packageRoot?: string;
  node?: string;
  /** The PATH the job runs with, so `claude` and `codex` resolve under the service manager. */
  path?: string;
  readyTimeoutMs?: number;
  stopTimeoutMs?: number;
  /** The longest any one launchctl or systemctl call may take; a slower one counts as unknown. */
  launchctlTimeoutMs?: number;
  print?: (line: string) => void;
  /** The IPv6 loopback address serve also listens on; `::1` unless a test needs another. */
  ipv6Loopback?: string;
}

/** What the data directory's plist or unit says the job runs. */
export interface LaunchJob {
  label: string;
  node: string;
  cli: string;
  dataDir: string;
  port: number;
  /** Each written as its own `--origin`, in order. */
  origins: string[];
  path: string;
  stdout: string;
  stderr: string;
}

export const defaultLabel = "local.cab.assistant";
const LABEL =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

const launchctlTimeoutMs = 15_000;
const heldMessage = "service.lock is held";

/** Runs a service manager's tool, found on PATH unless `file` is absolute. */
export function execTool(file: string, args: string[]): Promise<CommandResult> {
  return new Promise((done) =>
    execFile(
      file,
      args,
      { timeout: launchctlTimeoutMs },
      (error, stdout, stderr) =>
        done({
          // A killed or unstartable tool (no numeric exit code) is an unknown result.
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
}

/**
 * What the service manager says about a label: `loaded` and `active` are undefined when it
 * gave no answer, which never counts as stopped or as running.
 */
export interface JobState {
  /** Whether the manager knows the job. */
  loaded: boolean | undefined;
  /** Whether the manager runs, or will restart, the job; false once it is stopped. */
  active: boolean | undefined;
  pid?: number;
  program?: string;
  /** Why the manager gave no answer, when that is known. */
  unknown?: string;
}

/** Runs one manager tool call, giving up as unknown (status -1) at the timeout or the deadline. */
export type Call = (
  tool: string,
  run: () => Promise<CommandResult>,
  deadline?: number,
) => Promise<CommandResult>;

/** One platform's service manager, as the lifecycle in `ServiceCommand` uses it. */
export interface ServiceManager {
  /** What messages call the manager, its tool and the job file. */
  name: string;
  tool: string;
  noun: string;
  /** The data directory's copy of the job file, in `service/`. */
  file: string;
  defaultLabel: string;
  validLabel(label: string): boolean;
  render(job: LaunchJob): string;
  parse(text: string): LaunchJob;
  /** The copy the manager starts at login. */
  activationFile(label: string): string;
  inspect(label: string, deadline?: number): Promise<JobState>;
  /** Asks the manager to start the activation file's job; returns why it refused. */
  launch(label: string, deadline: number): Promise<string | undefined>;
  /** Asks the manager to stop the job; the caller confirms that it stopped. */
  halt(label: string, deadline: number): Promise<void>;
  /** Removes the activation file, once the caller checked it is this data directory's. */
  deactivate(label: string): Promise<void>;
  /** Whether the job starts at boot without a login, or undefined when unknown. */
  linger?(): Promise<boolean | undefined>;
}

function launchd(options: ServiceCommandOptions, call: Call): ServiceManager {
  const launchctl =
    options.launchctl ?? ((args) => execTool("/bin/launchctl", args));
  const run = (args: string[], deadline?: number) =>
    call("launchctl", () => launchctl(args), deadline);
  const uid = options.uid ?? process.getuid!();
  const target = (label: string) => `gui/${uid}/${label}`;
  const activationFile = (label: string) =>
    join(
      options.agentsDir ?? join(homedir(), "Library", "LaunchAgents"),
      `${label}.plist`,
    );
  return {
    name: "launchd",
    tool: "launchctl",
    noun: "plist",
    file: "launchagent.plist",
    defaultLabel,
    validLabel: (label) => LABEL.test(label),
    render: launchAgentPlist,
    parse: parseLaunchAgentPlist,
    activationFile,
    async inspect(label, deadline) {
      const result = await run(["print", target(label)], deadline);
      // 113: launchd has no such service.
      if (result.status === 113) return { loaded: false, active: false };
      if (result.status !== 0) return { loaded: undefined, active: undefined };
      const pid = /^\s*pid = (\d+)$/m.exec(result.stdout)?.[1];
      const program = /^\s*program = (.+)$/m.exec(result.stdout)?.[1];
      // A loaded job counts as active: launchd restarts it until bootout unloads it.
      return {
        loaded: true,
        active: true,
        ...(pid ? { pid: Number(pid) } : {}),
        ...(program ? { program } : {}),
      };
    },
    async launch(label, deadline) {
      const boot = await run(
        ["bootstrap", `gui/${uid}`, activationFile(label)],
        deadline,
      );
      return boot.status === 0
        ? undefined
        : `launchctl bootstrap exited ${boot.status}: ${boot.stderr.trim()}`;
    },
    async halt(label, deadline) {
      await run(["bootout", target(label)], deadline);
    },
    deactivate: (label) => rm(activationFile(label)),
  };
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

/** `serve`'s arguments after the CLI path, shared by the plist and the systemd unit. */
export function serveArgs(job: LaunchJob): string[] {
  return [
    "serve",
    "--data-dir",
    job.dataDir,
    "--port",
    String(job.port),
    ...job.origins.flatMap((origin) => ["--origin", origin]),
  ];
}

/**
 * The origins of `args`, a job's whole argument list as `serveArgs` wrote it after the node and
 * CLI paths, or undefined when it is not one: 9 arguments, then any further `--origin` pairs.
 */
export function parseServeOrigins(args: string[]): string[] | undefined {
  if (args.length < 9 || args.length % 2 === 0 || args[2] !== "serve")
    return undefined;
  const origins: string[] = [];
  for (let i = 7; i < args.length; i += 2) {
    const origin = args[i + 1]!;
    let canonical: URL | undefined;
    try {
      canonical = canonicalLoopbackOrigin(origin);
    } catch {}
    if (args[i] !== "--origin" || !canonical) return undefined;
    origins.push(origin);
  }
  return origins;
}

/** The LaunchAgent plist: `serve` with explicit paths, and PATH as its only environment. */
export function launchAgentPlist(job: LaunchJob): string {
  const string = (value: string) => `<string>${xml(value)}</string>`;
  const args = [job.node, job.cli, ...serveArgs(job)];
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
  const origins = parseServeOrigins(args);
  if (!origins)
    throw new Error("The service plist does not run cab-assistant serve");
  return {
    label: value("Label"),
    node: args[0]!,
    cli: args[1]!,
    dataDir: args[4]!,
    port: Number(args[6]),
    origins,
    path: value("PATH"),
    stdout: value("StandardOutPath"),
    stderr: value("StandardErrorPath"),
  };
}

class ServiceCommand {
  readonly manager: ServiceManager;
  readonly serviceDir: string;
  readonly versionsDir: string;
  readonly jobFile: string;
  readonly failureFile: string;
  readonly print: (line: string) => void;

  constructor(readonly options: ServiceCommandOptions) {
    const call: Call = async (tool, run, deadline = Infinity) => {
      const ms = Math.min(
        options.launchctlTimeoutMs ?? launchctlTimeoutMs,
        deadline - Date.now(),
      );
      const unknown = { status: -1, stdout: "", stderr: `${tool} timed out` };
      if (ms <= 0) return unknown;
      const timer = new AbortController();
      try {
        return await Promise.race([
          run(),
          delay(ms, unknown, { signal: timer.signal, ref: false }),
        ]);
      } finally {
        timer.abort();
      }
    };
    this.manager =
      (options.platform ?? process.platform) === "linux"
        ? systemd({
            systemd:
              options.systemd ?? ((command, args) => execTool(command, args)),
            unitDir: options.unitDir ?? defaultUnitDir(),
            uid: options.uid ?? process.getuid!(),
            call,
          })
        : launchd(options, call);
    this.serviceDir = join(options.dataDir, "service");
    this.versionsDir = join(this.serviceDir, "versions");
    this.jobFile = join(this.serviceDir, this.manager.file);
    this.failureFile = join(this.serviceDir, "last-failure.txt");
    this.print = options.print ?? console.log;
  }

  activationFile(label: string): string {
    return this.manager.activationFile(label);
  }

  async installed(): Promise<LaunchJob | undefined> {
    let text: string;
    try {
      text = await readFile(this.jobFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const job = this.manager.parse(text);
    // Act only on this data directory's own job, never on another holding the same label.
    const activation = await readFile(
      this.activationFile(job.label),
      "utf8",
    ).catch(() => undefined);
    if (activation !== undefined && activation !== text)
      throw new Error(
        `${this.activationFile(job.label)} is not the ${this.manager.noun} this data directory installed; remove or rename one of the two jobs first`,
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
    { label, port, origins }: Pick<LaunchJob, "label" | "port" | "origins">,
  ): LaunchJob {
    const dir = join(this.versionsDir, version);
    const logs = join(this.options.dataDir, "logs");
    return {
      label,
      node: join(dir, "node"),
      cli: join(dir, "package", "dist", "assistant", "server", "cli.js"),
      dataDir: this.options.dataDir,
      port,
      origins,
      path: this.options.path ?? process.env.PATH ?? "/usr/bin:/bin",
      stdout: join(logs, "service.out.log"),
      stderr: join(logs, "service.err.log"),
    };
  }

  /**
   * Writes the data directory's job file by rename, then creates the activation copy without
   * replacing any file there, so a job that claimed the label meanwhile is never overwritten.
   */
  async writeJob(job: LaunchJob): Promise<void> {
    const text = this.manager.render(job);
    await writeAtomic(this.jobFile, text);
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

  /** Removes the activation file only while it is this data directory's own. */
  async removeActivation(label: string): Promise<void> {
    const activation = this.activationFile(label);
    const current = await readFile(activation, "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      },
    );
    if (current === undefined) return;
    if (current !== (await readFile(this.jobFile, "utf8")))
      throw new Error(
        `${activation} now belongs to another job, so it was kept`,
      );
    await this.manager.deactivate(label);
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
    if (!(await portFree(port, "127.0.0.1")) || (await this.ipv6Held(port)))
      throw new Error(`Port ${port} is in use: stop what listens on it first`);
  }

  /** Whether something holds the IPv6 loopback on `port`; never on a host without one. */
  async ipv6Held(port: number): Promise<boolean> {
    return !(await portFree(port, this.options.ipv6Loopback ?? "::1"));
  }

  /** Starts the job and waits for it to serve; returns a diagnostic when it does not. */
  async start(job: LaunchJob): Promise<string | undefined> {
    await mkdir(dirname(job.stderr), { recursive: true, mode: 0o700 });
    const offset = (await stat(job.stderr).catch(() => undefined))?.size ?? 0;
    const failed = async (reason: string) =>
      `${reason}${await tail(job.stderr, offset)}`;
    const timeout = this.options.readyTimeoutMs ?? 60_000;
    const deadline = Date.now() + timeout;
    const refused = await this.manager.launch(job.label, deadline);
    if (refused !== undefined) return failed(refused);
    while (Date.now() < deadline) {
      const { pid } = await this.manager.inspect(job.label, deadline);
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
          (await this.manager.inspect(job.label, deadline)).pid === pid &&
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
   * Stops the job and confirms it stopped: the manager says it is no longer active (launchd:
   * no longer has the label), its last pid is gone, and the data directory's service lock is
   * free. Refuses, changing nothing, when the manager runs the label from outside this data
   * directory.
   */
  async stop(label: string): Promise<boolean> {
    const deadline = Date.now() + (this.options.stopTimeoutMs ?? 30_000);
    const { loaded, pid, program } = await this.manager.inspect(
      label,
      deadline,
    );
    if (loaded && !program?.startsWith(`${this.versionsDir}${sep}`))
      throw new Error(
        `${this.manager.name} runs ${label} from ${program ?? "an unknown program"}, not from ${this.versionsDir}: it is another job, so it was left alone`,
      );
    await this.manager.halt(label, deadline);
    for (;;) {
      if (
        (await this.manager.inspect(label, deadline)).active === false &&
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
    const label = this.options.label ?? this.manager.defaultLabel;
    if (!this.manager.validLabel(label))
      throw new Error(`Invalid label ${label}`);
    const port = this.options.port ?? 8788;
    if (!Number.isInteger(port) || port < 1 || port > 65_535)
      throw new Error(`Invalid port ${this.options.port}`);
    const origins = this.options.origins?.length
      ? [...new Set(this.options.origins)]
      : [new URL(`http://127.0.0.1:${port}`).origin];
    // Refuses what serve would refuse: an origin it does not accept, or two sharing a host.
    servedOrigins(origins, port);
    if (await this.installed())
      throw new Error(
        `A service is already installed for ${this.options.dataDir}: use upgrade, or uninstall first`,
      );
    if (await stat(this.activationFile(label)).catch(() => undefined))
      throw new Error(`${this.activationFile(label)} already exists`);
    const state = await this.manager.inspect(label);
    if (state.loaded !== false)
      throw new Error(
        state.loaded
          ? `${this.manager.name} already has ${label} loaded`
          : `${this.manager.tool} could not say whether ${label} is loaded${state.unknown ? `: ${state.unknown}` : ""}`,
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
    const job = this.job(version, { label, port, origins });
    let failure: string | undefined;
    try {
      await this.writeJob(job);
      failure = await this.start(job);
    } catch (error) {
      failure = (error as Error).message;
    }
    if (failure === undefined) {
      await rm(this.failureFile, { force: true });
      this.print(`Installed ${label} serving ${origins.join(", ")}`);
      await this.lingerHint();
      return;
    }
    if (!(await this.stop(label))) {
      await this.removeActivation(label).catch(() => {});
      await this.fail(
        `Install failed and the service could not be confirmed stopped; run cab-assistant service uninstall: ${failure}`,
      );
    }
    // The job file goes last, so a crash part-way leaves it for uninstall to find.
    await this.removeActivation(label);
    await rm(join(this.versionsDir, version), { recursive: true, force: true });
    await rm(this.jobFile, { force: true });
    throw new Error(`Install failed and was undone: ${failure}`);
  }

  async status(): Promise<void> {
    const job = await this.installed();
    const failure = await readFile(this.failureFile, "utf8").catch(() => "");
    if (!job) this.print("Installed: no");
    else {
      const state = await this.manager.inspect(job.label);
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
      if (this.manager.linger) {
        const linger = await this.manager.linger();
        this.print(
          `Starts at boot without login: ${linger === undefined ? "unknown" : linger ? "yes" : "no"}`,
        );
      }
      this.print(
        `Running: ${state.pid !== undefined ? `yes, pid ${state.pid}` : state.loaded ? "loaded, not running" : state.loaded === false ? "no" : `unknown (${state.unknown ?? `${this.manager.tool} gave no answer`})`}`,
      );
      this.print(`Version: ${version} (${basename(dirname(job.node))})`);
      this.print(`URL: ${job.origins.join(", ")}`);
    }
    if (failure) this.print(`Last failure: ${failure.trimEnd()}`);
  }

  async upgrade(): Promise<void> {
    const old = await this.installed();
    if (!old)
      throw new Error(
        `No service is installed for ${this.options.dataDir}: run cab-assistant service install`,
      );
    // An earlier version accepted origins this one refuses; refuse before anything stops.
    try {
      servedOrigins(old.origins, old.port);
    } catch (error) {
      throw new Error(
        `${(error as Error).message}. The installed service keeps running unchanged; to upgrade, run cab-assistant service uninstall, then service install again without that origin`,
      );
    }
    // The running job holds 127.0.0.1, so only it can also hold [::1] as cab-assistant: earlier
    // versions never bind [::1], and a later one could not start alongside it on this port.
    // shortcut: a foreign server answering 200 JSON at /api/session on [::1] passes and is caught
    // only after the stop, by assertFree; compare the [::1] holder's pid once that is portable.
    if ((await this.ipv6Held(old.port)) && !(await this.answersOnIpv6(old)))
      throw new Error(
        `Port ${old.port} is in use: stop what listens on it first`,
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
    // From here every state has no activation or one matching the data directory's job file,
    // whose version is fully staged; any failure leaves the job stopped.
    let failure: string | undefined;
    try {
      await this.removeActivation(old.label);
      await this.assertFree(job.port);
      await this.writeJob(job);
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
    this.print(
      `Upgraded ${job.label} to ${version}, serving ${job.origins.join(", ")}`,
    );
    if (kept.length)
      this.print(
        `Could not remove the old staged ${kept.join(", ")}; the next upgrade or uninstall removes it`,
      );
    await this.lingerHint();
  }

  /** Whether the job runs and something answers its session API on the IPv6 loopback. */
  async answersOnIpv6(job: LaunchJob): Promise<boolean> {
    if ((await this.manager.inspect(job.label)).pid === undefined) return false;
    // serve refuses Host [::1], so ask over the [::1] socket as localhost, which it accepts.
    return new Promise((done) => {
      const asked = request(
        {
          host: this.options.ipv6Loopback ?? "::1",
          port: job.port,
          path: "/api/session",
          headers: { host: `localhost:${job.port}` },
          agent: false,
          timeout: 2000,
        },
        (response) => {
          response.resume();
          done(
            response.statusCode === 200 &&
              !!response.headers["content-type"]?.includes("application/json"),
          );
        },
      );
      asked.on("timeout", () => asked.destroy());
      asked.on("error", () => done(false));
      asked.end();
    });
  }

  /** Says how to keep a systemd user service running without a login, when it would not. */
  async lingerHint(): Promise<void> {
    if ((await this.manager.linger?.()) === false)
      this.print(
        "It runs only while you are logged in: run loginctl enable-linger (it may need sudo) to start it at boot and keep it running after you log out",
      );
  }

  async uninstall(): Promise<void> {
    const found = await this.installed();
    if (!found) {
      // Sweep staged copies an interrupted install left without a job file.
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
    await rm(this.jobFile, { force: true });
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

/** Errors binding the IPv6 loopback that mean the host has none, so nothing can hold it. */
const NO_IPV6 = new Set(["EADDRNOTAVAIL", "EAFNOSUPPORT"]);

async function portFree(port: number, host: string): Promise<boolean> {
  const server = createServer();
  return new Promise((done) => {
    server.once("error", (error: NodeJS.ErrnoException) =>
      done(host !== "127.0.0.1" && NO_IPV6.has(error.code ?? "")),
    );
    server.listen(port, host, () => server.close(() => done(true)));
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
export const servicePlatforms: NodeJS.Platform[] = ["darwin", "linux"];

/**
 * The job `cab-assistant service install` wrote for this data directory: undefined when
 * there is none, and `job` undefined when its file cannot be read back.
 */
export async function installedJob(
  dataDir: string,
  platform: NodeJS.Platform,
): Promise<{ job: LaunchJob | undefined } | undefined> {
  if (!servicePlatforms.includes(platform)) return undefined;
  const { jobFile, manager } = new ServiceCommand({ dataDir, platform });
  const text = await readFile(jobFile, "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  try {
    return { job: manager.parse(text) };
  } catch {
    return { job: undefined };
  }
}

/** Runs `cab-assistant service <action>`; returns the exit code. */
export async function serviceCommand(
  action: string,
  options: ServiceCommandOptions,
): Promise<number> {
  if (!servicePlatforms.includes(options.platform ?? process.platform)) {
    console.error("cab-assistant service runs on macOS and Linux only");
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
