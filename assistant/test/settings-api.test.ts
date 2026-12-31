import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { writeAtomic } from "../server/config-file.js";
import {
  apiErrorSchema,
  assistantCheckInSettingsSchema,
  assistantCredentialIssueResponseSchema,
  assistantCredentialListResponseSchema,
  assistantCredentialResponseSchema,
  assistantDecisionResponseSchema,
  assistantTodayResponseSchema,
} from "../server/contracts.js";
import { CredentialStore } from "../server/credentials.js";
import { migrations, openDatabase } from "../server/db.js";
import { configSchema, readConfig } from "../server/service.js";
import { createFixture, sessionClient } from "./fixtures.js";

const api = "/api/assistant/v1";
const secret = "never-shown-secret-value";
const config = {
  agent: { runtime: "claude" as const },
  secrets: { API_KEY: secret },
  network: { allowedDomains: ["example.com"] },
  attention: { checkIntervalMinutes: 60 },
};

async function setup(t: TestContext) {
  const f = await createFixture(t, config);
  const web = await f.startWeb();
  const client = await sessionClient(web);
  const file = join(f.dataDir, "config.json");
  return {
    f,
    web,
    client,
    file,
    raw: () => readFile(file, "utf8"),
    async checkIns() {
      const response = await client.get(`${api}/settings/check-ins`);
      const text = await response.text();
      assert.equal(response.status, 200, text);
      return {
        text,
        ...assistantCheckInSettingsSchema.parse(JSON.parse(text)),
      };
    },
    async nextCheckInAt() {
      const response = await client.get(`${api}/today`);
      return assistantTodayResponseSchema.parse(await response.json())
        .nextCheckInAt;
    },
  };
}

const code = async (response: Response) =>
  apiErrorSchema.parse(await response.json()).error.code;

test("check-ins round-trip through config.json, keeping every other key, and apply without a restart", async (t) => {
  const s = await setup(t);
  const empty = await s.checkIns();
  assert.equal(empty.checkIns, null);
  assert.ok(empty.systemTimeZone);
  // Only check-ins are returned: no secret, agent, network or interval.
  for (const hidden of [secret, "secrets", "agent", "allowedDomains", "60"])
    assert.ok(!empty.text.includes(hidden), hidden);
  assert.equal(await s.nextCheckInAt(), null);

  const checkIns = {
    weekdays: ["09:00", "17:30"],
    weekends: [],
    timeZone: "Europe/London",
  };
  const saved = await s.client.post(`${api}/settings/check-ins`, { checkIns });
  assert.equal(saved.status, 200);
  assert.deepEqual(
    assistantCheckInSettingsSchema.parse(await saved.json()).checkIns,
    checkIns,
  );
  assert.deepEqual((await s.checkIns()).checkIns, checkIns);
  // What the CLI and the service read: valid, the same check-ins, every other key kept.
  const written = JSON.parse(await s.raw());
  assert.deepEqual(configSchema.parse(written), written);
  assert.deepEqual(readConfig(s.f.dataDir), {
    ...config,
    attention: { checkIntervalMinutes: 60, checkIns },
  });
  assert.equal((await stat(s.file)).mode & 0o777, 0o600);
  // Today measures against the new check-ins at once.
  assert.notEqual(await s.nextCheckInAt(), null);

  const cleared = await s.client.post(`${api}/settings/check-ins`, {
    checkIns: null,
  });
  assert.equal(cleared.status, 200);
  assert.deepEqual(readConfig(s.f.dataDir), config);
  assert.equal(await s.nextCheckInAt(), null);
  assert.deepEqual(
    await readdir(s.f.dataDir).then((n) => n.filter((x) => x.endsWith(".tmp"))),
    [],
  );
});

test("clearing check-ins drops an attention left empty", async (t) => {
  const s = await setup(t);
  await s.f.configure({ agent: { runtime: "claude" } });
  await s.client.post(`${api}/settings/check-ins`, {
    checkIns: { weekdays: ["09:00"] },
  });
  await s.client.post(`${api}/settings/check-ins`, { checkIns: null });
  assert.deepEqual(JSON.parse(await s.raw()), { agent: { runtime: "claude" } });
});

test("invalid check-ins are refused, naming the field, and config.json is unchanged", async (t) => {
  const s = await setup(t);
  const before = await s.raw();
  for (const checkIns of [
    { weekdays: ["25:00"] },
    { weekdays: [] },
    { weekdays: ["09:00", "09:00"] },
    { weekdays: ["09:00"], timeZone: "Mars/Base" },
    { weekdays: ["09:00"], other: true },
  ]) {
    const response = await s.client.post(`${api}/settings/check-ins`, {
      checkIns,
    });
    assert.equal(response.status, 400, JSON.stringify(checkIns));
    const { error } = apiErrorSchema.parse(await response.json());
    assert.equal(error.code, "invalid-input");
    assert.ok(
      error.fieldPaths?.some((p) => p.startsWith("checkIns")),
      JSON.stringify(error),
    );
  }
  assert.equal(await s.raw(), before);
});

test("an unreadable or invalid config.json refuses check-in reads and writes and is left as it was", async (t) => {
  const s = await setup(t);
  for (const text of ["{not json", JSON.stringify({ unknownKey: 1 })]) {
    await writeFile(s.file, text);
    const read = await s.client.get(`${api}/settings/check-ins`);
    assert.equal(read.status, 409);
    assert.equal(await code(read), "config-invalid");
    const write = await s.client.post(`${api}/settings/check-ins`, {
      checkIns: { weekdays: ["09:00"] },
    });
    assert.equal(write.status, 409);
    assert.equal(await code(write), "config-invalid");
    assert.equal(await s.raw(), text);
  }
});

test("credentials are issued with their token once and the apps they may name, listed without it, and revoked", async (t) => {
  const s = await setup(t);
  const issue = async (
    scope: "read" | "read-write",
    name: string,
    apps?: string[],
  ) => {
    const response = await s.client.post(`${api}/credentials`, {
      name,
      scope,
      ...(apps ? { apps } : {}),
    });
    assert.equal(response.status, 201);
    return assistantCredentialIssueResponseSchema.parse(await response.json());
  };
  const writer = await issue("read-write", "Claude Code", ["t3", "web"]);
  const tokenFile = join(
    s.f.dataDir,
    "tokens",
    `${writer.credential.id}.token`,
  );
  assert.equal(writer.setup?.tokenFile, tokenFile);
  assert.ok(writer.setup?.claude.startsWith("claude mcp add"));
  assert.ok(writer.setup?.claude.includes(`--url ${s.web.origin}`));
  assert.ok(writer.setup?.codex.includes(JSON.stringify(tokenFile)));
  // The service saves no token file: the operator does, from the page.
  await assert.rejects(stat(tokenFile), { code: "ENOENT" });
  const reader = await issue("read", "Phone");
  assert.equal(reader.setup, undefined);

  const listed = await s.client.get(`${api}/credentials`);
  const text = await listed.text();
  const { credentials } = assistantCredentialListResponseSchema.parse(
    JSON.parse(text),
  );
  assert.deepEqual(
    credentials.map((c) => [c.name, c.scope, c.apps, c.state]),
    [
      ["Claude Code", "read-write", ["t3", "web"], "active"],
      ["Phone", "read", [], "active"],
    ],
  );
  const unknownApp = await s.client.post(`${api}/credentials`, {
    name: "Bot",
    scope: "read-write",
    apps: ["slack"],
  });
  assert.equal(unknownApp.status, 400);
  for (const token of [writer.token, reader.token]) {
    const tokenSecret = token.replace(/^ens_[^_]+_/, "");
    assert.ok(tokenSecret);
    assert.ok(!text.includes(tokenSecret));
  }
  assert.ok(!text.includes("verifier"));

  const bearerToday = () =>
    fetch(`${s.web.origin}${api}/today`, {
      headers: { authorization: `Bearer ${writer.token}` },
    });
  assert.equal((await bearerToday()).status, 200);
  const revoked = await s.client.post(
    `${api}/credentials/${writer.credential.id}/revoke`,
    {},
  );
  assert.equal(revoked.status, 200);
  const { credential } = assistantCredentialResponseSchema.parse(
    await revoked.json(),
  );
  assert.equal(credential.state, "revoked");
  assert.equal((await bearerToday()).status, 401);
  const unknown = await s.client.post(
    `${api}/credentials/00000000-0000-4000-8000-000000000000/revoke`,
    {},
  );
  assert.equal(unknown.status, 404);
  assert.equal(await code(unknown), "not-found");
});

test("settings and credentials serve a signed-in browser only, with its Origin and CSRF token", async (t) => {
  const s = await setup(t);
  const before = await s.raw();
  const { credential } = s.f.service.credentials.issue({
    name: "existing",
    scope: "read",
  });
  const routes: [string, string, unknown?][] = [
    ["GET", "/settings/check-ins"],
    ["POST", "/settings/check-ins", { checkIns: { weekdays: ["09:00"] } }],
    ["GET", "/credentials"],
    ["POST", "/credentials", { name: "minted", scope: "read-write" }],
    ["POST", `/credentials/${credential.id}/revoke`, {}],
    ["POST", `/credentials/${credential.id}/delivery`, { delivery: "muted" }],
  ];
  const send = (
    method: string,
    path: string,
    body: unknown,
    headers: Record<string, string>,
  ) =>
    fetch(`${s.web.origin}${api}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  for (const scope of ["read", "read-write"] as const) {
    const { token } = s.f.service.credentials.issue({ name: scope, scope });
    for (const [method, path, body] of routes) {
      const response = await send(method, path, body, {
        authorization: `Bearer ${token}`,
      });
      assert.equal(response.status, 403, `${scope} ${method} ${path}`);
      assert.equal(await code(response), "forbidden");
    }
  }
  for (const [method, path, body] of routes) {
    const signedOut = await send(method, path, body, {});
    assert.equal(signedOut.status, 401, `signed out ${method} ${path}`);
    if (method !== "POST") continue;
    for (const headers of [
      { "x-csrf-token": "x".repeat(43) },
      { origin: "http://evil.example" },
    ]) {
      const response = await s.client.post(`${api}${path}`, body, headers);
      assert.equal(response.status, 403, `${JSON.stringify(headers)} ${path}`);
    }
  }
  // Nothing was minted, revoked, changed or written.
  assert.deepEqual(
    s.f.service.credentials.list().map((c) => [c.name, c.state, c.delivery]),
    [
      ["existing", "active", "time-sensitive"],
      ["read", "active", "time-sensitive"],
      ["read-write", "active", "time-sensitive"],
    ],
  );
  assert.equal(await s.raw(), before);
});

test("sources.t3.webUrl must be an https origin, kept without a trailing slash", () => {
  const webUrl = (value: string) =>
    configSchema.safeParse({ sources: { t3: { webUrl: value } } }).data?.sources
      ?.t3?.webUrl;
  assert.equal(
    webUrl("https://t3.example.ts.net"),
    "https://t3.example.ts.net",
  );
  assert.equal(
    webUrl("https://t3.example.ts.net/"),
    "https://t3.example.ts.net",
  );
  for (const value of [
    "http://t3.example.ts.net",
    "https://t3.example.ts.net/app",
    "https://t3.example.ts.net/?x=1",
    "https://t3.example.ts.net/?",
    "https://t3.example.ts.net/#top",
    "https://user:pass@t3.example.ts.net",
  ])
    assert.equal(webUrl(value), undefined, value);
});

test("the shared config writer replaces a file atomically as mode 0600", async (t) => {
  const f = await createFixture(t);
  const file = join(f.dataDir, "written.json");
  await writeFile(file, "old", { mode: 0o644 });
  await writeAtomic(file, "new\n");
  assert.equal(await readFile(file, "utf8"), "new\n");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  // Without replace, an existing file is kept and the write refused.
  await assert.rejects(writeAtomic(file, "other", false), { code: "EEXIST" });
  assert.equal(await readFile(file, "utf8"), "new\n");
  assert.deepEqual(
    (await readdir(f.dataDir)).filter((name) => name.endsWith(".tmp")),
    [],
  );
});

test("the shared config writer keeps mode 0600 under a restrictive umask", async (t) => {
  const file = join((await createFixture(t)).dataDir, "written.json");
  const umask = process.umask(0o277);
  t.after(() => process.umask(umask));
  await writeAtomic(file, "new\n");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test("credentials issued in the same millisecond list in issue order", async (t) => {
  const s = await setup(t);
  const now = Date.now();
  const names = Array.from({ length: 8 }, (_, i) => `credential-${i}`);
  for (const name of names)
    s.f.service.credentials.issue({ name, scope: "read" }, now);
  assert.deepEqual(
    s.f.service.credentials.list(now).map((c) => c.name),
    names,
  );
});

test("a credential issued before typed sources and delivery lists no apps and Time-Sensitive delivery after the migrations", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cab-assistant-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "assistant.sqlite");
  const old = new DatabaseSync(file);
  const before = migrations.findIndex((m) =>
    m.includes("ALTER TABLE credentials ADD COLUMN apps"),
  );
  for (const migration of migrations.slice(0, before)) old.exec(migration);
  old.exec(`INSERT INTO credentials (id, name, scope, verifier, createdAt, expiresAt, lastUsedAt, revokedAt)
    VALUES ('${randomUUID()}', 'Old bot', 'read-write', '${"0".repeat(64)}', 1, ${Date.now() + 60_000}, NULL, NULL);
    PRAGMA user_version = ${before};`);
  old.close();
  const db = openDatabase(file);
  t.after(() => db.close());
  assert.deepEqual(
    new CredentialStore(db).list().map((c) => [c.name, c.apps, c.delivery]),
    [["Old bot", [], "time-sensitive"]],
  );
});

test("the operator sets a credential's delivery in place, its token unchanged; a revoked one is a conflict and an unknown one not found", async (t) => {
  const s = await setup(t);
  const { credential, token } = s.f.service.credentials.issue({
    name: "T3",
    scope: "read-write",
  });
  assert.equal(credential.delivery, "time-sensitive");
  const setDelivery = (delivery: string, id = credential.id) =>
    s.client.post(`${api}/credentials/${id}/delivery`, { delivery });
  for (const delivery of ["scheduled-summary", "muted", "time-sensitive"]) {
    const set = await setDelivery(delivery);
    assert.equal(set.status, 200);
    assert.equal(
      assistantCredentialResponseSchema.parse(await set.json()).credential
        .delivery,
      delivery,
    );
    assert.equal(s.f.service.credentials.list()[0]?.delivery, delivery);
  }
  assert.equal((await setDelivery("loud")).status, 400);
  assert.equal(
    (
      await fetch(`${s.web.origin}${api}/today`, {
        headers: { authorization: `Bearer ${token}` },
      })
    ).status,
    200,
  );

  s.f.service.credentials.revoke(credential.id);
  const revoked = await setDelivery("muted");
  assert.equal(revoked.status, 409);
  assert.equal(await code(revoked), "conflict");
  assert.equal(s.f.service.credentials.list()[0]?.delivery, "time-sensitive");
  const unknown = await setDelivery(
    "muted",
    "00000000-0000-4000-8000-000000000000",
  );
  assert.equal(unknown.status, 404);
  assert.equal(await code(unknown), "not-found");
});

test("Settings counts each credential's alerted decisions once, and how many were answered, dismissed or snoozed", async (t) => {
  const s = await setup(t);
  const issue = (name: string) =>
    s.f.service.credentials.issue({ name, scope: "read-write" });
  const busy = issue("Busy");
  issue("Quiet");
  const ask = async (question: string) => {
    const response = await fetch(`${s.web.origin}${api}/decisions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${busy.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ commandId: randomUUID(), question }),
    });
    assert.equal(response.status, 201);
    return assistantDecisionResponseSchema.parse(await response.json()).decision
      .id;
  };
  const [answered, dismissed, snoozed, pending, unalerted] = [
    await ask("One?"),
    await ask("Two?"),
    await ask("Three?"),
    await ask("Four?"),
    await ask("Five?"),
  ];
  const alert = s.f.db.prepare(
    "INSERT INTO alerts (decisionId, deadline, preparationMs, createdAt) VALUES (?, ?, 0, 0)",
  );
  for (const id of [answered, dismissed, snoozed, pending]) alert.run(id, 1);
  // A moved deadline alerts again, but the decision counts once.
  alert.run(answered, 2);
  s.f.db
    .prepare(
      "UPDATE questions SET status = 'answered', answers = '{}', answeredAt = 1 WHERE id = ?",
    )
    .run(answered);
  s.f.db
    .prepare("UPDATE questions SET dismissedAt = 1 WHERE id IN (?, ?)")
    .run(dismissed, unalerted);
  s.f.db
    .prepare("UPDATE questions SET snoozedUntil = 1 WHERE id = ?")
    .run(snoozed);

  const listed = await s.client.get(`${api}/credentials`);
  assert.deepEqual(
    assistantCredentialListResponseSchema
      .parse(await listed.json())
      .credentials.map((c) => [c.name, c.interruptions]),
    [
      ["Busy", { alerted: 4, answered: 1, dismissed: 1, snoozed: 1 }],
      ["Quiet", { alerted: 0, answered: 0, dismissed: 0, snoozed: 0 }],
    ],
  );
});

test("the operator changes an active credential's apps in place: the next ask follows them, its token unchanged", async (t) => {
  const s = await setup(t);
  const { credential, token } = s.f.service.credentials.issue({
    name: "T3",
    scope: "read-write",
  });
  const bearer = { authorization: `Bearer ${token}` };
  const ask = () =>
    fetch(`${s.web.origin}${api}/decisions`, {
      method: "POST",
      headers: { ...bearer, "content-type": "application/json" },
      body: JSON.stringify({
        commandId: randomUUID(),
        question: "Merge it?",
        source: { app: "t3", environmentId: "env", threadId: "thread" },
      }),
    });
  const setApps = (apps: string[], id = credential.id) =>
    s.client.post(`${api}/credentials/${id}/apps`, { apps });
  assert.equal((await ask()).status, 403);

  const widened = await setApps(["t3"]);
  assert.equal(widened.status, 200);
  assert.deepEqual(
    assistantCredentialResponseSchema.parse(await widened.json()).credential
      .apps,
    ["t3"],
  );
  assert.equal((await ask()).status, 201);
  assert.equal((await setApps([])).status, 200);
  assert.equal((await ask()).status, 403);

  // Only a browser session sets them: a credential, even this one, is refused.
  const byBearer = await fetch(
    `${s.web.origin}${api}/credentials/${credential.id}/apps`,
    {
      method: "POST",
      headers: { ...bearer, "content-type": "application/json" },
      body: JSON.stringify({ apps: ["t3"] }),
    },
  );
  assert.equal(byBearer.status, 403);
  assert.deepEqual(s.f.service.credentials.list()[0]?.apps, []);

  s.f.service.credentials.revoke(credential.id);
  const revoked = await setApps(["t3"]);
  assert.equal(revoked.status, 409);
  assert.equal(await code(revoked), "conflict");
  assert.deepEqual(s.f.service.credentials.list()[0]?.apps, []);
  assert.equal(
    (await setApps(["t3"], "00000000-0000-4000-8000-000000000000")).status,
    404,
  );
});
