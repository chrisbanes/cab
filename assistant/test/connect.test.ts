import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type ConnectOptions,
  connectClient,
  disconnectClient,
  tokenFile,
} from "../server/connect.js";
import { CredentialStore } from "../server/credentials.js";
import { openDatabase } from "../server/db.js";
import { type McpClient, mcpSetup } from "../server/mcp-setup.js";
import { fakeMcpClients } from "./fixtures.js";

const cli = fileURLToPath(new URL("../server/cli.js", import.meta.url));
const skill = await readFile(
  new URL("../../../assistant/skills/cab/SKILL.md", import.meta.url),
  "utf8",
);
const url = "http://127.0.0.1:8788";

async function temp(t: TestContext, prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const read = (file: string) => readFile(file, "utf8").catch(() => undefined);

const skillDir: Record<McpClient, string> = {
  claude: ".claude/skills",
  codex: ".codex/skills",
  antigravity: ".gemini/config/skills",
};

/** A throwaway HOME with each client already holding another MCP server and another skill. */
async function setup(t: TestContext) {
  const home = await temp(t, "cab-connect-home-");
  const bin = await temp(t, "cab-connect-bin-");
  const dataDir = join(await temp(t, "cab-connect-"), "data");
  await mkdir(dataDir);
  await fakeMcpClients(bin);
  const other = { command: "other", args: ["--serve"] };
  await writeFile(
    join(home, ".claude.json"),
    `${JSON.stringify({ mcpServers: { other: { type: "stdio", ...other, env: {} } } }, null, 2)}\n`,
  );
  await mkdir(join(home, ".codex"));
  await writeFile(
    join(home, ".codex", "config.toml"),
    'model = "gpt-x"\n\n[mcp_servers.other]\ncommand = "other"\nargs = ["--serve"]\n',
  );
  await mkdir(join(home, ".gemini", "config"), { recursive: true });
  await writeFile(
    join(home, ".gemini", "config", "mcp_config.json"),
    `${JSON.stringify({ mcpServers: { other: { ...other, disabled: false } } }, null, 2)}\n`,
  );
  for (const dir of Object.values(skillDir)) {
    await mkdir(join(home, dir, "mine"), { recursive: true });
    await writeFile(join(home, dir, "mine", "SKILL.md"), "mine\n");
  }
  const db = openDatabase(join(dataDir, "assistant.sqlite"));
  t.after(() => db.close());
  const lines: string[] = [];
  const options = (more: Partial<ConnectOptions> = {}): ConnectOptions => ({
    dataDir,
    url,
    home,
    database: async (use) => use(db),
    resolve: async (name) => {
      await access(join(bin, name));
      return join(bin, name);
    },
    out: (line = "") => lines.push(line),
    ...more,
  });
  /** What the run printed since the last call; never a token. */
  const printed = async () => {
    const text = lines.splice(0).join("\n");
    for (const client of ["claude", "codex", "antigravity"] as const) {
      const token = (await read(tokenFile(dataDir, client)))?.trim();
      if (token) assert.ok(!text.includes(token), "a token was printed");
    }
    return text;
  };
  const calls = async () =>
    ((await read(join(home, "client-calls.log"))) ?? "")
      .split("\n")
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as string[]).join(" "));
  /** Every client config file and skills directory under HOME. */
  const snapshot = async () => ({
    claude: await read(join(home, ".claude.json")),
    codex: await read(join(home, ".codex", "config.toml")),
    agy: await read(join(home, ".gemini", "config", "mcp_config.json")),
    skills: await Promise.all(
      Object.values(skillDir).map(async (dir) => [
        await read(join(home, dir, "mine", "SKILL.md")),
        await read(join(home, dir, "cab", "SKILL.md")),
        await stat(join(home, dir, "cab")).then(
          () => true,
          () => false,
        ),
      ]),
    ),
  });
  return {
    home,
    dataDir,
    store: new CredentialStore(db),
    options,
    printed,
    calls,
    snapshot,
  };
}

/** The `cab` entry each fake client holds, as command and args. */
async function entryOf(home: string, client: McpClient) {
  if (client === "codex") {
    const text = (await read(join(home, ".codex", "config.toml"))) ?? "";
    const table = text.split("[mcp_servers.cab]\n")[1];
    return table && `${table.split("\n[")[0]}`;
  }
  const file =
    client === "claude"
      ? join(home, ".claude.json")
      : join(home, ".gemini", "config", "mcp_config.json");
  const server = JSON.parse((await read(file)) ?? "{}").mcpServers?.cab;
  return server && [server.command, ...server.args].join(" ");
}

for (const client of ["claude", "codex", "antigravity"] as const) {
  test(`connect then disconnect leaves ${client}'s config and skills as found`, async (t) => {
    const it = await setup(t);
    const before = await it.snapshot();
    assert.equal(await connectClient(client, it.options({ yes: true })), 0);
    const connected = await it.printed();
    const file = tokenFile(it.dataDir, client);
    assert.match(connected, /Issued .* a read-write credential/);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await stat(join(it.dataDir, "tokens"))).mode & 0o777, 0o700);
    const token = (await readFile(file, "utf8")).trim();
    const verified = it.store.verify(token);
    assert.equal(verified?.scope, "read-write");
    assert.equal(
      it.store.list().find((c) => c.id === verified.id)?.name,
      { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity" }[
        client
      ],
    );
    assert.equal(
      await entryOf(it.home, client),
      client === "codex"
        ? `command = "cab-assistant"\nargs = ["mcp", "--token-file", ${JSON.stringify(file)}, "--url", "${url}"]\ntool_timeout_sec = 120\n`
        : `cab-assistant mcp --token-file ${file} --url ${url}`,
    );
    assert.equal(
      await read(join(it.home, skillDir[client], "cab", "SKILL.md")),
      skill,
    );

    assert.equal(await disconnectClient(client, it.options()), 0);
    const disconnected = await it.printed();
    assert.match(disconnected, /Removed cab from/);
    assert.match(disconnected, /Deleted the cab skill/);
    assert.match(disconnected, /Revoked .* token and deleted/);
    assert.deepEqual(await it.snapshot(), before);
    assert.equal(await read(file), undefined);
    assert.deepEqual(
      it.store.list().map((c) => c.state),
      ["revoked"],
    );

    // Nothing left to remove is not an error.
    assert.equal(await disconnectClient(client, it.options()), 0);
    assert.match(
      await it.printed(),
      /Skipped the cab entry.*\n.*Skipped the cab skill.*\n.*Skipped the credential/,
    );
  });
}

test("a re-run with a live credential issues none and runs no add", async (t) => {
  const it = await setup(t);
  assert.equal(await connectClient("claude", it.options({ yes: true })), 0);
  const file = tokenFile(it.dataDir, "claude");
  const written = await readFile(file, "utf8");
  await it.printed();
  const before = (await it.calls()).length;
  // Not interactive and no --yes: with nothing to change, that is still success.
  assert.equal(await connectClient("claude", it.options()), 0);
  assert.match(await it.printed(), /connected; nothing changed/);
  assert.deepEqual((await it.calls()).slice(before), ["claude mcp get cab"]);
  assert.equal(await readFile(file, "utf8"), written);
  assert.equal(it.store.list().length, 1);
});

test("an expired or revoked credential is replaced, and --rotate revokes a live one", async (t) => {
  const it = await setup(t);
  const file = tokenFile(it.dataDir, "codex");
  await mkdir(join(it.dataDir, "tokens"), { mode: 0o700 });
  const expired = it.store.issue(
    { name: "Codex", scope: "read-write", expiresInDays: 1 },
    Date.now() - 2 * 24 * 60 * 60 * 1000,
  );
  await writeFile(file, `${expired.token}\n`, { mode: 0o644 });
  assert.equal(await connectClient("codex", it.options({ yes: true })), 0);
  assert.match(await it.printed(), /credential was expired: issued a new one/);
  const renewed = (await readFile(file, "utf8")).trim();
  assert.notEqual(renewed, expired.token);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.ok(it.store.verify(renewed));

  it.store.revoke(it.store.verify(renewed)!.id);
  assert.equal(await connectClient("codex", it.options({ yes: true })), 0);
  assert.match(await it.printed(), /credential was revoked: issued a new one/);
  const replaced = (await readFile(file, "utf8")).trim();
  const live = it.store.verify(replaced)!.id;

  assert.equal(
    await connectClient("codex", it.options({ yes: true, rotate: true })),
    0,
  );
  assert.match(await it.printed(), /new credential .* revoked the old one/);
  const rotated = it.store.verify((await readFile(file, "utf8")).trim());
  assert.ok(rotated && rotated.id !== live);
  assert.equal(it.store.list().find((c) => c.id === live)?.state, "revoked");
  assert.deepEqual(
    it.store
      .list()
      .map((c) => c.state)
      .sort(),
    ["active", "expired", "revoked", "revoked"],
  );
});

test("a cab skill cab did not write is kept and reported, by connect and disconnect", async (t) => {
  const it = await setup(t);
  const theirs = join(it.home, ".codex", "skills", "cab", "SKILL.md");
  await mkdir(join(it.home, ".codex", "skills", "cab"));
  await writeFile(theirs, "my own cab notes\n");
  assert.equal(await connectClient("codex", it.options({ yes: true })), 0);
  assert.match(
    await it.printed(),
    /Left .*SKILL\.md alone: it is not the skill cab writes/,
  );
  assert.equal(await disconnectClient("codex", it.options()), 0);
  assert.match(await it.printed(), /Left .*SKILL\.md alone/);
  assert.equal(await read(theirs), "my own cab notes\n");
});

test("connect without --yes when not interactive changes nothing and prints the setup", async (t) => {
  const it = await setup(t);
  const before = await it.snapshot();
  assert.equal(await connectClient("codex", it.options()), 1);
  const text = await it.printed();
  assert.ok(
    text.includes(mcpSetup("codex", tokenFile(it.dataDir, "codex"), url)),
  );
  assert.match(text, /Nothing changed: pass --yes/);
  assert.deepEqual(await it.snapshot(), before);
  assert.deepEqual(await it.calls(), ["codex mcp get cab --json"]);
  assert.deepEqual(it.store.list(), []);
  assert.equal(await read(tokenFile(it.dataDir, "codex")), undefined);
});

test("--print issues the credential and prints the setup without running the client", async (t) => {
  const it = await setup(t);
  const before = await it.snapshot();
  assert.equal(
    await connectClient("antigravity", it.options({ print: true })),
    0,
  );
  const file = tokenFile(it.dataDir, "antigravity");
  const text = await it.printed();
  assert.ok(text.includes(mcpSetup("antigravity", file, url)));
  assert.ok(it.store.verify((await readFile(file, "utf8")).trim()));
  assert.deepEqual(await it.snapshot(), before);
  assert.deepEqual(await it.calls(), ["agy mcp list"]);
});

test("a differing cab entry is replaced only once the operator confirms", async (t) => {
  const it = await setup(t);
  const config = join(it.home, ".claude.json");
  const stale = `${JSON.stringify({ mcpServers: { cab: { type: "stdio", command: "cab-assistant", args: ["mcp"], env: {} } } }, null, 2)}\n`;
  await writeFile(config, stale);
  const questions: string[] = [];
  const declined = it.options({
    confirm: async (question) => {
      questions.push(question);
      return false;
    },
  });
  assert.equal(await connectClient("claude", declined), 0);
  assert.match(
    await it.printed(),
    /replace Claude Code's cab entry: claude mcp remove cab --scope user, then claude mcp add/,
  );
  assert.deepEqual(questions, ["Apply these to Claude Code?"]);
  assert.equal(await read(config), stale);
  assert.deepEqual(it.store.list(), []);

  assert.equal(
    await connectClient("claude", it.options({ confirm: async () => true })),
    0,
  );
  assert.match(await it.printed(), /Replaced cab in Claude Code/);
  assert.equal(
    await entryOf(it.home, "claude"),
    `cab-assistant mcp --token-file ${tokenFile(it.dataDir, "claude")} --url ${url}`,
  );
});

test("a client not on PATH gets the printed setup and exit code 1", async (t) => {
  const it = await setup(t);
  const options = it.options({
    yes: true,
    resolve: async () => {
      throw new Error("agy is not on PATH");
    },
  });
  assert.equal(await connectClient("antigravity", options), 1);
  const text = await it.printed();
  assert.match(text, /agy is not on PATH, so nothing changed/);
  assert.ok(
    text.includes(
      mcpSetup("antigravity", tokenFile(it.dataDir, "antigravity"), url),
    ),
  );
  assert.deepEqual(it.store.list(), []);
});

test("cab-assistant connect and disconnect run the client on PATH under HOME", async (t) => {
  const home = await temp(t, "cab-connect-home-");
  const bin = await temp(t, "cab-connect-bin-");
  const dataDir = join(await temp(t, "cab-connect-"), "data");
  await fakeMcpClients(bin, ["agy"]);
  const run = async (...args: string[]) => {
    const child = spawn(
      process.execPath,
      [cli, ...args, "--data-dir", dataDir],
      {
        env: { HOME: home, PATH: bin },
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => {
      stdout += c;
    });
    child.stderr.on("data", (c) => {
      stderr += c;
    });
    child.stdin.end();
    const [code] = (await once(child, "close")) as [number];
    return { code, stdout, stderr };
  };
  const usage = await run("connect", "cursor");
  assert.equal(usage.code, 2);
  assert.match(
    usage.stderr,
    /connect takes one client: claude, codex or antigravity/,
  );

  const connected = await run(
    "connect",
    "antigravity",
    "--yes",
    "--url",
    "http://127.0.0.1:9005",
  );
  assert.equal(connected.code, 0, connected.stderr);
  const file = tokenFile(dataDir, "antigravity");
  assert.equal(
    await entryOf(home, "antigravity"),
    `cab-assistant mcp --token-file ${file} --url http://127.0.0.1:9005`,
  );
  const token = (await readFile(file, "utf8")).trim();
  assert.ok(!connected.stdout.includes(token));

  const disconnected = await run("disconnect", "antigravity");
  assert.equal(disconnected.code, 0, disconnected.stderr);
  assert.equal(await entryOf(home, "antigravity"), undefined);
  assert.equal(await read(file), undefined);
});
