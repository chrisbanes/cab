import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { tokenFile } from "../server/connect.js";
import {
  apiErrorSchema,
  assistantCredentialListResponseSchema,
  assistantHostConnectionResponseSchema,
} from "../server/contracts.js";
import type { McpClient } from "../server/mcp-setup.js";
import { createFixture, fakeMcpClients, sessionClient } from "./fixtures.js";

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

/** A served fixture whose host runs fake clients in a throwaway HOME; `missing` are off PATH. */
async function setup(t: TestContext, missing: readonly string[] = []) {
  const temp = async (prefix: string) => {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
  };
  const home = await temp("cab-host-home-");
  const bin = await temp("cab-host-bin-");
  await fakeMcpClients(bin);
  const f = await createFixture(t, undefined, undefined, undefined, {
    home,
    resolve: async (name) => {
      if (missing.includes(name)) throw new Error(`${name} is not on PATH`);
      await access(join(bin, name));
      return join(bin, name);
    },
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
    assert.match(steps, /Wrote the cab skill to /);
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
    assert.equal(await read(join(s.home, skillFile[agent])), skill);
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

    const disconnected = await s.post("disconnect", { client: agent });
    assert.equal(disconnected.outcome, "done", disconnected.steps.join("\n"));
    const removed = disconnected.steps.join("\n");
    assert.match(removed, /Removed cab from/);
    assert.match(removed, /Deleted the cab skill/);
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
  const url = `${s.web.origin}${api}/host-connections/connect`;
  const body = JSON.stringify({ client: "claude" });
  const json = { "content-type": "application/json" };
  const refused = async (
    headers: Record<string, string>,
    status: number,
    code: string,
  ) => {
    const response = await fetch(url, { method: "POST", headers, body });
    assert.equal(response.status, status, JSON.stringify(headers));
    assert.equal(apiErrorSchema.parse(await response.json()).error.code, code);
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
  assert.deepEqual(await s.calls(), []);
  assert.equal(s.f.service.credentials.list().length, 1);
  assert.equal(await read(tokenFile(s.f.dataDir, "claude")), undefined);
});

test("an agent whose executable cab can't find gets the command to run, and nothing changes", async (t) => {
  const s = await setup(t, ["agy"]);
  const connect = await s.post("connect", { client: "antigravity" });
  assert.equal(connect.outcome, "not-found");
  assert.equal(connect.command, "cab-assistant connect antigravity");
  assert.match(connect.steps.join("\n"), /agy is not on the PATH/);
  const disconnect = await s.post("disconnect", { client: "antigravity" });
  assert.equal(disconnect.outcome, "not-found");
  assert.equal(disconnect.command, "cab-assistant disconnect antigravity");
  assert.deepEqual(await s.calls(), []);
  assert.deepEqual(s.f.service.credentials.list(), []);
  assert.equal(await read(tokenFile(s.f.dataDir, "antigravity")), undefined);
  assert.equal(await read(join(s.home, skillFile.antigravity)), undefined);
});
