import assert from "node:assert/strict";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { type ClientOptions, tokenFile } from "../server/connect.js";
import {
  apiErrorSchema,
  assistantCredentialListResponseSchema,
  assistantHostConnectionResponseSchema,
} from "../server/contracts.js";
import { type McpClient, shellWord } from "../server/mcp-setup.js";
import {
  cleanup,
  createFixture,
  fakeMcpClients,
  sessionClient,
  until,
} from "./fixtures.js";

const api = "/api/assistant/v1";
const skill = await readFile(
  new URL("../../../assistant/skills/cab/SKILL.md", import.meta.url),
  "utf8",
);
const skillFile: Record<McpClient, string> = {
  claude: ".claude/skills/cab/SKILL.md",
  codex: ".codex/skills/cab/SKILL.md",
  antigravity: ".gemini/config/skills/cab/SKILL.md",
};

const read = (file: string) => readFile(file, "utf8").catch(() => undefined);

/**
 * A served fixture whose host runs fake clients in a throwaway HOME; `missing` are off PATH,
 * `resolving` runs as cab looks one up, and `run`, when given, answers in place of the fakes.
 */
async function setup(
  t: TestContext,
  {
    missing = [],
    resolving,
    run,
  }: {
    missing?: readonly string[];
    resolving?: () => Promise<void>;
    run?: ClientOptions["run"];
  } = {},
) {
  const temp = async (prefix: string) => {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    cleanup(t, () => rm(dir, { recursive: true, force: true }));
    return dir;
  };
  const home = await temp("cab-host-home-");
  const bin = await temp("cab-host-bin-");
  await fakeMcpClients(bin);
  const f = await createFixture(t, undefined, undefined, undefined, {
    home,
    resolve: async (name) => {
      await resolving?.();
      if (missing.includes(name)) throw new Error(`${name} is not on PATH`);
      await access(join(bin, name));
      return join(bin, name);
    },
    run,
  });
  const web = await f.startWeb();
  const client = await sessionClient(web);
  /** Every call a fake client received, as its arguments. */
  const calls = async () =>
    ((await read(join(home, "client-calls.log"))) ?? "")
      .split("\n")
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as string[]).join(" "));
  const post = async (action: string, body: unknown) => {
    const response = await client.post(
      `${api}/host-connections/${action}`,
      body,
    );
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return assistantHostConnectionResponseSchema.parse(JSON.parse(text));
  };
  const listed = async () =>
    assistantCredentialListResponseSchema.parse(
      await (await client.get(`${api}/credentials`)).json(),
    );
  return { f, web, home, client, calls, post, listed };
}

for (const agent of ["claude", "codex", "antigravity"] as const) {
  test(`Settings connects and disconnects ${agent} on the host with the command line's steps`, async (t) => {
    const s = await setup(t);
    const file = tokenFile(s.f.dataDir, agent);
    const loopback = s.web.origins.find((o) => o.includes("127.0.0.1"))!;

    const connected = await s.post("connect", { client: agent });
    assert.equal(connected.outcome, "done", connected.steps.join("\n"));
    assert.equal(connected.client, agent);
    assert.equal(connected.command, undefined);
    const steps = connected.steps.join("\n");
    assert.match(steps, /Issued .* a read-write credential in/);
    assert.match(steps, /Added cab in /);
    if (agent === "antigravity") assert.match(steps, /Wrote the cab skill to /);
    else assert.doesNotMatch(steps, /skill/);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const token = (await readFile(file, "utf8")).trim();
    assert.ok(!JSON.stringify(connected).includes(token));
    assert.ok(
      (await s.calls()).some((call) =>
        call.endsWith(
          `cab -- cab-assistant mcp --token-file ${file} --url ${loopback}`,
        ),
      ),
    );
    assert.equal(
      await read(join(s.home, skillFile[agent])),
      agent === "antigravity" ? skill : undefined,
    );
    const credential = s.f.service.credentials.verify(token);
    assert.equal(credential?.scope, "read-write");
    assert.deepEqual((await s.listed()).hostConnections, [
      { client: agent, credentialId: credential.id },
    ]);

    // A second connect finds everything in place and changes nothing.
    const again = await s.post("connect", { client: agent });
    assert.equal(again.outcome, "done");
    assert.match(again.steps.join("\n"), /is connected; nothing changed/);
    assert.equal(s.f.service.credentials.list().length, 1);

    const disconnected = await s.post("disconnect", {
      client: agent,
      credentialId: credential.id,
    });
    assert.equal(disconnected.outcome, "done", disconnected.steps.join("\n"));
    const removed = disconnected.steps.join("\n");
    assert.match(removed, /Removed cab from/);
    assert.match(
      removed,
      agent === "antigravity"
        ? /Deleted the cab skill/
        : /Skipped the cab skill/,
    );
    assert.match(removed, /Revoked .*'s credential and deleted/);
    assert.equal(await read(file), undefined);
    assert.equal(await read(join(s.home, skillFile[agent])), undefined);
    assert.equal(s.f.service.credentials.list()[0]?.state, "revoked");
    assert.deepEqual((await s.listed()).hostConnections, []);
  });
}

test("the host routes take only Claude Code, Codex or Antigravity, and the client alone", async (t) => {
  const s = await setup(t);
  for (const body of [
    { client: "cursor" },
    { client: "claude --help" },
    { client: "claude", url: "http://example.com" },
    { client: "claude", home: "/tmp" },
    { client: "claude", credentialId: "../../tokens" },
    { client: "cursor", credentialId: randomUUID() },
    {},
  ])
    for (const action of ["connect", "disconnect"]) {
      const response = await s.client.post(
        `${api}/host-connections/${action}`,
        body,
      );
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal(
        apiErrorSchema.parse(await response.json()).error.code,
        "invalid-input",
      );
    }
  assert.deepEqual(await s.calls(), []);
  assert.deepEqual(s.f.service.credentials.list(), []);
});

test("the host routes refuse bearer credentials and requests without a valid session and CSRF token", async (t) => {
  const s = await setup(t);
  const { token } = s.f.service.credentials.issue({
    name: "Agent",
    scope: "read-write",
  });
  const body = JSON.stringify({ client: "claude" });
  const json = { "content-type": "application/json" };
  for (const action of ["connect", "disconnect"]) {
    const url = `${s.web.origin}${api}/host-connections/${action}`;
    const refused = async (
      headers: Record<string, string>,
      status: number,
      code: string,
    ) => {
      const response = await fetch(url, { method: "POST", headers, body });
      assert.equal(
        response.status,
        status,
        `${action} ${JSON.stringify(headers)}`,
      );
      assert.equal(
        apiErrorSchema.parse(await response.json()).error.code,
        code,
      );
    };
    await refused(
      { ...json, authorization: `Bearer ${token}` },
      403,
      "forbidden",
    );
    // A bearer credential beside the session is still a bearer request.
    await refused(
      {
        ...json,
        authorization: `Bearer ${token}`,
        cookie: s.client.cookie,
        origin: s.web.origin,
        "x-csrf-token": s.client.csrf,
      },
      403,
      "forbidden",
    );
    await refused(
      { ...json, origin: s.web.origin, "x-csrf-token": s.client.csrf },
      401,
      "unauthenticated",
    );
    await refused(
      { ...json, cookie: s.client.cookie, origin: s.web.origin },
      403,
      "forbidden",
    );
    await refused(
      {
        ...json,
        cookie: s.client.cookie,
        origin: s.web.origin,
        "x-csrf-token": "x".repeat(43),
      },
      403,
      "forbidden",
    );
    await refused(
      { ...json, cookie: s.client.cookie, "x-csrf-token": s.client.csrf },
      403,
      "forbidden",
    );
  }
  assert.deepEqual(await s.calls(), []);
  assert.equal(s.f.service.credentials.list().length, 1);
  assert.equal(await read(tokenFile(s.f.dataDir, "claude")), undefined);
});

test("an agent whose executable cab can't find gets the command to run, and nothing changes", async (t) => {
  const s = await setup(t, { missing: ["agy"] });
  const connect = await s.post("connect", { client: "antigravity" });
  assert.equal(connect.outcome, "not-found");
  // The service's own address and data directory, so the command acts on this cab.
  assert.equal(
    connect.command,
    `cab-assistant connect antigravity --url ${s.web.origin} --data-dir ${shellWord(s.f.dataDir)}`,
  );
  assert.match(connect.steps.join("\n"), /agy is not on the PATH/);
  assert.deepEqual(s.f.service.credentials.list(), []);
  assert.equal(await read(tokenFile(s.f.dataDir, "antigravity")), undefined);
  // Connected outside cab: a disconnect of the credential it holds still gets the command.
  const { credential, token } = s.f.service.credentials.issue({
    name: "Antigravity",
    scope: "read-write",
  });
  const file = tokenFile(s.f.dataDir, "antigravity");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${token}\n`);
  const disconnect = await s.post("disconnect", {
    client: "antigravity",
    credentialId: credential.id,
  });
  assert.equal(disconnect.outcome, "not-found");
  assert.equal(
    disconnect.command,
    `cab-assistant disconnect antigravity --data-dir ${shellWord(s.f.dataDir)}`,
  );
  assert.deepEqual(await s.calls(), []);
  assert.equal(s.f.service.credentials.list()[0]?.state, "active");
  assert.equal(await read(file), `${token}\n`);
  assert.equal(await read(join(s.home, skillFile.antigravity)), undefined);
});

test("a stale host disconnect is refused before cab looks for the executable", async (t) => {
  const s = await setup(t, { missing: ["agy"] });
  const { token } = s.f.service.credentials.issue({
    name: "Antigravity",
    scope: "read-write",
  });
  const file = tokenFile(s.f.dataDir, "antigravity");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${token}\n`);
  // A page loaded before a reconnect: the command it would get removes the newer connection.
  const response = await s.client.post(`${api}/host-connections/disconnect`, {
    client: "antigravity",
    credentialId: randomUUID(),
  });
  assert.equal(response.status, 409);
  assert.equal(
    apiErrorSchema.parse(await response.json()).error.code,
    "conflict",
  );
  assert.equal(await read(file), `${token}\n`);
  assert.equal(s.f.service.credentials.list()[0]?.state, "active");
});

test("a host connection queued behind another runs nothing once the session has ended", async (t) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: string[] = [];
  const s = await setup(t, {
    // The first call waits until released, so the second request queues behind it.
    run: async (_file, args) => {
      calls.push(args.join(" "));
      if (calls.length === 1) await held;
      return args[1] === "get"
        ? { status: 1, stdout: "", stderr: 'No MCP server named "cab".' }
        : { status: 0, stdout: "", stderr: "" };
    },
  });
  let entered = 0;
  const hostConnection = s.f.service.hostConnection.bind(s.f.service);
  s.f.service.hostConnection = (...args) => {
    entered++;
    return hostConnection(...args);
  };
  const first = s.client.post(`${api}/host-connections/connect`, {
    client: "claude",
  });
  await until(() => calls.length === 1);
  const second = s.client.post(`${api}/host-connections/disconnect`, {
    client: "claude",
    credentialId: randomUUID(),
  });
  // The second passed its first check and waits behind the first.
  await until(() => entered === 2);
  const logout = await s.client.post("/api/logout", {});
  assert.equal(logout.status, 200);
  release();
  await first;
  const refused = await second;
  assert.equal(refused.status, 401);
  assert.equal(
    apiErrorSchema.parse(await refused.json()).error.code,
    "unauthenticated",
  );
  // Only the first connect ran: its read and add, and no disconnect's remove.
  assert.deepEqual(calls, [
    "mcp get cab",
    `mcp add --scope user cab -- cab-assistant mcp --token-file ${tokenFile(s.f.dataDir, "claude")} --url ${s.web.origin}`,
  ]);
  assert.equal(s.f.service.credentials.list()[0]?.state, "active");
});

test("a token file with no known credential connects nothing", async (t) => {
  const s = await setup(t);
  const file = tokenFile(s.f.dataDir, "codex");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    `ens_${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}_${"a".repeat(43)}\n`,
  );
  await writeFile(tokenFile(s.f.dataDir, "claude"), "not a token\n");
  // One cab can't read is no connection, and the list still answers.
  await mkdir(tokenFile(s.f.dataDir, "antigravity"));
  s.f.service.credentials.issue({ name: "Other", scope: "read" });
  const listed = await s.listed();
  assert.deepEqual(listed.hostConnections, []);
  assert.equal(listed.credentials.length, 1);
});

test("a host disconnect acts only on the credential the page confirmed", async (t) => {
  const s = await setup(t);
  const connected = await s.post("connect", { client: "codex" });
  assert.equal(connected.outcome, "done");
  const file = tokenFile(s.f.dataDir, "codex");
  const token = await readFile(file, "utf8");
  const cabSkill = join(s.home, skillFile.codex);
  await mkdir(dirname(cabSkill), { recursive: true });
  await writeFile(cabSkill, skill);
  const calls = (await s.calls()).length;
  // A page loaded before a reconnect still shows the replaced credential.
  const response = await s.client.post(`${api}/host-connections/disconnect`, {
    client: "codex",
    credentialId: randomUUID(),
  });
  assert.equal(response.status, 409);
  assert.equal(
    apiErrorSchema.parse(await response.json()).error.code,
    "conflict",
  );
  assert.equal((await s.calls()).length, calls);
  assert.equal(await readFile(file, "utf8"), token);
  assert.equal(await read(cabSkill), skill);
  assert.equal(s.f.service.credentials.list()[0]?.state, "active");
});

test("a host disconnect is refused when the connection changes while cab looks for the executable", async (t) => {
  let resolving = async () => {};
  const s = await setup(t, { resolving: () => resolving() });
  const connected = await s.post("connect", { client: "codex" });
  assert.equal(connected.outcome, "done");
  const confirmed = s.f.service.credentials.list()[0]!.id;
  const file = tokenFile(s.f.dataDir, "codex");
  const calls = (await s.calls()).length;
  // Reconnected from the command line while the page's disconnect looks for codex.
  const { token } = s.f.service.credentials.issue({
    name: "Codex",
    scope: "read-write",
  });
  resolving = async () => writeFile(file, `${token}\n`);
  const response = await s.client.post(`${api}/host-connections/disconnect`, {
    client: "codex",
    credentialId: confirmed,
  });
  assert.equal(response.status, 409);
  assert.equal((await s.calls()).length, calls);
  assert.equal(await read(file), `${token}\n`);
  assert.deepEqual(
    s.f.service.credentials.list().map((c) => c.state),
    ["active", "active"],
  );
});

test("a host disconnect with a failed step gives the command to finish it", async (t) => {
  const s = await setup(t, {
    // Claude Code has a user-scope cab entry it refuses to remove.
    run: async (_file, args) =>
      args[1] === "get"
        ? {
            status: 0,
            stdout:
              "cab:\n  Scope: User config (available in all your projects)\n",
            stderr: "",
          }
        : { status: 1, stdout: "", stderr: "permission denied" },
  });
  const { credential, token } = s.f.service.credentials.issue({
    name: "Claude Code",
    scope: "read-write",
  });
  const file = tokenFile(s.f.dataDir, "claude");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${token}\n`);
  const result = await s.post("disconnect", {
    client: "claude",
    credentialId: credential.id,
  });
  assert.equal(result.outcome, "failed");
  assert.match(
    result.steps.join("\n"),
    /Could not remove cab from Claude Code/,
  );
  assert.equal(
    result.command,
    `cab-assistant disconnect claude --data-dir ${shellWord(s.f.dataDir)}`,
  );
  // The rest still ran: the credential is revoked and its token file gone.
  assert.equal(s.f.service.credentials.list()[0]?.state, "revoked");
  assert.equal(await read(file), undefined);
});
