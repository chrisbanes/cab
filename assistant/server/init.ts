import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  link,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { renderUnicodeCompact } from "uqr";
import { PasswordAuth } from "./auth.js";
import { CredentialStore } from "./credentials.js";
import type { Database } from "./db.js";
import { resolveOnPath } from "./executable.js";
import {
  type McpClient,
  mcpClients,
  mcpSetup,
  shellWord,
} from "./mcp-setup.js";
import {
  askDecision,
  OutsideClientError,
  outsideAsk,
} from "./outside-client.js";
import { CREDENTIAL_TOKEN_PATTERN, canonicalTimeZone } from "./contracts.js";
import type { Agent } from "./runtime.js";
import { configSchema } from "./service.js";
import { parseLaunchAgentPlist, serviceCommand } from "./service-install.js";
import {
  missingDomains,
  missingDomainsNote,
  parseWatchFile,
  readStarters,
} from "./watch-file.js";
import { importWatch } from "./watches.js";

type RuntimeName = Agent["runtime"];

/** A terminal input: raw mode is available when it is a TTY. */
export interface TtyInput extends Readable {
  setRawMode?(mode: boolean): unknown;
}

export interface InitOptions {
  dataDir: string;
  port: number;
  /** The public https origin, when the operator gave one. */
  origin?: string | undefined;
  runtime?: RuntimeName | undefined;
  model?: string | undefined;
  installService: boolean;
  starter?: string | undefined;
  sample: boolean;
  /** Weekday check-in times as `HH:MM,HH:MM`, or `none` to remove them; asked for when interactive and absent. */
  checkIns?: string | undefined;
  /** The MCP clients to connect; offered one by one when interactive and absent. */
  connect?: McpClient[] | undefined;
  /** Prompts only when true; otherwise every choice comes from the flags and `input` is the password. */
  interactive: boolean;
  input: TtyInput;
  output: Writable;
  error: Writable;
  /** Runs `use` on the data directory's database. */
  database: <T>(use: (db: Database) => T) => Promise<T>;
  /** The bundled starter watch files; by default the package's own. */
  starters?: () => Promise<{ id: string; file: string }[]>;
  platform?: NodeJS.Platform;
}

const login: Record<
  RuntimeName,
  { status: string[]; hint: string; signedIn: (r: Probe) => boolean }
> = {
  claude: {
    status: ["auth", "status", "--json"],
    hint: "claude auth login",
    // Only `loggedIn` is read; the rest of the output is never kept.
    signedIn: (r) => {
      try {
        return (
          (JSON.parse(r.stdout) as { loggedIn?: unknown }).loggedIn === true
        );
      } catch {
        return false;
      }
    },
  },
  codex: {
    status: ["login", "status"],
    hint: "codex login",
    signedIn: (r) => r.status === 0,
  },
};
const runtimes = Object.keys(login) as RuntimeName[];

interface Probe {
  status: number | null;
  stdout: string;
}

/** Runs a command that may hang: stdin and stderr closed, killed at `timeoutMs`. */
function probe(
  file: string,
  args: string[],
  timeoutMs: number,
): Promise<Probe> {
  return new Promise((resolve) => {
    let stdout = "";
    let done = false;
    const finish = (status: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(backstop);
      resolve({ status, stdout });
    };
    const child = spawn(file, args, {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: timeoutMs,
    });
    // A grandchild holding the pipe open must not hold init open.
    const backstop = setTimeout(() => {
      // The timeout's SIGTERM can be ignored.
      child.kill("SIGKILL");
      child.stdout.destroy();
      finish(null);
    }, timeoutMs + 1000);
    child.stdout.on("data", (chunk) => {
      if (stdout.length < 1 << 20) stdout += chunk;
    });
    child.on("error", () => finish(null));
    child.on("close", (status) => finish(status));
  });
}

export class InitAbort extends Error {}

/** Line prompts on a raw-mode terminal; `mask` echoes nothing. Input arriving early is kept for later prompts. */
export class Prompter {
  private chars: string[] = [];
  private wake: (() => void) | undefined;
  private ended = false;
  private readonly onData = (chunk: string | Buffer) => {
    this.chars.push(...Array.from(String(chunk)));
    this.wake?.();
  };
  private readonly onEnd = () => {
    this.ended = true;
    this.wake?.();
  };

  constructor(
    private readonly input: TtyInput,
    private readonly output: Writable,
  ) {
    input.setEncoding("utf8");
    input.on("data", this.onData);
    input.on("end", this.onEnd);
    input.resume();
  }

  close() {
    this.input.off("data", this.onData);
    this.input.off("end", this.onEnd);
    this.input.setRawMode?.(false);
    this.input.pause();
  }

  private async next(): Promise<string> {
    while (!this.chars.length) {
      if (this.ended) throw new InitAbort();
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
    return this.chars.shift()!;
  }

  /** Raw mode only while a prompt reads, so Ctrl-C interrupts everything else init does. */
  async line(question: string, mask = false): Promise<string> {
    this.input.setRawMode?.(true);
    try {
      return await this.read(question, mask);
    } finally {
      this.input.setRawMode?.(false);
    }
  }

  private async read(question: string, mask: boolean): Promise<string> {
    this.output.write(`${question} `);
    let text = "";
    for (;;) {
      const c = await this.next();
      if (c === "\r" || c === "\n") {
        if (c === "\r" && this.chars[0] === "\n") this.chars.shift();
        this.output.write("\n");
        return text;
      }
      if (c === "\x03" || (c === "\x04" && !text)) {
        this.output.write("\n");
        throw new InitAbort();
      }
      if (c === "\x7f" || c === "\b") {
        if (text) {
          text = text.slice(0, -1);
          if (!mask) this.output.write("\b \b");
        }
      } else if (c === "\x1b") {
        // Swallow an arrow-key style escape sequence.
        if (this.chars[0] === "[") {
          this.chars.shift();
          while (this.chars.length && !/[@-~]/.test(this.chars.shift()!)) {}
        }
      } else if (c >= " ") {
        text += c;
        if (!mask) this.output.write(c);
      }
    }
  }

  async confirm(question: string, fallback: boolean): Promise<boolean> {
    const answer = (
      await this.line(`${question} [${fallback ? "Y/n" : "y/N"}]`)
    ).trim();
    return answer ? /^y/i.test(answer) : fallback;
  }

  async choice<T extends string>(
    question: string,
    options: readonly T[],
    fallback: T,
  ): Promise<T> {
    const answer = (
      await this.line(`${question} (${options.join("/")}) [${fallback}]`)
    ).trim();
    return options.find((o) => o === answer) ?? fallback;
  }

  /** A new password, entered twice. */
  async newPassword(): Promise<string> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const first = await this.line("New sign-in password:", true);
      if (!first) {
        this.output.write("The password cannot be empty.\n");
        continue;
      }
      if (first === (await this.line("Repeat it:", true))) return first;
      this.output.write("The passwords differ.\n");
    }
    throw new Error("No matching password entered");
  }
}

/** All of `input` as text, minus one final line break: the password `password` and `init` read. */
export async function readText(input: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks)
    .toString("utf8")
    .replace(/\r?\n$/, "");
}

type ConfigRead =
  | { config: Record<string, unknown> & { agent?: Agent }; exists: boolean }
  | { problem: string };

/** The data directory's config, validated; a problem names paths and rules, never values. */
async function readConfig(file: string): Promise<ConfigRead> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { config: {}, exists: false };
    return { problem: "config.json cannot be read" };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { problem: "config.json is not valid JSON" };
  }
  const parsed = configSchema.safeParse(json);
  if (!parsed.success)
    return {
      problem: `config.json is invalid:\n${parsed.error.issues
        .slice(0, 5)
        .map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("\n")}`,
    };
  return {
    config: json as Record<string, unknown> & { agent?: Agent },
    exists: true,
  };
}

/** Writes `text` to `file` as mode 0600 through a temporary file in the same directory; with `replace` false, an existing `file` is an EEXIST error. */
async function writeAtomic(
  file: string,
  text: string,
  replace = true,
): Promise<void> {
  const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await (replace ? rename : link)(temp, file);
  } finally {
    // Best effort: once the file is in place, a leftover temp name must not fail the write.
    await rm(temp, { force: true }).catch(() => {});
  }
}

/** The tailscale DNS name when it is installed and signed in. */
async function tailscaleName(): Promise<string | undefined> {
  const exe = await resolveOnPath("tailscale").catch(() => undefined);
  if (!exe) return undefined;
  const result = await probe(exe, ["status", "--json"], 5000);
  try {
    const status = JSON.parse(result.stdout) as {
      BackendState?: unknown;
      Self?: { DNSName?: unknown };
    };
    const name = status.Self?.DNSName;
    if (
      status.BackendState === "Running" &&
      typeof name === "string" &&
      /^[a-z0-9-]+(\.[a-z0-9-]+)+\.?$/i.test(name)
    )
      return name.replace(/\.$/, "").toLowerCase();
  } catch {
    // Unreadable counts as not signed in.
  }
  return undefined;
}

/** Whether cab-assistant answers at `url`: the check service install's readiness uses. */
async function reachable(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url}/api/session`, {
      signal: AbortSignal.timeout(2000),
    });
    return (
      response.status === 200 &&
      response.headers.get("content-type")?.includes("application/json") ===
        true
    );
  } catch {
    return false;
  }
}

const defaultCheckIns = ["08:30", "13:00", "17:30"];

/** Comma-separated weekday check-in times, or the reason `config.json`'s schema refuses them. */
function parseCheckIns(text: string): string[] | { problem: string } {
  const weekdays = text.split(",").map((time) => time.trim());
  const parsed = configSchema.safeParse({
    attention: { checkIns: { weekdays } },
  });
  if (parsed.success) return weekdays;
  const issue = parsed.error.issues[0]!;
  const at = issue.path[3];
  return {
    problem: `Check-ins: ${typeof at === "number" ? `${JSON.stringify(weekdays[at])} ` : ""}${issue.message}.`,
  };
}

/** Asks for weekday check-in times: new times, null to remove them, undefined to leave them. */
async function askCheckIns(
  prompter: Prompter,
  existing: { weekdays: string[]; timeZone?: string | undefined } | undefined,
  zone: string,
  out: (line?: string) => void,
): Promise<string[] | null | undefined> {
  const question = existing
    ? `Check-ins: weekdays ${existing.weekdays.join(", ")} in ${existing.timeZone ?? zone}. New times, Enter to keep, or "none" for the interval:`
    : `Weekday check-in times in ${zone} (HH:MM, comma-separated; Enter for ${defaultCheckIns.join(", ")}; "skip" for none):`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const answer = (await prompter.line(question)).trim();
    if (!answer) return existing ? undefined : defaultCheckIns;
    if (/^(none|skip)$/i.test(answer)) return existing ? null : undefined;
    const times = parseCheckIns(answer);
    if (Array.isArray(times)) return times;
    out(times.problem);
  }
  out(
    existing
      ? "Kept the check-ins."
      : "No check-ins set; cab uses the check interval.",
  );
  return undefined;
}

/** `cab-assistant init`: returns the exit code. */
export async function runInit(options: InitOptions): Promise<number> {
  const out = (line = "") => options.output.write(`${line}\n`);
  const fail = (message: string) => {
    options.error.write(`${message}\n`);
    return 1;
  };
  const prompter = options.interactive
    ? new Prompter(options.input, options.output)
    : undefined;
  try {
    return await init(options, out, fail, prompter);
  } catch (error) {
    if (error instanceof InitAbort) {
      out("Cancelled.");
      return 130;
    }
    throw error;
  } finally {
    prompter?.close();
  }
}

async function init(
  options: InitOptions,
  out: (line?: string) => void,
  fail: (message: string) => number,
  prompter: Prompter | undefined,
): Promise<number> {
  const { dataDir, port } = options;
  const configFile = join(dataDir, "config.json");
  const authFile = join(dataDir, "auth.json");
  const platform = options.platform ?? process.platform;
  let failed = false;

  // Decide everything that can stop init before writing anything.
  const current = await readConfig(configFile);
  if ("problem" in current)
    return fail(
      `${current.problem}\nFix it, then run init again; it was not changed.`,
    );
  const existing = current.config.agent;

  // A package without readable starters still runs init.
  const starters = await (
    options.starters ?? (async () => (await readStarters()).starters)
  )().catch(() => []);
  const starterIds = starters.map((s) => s.id);
  if (options.starter && !starterIds.includes(options.starter))
    return fail(
      starters.length
        ? `No bundled starter ${options.starter}; available: ${starterIds.join(", ")}`
        : `No bundled starter ${options.starter}: there are no bundled starters`,
    );
  // New weekday times, null to remove them, undefined to leave `attention.checkIns` alone.
  let weekdays: string[] | null | undefined;
  if (options.checkIns !== undefined) {
    if (options.checkIns.trim() === "none") weekdays = null;
    else {
      const times = parseCheckIns(options.checkIns);
      if (!Array.isArray(times)) return fail(times.problem);
      weekdays = times;
    }
  }
  const existingCheckIns = configSchema.parse(current.config).attention
    ?.checkIns;
  // A host zone without an IANA name is left out, so serve uses the system zone.
  const zone = canonicalTimeZone(
    Intl.DateTimeFormat().resolvedOptions().timeZone,
  );

  const state = {} as Record<
    RuntimeName,
    "missing" | "signed out" | "signed in"
  >;
  for (const name of runtimes) {
    const exe = await resolveOnPath(name).catch(() => undefined);
    state[name] = !exe
      ? "missing"
      : login[name].signedIn(await probe(exe, login[name].status, 10_000))
        ? "signed in"
        : "signed out";
    out(
      `${name}: ${state[name] === "missing" ? "not found on PATH" : state[name]}`,
    );
  }
  const signedIn = runtimes.filter((n) => state[n] === "signed in");
  let choice: RuntimeName;
  if (options.runtime) {
    choice = options.runtime;
    if (state[choice] !== "signed in")
      out(
        `Warning: ${choice} is ${state[choice]}; run \`${login[choice].hint}\` before starting tasks.`,
      );
  } else if (existing && signedIn.includes(existing.runtime)) {
    choice = existing.runtime;
  } else if (signedIn.length === 1) {
    choice = signedIn[0]!;
  } else if (signedIn.length > 1) {
    choice = prompter
      ? await prompter.choice(
          "Which agent runs your tasks?",
          signedIn,
          "claude",
        )
      : "claude";
  } else {
    for (const name of runtimes)
      if (state[name] === "signed out")
        options.error.write(`Sign ${name} in with: ${login[name].hint}\n`);
    return fail(
      state.claude === "missing" && state.codex === "missing"
        ? "Neither claude nor codex is on PATH: install one, sign in, then run init again."
        : "Sign in to a runtime, then run init again. An API key works too: see docs/init.md.",
    );
  }

  let agent: Agent = { runtime: choice };
  if (existing?.runtime === choice) agent = existing;
  else if (existing) {
    const replace = options.runtime
      ? true
      : prompter
        ? await prompter.confirm(
            `config.json names ${existing.runtime}; replace it with ${choice}?`,
            false,
          )
        : false;
    agent = replace ? { runtime: choice } : existing;
  }
  if (options.model) agent = { ...agent, model: options.model };
  if (weekdays === undefined && prompter)
    weekdays = await askCheckIns(
      prompter,
      existingCheckIns,
      zone ?? "the system time zone",
      out,
    );
  /** `base` with init's own changes: the agent and the check-in times. */
  const withChanges = (base: Record<string, unknown>) => {
    const next: Record<string, unknown> = { ...base, agent };
    if (weekdays === undefined) return next;
    const attention: Record<string, unknown> = {
      ...(base.attention as object | undefined),
    };
    if (weekdays)
      attention.checkIns = {
        ...(attention.checkIns as object | undefined),
        weekdays,
        timeZone: zone,
      };
    else delete attention.checkIns;
    if (Object.keys(attention).length) next.attention = attention;
    else delete next.attention;
    return next;
  };
  configSchema.parse(withChanges(current.config));

  const hasAuth = await stat(authFile).then(
    () => true,
    () => false,
  );
  let password: string | undefined;
  if (prompter) {
    if (
      !hasAuth ||
      (await prompter.confirm("Change the sign-in password?", false))
    )
      password = await prompter.newPassword();
  } else {
    password = (await readText(options.input)) || undefined;
    if (!password && !hasAuth)
      return fail(
        "No password on stdin and none is set: pipe one in, such as `printf '%s' \"$PASSWORD\" | cab-assistant init`.",
      );
  }

  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  // Re-read, so edits made while init asked survive: only init's own changes are applied.
  const fresh = await readConfig(configFile);
  if ("problem" in fresh)
    return fail(
      `${fresh.problem}\nFix it, then run init again; it was not changed.`,
    );
  const config = withChanges(fresh.config);
  configSchema.parse(config);
  if (JSON.stringify(config) === JSON.stringify(fresh.config) && fresh.exists)
    out(`config.json already names ${agent.runtime}.`);
  else {
    await writeAtomic(configFile, `${JSON.stringify(config, null, 2)}\n`);
    out(
      `Wrote config.json: agent ${agent.runtime}${agent.model ? ` (${agent.model})` : ""}.`,
    );
  }
  if (weekdays)
    out(
      `Check-ins: weekdays ${weekdays.join(", ")} in ${zone ?? "the system time zone (this host's zone has no IANA name)"}.`,
    );
  else if (weekdays === null && existingCheckIns)
    out("Removed check-ins; cab uses the check interval.");
  if (password) {
    // initialize() never replaces a file, so stage the record and rename it into place.
    const staged = `${authFile}.${randomBytes(6).toString("hex")}.new`;
    try {
      await PasswordAuth.initialize(staged, password);
      await rename(staged, authFile);
    } catch (error) {
      await rm(staged, { force: true });
      throw error;
    }
    out(
      hasAuth
        ? "Changed the sign-in password; restart a running service to apply it."
        : "Set the sign-in password.",
    );
  } else out("Kept the existing sign-in password.");

  // The plist `cab-assistant service install` writes; install refuses to run over it.
  const plist =
    platform === "darwin"
      ? await readFile(
          join(dataDir, "service", "launchagent.plist"),
          "utf8",
        ).catch(() => undefined)
      : undefined;
  let job: ReturnType<typeof parseLaunchAgentPlist> | undefined;
  try {
    job = plist === undefined ? undefined : parseLaunchAgentPlist(plist);
  } catch {
    // An unreadable plist leaves the sign-in address unknown.
  }

  // Phone access.
  let origin = options.origin;
  let viaTailscale = false;
  // An installed service only accepts its own address, so that is the one to open.
  if (plist !== undefined)
    out(
      job
        ? `Phone URL: ${job.origin}, the installed service's address.`
        : "Phone URL: the address `cab-assistant service status` shows.",
    );
  else if (origin) out(`Phone URL: ${origin}`);
  else {
    const name = await tailscaleName();
    if (name) {
      origin = `https://${name}`;
      viaTailscale = true;
      out("Tailscale is signed in. Give this machine a private HTTPS address:");
      out(`  tailscale serve --bg http://127.0.0.1:${port}`);
      out(`Then open ${origin} on your phone, or scan:`);
      out(renderUnicodeCompact(origin));
    } else {
      out(
        "Phone access needs HTTPS, and Tailscale is not installed or not signed in (the macOS app's CLI is /Applications/Tailscale.app/Contents/MacOS/Tailscale).",
      );
      out(
        `Put an HTTPS proxy in front of http://127.0.0.1:${port}, for example \`tailscale serve --bg http://127.0.0.1:${port}\` or Caddy.`,
      );
      out(
        "Then run `cab-assistant serve --origin https://YOUR-HOST` (or `init --origin`) so sign-in accepts that address.",
      );
    }
  }

  // Service.
  const serve = `cab-assistant serve${port === 8788 ? "" : ` --port ${port}`}${origin ? ` --origin ${origin}` : ""}`;
  let installed = false;
  if (platform !== "darwin") {
    out(`Background service is macOS only. Run: ${serve}`);
  } else if (plist !== undefined) {
    out(
      "Service already installed for this data directory: see `cab-assistant service status`, or `service upgrade` to move it to this package.",
    );
  } else if (
    options.installService ||
    (prompter &&
      (await prompter.confirm(
        "Install cab-assistant as a background service?",
        true,
      )))
  ) {
    try {
      installed =
        (await serviceCommand("install", {
          dataDir,
          port,
          origin,
          print: out,
        })) === 0;
    } catch (error) {
      out(
        `Service install failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!installed) {
      failed = true;
      out(`Run it yourself instead: ${serve}`);
    }
  } else out(`Not installed as a service. Run: ${serve}`);

  // MCP clients, at the address the sample decision uses.
  const url = `http://127.0.0.1:${job?.port ?? port}`;
  for (const client of Object.keys(mcpClients) as McpClient[]) {
    if (
      !(options.connect
        ? options.connect.includes(client)
        : prompter &&
          (await prompter.confirm(
            `Connect ${mcpClients[client]} to cab (cab-assistant mcp)?`,
            state[client] !== "missing",
          )))
    )
      continue;
    try {
      await connect(options, client, url, out);
    } catch (error) {
      failed = true;
      out(
        `Could not connect ${mcpClients[client]}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // Starter watch.
  if (!starters.length) out("No bundled starters.");
  else {
    const picked =
      options.starter ??
      (prompter
        ? await prompter
            .choice("Import a starter watch?", ["none", ...starterIds], "none")
            .then((c) => (c === "none" ? undefined : c))
        : undefined);
    if (picked) {
      try {
        const watch = parseWatchFile(
          starters.find((s) => s.id === picked)!.file,
        );
        const result = await options.database((db) =>
          db
            .prepare(
              "SELECT 1 FROM watches w JOIN threads t ON t.id = w.homeThreadId WHERE t.title = ? AND w.state != 'removed'",
            )
            .get(watch.name)
            ? undefined
            : importWatch(db, watch, { active: false, now: Date.now() }),
        );
        out(
          result
            ? `Imported starter ${picked} as watch ${result.watchId} (paused).`
            : `Starter ${picked} is already imported.`,
        );
        if (result && watch.requires?.length)
          out(`Requires: ${watch.requires.join(", ")}`);
        const { network } = configSchema.parse(config);
        const allowed = network?.allowedDomains ?? [];
        const missing = missingDomains(watch, allowed);
        if (
          missing.length &&
          prompter &&
          (await prompter.confirm(
            `Add ${missing.join(", ")} to config.json's network.allowedDomains so runs can reach them?`,
            false,
          ))
        ) {
          const widened = {
            ...config,
            network: { ...network, allowedDomains: [...allowed, ...missing] },
          };
          configSchema.parse(widened);
          await writeAtomic(
            configFile,
            `${JSON.stringify(widened, null, 2)}\n`,
          );
          out(
            `Added ${missing.join(", ")} to config.json's network.allowedDomains.`,
          );
        } else if (missing.length) out(missingDomainsNote(missing));
      } catch (error) {
        failed = true;
        out(
          `Could not import starter ${picked}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else
      out(
        `Starters available: ${starterIds.join(", ")} (init --starter NAME).`,
      );
  }

  // Sample decision.
  // The address the service actually runs on: an installed service's own, never a recomputed one.
  const signIn = plist === undefined ? (origin ?? url) : job?.origin;
  if (await reachable(url)) {
    if (
      options.sample ||
      (prompter &&
        (await prompter.confirm("Send a sample decision to Today?", true)))
    ) {
      try {
        await sendSample(options, url);
        out(
          `Sent a sample decision: open ${signIn ?? "the address `cab-assistant service status` shows"} to answer it in Today.`,
        );
      } catch (error) {
        failed = true;
        out(
          `Sample decision failed: ${error instanceof OutsideClientError || error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  } else
    out(
      `The service is not answering at ${url}. Once it runs, try a decision: cab-assistant credential issue --name me --scope read-write, then CAB_ASSISTANT_TOKEN=… cab-assistant ask "Is Today working?" --option "Yes=Nothing changes".`,
    );

  if (!signIn)
    out("Sign in at the address `cab-assistant service status` shows.");
  else
    out(
      `Sign in at ${signIn}${viaTailscale && plist === undefined ? " once the tailscale serve command above is running" : ""}${signIn === url ? "" : `; ${url} is refused under this origin`}.`,
    );
  return failed ? 1 : 0;
}

/** Gives `client` a read-write credential in its own token file, unless it has one, and prints its setup. */
async function connect(
  options: InitOptions,
  client: McpClient,
  url: string,
  out: (line?: string) => void,
): Promise<void> {
  const name = mcpClients[client];
  const dir = join(options.dataDir, "tokens");
  const file = join(dir, `${client}.token`);
  const held = await readFile(file, "utf8").catch(
    (error: NodeJS.ErrnoException) =>
      error.code === "ENOENT" || error.code === "ENOTDIR"
        ? undefined
        : Promise.reject(error),
  );
  if (held === undefined) {
    // Before issuing, so a path that cannot hold the file leaves no credential behind.
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const issued = await options.database((db) => {
      const { credential, token } = new CredentialStore(db).issue({
        name,
        scope: "read-write",
      });
      return { id: credential.id, token };
    });
    try {
      await writeAtomic(file, `${issued.token}\n`, false);
    } catch (error) {
      // Nobody holds the token, so its credential goes too.
      await options.database((db) => new CredentialStore(db).revoke(issued.id));
      throw error;
    }
    out(`Issued ${name} a read-write credential in ${file}.`);
  } else {
    const id = CREDENTIAL_TOKEN_PATTERN.exec(held.split(/\r?\n/)[0]!)?.[1];
    out(
      `Kept ${name}'s token file ${file}. To replace it, revoke its credential with cab-assistant credential revoke --id ${id ?? "ID"} --data-dir ${shellWord(options.dataDir)}, delete the file, then run init again.`,
    );
  }
  out(
    client === "claude"
      ? `Add cab to Claude Code:\n  ${mcpSetup(client, file, url)}`
      : `Add cab to Codex in ~/.codex/config.toml:\n${mcpSetup(client, file, url)}`,
  );
}

/** Asks one decision through a credential that exists only for this call. */
async function sendSample(options: InitOptions, url: string): Promise<void> {
  const issued = await options.database((db) => {
    const { credential, token } = new CredentialStore(db).issue({
      name: "cab-assistant init",
      scope: "read-write",
      // A crash before the revoke leaves a credential nobody holds; it lapses in a day.
      expiresInDays: 1,
    });
    return { id: credential.id, token };
  });
  try {
    const request = outsideAsk({
      question: "Is Today working for you?",
      context:
        "A sample from cab-assistant init. Answering it changes nothing else.",
      options: [
        {
          label: "Yes",
          effect: "Records that Today works; nothing else changes",
        },
        { label: "Not yet", effect: "Records that setup needs another look" },
      ],
      recommended: "Yes",
      subject: "cab-assistant init",
    });
    if (typeof request === "string") throw new Error(request);
    await askDecision({ url, token: issued.token }, request);
  } finally {
    await options.database((db) => new CredentialStore(db).revoke(issued.id));
  }
}
