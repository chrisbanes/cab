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
import { type Database, transaction } from "./db.js";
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
  /**
   * Runs `use` on the data directory's database. Absent on a machine with no cab database, such
   * as one connected with a token from another machine's console: nothing there is revoked.
   */
  database?: (<T>(use: (db: Database) => T) => Promise<T>) | undefined;
  out: (line?: string) => void;
  /**
   * The HOME the client runs under, which holds its config and skills. By default the user's,
   * where CODEX_HOME and CLAUDE_CONFIG_DIR move Codex's and Claude Code's; a given one ignores them.
   */
  home?: string | undefined;
  /** The client's executable; throws when it is not on PATH. `resolveOnPath` by default. */
  resolve?: ((name: string) => Promise<string>) | undefined;
  /** Runs the client's executable in `env`; tests pass a fake. */
  run?:
    | ((
        file: string,
        args: string[],
        env: NodeJS.ProcessEnv,
      ) => Promise<CommandResult>)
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
  /** A token issued elsewhere, saved in place of issuing one; the database is never opened. */
  token?: string | undefined;
}

/** The one cab skill, the same relative path from `dist/` in a checkout and in the package. */
export const skillSource = new URL(
  "../../../assistant/skills/cab/SKILL.md",
  import.meta.url,
);

/** Removes a skill file and its folder when that leaves it empty. */
async function deleteSkill(skill: string): Promise<void> {
  await rm(skill);
  await rmdir(dirname(skill)).catch(() => {});
}
/** What the client's own CLI reads: its environment and its config directory. */
function clientEnvironment(client: McpClient, options: ClientOptions) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (options.home !== undefined) {
    // A given HOME is the whole picture: the client must not look elsewhere.
    delete env.CODEX_HOME;
    delete env.CLAUDE_CONFIG_DIR;
  }
  const home = options.home ?? homedir();
  env.HOME = home;
  const dir =
    client === "codex"
      ? env.CODEX_HOME || join(home, ".codex")
      : client === "claude"
        ? env.CLAUDE_CONFIG_DIR || join(home, ".claude")
        : join(home, ".gemini", "config");
  return { env, dir, skill: join(dir, "skills", "cab", "SKILL.md") };
}

export const tokenFile = (dataDir: string, client: McpClient) =>
  join(dataDir, "tokens", `${client}.token`);

/** Ids of credentials a rotation displaced, one per line, until their revoke succeeds. */
const displacedFile = (file: string) => file.replace(/\.token$/, ".displaced");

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
  env: NodeJS.ProcessEnv,
): Promise<CommandResult> {
  return new Promise((done) =>
    execFile(
      file,
      args,
      // SIGKILL: a client that ignores SIGTERM must not hold connect open.
      { cwd: env.HOME, env, timeout: 60_000, killSignal: "SIGKILL" },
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
  enabled: z.boolean(),
  transport: z.object({
    type: z.string(),
    command: z.string().optional(),
    args: z.array(z.string()).nullish(),
  }),
  tool_timeout_sec: z.number().nullish(),
});

/** One client, as `connect` and `disconnect` drive it through its own CLI. */
class Client {
  private readonly env: NodeJS.ProcessEnv;
  private readonly run: NonNullable<ClientOptions["run"]>;
  /** The client's config directory. */
  readonly dir: string;

  constructor(
    readonly client: McpClient,
    options: ClientOptions,
    private readonly exe: string,
  ) {
    ({ env: this.env, dir: this.dir } = clientEnvironment(client, options));
    this.run = options.run ?? runClient;
  }

  private failure(args: string[], result: CommandResult): Error {
    const said = result.stderr.trim().split("\n")[0];
    return new Error(
      `${[clientExecutables[this.client], ...args].map(shellWord).join(" ")} failed${said ? `: ${said}` : ` with exit code ${result.status}`}`,
    );
  }

  /** Runs the client, throwing when it fails. */
  async must(args: string[]): Promise<CommandResult> {
    const result = await this.run(this.exe, args, this.env);
    if (result.status !== 0) throw this.failure(args, result);
    return result;
  }

  /** Runs a read; undefined when it fails saying there is no such server, a throw on any other failure. */
  private async read(args: string[]): Promise<string | undefined> {
    const result = await this.run(this.exe, args, this.env);
    if (result.status === 0) return result.stdout;
    if (
      result.status > 0 &&
      /No MCP server named/.test(result.stdout + result.stderr)
    )
      return undefined;
    throw this.failure(args, result);
  }

  /**
   * Whether the client has a `cab` entry, and whether it is `want` and enabled, read through its
   * own CLI. For Claude Code, `scope` names a `cab` entry outside user scope, which cab leaves alone.
   */
  async entry(
    want: string[],
  ): Promise<"absent" | "same" | "different" | { scope: string }> {
    const same = (found: boolean) => (found ? "same" : "different");
    if (this.client === "claude") {
      const text = await this.read(["mcp", "get", "cab"]);
      if (text === undefined) return "absent";
      const lines = text.split("\n").map((line) => line.trim());
      const scope = lines.find((line) => line.startsWith("Scope: "));
      if (!scope?.startsWith("Scope: User config"))
        return { scope: scope?.slice("Scope: ".length) ?? "unknown" };
      return same(
        lines.includes(`Command: ${want[0]}`) &&
          lines.includes(`Args: ${want.slice(1).join(" ")}`),
      );
    }
    if (this.client === "codex") {
      const text = await this.read(["mcp", "get", "cab", "--json"]);
      if (text === undefined) return "absent";
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      const parsed = codexServerSchema.safeParse(json);
      if (!parsed.success)
        throw new Error(
          "codex mcp get cab --json printed an entry cab cannot read",
        );
      const { enabled, transport, tool_timeout_sec } = parsed.data;
      return same(
        enabled &&
          transport.type === "stdio" &&
          JSON.stringify([transport.command, ...(transport.args ?? [])]) ===
            JSON.stringify(want) &&
          tool_timeout_sec === 120,
      );
    }
    const { stdout } = await this.must(["mcp", "list"]);
    // Columns: NAME TYPE STATUS COMMAND/URL.
    const row = stdout
      .split("\n")
      .map((line) => /^cab\s+(\S+)\s+(\S+)\s+(.*?)\s*$/.exec(line))
      .find(Boolean);
    if (!row) return "absent";
    return same(
      row[1] === "stdio" && row[2] === "enabled" && row[3] === want.join(" "),
    );
  }

  /** Adds `cab`, replacing a differing entry; Codex's then gets `tool_timeout_sec = 120`. */
  async add(command: string[], replace: boolean): Promise<void> {
    // Codex's and Antigravity's add replaces an entry; Claude Code's refuses one.
    if (replace && this.client === "claude")
      await this.must(removeArgs(this.client));
    await this.must(command.slice(1));
    if (this.client === "codex") await setCodexToolTimeout(this.dir);
  }

  async remove(): Promise<void> {
    await this.must(removeArgs(this.client));
  }
}

/**
 * Sets `tool_timeout_sec = 120` in the `[mcp_servers.cab]` table `codex mcp add` just wrote,
 * which has no flag for it; every other byte of the file, and its mode, is kept.
 */
export async function setCodexToolTimeout(codexDir: string): Promise<void> {
  // Through a symlink, so a linked config file stays linked; a missing file is an error.
  const file = await realpath(join(codexDir, "config.toml"));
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

/** The data directory's database; connect needs one unless it was given a token. */
function database(options: ClientOptions) {
  if (!options.database)
    throw new Error("there is no cab database on this machine");
  return options.database;
}

/** The ids in the journal; the file is data, so only lines that are ids count. */
async function displacedIds(file: string) {
  const text = (await readIfAny(displacedFile(file))) ?? "";
  return text.split(/\r?\n/).filter((line) => z.uuid().safeParse(line).success);
}

/**
 * The journalled ids still owed a revoke, or undefined (reported) when the token file or the
 * journal cannot be read: then nothing is revoked and the journal is kept. The credential the
 * token file holds is live, so a journal naming it (a crash before the swap) is stale and dropped.
 */
async function owedDisplaced(
  options: ClientOptions,
  client: McpClient,
  file: string,
): Promise<string[] | undefined> {
  try {
    const held = CREDENTIAL_TOKEN_PATTERN.exec(
      ((await readIfAny(file)) ?? "").split(/\r?\n/)[0]!,
    )?.[1];
    const all = await displacedIds(file);
    const ids = all.filter((id) => id !== held);
    if (ids.length < all.length) {
      const journal = displacedFile(file);
      await (ids.length
        ? writeAtomic(journal, `${ids.join("\n")}\n`)
        : rm(journal, { force: true })
      ).catch(() => {});
    }
    return ids;
  } catch (error) {
    options.out(
      `Could not read ${mcpClients[client]}'s token or displaced-credential journal, so nothing was revoked and the journal is kept: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

/**
 * Revokes the credentials the journal names and keeps the ones it could not (an unknown or
 * already revoked credential is done). Says what it did in one line; never throws. Returns the
 * ids kept, or undefined when the journal could not be read.
 */
async function revokeDisplaced(
  options: ClientOptions,
  client: McpClient,
  file: string,
  say = true,
): Promise<string[] | undefined> {
  const journal = displacedFile(file);
  const ids = await owedDisplaced(options, client, file);
  if (!ids) return undefined;
  if (!ids.length) {
    // A journal naming nothing is not one to keep.
    await rm(journal, { force: true }).catch(() => {});
    return [];
  }
  if (!options.database) {
    options.out(
      `Could not retry revoking ${ids.length} credential${ids.length > 1 ? "s" : ""} ${mcpClients[client]} was moved off: there is no cab database on this machine.`,
    );
    return [];
  }
  const kept: string[] = [];
  let reason = "";
  for (const id of ids)
    try {
      await options.database((db) => new CredentialStore(db).revoke(id));
    } catch (error) {
      kept.push(id);
      reason = error instanceof Error ? error.message : String(error);
    }
  try {
    if (kept.length) await writeAtomic(journal, `${kept.join("\n")}\n`);
    else await rm(journal, { force: true });
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error);
  }
  const name = mcpClients[client];
  if (kept.length || say)
    options.out(
      kept.length
        ? `Could not revoke ${kept.length} credential${kept.length > 1 ? "s" : ""} ${name} was moved off (${reason}); the next connect or disconnect retries.`
        : `Revoked ${ids.length} credential${ids.length > 1 ? "s" : ""} ${name} was moved off in an earlier rotation.`,
    );
  return kept;
}

/**
 * The credential in a token file: its id when the file holds a token, and its state. With a
 * given token, `active` when the file holds that token, so it is kept.
 */
async function heldCredential(
  options: ClientOptions & Pick<ConnectOptions, "token">,
  file: string,
) {
  const text = await readIfAny(file);
  if (text === undefined) return undefined;
  const line = text.split(/\r?\n/)[0]!;
  const id = CREDENTIAL_TOKEN_PATTERN.exec(line)?.[1];
  if (options.token !== undefined)
    return { id, state: line === options.token ? "active" : "other" };
  const state =
    id &&
    options.database &&
    (await options.database(
      (db) => new CredentialStore(db).list().find((c) => c.id === id)?.state,
    ));
  return { id, state: state || "unknown" };
}

/**
 * `cab-assistant connect`: gives `client` a live credential and its `cab` MCP entry through its
 * own CLI, changing only what differs. Claude Code and Codex get cab's guidance from the MCP
 * server's instructions, so for them a skill that is byte-for-byte the one cab wrote is
 * deleted; Antigravity gets the skill written. Any other skill content is left alone. The
 * credential is issued from the data directory's database, or is `token`, issued elsewhere.
 * Returns the exit code.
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
        ? `Add cab to Codex in ${join(clientEnvironment(client, options).dir, "config.toml")}:\n${mcpSetup(client, file, options.url)}`
        : `Add cab to ${name}:\n  ${mcpSetup(client, file, options.url)}`,
    );
  const exe = await (options.resolve ?? resolveOnPath)(
    clientExecutables[client],
  ).catch(() => undefined);
  if (!exe) {
    out(
      `${clientExecutables[client]} is not on PATH, so nothing changed. Install ${name}, then run ${
        options.token === undefined
          ? `cab-assistant connect ${client}`
          : // Without these it would issue a credential here and connect to this machine's cab.
            `cab-assistant connect ${client} --url ${shellWord(options.url)} --token-stdin and give it the token again`
      }, or set it up yourself.`,
    );
    setup();
    return 1;
  }
  const owed = (await owedDisplaced(options, client, file)) ?? [];
  const held = await heldCredential(options, file);
  const renew = options.rotate || held?.state !== "active";
  const owedLine = `revoke ${owed.length} credential${owed.length > 1 ? "s" : ""} ${name} was moved off in an earlier rotation`;
  if (options.print) {
    if (owed.length)
      out(
        `Not run (--print): did not ${owedLine}; connect without --print does.`,
      );
    // The printed setup needs a live token file; nothing else changes.
    if (renew) await issue(options, client, held, file);
    else out(`Kept ${name}'s live credential in ${file}.`);
    setup();
    out(
      client === "antigravity"
        ? "Not run (--print), and the cab skill not written."
        : "Not run (--print).",
    );
    return 0;
  }
  const it = new Client(client, options, exe);
  const command = mcpAddCommand(client, file, options.url);
  const entry = await it.entry(command.slice(command.indexOf("--") + 1));
  if (typeof entry === "object")
    throw new Error(
      `${name} has a cab entry in ${entry.scope}, which cab leaves alone. Remove it with claude mcp remove cab, then run connect again.`,
    );
  const { skill } = clientEnvironment(client, options);
  const source = await readFile(skillSource, "utf8");
  const current = await readIfAny(skill);
  if (current !== undefined && current !== source)
    out(`Left ${skill} alone: it is not the skill cab writes.`);

  const changes: string[] = owed.length ? [owedLine] : [];
  if (renew)
    changes.push(
      options.token !== undefined
        ? `save the given token to ${file}`
        : held === undefined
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
  if (client === "antigravity") {
    if (current === undefined) changes.push(`write the cab skill to ${skill}`);
    else if (current === source) out(`The cab skill in ${skill} is current.`);
  } else if (current === source)
    changes.push(
      `delete the cab skill ${skill}: cab's guidance now comes from its MCP server`,
    );
  if (!changes.length) {
    out(`${name} is connected; nothing changed.`);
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
  await revokeDisplaced(options, client, file);
  if (renew) await issue(options, client, held, file);
  if (entry !== "same") {
    await it.add(command, entry === "different");
    out(
      `${entry === "different" ? "Replaced" : "Added"} cab in ${name}: ${shown}`,
    );
  }
  if (client === "antigravity") {
    if (current === undefined) {
      await mkdir(dirname(skill), { recursive: true });
      await writeAtomic(skill, source, false);
      out(`Wrote the cab skill to ${skill}.`);
    }
  } else if (current === source) {
    // Read again: the operator may have edited it while the prompt was open.
    if ((await readIfAny(skill)) === source) {
      await deleteSkill(skill);
      out(
        `Deleted the cab skill ${skill}: cab's guidance now comes from its MCP server.`,
      );
    } else out(`Left ${skill} alone: it is not the skill cab writes.`);
  }
  return 0;
}

/**
 * Issues `client` a read-write credential into `file`; with `--rotate`, revokes the old one.
 * With a given token, saves that instead, revoking nothing.
 */
async function issue(
  options: ConnectOptions,
  client: McpClient,
  held: Awaited<ReturnType<typeof heldCredential>>,
  file: string,
): Promise<void> {
  const name = mcpClients[client];
  // Before issuing, so a path that cannot hold the file leaves no credential behind.
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  if (options.token !== undefined) {
    await writeAtomic(file, `${options.token}\n`);
    options.out(`Saved the given token to ${file}.`);
    if (held !== undefined)
      options.out(
        `Restart ${name}, or reconnect its cab MCP server, so it reads the new token.`,
      );
    return;
  }
  const displaced = options.rotate && held?.state === "active" ? held.id : "";
  // Read before issuing: a journal that cannot be read must not leave an unrecorded credential.
  const journalled = displaced
    ? [...(await displacedIds(file)), displaced]
    : [];
  const issued = await database(options)((db) =>
    transaction(db, () => {
      const store = new CredentialStore(db);
      // A replacement keeps the operator's settings for the one it replaces.
      const old = held?.id
        ? store.list().find((c) => c.id === held.id)
        : undefined;
      const { credential, token } = store.issue({
        name,
        scope: "read-write",
        apps: old?.apps ?? [],
      });
      if (old) store.setDelivery(credential.id, old.delivery);
      return { id: credential.id, token };
    }),
  );
  const journal = displacedFile(file);
  try {
    // Journal the old credential first: a crash or failed revoke below must not leave it unrecorded.
    if (displaced) await writeAtomic(journal, `${journalled.join("\n")}\n`);
    // A missing file is never clobbered: one that appears meanwhile is not cab's to replace.
    await writeAtomic(file, `${issued.token}\n`, held !== undefined);
  } catch (error) {
    // Nobody holds the token, so its credential goes too, and the old one is still held.
    await database(options)((db) => new CredentialStore(db).revoke(issued.id));
    if (displaced) {
      const rest = journalled.slice(0, -1);
      await (rest.length
        ? writeAtomic(journal, `${rest.join("\n")}\n`)
        : rm(journal, { force: true })
      ).catch(() => {});
    }
    throw error;
  }
  if (held === undefined)
    options.out(`Issued ${name} a read-write credential in ${file}.`);
  else if (held.state === "active" && held.id) {
    const id = held.id;
    // An older journalled id that failed is reported, not this rotation's failure.
    const kept = await revokeDisplaced(options, client, file, false);
    if (!kept || kept.includes(id))
      throw new Error(
        `the new credential is in ${file}, but the old one is not revoked yet`,
      );
    options.out(
      `Issued ${name} a new credential in ${file} and revoked the old one.`,
    );
  } else
    options.out(
      `${name}'s credential was ${held.state}: issued a new one in ${file}.`,
    );
  // A running `cab-assistant mcp` read its token at start.
  if (held !== undefined)
    options.out(
      `Restart ${name}, or reconnect its cab MCP server, so it reads the new token.`,
    );
}

/**
 * `cab-assistant disconnect`: removes the client's `cab` entry, the cab skill when it is still
 * what cab wrote, and the credential and its token file; without a database, only the token
 * file. Returns the exit code.
 */
export async function disconnectClient(
  client: McpClient,
  options: ClientOptions,
): Promise<number> {
  const name = mcpClients[client];
  let failed = false;
  await revokeDisplaced(options, client, tokenFile(options.dataDir, client));
  const step = async (what: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      failed = true;
      options.out(
        `Could not remove ${what}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  const exe = await (options.resolve ?? resolveOnPath)(
    clientExecutables[client],
  ).catch(() => undefined);
  if (!exe) {
    failed = true;
    options.out(
      `Could not remove the cab entry: ${clientExecutables[client]} is not on PATH, so ${name} may still have one.`,
    );
  } else
    await step(`cab from ${name}`, async () => {
      const it = new Client(client, options, exe);
      const entry = await it.entry([]);
      if (entry === "absent")
        options.out(`Skipped the cab entry: ${name} has none.`);
      else if (typeof entry === "object")
        options.out(
          `Left ${name}'s cab entry alone: it is in ${entry.scope}, not user scope.`,
        );
      else {
        await it.remove();
        options.out(`Removed cab from ${name}.`);
      }
    });

  const { skill } = clientEnvironment(client, options);
  await step(`the cab skill ${skill}`, async () => {
    const current = await readIfAny(skill);
    if (current === undefined)
      options.out(`Skipped the cab skill: there is none in ${skill}.`);
    // shortcut: a skill cab wrote from an older package's text reads as not cab's; mark written files once the text changes between releases.
    else if (current !== (await readFile(skillSource, "utf8")))
      options.out(`Left ${skill} alone: it is not the skill cab writes.`);
    else {
      await deleteSkill(skill);
      options.out(`Deleted the cab skill ${skill}.`);
    }
  });

  const file = tokenFile(options.dataDir, client);
  await step(`${name}'s credential`, async () => {
    const held = await heldCredential(options, file);
    if (held === undefined) {
      options.out(`Skipped the credential: there is no token file ${file}.`);
      return;
    }
    if (!options.database) {
      await rm(file);
      options.out(
        `Deleted ${file}. This machine has no cab database, so revoke ${name}'s credential in cab's Settings › Connected agents.`,
      );
      return;
    }
    const id = held.id;
    const revoked =
      id &&
      (await options.database((db) => new CredentialStore(db).revoke(id)));
    await rm(file);
    options.out(
      revoked
        ? `Revoked ${name}'s credential and deleted ${file}.`
        : `Found no credential for ${name}'s token; deleted ${file}.`,
    );
  });
  return failed ? 1 : 0;
}
