import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  readFile,
  realpath,
  rm,
  rmdir,
  stat,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { writeAtomic } from "./config-file.js";
import { CREDENTIAL_TOKEN_PATTERN } from "./contracts.js";
import { CredentialStore } from "./credentials.js";
import type { Database } from "./db.js";
import { resolveOnPath } from "./executable.js";
import {
  clientExecutables,
  type McpClient,
  mcpAddCommand,
  mcpClients,
  mcpSetup,
  shellWord,
} from "./mcp-setup.js";
import type { CommandResult } from "./service-install.js";

export interface ClientOptions {
  dataDir: string;
  /** Runs `use` on the data directory's database. */
  database: <T>(use: (db: Database) => T) => Promise<T>;
  out: (line?: string) => void;
  /** The HOME the client runs under, which holds its skills; the user's by default. */
  home?: string | undefined;
  /** The client's executable; throws when it is not on PATH. `resolveOnPath` by default. */
  resolve?: ((name: string) => Promise<string>) | undefined;
  /** Runs the client's executable under `home`; tests pass a fake. */
  run?:
    | ((file: string, args: string[], home: string) => Promise<CommandResult>)
    | undefined;
}

export interface ConnectOptions extends ClientOptions {
  url: string;
  /** Print the client's setup instead of running it. */
  print?: boolean | undefined;
  /** Apply without asking. */
  yes?: boolean | undefined;
  /** Issue a new credential and revoke the old one, even when it is live. */
  rotate?: boolean | undefined;
  /** Asks the operator; absent when not interactive. */
  confirm?: ((question: string) => Promise<boolean>) | undefined;
}

/** The one cab skill, the same relative path from `dist/` in a checkout and in the package. */
const skillSource = new URL(
  "../../../assistant/skills/cab/SKILL.md",
  import.meta.url,
);
const skillDirs: Record<McpClient, string[]> = {
  claude: [".claude", "skills"],
  codex: [".codex", "skills"],
  antigravity: [".gemini", "config", "skills"],
};
const skillFile = (home: string, client: McpClient) =>
  join(home, ...skillDirs[client], "cab", "SKILL.md");

export const tokenFile = (dataDir: string, client: McpClient) =>
  join(dataDir, "tokens", `${client}.token`);

const removeArgs = (client: McpClient) =>
  ["mcp", "remove", "cab"].concat(
    client === "claude" ? ["--scope", "user"] : [],
  );

/** A file's text, or undefined when there is none. */
const readIfAny = (file: string | URL) =>
  readFile(file, "utf8").catch((error: NodeJS.ErrnoException) =>
    error.code === "ENOENT" || error.code === "ENOTDIR"
      ? undefined
      : Promise.reject(error),
  );

function runClient(
  file: string,
  args: string[],
  home: string,
): Promise<CommandResult> {
  return new Promise((done) =>
    execFile(
      file,
      args,
      { cwd: home, env: { ...process.env, HOME: home }, timeout: 60_000 },
      (error, stdout, stderr) =>
        done({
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

const codexServerSchema = z.object({
  transport: z.object({
    type: z.string(),
    command: z.string().optional(),
    args: z.array(z.string()).nullish(),
  }),
  tool_timeout_sec: z.number().nullish(),
});

/** One client, as `connect` and `disconnect` drive it through its own CLI. */
class Client {
  readonly name: string;
  private readonly home: string;
  private readonly run: NonNullable<ClientOptions["run"]>;

  constructor(
    readonly client: McpClient,
    options: ClientOptions,
    private readonly exe: string,
  ) {
    this.name = mcpClients[client];
    this.home = options.home ?? homedir();
    this.run = options.run ?? runClient;
  }

  /** Runs the client, throwing when it fails. */
  async must(args: string[]): Promise<void> {
    const result = await this.run(this.exe, args, this.home);
    if (result.status === 0) return;
    const said = result.stderr.trim().split("\n")[0];
    throw new Error(
      `${[clientExecutables[this.client], ...args].map(shellWord).join(" ")} failed${said ? `: ${said}` : ` with exit code ${result.status}`}`,
    );
  }

  /** Whether the client has a `cab` entry, and whether it is `want`, read through its own CLI. */
  async entry(want: string[]): Promise<"absent" | "same" | "different"> {
    const same = (found: boolean) => (found ? "same" : "different");
    if (this.client === "claude") {
      const result = await this.run(this.exe, ["mcp", "get", "cab"], this.home);
      if (result.status !== 0) return "absent";
      const lines = result.stdout.split("\n").map((line) => line.trim());
      return same(
        lines.includes(`Command: ${want[0]}`) &&
          lines.includes(`Args: ${want.slice(1).join(" ")}`),
      );
    }
    if (this.client === "codex") {
      const result = await this.run(
        this.exe,
        ["mcp", "get", "cab", "--json"],
        this.home,
      );
      if (result.status !== 0) return "absent";
      let json: unknown;
      try {
        json = JSON.parse(result.stdout);
      } catch {
        return "different";
      }
      const parsed = codexServerSchema.safeParse(json);
      if (!parsed.success) return "different";
      const { transport, tool_timeout_sec } = parsed.data;
      return same(
        transport.type === "stdio" &&
          JSON.stringify([transport.command, ...(transport.args ?? [])]) ===
            JSON.stringify(want) &&
          tool_timeout_sec === 120,
      );
    }
    const result = await this.run(this.exe, ["mcp", "list"], this.home);
    if (result.status !== 0)
      throw new Error(`agy mcp list failed with exit code ${result.status}`);
    // Columns: NAME TYPE STATUS COMMAND/URL.
    const row = result.stdout
      .split("\n")
      .map((line) => /^cab\s+(\S+)\s+\S+\s+(.*?)\s*$/.exec(line))
      .find(Boolean);
    if (!row) return "absent";
    return same(row[1] === "stdio" && row[2] === want.join(" "));
  }

  /** Adds `cab`, replacing a differing entry; Codex's then gets `tool_timeout_sec = 120`. */
  async add(command: string[], replace: boolean): Promise<void> {
    // Codex's and Antigravity's add replaces an entry; Claude Code's refuses one.
    if (replace && this.client === "claude")
      await this.must(removeArgs(this.client));
    await this.must(command.slice(1));
    if (this.client === "codex") await setCodexToolTimeout(this.home);
  }

  async remove(): Promise<void> {
    await this.must(removeArgs(this.client));
  }
}

/**
 * Sets `tool_timeout_sec = 120` in the `[mcp_servers.cab]` table `codex mcp add` just wrote,
 * which has no flag for it; every other byte of the file, and its mode, is kept.
 */
async function setCodexToolTimeout(home: string): Promise<void> {
  // Through a symlink, so a linked config file stays linked.
  const file = await realpath(join(home, ".codex", "config.toml"));
  const lines = (await readFile(file, "utf8")).split("\n");
  const start = lines.findIndex((line) => line.trim() === "[mcp_servers.cab]");
  if (start < 0)
    throw new Error(`${file} has no [mcp_servers.cab] table to give a timeout`);
  const next = lines.findIndex((line, i) => i > start && /^\s*\[/.test(line));
  const end = next < 0 ? lines.length : next;
  const timeout = "tool_timeout_sec = 120";
  const held = lines.findIndex(
    (line, i) => i > start && i < end && /^\s*tool_timeout_sec\s*=/.test(line),
  );
  if (held >= 0) lines[held] = timeout;
  else {
    let at = end;
    while (at > start + 1 && !lines[at - 1]!.trim()) at--;
    lines.splice(at, 0, timeout);
  }
  const { mode } = await stat(file);
  await writeAtomic(file, lines.join("\n"));
  await chmod(file, mode & 0o7777);
}

/** The credential in a token file: its id when the file holds a token, and its state. */
async function heldCredential(options: ClientOptions, file: string) {
  const text = await readIfAny(file);
  if (text === undefined) return undefined;
  const id = CREDENTIAL_TOKEN_PATTERN.exec(text.split(/\r?\n/)[0]!)?.[1];
  const state =
    id &&
    (await options.database(
      (db) => new CredentialStore(db).list().find((c) => c.id === id)?.state,
    ));
  return { id, state: state || "unknown" };
}

/**
 * `cab-assistant connect`: gives `client` a live credential, its `cab` MCP entry through its
 * own CLI and the cab skill, changing only what differs. Returns the exit code.
 */
export async function connectClient(
  client: McpClient,
  options: ConnectOptions,
): Promise<number> {
  const { out } = options;
  const name = mcpClients[client];
  const file = tokenFile(options.dataDir, client);
  const setup = () =>
    out(
      client === "codex"
        ? `Add cab to Codex in ~/.codex/config.toml:\n${mcpSetup(client, file, options.url)}`
        : `Add cab to ${name}:\n  ${mcpSetup(client, file, options.url)}`,
    );
  const exe = await (options.resolve ?? resolveOnPath)(
    clientExecutables[client],
  ).catch(() => undefined);
  if (!exe) {
    out(
      `${clientExecutables[client]} is not on PATH, so nothing changed. Install ${name}, then run cab-assistant connect ${client}, or set it up yourself.`,
    );
    setup();
    return 1;
  }
  const it = new Client(client, options, exe);
  const home = options.home ?? homedir();
  const command = mcpAddCommand(client, file, options.url);
  const entry = await it.entry(command.slice(command.indexOf("--") + 1));
  const held = await heldCredential(options, file);
  const renew = options.rotate || held?.state !== "active";
  const skill = skillFile(home, client);
  const source = await readFile(skillSource, "utf8");
  const current = await readIfAny(skill);
  if (current !== undefined && current !== source)
    out(`Left ${skill} alone: it is not the skill cab writes.`);

  const changes: string[] = [];
  if (renew)
    changes.push(
      held === undefined
        ? `issue ${name} a read-write credential in ${file}`
        : options.rotate
          ? `issue ${name} a new credential in ${file} and revoke the old one`
          : `replace ${name}'s ${held.state} credential in ${file}`,
    );
  else out(`Kept ${name}'s live credential in ${file}.`);
  const shown = command.map(shellWord).join(" ");
  if (entry === "same") out(`${name}'s cab entry is already set up.`);
  else
    changes.push(
      `${entry === "different" ? `replace ${name}'s cab entry` : `add cab to ${name}`}: ${
        entry === "different" && client === "claude"
          ? `${["claude", ...removeArgs(client)].join(" ")}, then `
          : ""
      }${shown}${client === "codex" ? ", then set tool_timeout_sec = 120 in its [mcp_servers.cab] table" : ""}`,
    );
  if (current === undefined) changes.push(`write the cab skill to ${skill}`);
  else if (current === source) out(`The cab skill in ${skill} is current.`);
  if (!changes.length) {
    out(`${name} is connected; nothing changed.`);
    return 0;
  }

  if (options.print) {
    if (renew) await issue(options, client, held, file);
    setup();
    out(
      current === undefined
        ? `Not run (--print), and the cab skill not written to ${skill}.`
        : "Not run (--print).",
    );
    return 0;
  }
  if (!options.yes) {
    if (!options.confirm) {
      out(`Would ${changes.join("; ")}.`);
      setup();
      out("Nothing changed: pass --yes to apply it when not interactive.");
      return 1;
    }
    for (const change of changes) out(`- ${change}`);
    if (!(await options.confirm(`Apply these to ${name}?`))) {
      out("Nothing changed.");
      return 0;
    }
  }
  if (renew) await issue(options, client, held, file);
  if (entry !== "same") {
    await it.add(command, entry === "different");
    out(
      `${entry === "different" ? "Replaced" : "Added"} cab in ${name}: ${shown}`,
    );
  }
  if (current === undefined) {
    await mkdir(dirname(skill), { recursive: true });
    await writeAtomic(skill, source, false);
    out(`Wrote the cab skill to ${skill}.`);
  }
  return 0;
}

/** Issues `client` a read-write credential into `file`; with `--rotate`, revokes the old one. */
async function issue(
  options: ConnectOptions,
  client: McpClient,
  held: Awaited<ReturnType<typeof heldCredential>>,
  file: string,
): Promise<void> {
  const name = mcpClients[client];
  // Before issuing, so a path that cannot hold the file leaves no credential behind.
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const issued = await options.database((db) => {
    const { credential, token } = new CredentialStore(db).issue({
      name,
      scope: "read-write",
    });
    return { id: credential.id, token };
  });
  try {
    // A missing file is never clobbered: one that appears meanwhile is not cab's to replace.
    await writeAtomic(file, `${issued.token}\n`, held !== undefined);
  } catch (error) {
    // Nobody holds the token, so its credential goes too.
    await options.database((db) => new CredentialStore(db).revoke(issued.id));
    throw error;
  }
  if (held === undefined)
    options.out(`Issued ${name} a read-write credential in ${file}.`);
  else if (held.state === "active" && held.id) {
    const id = held.id;
    await options.database((db) => new CredentialStore(db).revoke(id));
    options.out(
      `Issued ${name} a new credential in ${file} and revoked the old one.`,
    );
  } else
    options.out(
      `${name}'s credential was ${held.state}: issued a new one in ${file}.`,
    );
}

/**
 * `cab-assistant disconnect`: removes the client's `cab` entry, the cab skill when it is still
 * what cab wrote, and the credential and its token file. Returns the exit code.
 */
export async function disconnectClient(
  client: McpClient,
  options: ClientOptions,
): Promise<number> {
  const name = mcpClients[client];
  const home = options.home ?? homedir();
  let failed = false;

  const exe = await (options.resolve ?? resolveOnPath)(
    clientExecutables[client],
  ).catch(() => undefined);
  if (!exe)
    options.out(
      `Skipped the cab entry: ${clientExecutables[client]} is not on PATH.`,
    );
  else {
    const it = new Client(client, options, exe);
    try {
      if ((await it.entry([])) === "absent")
        options.out(`Skipped the cab entry: ${name} has none.`);
      else {
        await it.remove();
        options.out(`Removed cab from ${name}.`);
      }
    } catch (error) {
      failed = true;
      options.out(
        `Could not remove cab from ${name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const skill = skillFile(home, client);
  const current = await readIfAny(skill);
  if (current === undefined)
    options.out(`Skipped the cab skill: there is none in ${skill}.`);
  // shortcut: a skill cab wrote from an older package's text reads as not cab's; mark written files once the text changes between releases.
  else if (current !== (await readFile(skillSource, "utf8")))
    options.out(`Left ${skill} alone: it is not the skill cab writes.`);
  else {
    await rm(skill);
    await rmdir(dirname(skill)).catch(() => {});
    options.out(`Deleted the cab skill ${skill}.`);
  }

  const file = tokenFile(options.dataDir, client);
  const held = await heldCredential(options, file);
  if (held === undefined)
    options.out(`Skipped the credential: there is no token file ${file}.`);
  else {
    const id = held.id;
    if (id) await options.database((db) => new CredentialStore(db).revoke(id));
    await rm(file);
    options.out(
      `${id ? "Revoked" : "Found no credential for"} ${name}'s token and deleted ${file}.`,
    );
  }
  return failed ? 1 : 0;
}
