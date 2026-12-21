import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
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
  setCodexToolTimeout,
  tokenFile,
} from "../server/connect.js";
import { CredentialStore } from "../server/credentials.js";
import { type Database, openDatabase } from "../server/db.js";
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
    // Only Antigravity gets the skill; the others read the server's instructions.
    const cabSkill = join(it.home, skillDir[client], "cab", "SKILL.md");
    assert.equal(
      await read(cabSkill),
      client === "antigravity" ? skill : undefined,
    );
    if (client === "antigravity")
      assert.match(connected, /Wrote the cab skill to /);
    else
      assert.doesNotMatch(
        connected,
        /skill/,
        "connect says nothing of the skill when there is none",
      );
    // A skill cab wrote before the instructions existed is still cab's to remove.
    if (client !== "antigravity") {
      await mkdir(join(cabSkill, ".."), { recursive: true });
      await writeFile(cabSkill, skill);
    }

    assert.equal(await disconnectClient(client, it.options()), 0);
    const disconnected = await it.printed();
    assert.match(disconnected, /Removed cab from/);
    assert.match(disconnected, /Deleted the cab skill/);
    assert.match(disconnected, /Revoked .*'s credential and deleted/);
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
  assert.match(
    await it.printed(),
    /new credential .* revoked the old one\.\nRestart Codex, or reconnect its cab MCP server/,
  );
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

/** Options whose database refuses to revoke while `state.failing`. */
function failingRevokes(it: Awaited<ReturnType<typeof setup>>, db: Database) {
  const state = { failing: true };
  const guarded = new Proxy(db, {
    get(target, key) {
      if (key === "prepare")
        return (sql: string) => {
          if (state.failing && sql.includes("SET revokedAt"))
            throw new Error("disk full");
          return target.prepare(sql);
        };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    state,
    options: (more: Partial<ConnectOptions> = {}) =>
      it.options({ database: async (use) => use(guarded), ...more }),
  };
}

for (const next of ["connect", "disconnect"] as const)
  test(`a rotation whose revoke failed is retried by the next ${next}`, async (t) => {
    const it = await setup(t);
    const db = openDatabase(join(it.dataDir, "assistant.sqlite"));
    t.after(() => db.close());
    const file = tokenFile(it.dataDir, "codex");
    const journal = join(it.dataDir, "tokens", "codex.displaced");
    assert.equal(await connectClient("codex", it.options({ yes: true })), 0);
    const old = it.store.verify((await readFile(file, "utf8")).trim())!.id;
    const flaky = failingRevokes(it, db);
    await assert.rejects(
      connectClient("codex", flaky.options({ yes: true, rotate: true })),
      /old one is not revoked yet/,
    );
    assert.equal(it.store.list().find((c) => c.id === old)?.state, "active");
    assert.equal(await read(journal), `${old}\n`);
    assert.equal((await stat(journal)).mode & 0o777, 0o600);
    await it.printed();

    // Still failing: reported, journal kept, command not failed (disconnect's own revoke would fail).
    if (next === "connect") {
      assert.equal(
        await connectClient("codex", flaky.options({ yes: true })),
        0,
      );
      assert.match(
        await it.printed(),
        /Could not revoke 1 credential.*disk full/,
      );
      assert.equal(await read(journal), `${old}\n`);
    }

    flaky.state.failing = false;
    assert.equal(
      next === "connect"
        ? await connectClient("codex", it.options({ yes: true }))
        : await disconnectClient("codex", it.options()),
      0,
    );
    assert.match(await it.printed(), /Revoked 1 credential/);
    assert.equal(it.store.list().find((c) => c.id === old)?.state, "revoked");
    assert.equal(await read(journal), undefined);
  });

test("a crash between the token write and the revoke is recovered, and the journal names only ids", async (t) => {
  const it = await setup(t);
  const file = tokenFile(it.dataDir, "codex");
  const journal = join(it.dataDir, "tokens", "codex.displaced");
  assert.equal(await connectClient("codex", it.options({ yes: true })), 0);
  const old = it.store.verify((await readFile(file, "utf8")).trim())!.id;
  const bystander = it.store.issue({ name: "Other", scope: "read-write" });
  // Journal written and token swapped, then the process died: the old credential is still active.
  const swapped = it.store.issue({ name: "Codex", scope: "read-write" });
  await writeFile(file, `${swapped.token}\n`);
  await writeFile(journal, `${old}\nnot an id\n../../etc\n`);
  assert.equal(await connectClient("codex", it.options({ yes: true })), 0);
  assert.match(await it.printed(), /Revoked 1 credential/);
  const states = Object.fromEntries(
    it.store.list().map((c) => [c.id, c.state]),
  );
  assert.equal(states[old], "revoked");
  assert.equal(states[swapped.credential.id], "active");
  assert.equal(states[bystander.credential.id], "active");
  assert.equal(await read(journal), undefined);
});

test("a journal naming the credential the token file still holds revokes nothing", async (t) => {
  const it = await setup(t);
  const file = tokenFile(it.dataDir, "codex");
  const journal = join(it.dataDir, "tokens", "codex.displaced");
  assert.equal(await connectClient("codex", it.options({ yes: true })), 0);
  const held = it.store.verify((await readFile(file, "utf8")).trim())!.id;
  await it.printed();
  // A crash after the journal write, before the token write.
  await writeFile(journal, `${held}\n`);
  // A dry run (no --yes, not interactive) must not touch the live credential.
  assert.equal(await connectClient("codex", it.options()), 0);
  assert.equal(it.store.list().find((c) => c.id === held)?.state, "active");
  assert.equal(await read(journal), undefined);
  assert.doesNotMatch(await it.printed(), /Revoked/);
});

test("recovery waits for consent: a dry run, a decline and --print revoke nothing, --yes does", async (t) => {
  const it = await setup(t);
  const journal = join(it.dataDir, "tokens", "codex.displaced");
  assert.equal(await connectClient("codex", it.options({ yes: true })), 0);
  const owed = it.store.issue({ name: "Old", scope: "read-write" }).credential
    .id;
  await writeFile(journal, `${owed}\n`);
  await it.printed();
  const active = () => it.store.list().find((c) => c.id === owed)?.state;

  // Nothing else to change, yet still not applied without --yes.
  assert.equal(await connectClient("codex", it.options()), 1);
  assert.match(
    await it.printed(),
    /Would revoke 1 credential Codex was moved off/,
  );
  assert.equal(
    await connectClient("codex", it.options({ confirm: async () => false })),
    0,
  );
  assert.match(await it.printed(), /Nothing changed\./);
  assert.equal(await connectClient("codex", it.options({ print: true })), 0);
  assert.match(await it.printed(), /did not revoke 1 credential/);
  assert.equal(active(), "active");
  assert.equal(await read(journal), `${owed}\n`);

  assert.equal(await connectClient("codex", it.options({ yes: true })), 0);
  assert.match(await it.printed(), /Revoked 1 credential/);
  assert.equal(active(), "revoked");
  assert.equal(await read(journal), undefined);
});

test("an unreadable token file or journal revokes nothing and keeps the journal", async (t) => {
  const it = await setup(t);
  const file = tokenFile(it.dataDir, "codex");
  const journal = join(it.dataDir, "tokens", "codex.displaced");
  assert.equal(await connectClient("codex", it.options({ yes: true })), 0);
  const owed = it.store.issue({ name: "Old", scope: "read-write" }).credential
    .id;
  const state = () => it.store.list().find((c) => c.id === owed)?.state;
  await it.printed();

  // A token path that cannot be read (here a directory) is not "no credential held".
  await rename(file, `${file}.moved`);
  await mkdir(file);
  await writeFile(journal, `${owed}\n`);
  await assert.rejects(connectClient("codex", it.options({ yes: true })));
  assert.match(await it.printed(), /Could not read Codex's token or displaced/);
  assert.equal(await disconnectClient("codex", it.options()), 1);
  await it.printed();
  assert.equal(state(), "active");
  assert.equal(await read(journal), `${owed}\n`);
  await rm(file, { recursive: true });
  await rename(`${file}.moved`, file);

  // An unreadable journal is not an empty one: it is kept, and a rotation leaves no orphan.
  await rm(journal);
  await mkdir(journal);
  const issued = it.store.list().length;
  const token = await readFile(file, "utf8");
  assert.equal(await connectClient("codex", it.options({ yes: true })), 0);
  assert.match(await it.printed(), /Could not read Codex's token or displaced/);
  await assert.rejects(
    connectClient("codex", it.options({ yes: true, rotate: true })),
  );
  assert.equal(it.store.list().length, issued);
  assert.equal(await readFile(file, "utf8"), token);
  assert.ok((await stat(journal)).isDirectory());
  assert.equal(state(), "active");
});

test("a journal is reported, not silently kept, when there is no database", async (t) => {
  const it = await setup(t);
  assert.equal(await connectClient("codex", it.options({ yes: true })), 0);
  const journal = join(it.dataDir, "tokens", "codex.displaced");
  const id = it.store.issue({ name: "Old", scope: "read-write" }).credential.id;
  await writeFile(journal, `${id}\n`);
  await it.printed();
  assert.equal(
    await disconnectClient("codex", it.options({ database: undefined })),
    0,
  );
  assert.match(await it.printed(), /Could not retry revoking 1 credential/);
  assert.equal(await read(journal), `${id}\n`);
  assert.equal(it.store.list().find((c) => c.id === id)?.state, "active");
});

test("a replaced credential keeps the operator's delivery setting and allowed apps", async (t) => {
  const it = await setup(t);
  assert.equal(await connectClient("codex", it.options({ yes: true })), 0);
  const file = tokenFile(it.dataDir, "codex");
  const old = it.store.verify((await readFile(file, "utf8")).trim())!.id;
  it.store.setApps(old, ["t3"]);
  it.store.setDelivery(old, "muted");
  assert.equal(
    await connectClient("codex", it.options({ yes: true, rotate: true })),
    0,
  );
  const renewed = it.store.verify((await readFile(file, "utf8")).trim())!.id;
  const credential = it.store.list().find((c) => c.id === renewed);
  assert.notEqual(renewed, old);
  assert.equal(credential?.delivery, "muted");
  assert.deepEqual(credential?.apps, ["t3"]);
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

for (const client of ["claude", "codex"] as const) {
  test(`connect deletes the cab skill it wrote for ${client}, listing it, and keeps a differing one`, async (t) => {
    const it = await setup(t);
    const file = join(it.home, skillDir[client], "cab", "SKILL.md");
    await mkdir(join(file, ".."));
    await writeFile(file, skill);
    // A dry run lists the deletion and changes nothing.
    assert.equal(await connectClient(client, it.options()), 1);
    assert.match(
      await it.printed(),
      /Would .*delete the cab skill .*MCP server/,
    );
    assert.equal(await read(file), skill);

    assert.equal(await connectClient(client, it.options({ yes: true })), 0);
    assert.match(
      await it.printed(),
      /Deleted the cab skill .*: cab's guidance now comes from its MCP server\./,
    );
    assert.equal(await read(file), undefined);
    assert.equal(
      await stat(join(file, "..")).then(
        () => true,
        () => false,
      ),
      false,
    );
    // Their own skills folder stays.
    assert.equal(
      await read(join(it.home, skillDir[client], "mine", "SKILL.md")),
      "mine\n",
    );

    // Once gone, connect has nothing to say about it.
    assert.equal(await connectClient(client, it.options({ yes: true })), 0);
    assert.doesNotMatch(await it.printed(), /skill/);

    await mkdir(join(file, ".."));
    await writeFile(file, "my own cab notes\n");
    assert.equal(await connectClient(client, it.options({ yes: true })), 0);
    assert.match(await it.printed(), /Left .*SKILL\.md alone/);
    assert.equal(await read(file), "my own cab notes\n");
  });
}

test("a cab skill the operator edits while connect asks is kept", async (t) => {
  const it = await setup(t);
  const file = join(it.home, skillDir.claude, "cab", "SKILL.md");
  await mkdir(join(file, ".."));
  await writeFile(file, skill);
  const confirm = async () => {
    await writeFile(file, "edited while asked\n");
    return true;
  };
  assert.equal(await connectClient("claude", it.options({ confirm })), 0);
  assert.match(await it.printed(), /Left .*SKILL\.md alone/);
  assert.equal(await read(file), "edited while asked\n");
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
  assert.ok(
    text.includes(
      `Add cab to Codex in ${join(it.home, ".codex", "config.toml")}:`,
    ),
  );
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
  assert.deepEqual(await it.calls(), []);

  // Connected already, --print still prints the setup and runs nothing.
  assert.equal(
    await connectClient("antigravity", it.options({ yes: true })),
    0,
  );
  await it.printed();
  const ran = (await it.calls()).length;
  assert.equal(
    await connectClient("antigravity", it.options({ print: true })),
    0,
  );
  const again = await it.printed();
  assert.ok(again.includes(mcpSetup("antigravity", file, url)));
  assert.match(again, /Kept Antigravity's live credential/);
  assert.equal((await it.calls()).length, ran);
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

  // Disconnect cannot remove an entry it cannot read, so it says so and fails.
  assert.equal(await disconnectClient("antigravity", options), 1);
  assert.match(
    await it.printed(),
    /Could not remove the cab entry: agy is not on PATH/,
  );
});

test("a client not on PATH, given a token, says to run connect with the same --url and --token-stdin", async (t) => {
  const it = await setup(t);
  const token = `ens_${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}_${"a".repeat(43)}`;
  const options = it.options({
    yes: true,
    url: "https://cab.example.com",
    token,
    database: undefined,
    resolve: async () => {
      throw new Error("agy is not on PATH");
    },
  });
  assert.equal(await connectClient("antigravity", options), 1);
  const text = await it.printed();
  assert.match(
    text,
    /run cab-assistant connect antigravity --url https:\/\/cab\.example\.com --token-stdin and give it the token again/,
  );
  assert.ok(!text.includes(token));
  assert.equal(await read(tokenFile(it.dataDir, "antigravity")), undefined);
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
  const printRotate = await run(
    "connect",
    "antigravity",
    "--print",
    "--rotate",
  );
  assert.equal(printRotate.code, 2);
  assert.match(printRotate.stderr, /--rotate revokes a credential/);
  const disconnectYes = await run("disconnect", "antigravity", "--yes");
  assert.equal(disconnectYes.code, 2);
  assert.match(disconnectYes.stderr, /disconnect takes no --print/);
  const mailto = await run(
    "connect",
    "antigravity",
    "--yes",
    "--url",
    "mailto:a@example.test",
  );
  assert.equal(mailto.code, 2);
  assert.match(mailto.stderr, /--url must be an http or https address/);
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

test("connect --token-stdin on another machine saves the token with no cab database, and disconnect removes it all", async (t) => {
  const home = await temp(t, "cab-connect-home-");
  const bin = await temp(t, "cab-connect-bin-");
  const dataDir = join(home, ".cab-assistant");
  await fakeMcpClients(bin);
  const run = async (input: string, ...args: string[]) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: { HOME: home, PATH: bin },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => {
      stdout += c;
    });
    child.stderr.on("data", (c) => {
      stderr += c;
    });
    child.stdin.end(input);
    const [code] = (await once(child, "close")) as [number];
    return { code, stdout, stderr };
  };
  const token = `ens_${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}_${"a".repeat(43)}`;
  const remote = "https://cab.example.com";
  for (const [args, said] of [
    [["--token-stdin", "--yes"], /--token-stdin needs --url/],
    [["--url", remote, "--token-stdin", "--rotate"], /takes no --token-stdin/],
  ] as const) {
    const refused = await run(`${token}\n`, "connect", "claude", ...args);
    assert.equal(refused.code, 2);
    assert.match(refused.stderr, said);
  }
  const notToken = await run(
    "secret-ish\n",
    "connect",
    "claude",
    "--url",
    remote,
    "--token-stdin",
    "--yes",
  );
  assert.equal(notToken.code, 2);
  assert.match(notToken.stderr, /--token-stdin read no cab token/);
  assert.ok(!notToken.stderr.includes("secret-ish"));
  const disconnectToken = await run(
    "",
    "disconnect",
    "claude",
    "--token-stdin",
  );
  assert.equal(disconnectToken.code, 2);

  // Piped without --yes, it says what it would do and changes nothing.
  const asked = await run(
    `${token}\n`,
    "connect",
    "claude",
    "--url",
    remote,
    "--token-stdin",
  );
  assert.equal(asked.code, 1);
  assert.match(asked.stdout, /Would save the given token to/);
  assert.equal(await read(tokenFile(dataDir, "claude")), undefined);

  for (const client of ["claude", "codex", "antigravity"] as const) {
    const connected = await run(
      `${token}\n`,
      "connect",
      client,
      "--url",
      remote,
      "--token-stdin",
      "--yes",
    );
    assert.equal(connected.code, 0, connected.stderr);
    assert.ok(!connected.stdout.includes(token));
    assert.match(connected.stdout, /Saved the given token to/);
    const file = tokenFile(dataDir, client);
    assert.equal(await readFile(file, "utf8"), `${token}\n`);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal(
      await read(join(home, skillDir[client], "cab", "SKILL.md")),
      client === "antigravity" ? skill : undefined,
    );
    assert.match(
      (await entryOf(home, client)) ?? "",
      client === "codex"
        ? /"--url", "https:\/\/cab\.example\.com"\]\ntool_timeout_sec = 120/
        : / --url https:\/\/cab\.example\.com$/,
    );

    const disconnected = await run("", "disconnect", client);
    assert.equal(disconnected.code, 0, disconnected.stderr);
    assert.match(disconnected.stdout, /no cab database, so revoke/);
    assert.equal(await entryOf(home, client), undefined);
    assert.equal(await read(file), undefined);
    assert.equal(
      await read(join(home, skillDir[client], "cab", "SKILL.md")),
      undefined,
    );
  }
  // Neither command opened, or made, a cab database.
  assert.equal(await read(join(dataDir, "assistant.sqlite")), undefined);
});

/** A client whose every call is answered by `answer`; calls are recorded. */
function scripted(
  answer: (args: string) => {
    status?: number;
    stdout?: string;
    stderr?: string;
  },
) {
  const calls: string[] = [];
  return {
    calls,
    run: async (_file: string, args: string[]) => {
      calls.push(args.join(" "));
      return { status: 0, stdout: "", stderr: "", ...answer(args.join(" ")) };
    },
  };
}

test("a failed entry read stops connect before any change, and disconnect still runs its other steps", async (t) => {
  const it = await setup(t);
  const client = scripted((args) =>
    args.startsWith("mcp get") ? { status: 1, stderr: "config is locked" } : {},
  );
  await assert.rejects(
    connectClient("codex", it.options({ yes: true, run: client.run })),
    /codex mcp get cab --json failed: config is locked/,
  );
  assert.deepEqual(it.store.list(), []);
  assert.equal(await read(tokenFile(it.dataDir, "codex")), undefined);
  assert.equal(
    await read(join(it.home, ".codex/skills/cab/SKILL.md")),
    undefined,
  );

  assert.equal(await connectClient("codex", it.options({ yes: true })), 0);
  await it.printed();
  assert.equal(
    await disconnectClient("codex", it.options({ run: client.run })),
    1,
  );
  const text = await it.printed();
  assert.match(text, /Could not remove cab from Codex: .*config is locked/);
  assert.match(text, /Skipped the cab skill/);
  assert.match(text, /Revoked Codex's credential/);
  // The failed connect's read, then disconnect's: no remove.
  assert.deepEqual(client.calls, ["mcp get cab --json", "mcp get cab --json"]);
});

test("a Claude Code cab entry outside user scope is left alone", async (t) => {
  const it = await setup(t);
  const client = scripted(() => ({
    stdout:
      "cab:\n  Scope: Local config (private to you in this project)\n  Type: stdio\n  Command: other\n",
  }));
  await assert.rejects(
    connectClient("claude", it.options({ yes: true, run: client.run })),
    /cab entry in Local config .* which cab leaves alone/,
  );
  assert.deepEqual(it.store.list(), []);
  assert.equal(
    await disconnectClient("claude", it.options({ run: client.run })),
    0,
  );
  assert.match(
    await it.printed(),
    /Left Claude Code's cab entry alone: it is in Local config/,
  );
  assert.deepEqual(client.calls, ["mcp get cab", "mcp get cab"]);
});

test("a disabled cab entry counts as differing and is replaced", async (t) => {
  const it = await setup(t);
  const want = (client: McpClient) => [
    "cab-assistant",
    "mcp",
    "--token-file",
    tokenFile(it.dataDir, client),
    "--url",
    url,
  ];
  const agy = scripted((args) =>
    args === "mcp list"
      ? {
          stdout: `NAME  TYPE   STATUS    COMMAND/URL\ncab   stdio  disabled  ${want("antigravity").join(" ")}\n`,
        }
      : {},
  );
  assert.equal(
    await connectClient("antigravity", it.options({ yes: true, run: agy.run })),
    0,
  );
  assert.match(await it.printed(), /Replaced cab in Antigravity/);
  assert.ok(agy.calls.some((call) => call.startsWith("mcp add cab --")));

  const [command, ...args] = want("codex");
  const codex = scripted((call) =>
    call === "mcp get cab --json"
      ? {
          stdout: JSON.stringify({
            enabled: false,
            transport: { type: "stdio", command, args },
            tool_timeout_sec: 120,
          }),
        }
      : {},
  );
  // What the scripted add leaves for cab to give a timeout.
  await writeFile(
    join(it.home, ".codex", "config.toml"),
    `[mcp_servers.cab]\ncommand = "cab-assistant"\n`,
  );
  assert.equal(
    await connectClient("codex", it.options({ yes: true, run: codex.run })),
    0,
  );
  assert.match(await it.printed(), /Replaced cab in Codex/);
});

test("a codex entry cab cannot read stops connect before any change", async (t) => {
  const it = await setup(t);
  const client = scripted((args) =>
    args === "mcp get cab --json" ? { stdout: "{}" } : {},
  );
  await assert.rejects(
    connectClient("codex", it.options({ yes: true, run: client.run })),
    /printed an entry cab cannot read/,
  );
  assert.deepEqual(it.store.list(), []);
  assert.deepEqual(client.calls, ["mcp get cab --json"]);
});

test("a codex add that leaves no config.toml where cab looks is an error", async (t) => {
  const it = await setup(t);
  await rm(join(it.home, ".codex", "config.toml"));
  const client = scripted((args) =>
    args.startsWith("mcp get")
      ? { status: 1, stderr: "Error: No MCP server named 'cab' found." }
      : {},
  );
  await assert.rejects(
    connectClient("codex", it.options({ yes: true, run: client.run })),
    /ENOENT/,
  );
});

test("CODEX_HOME and CLAUDE_CONFIG_DIR place the clients' config and the skill cab deletes", async (t) => {
  const home = await temp(t, "cab-connect-home-");
  const bin = await temp(t, "cab-connect-bin-");
  const codexHome = await temp(t, "cab-connect-codex-");
  const claudeDir = await temp(t, "cab-connect-claude-");
  const dataDir = join(await temp(t, "cab-connect-"), "data");
  await fakeMcpClients(bin, ["claude", "codex"]);
  for (const dir of [codexHome, claudeDir]) {
    await mkdir(join(dir, "skills", "cab"), { recursive: true });
    await writeFile(join(dir, "skills", "cab", "SKILL.md"), skill);
  }
  for (const client of ["codex", "claude"]) {
    const child = spawn(
      process.execPath,
      [cli, "connect", client, "--yes", "--data-dir", dataDir],
      {
        env: {
          HOME: home,
          PATH: bin,
          CODEX_HOME: codexHome,
          CLAUDE_CONFIG_DIR: claudeDir,
        },
        stdio: "ignore",
      },
    );
    assert.deepEqual(await once(child, "close"), [0, null]);
  }
  assert.match(
    (await read(join(codexHome, "config.toml"))) ?? "",
    /^\[mcp_servers\.cab\]\n.*\n.*\ntool_timeout_sec = 120\n$/,
  );
  assert.ok(await read(join(claudeDir, ".claude.json")));
  assert.equal(
    await read(join(codexHome, "skills", "cab", "SKILL.md")),
    undefined,
  );
  assert.equal(
    await read(join(claudeDir, "skills", "cab", "SKILL.md")),
    undefined,
  );
  for (const unused of [".codex", ".claude", ".claude.json"])
    assert.equal(
      await stat(join(home, unused)).then(
        () => true,
        () => false,
      ),
      false,
    );
});

test("the Codex timeout goes only in cab's table, keeping every other byte and the mode", async (t) => {
  const dir = await temp(t, "cab-connect-codex-");
  const file = join(dir, "config.toml");
  const rest =
    '[mcp_servers.other]\ncommand = "other"\ntool_timeout_sec = 30\n';
  await writeFile(
    file,
    `model = "x"\n\n[mcp_servers.cab]\ncommand = "cab-assistant"\n\n${rest}`,
  );
  await chmod(file, 0o640);
  await setCodexToolTimeout(dir);
  assert.equal(
    await read(file),
    `model = "x"\n\n[mcp_servers.cab]\ncommand = "cab-assistant"\ntool_timeout_sec = 120\n\n${rest}`,
  );
  assert.equal((await stat(file)).mode & 0o777, 0o640);
});

test("disconnect deletes a token file whose credential is unknown and says so", async (t) => {
  const it = await setup(t);
  const other = join(it.dataDir, "other.sqlite");
  const db = openDatabase(other);
  const { token } = new CredentialStore(db).issue({ name: "x", scope: "read" });
  db.close();
  const file = tokenFile(it.dataDir, "codex");
  await mkdir(join(it.dataDir, "tokens"));
  await writeFile(file, `${token}\n`);
  assert.equal(await disconnectClient("codex", it.options()), 0);
  assert.match(
    await it.printed(),
    /Found no credential for Codex's token; deleted/,
  );
  assert.equal(await read(file), undefined);
});
