import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { assistantDecisionResponseSchema } from "../server/contracts.js";
import { openDatabase } from "../server/db.js";
import { createFixture, sessionClient, until } from "./fixtures.js";

const api = "/api/assistant/v1";
const events = `${api}/events`;

/** An open change stream: the text received so far, and whether the server ended it. */
async function stream(origin: string, headers: Record<string, string>) {
  const response = await fetch(`${origin}${events}`, { headers });
  assert.equal(response.status, 200);
  assert.equal(
    response.headers.get("content-type"),
    "text/event-stream; charset=utf-8",
  );
  assert.equal(response.headers.get("cache-control"), "no-store");
  const opened = {
    text: "",
    ended: false,
    /** The data of each `changed` event received. */
    get changes(): unknown[] {
      // Only complete frames, ended by a blank line: a chunk can end mid-frame.
      return [...opened.text.matchAll(/^event: changed\ndata: (.*)\n\n/gm)].map(
        (match) => JSON.parse(match[1] ?? ""),
      );
    },
  };
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        opened.text += decoder.decode(value, { stream: true });
      }
    } catch {
      // A destroyed stream ends too.
    }
    opened.ended = true;
  })();
  await until(() => opened.text.startsWith(": connected\n\n"));
  return opened;
}

/** Waits until no change arrives for a few ticks, as after a write's follow-on work. */
async function quiet(opened: { changes: unknown[] }) {
  for (let seen = -1; seen !== opened.changes.length; ) {
    seen = opened.changes.length;
    await sleep(750);
  }
}

async function started(t: { after: (fn: () => unknown) => void }) {
  const fixture = await createFixture(t);
  const web = await fixture.startWeb();
  const issue = (scope: "read" | "read-write") => {
    const { credential, token } = fixture.service.credentials.issue({
      name: `${scope} bot`,
      scope,
    });
    return { id: credential.id, authorization: `Bearer ${token}` };
  };
  return {
    fixture,
    web,
    operator: await sessionClient(web),
    reader: issue("read"),
    writer: issue("read-write"),
  };
}

test("the change stream refuses a request without a session or with a bad credential", async (t) => {
  const { web } = await started(t);
  const anonymous = await fetch(`${web.origin}${events}`);
  assert.equal(anonymous.status, 401);
  assert.equal(
    ((await anonymous.json()) as { error: { code: string } }).error.code,
    "unauthenticated",
  );
  const forged = await fetch(`${web.origin}${events}`, {
    headers: { authorization: "Bearer cab_forged" },
  });
  assert.equal(forged.status, 401);
  assert.equal(
    ((await forged.json()) as { error: { code: string } }).error.code,
    "credential-invalid",
  );
});

test("a write sends one content-free change to session and read-credential streams; reads send none", async (t) => {
  const { web, operator, reader, writer } = await started(t);
  const session = await stream(web.origin, { cookie: operator.cookie });
  const bearer = await stream(web.origin, {
    authorization: reader.authorization,
  });

  const ask = (question: string) =>
    fetch(`${web.origin}${api}/decisions`, {
      method: "POST",
      headers: {
        authorization: writer.authorization,
        "content-type": "application/json",
      },
      body: JSON.stringify({ commandId: randomUUID(), question }),
    });
  const first = await ask("Ship the zebra release tonight?");
  assert.equal(first.status, 201);
  const { decision } = assistantDecisionResponseSchema.parse(
    await first.json(),
  );
  await until(() => session.changes.length > 0 && bearer.changes.length > 0);
  await quiet(session);
  for (const opened of [session, bearer]) {
    const [change] = opened.changes;
    assert.deepEqual(Object.keys(change as object).sort(), [
      "scope",
      "sequence",
    ]);
    assert.equal((change as { scope: string }).scope, "all");
    assert.ok(Number.isInteger((change as { sequence: number }).sequence));
    assert.doesNotMatch(opened.text, /zebra/);
    assert.doesNotMatch(opened.text, new RegExp(decision.id));
  }

  // Reads change nothing, so they send nothing.
  const before = session.changes.length;
  for (const path of [
    `${api}/today`,
    `${api}/inbox`,
    `${api}/threads/${decision.threadId}`,
    `${api}/watches`,
  ])
    assert.equal((await operator.get(path)).status, 200);
  await sleep(750);
  assert.equal(session.changes.length, before);

  // A later write sends a later sequence.
  assert.equal((await ask("Second question?")).status, 201);
  await until(() => session.changes.length > before);
  const sequences = session.changes.map(
    (change) => (change as { sequence: number }).sequence,
  );
  assert.deepEqual(
    sequences,
    [...sequences].sort((a, b) => a - b),
  );
  assert.equal(new Set(sequences).size, sequences.length);
});

test("signing out ends the session's stream, and revoking a credential ends its stream", async (t) => {
  const { web, operator, reader } = await started(t);
  const session = await stream(web.origin, { cookie: operator.cookie });
  const bearer = await stream(web.origin, {
    authorization: reader.authorization,
  });

  assert.equal(
    (await operator.post(`${api}/credentials/${reader.id}/revoke`, {})).status,
    200,
  );
  await until(() => bearer.ended);
  assert.equal(session.ended, false);

  assert.equal((await operator.post("/api/logout", {})).status, 200);
  await until(() => session.ended);
});

test("an open bearer stream records no use, and ends once its credential expires", async (t) => {
  const { fixture, web, reader } = await started(t);
  const bearer = await stream(web.origin, {
    authorization: reader.authorization,
  });
  const lastUsed = () =>
    (
      fixture.db
        .prepare("SELECT lastUsedAt FROM credentials WHERE id = ?")
        .get(reader.id) as { lastUsedAt: number | null }
    ).lastUsedAt;
  // Last used long enough ago that a check recording use would record it again.
  fixture.db
    .prepare("UPDATE credentials SET lastUsedAt = 0 WHERE id = ?")
    .run(reader.id);
  await sleep(750);
  assert.equal(lastUsed(), 0);
  assert.equal(bearer.ended, false);

  fixture.db
    .prepare("UPDATE credentials SET expiresAt = ? WHERE id = ?")
    .run(Date.now() - 1, reader.id);
  await until(() => bearer.ended);
  assert.equal(lastUsed(), 0);
});

test("a session holds at most three streams; closing one admits another", async (t) => {
  const { web, operator } = await started(t);
  const open = () => {
    const controller = new AbortController();
    return fetch(`${web.origin}${events}`, {
      headers: { cookie: operator.cookie },
      signal: controller.signal,
    }).then((response) => ({ response, controller }));
  };
  const held = [await open(), await open(), await open()];
  for (const { response } of held) assert.equal(response.status, 200);
  const refused = (await open()).response;
  assert.equal(refused.status, 503);
  assert.equal(
    ((await refused.json()) as { error: { code: string } }).error.code,
    "unavailable",
  );

  held[0]?.controller.abort();
  let next: Response | undefined;
  await until(async () => {
    next = (await open()).response;
    if (next.status === 200) return true;
    await next.body?.cancel();
    return false;
  });
  for (const { controller } of held.slice(1)) controller.abort();
  await next?.body?.cancel();
});

test("closing the HTTP server ends open streams without waiting for them", async (t) => {
  const { web, operator } = await started(t);
  const session = await stream(web.origin, { cookie: operator.cookie });
  const started_ = Date.now();
  await web.close();
  assert.ok(Date.now() - started_ < 1000);
  await until(() => session.ended);
});

test("a write committed by another connection, as a maintenance command makes, sends a change", async (t) => {
  const { fixture, web, operator, reader } = await started(t);
  const session = await stream(web.origin, { cookie: operator.cookie });
  await quiet(session);
  const before = session.changes.length;
  const other = openDatabase(join(fixture.dataDir, "assistant.sqlite"));
  try {
    other
      .prepare("UPDATE credentials SET name = ? WHERE id = ?")
      .run("renamed bot", reader.id);
  } finally {
    other.close();
  }
  await until(() => session.changes.length > before);
});

test("saving check-in settings, kept outside the database, sends a change", async (t) => {
  const { web, operator } = await started(t);
  const session = await stream(web.origin, { cookie: operator.cookie });
  await quiet(session);
  const before = session.changes.length;
  const saved = await operator.post(`${api}/settings/check-ins`, {
    checkIns: { weekdays: ["09:00"] },
  });
  assert.equal(saved.status, 200);
  await until(() => session.changes.length > before);
});

test("a decision expiring, which writes nothing, is a change", async (t) => {
  let now = Date.parse("2026-12-14T09:00:00Z");
  const fixture = await createFixture(t, undefined, () => now);
  const web = await fixture.startWeb();
  const { token } = fixture.service.credentials.issue({
    name: "Build bot",
    scope: "read-write",
  });
  const asked = await fetch(`${web.origin}${api}/decisions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      commandId: randomUUID(),
      question: "Hold the meeting room?",
      expiresAt: new Date(now + 60_000).toISOString(),
    }),
  });
  assert.equal(asked.status, 201);
  const operator = await sessionClient(web);
  const opened = await stream(web.origin, { cookie: operator.cookie });
  await quiet(opened);
  const seen = opened.changes.length;
  const written = fixture.db.prepare("SELECT total_changes() AS n").get()!.n;
  now += 60_000;
  await until(() => opened.changes.length > seen);
  assert.equal(
    fixture.db.prepare("SELECT total_changes() AS n").get()!.n,
    written,
  );
});
