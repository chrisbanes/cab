import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type {
  Call,
  JobState,
  LaunchJob,
  ServiceManager,
  Systemd,
} from "./service-install.js";

export const defaultUnit = "cab-assistant";
const UNIT = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const noManager =
  "no systemd user manager for this login: see docs/operations/assistant-service-linux.md (loginctl enable-linger)";

/** `${XDG_CONFIG_HOME:-~/.config}/systemd/user`, where `systemctl --user` finds the operator's units. */
export function defaultUnitDir(): string {
  const config = process.env.XDG_CONFIG_HOME;
  return join(
    config && isAbsolute(config) ? config : join(homedir(), ".config"),
    "systemd",
    "user",
  );
}

/** A unit value with no control character, and `%` escaped from specifier expansion. */
function plain(value: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it rejects
  if (/[\u0000-\u001f\u007f]/.test(value))
    throw new Error(
      `A systemd unit value has a control character: ${JSON.stringify(value)}`,
    );
  return value.replaceAll("%", "%%");
}

/** One double-quoted word; `$` is doubled only where systemd expands variables (ExecStart). */
function quoted(value: string, dollar: boolean): string {
  const text = plain(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  return `"${dollar ? text.replaceAll("$", () => "$$") : text}"`;
}

function unquoted(word: string, dollar: boolean): string {
  return (dollar ? word.replaceAll("$$", () => "$") : word)
    .replace(/\\(.)/g, "$1")
    .replaceAll("%%", "%");
}

/** A log path for `append:`, which cannot be quoted. */
function logPath(value: string): string {
  if (/\s/.test(value))
    throw new Error(
      `A systemd unit cannot log to a path with whitespace: ${JSON.stringify(value)}`,
    );
  return plain(value);
}

/** The `systemd --user` unit: `serve` with explicit paths, and PATH as its only environment. */
export function systemdUnit(job: LaunchJob): string {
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
  if (!UNIT.test(job.label)) throw new Error(`Invalid unit name ${job.label}`);
  return `[Unit]
Description=cab-assistant (${plain(job.dataDir)})

[Service]
Type=simple
SyslogIdentifier=${job.label}
ExecStart=${args.map((arg) => quoted(arg, true)).join(" ")}
Environment=${quoted(`PATH=${job.path}`, false)}
Restart=on-failure
StandardOutput=append:${logPath(job.stdout)}
StandardError=append:${logPath(job.stderr)}

[Install]
WantedBy=default.target
`;
}

/** Reads back a unit `systemdUnit` wrote. */
export function parseSystemdUnit(text: string): LaunchJob {
  const value = (key: string) => {
    const match = new RegExp(`^${key}=(.*)$`, "m").exec(text);
    if (!match) throw new Error(`The service unit has no ${key}`);
    return match[1]!;
  };
  const words = (line: string, dollar: boolean) =>
    [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) =>
      unquoted(match[1]!, dollar),
    );
  const args = words(value("ExecStart"), true);
  if (args.length !== 9 || args[2] !== "serve")
    throw new Error("The service unit does not run cab-assistant serve");
  const [environment] = words(value("Environment"), false);
  if (!environment?.startsWith("PATH="))
    throw new Error("The service unit has no PATH");
  const log = (key: string) => {
    const match = /^append:(.*)$/.exec(value(key));
    if (!match) throw new Error(`The service unit's ${key} is not a log file`);
    return match[1]!.replaceAll("%%", "%");
  };
  return {
    label: value("SyslogIdentifier"),
    node: args[0]!,
    cli: args[1]!,
    dataDir: args[4]!,
    port: Number(args[6]),
    origin: args[8]!,
    path: environment.slice("PATH=".length),
    stdout: log("StandardOutput"),
    stderr: log("StandardError"),
  };
}

/** The `systemd --user` manager: `<label>.service` in `unitDir`, driven by `systemctl --user`. */
export function systemd({
  systemd: run,
  unitDir,
  uid,
  call,
}: {
  systemd: Systemd;
  unitDir: string;
  uid: number;
  call: Call;
}): ServiceManager {
  const unit = (label: string) => `${label}.service`;
  const systemctl = (args: string[], deadline?: number) =>
    call("systemctl", () => run("systemctl", ["--user", ...args]), deadline);
  /** Runs systemctl; returns why it failed. */
  const must = async (args: string[], deadline?: number) => {
    const result = await systemctl(args, deadline);
    return result.status === 0
      ? undefined
      : `systemctl --user ${args.join(" ")} exited ${result.status}: ${result.stderr.trim()}`;
  };
  const activationFile = (label: string) => join(unitDir, unit(label));
  return {
    name: "systemd",
    tool: "systemctl",
    noun: "unit file",
    file: "cab-assistant.service",
    defaultLabel: defaultUnit,
    validLabel: (label) =>
      UNIT.test(label) && !label.endsWith(".service") && label.length <= 200,
    render: systemdUnit,
    parse: parseSystemdUnit,
    activationFile,
    async inspect(label, deadline): Promise<JobState> {
      const result = await systemctl(
        [
          "show",
          unit(label),
          "--property=LoadState,ActiveState,MainPID,ExecStart",
        ],
        deadline,
      );
      const field = (key: string) =>
        new RegExp(`^${key}=(.*)$`, "m").exec(result.stdout)?.[1];
      const load = field("LoadState");
      const active = field("ActiveState");
      if (result.status !== 0 || !load || !active)
        return {
          loaded: undefined,
          active: undefined,
          // systemctl --user without a reachable user manager or bus.
          ...(/Failed to connect to|\$XDG_RUNTIME_DIR|No medium found/.test(
            result.stderr,
          )
            ? { unknown: noManager }
            : {}),
        };
      if (load === "not-found") return { loaded: false, active: false };
      const pid = Number(field("MainPID"));
      const program = /\bpath=(.+?) ;/.exec(field("ExecStart") ?? "")?.[1];
      return {
        loaded: true,
        active: active !== "inactive" && active !== "failed",
        ...(pid > 0 ? { pid } : {}),
        ...(program ? { program } : {}),
      };
    },
    async launch(label, deadline) {
      return (
        (await must(["daemon-reload"], deadline)) ??
        (await must(["enable", "--now", unit(label)], deadline))
      );
    },
    async halt(label, deadline) {
      await systemctl(["stop", unit(label)], deadline);
    },
    async deactivate(label) {
      const disable = await must(["disable", unit(label)]);
      if (disable) throw new Error(disable);
      await rm(activationFile(label));
      const reload = await must(["daemon-reload"]);
      if (reload) throw new Error(reload);
    },
    async linger() {
      const result = await call("loginctl", () =>
        run("loginctl", [
          "show-user",
          String(uid),
          "--property=Linger",
          "--value",
        ]),
      );
      const value = result.stdout.trim();
      return result.status === 0 && (value === "yes" || value === "no")
        ? value === "yes"
        : undefined;
    },
  };
}
