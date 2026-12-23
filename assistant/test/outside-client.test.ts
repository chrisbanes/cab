import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import type { AssistantDecision } from "../server/contracts.js";
import {
  insecureOriginError,
  listDecisions,
  OutsideClientError,
  outsideAsk,
  outsideNotice,
  readDecision,
  updateDecision,
  waitForDecision,
  withdrawDecision,
} from "../server/outside-client.js";

const answered: AssistantDecision = {
  id: randomUUID(),
  threadId: randomUUID(),
  taskId: randomUUID(),
  revision: 2,
  status: "answered",
  kind: "plain",
  question: "Ship it?",
  form: null,
  evidence: [],
  answers: { answer: { optionIds: [], text: "Yes" } },
  createdAt: Date.now(),
  disposedAt: Date.now(),
  snoozedUntil: null,
  snoozeRevision: 0,
  deadline: null,
  preparationMinutes: 0,
  atRisk: false,
  expiresAt: null,
  withdrawReason: null,
  outside: { credentialId: randomUUID(), name: "Build bot" },
};

/** An assistant stand-in that answers each request with `handle`. */
async function stub(t: TestContext, handle: RequestListener) {
  const server = createServer(handle);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, token: `cab_${randomUUID()}` };
}

test("only https or loopback origins may carry the credential", () => {
  for (const url of [
    "http://192.168.1.20:8788",
    "http://laptop.tail1234.ts.net",
    "http://example.com",
  ])
    assert.match(insecureOriginError(new URL(url)) ?? "", /https:\/\//);
  for (const url of [
    "http://127.0.0.1:8788",
    "http://localhost:8788",
    "http://[::1]:8788",
    "https://laptop.tail1234.ts.net",
  ])
    assert.equal(insecureOriginError(new URL(url)), undefined);
});

test("a redirect fails instead of being followed with the credential", async (t) => {
  let followed = false;
  const target = await stub(t, (_request, response) => {
    followed = true;
    response.end();
  });
  const connection = await stub(t, (_request, response) => {
    response.writeHead(302, { location: target.url }).end();
  });
  await assert.rejects(
    readDecision(connection, randomUUID()),
    (error) =>
      error instanceof OutsideClientError &&
      error.status === 302 &&
      !error.retryable,
  );
  assert.equal(followed, false);
});

test("waiting retries a reply cut off after its headers", async (t) => {
  let reads = 0;
  const connection = await stub(t, (_request, response) => {
    reads++;
    if (reads === 1) {
      // The headers promise a body that never comes: the socket drops mid-read.
      response.writeHead(200, {
        "content-type": "application/json",
        "content-length": "1000",
      });
      response.write("{");
      response.flushHeaders();
      setTimeout(() => response.socket?.destroy(), 20);
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ apiVersion: 1, decision: answered }));
  });

  const cut = await readDecision(connection, answered.id).then(
    () => assert.fail("a cut-off reply was read"),
    (error: unknown) => error,
  );
  assert.ok(cut instanceof OutsideClientError);
  assert.match(cut.message, /Could not read the reply/);
  assert.equal(cut.status, undefined);
  assert.equal(cut.retryable, true);

  reads = 0;
  const waited = await waitForDecision(connection, answered.id, {
    timeoutMs: 10_000,
    intervalMs: 10,
  });
  assert.equal(reads, 2);
  assert.deepEqual(waited, { decision: answered, timedOut: false });
});

test("a reply that is not JSON is not retried", async (t) => {
  const connection = await stub(t, (_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("not json");
  });
  const failed = await waitForDecision(connection, answered.id, {
    timeoutMs: 10_000,
    intervalMs: 10,
  }).then(
    () => assert.fail("a non-JSON reply was accepted"),
    (error: unknown) => error,
  );
  assert.ok(failed instanceof OutsideClientError);
  assert.match(failed.message, /not a decision/);
  assert.equal(failed.retryable, false);
});

/** A stand-in that answers every request with `decision`, and the last request it saw. */
async function recording(t: TestContext, decision: unknown) {
  const seen: { last?: { method?: string; url?: string; body: string } } = {};
  const connection = await stub(t, (request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      seen.last = { method: request.method!, url: request.url!, body };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ apiVersion: 1, decision }));
    });
  });
  return { connection, seen };
}

test("updating posts the whole question to the decision's update route", async (t) => {
  const updated = { ...answered, updatedAt: Date.now() };
  const { connection, seen } = await recording(t, updated);
  const body = { commandId: randomUUID(), question: "Ship it now?" };
  assert.deepEqual(
    await updateDecision(connection, answered.id, body),
    updated,
  );
  assert.deepEqual(seen.last, {
    method: "POST",
    url: `/api/assistant/v1/decisions/${answered.id}/update`,
    body: JSON.stringify(body),
  });
});

test("withdrawing posts the command id and reason to the decision's withdraw route", async (t) => {
  const withdrawn = {
    ...answered,
    status: "withdrawn",
    withdrawReason: "Done",
  };
  const { connection, seen } = await recording(t, withdrawn);
  const commandId = randomUUID();
  const decision = await withdrawDecision(connection, answered.id, {
    commandId,
    reason: "Done",
  });
  assert.deepEqual(decision, withdrawn);
  assert.deepEqual(seen.last, {
    method: "POST",
    url: `/api/assistant/v1/decisions/${answered.id}/withdraw`,
    body: JSON.stringify({ commandId, reason: "Done" }),
  });
});

test("listing sends only the filters given and reports a refusal without the credential", async (t) => {
  const urls: (string | undefined)[] = [];
  const connection = await stub(t, (request, response) => {
    urls.push(request.url);
    if (request.url?.includes("limit=0")) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            code: "invalid-input",
            message: "Invalid input.",
            fieldPaths: ["limit"],
          },
        }),
      );
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({ apiVersion: 1, decisions: [answered], hasMore: true }),
    );
  });
  assert.deepEqual(await listDecisions(connection), {
    apiVersion: 1,
    decisions: [answered],
    hasMore: true,
  });
  const threadId = randomUUID();
  await listDecisions(connection, {
    status: "all",
    subject: "Release 4.2",
    threadId,
    limit: 5,
  });
  const failed = await listDecisions(connection, { limit: 0 }).then(
    () => assert.fail("a refusal was accepted"),
    (error: unknown) => error,
  );
  assert.ok(failed instanceof OutsideClientError);
  assert.equal(failed.status, 400);
  assert.equal(failed.message, "invalid-input: Invalid input. (limit)");
  assert.ok(!failed.message.includes(connection.token));
  assert.deepEqual(urls, [
    "/api/assistant/v1/decisions",
    `/api/assistant/v1/decisions?status=all&subject=Release+4.2&threadId=${threadId}&limit=5`,
    "/api/assistant/v1/decisions?limit=0",
  ]);
});

test("an ask's body carries what it blocks, with options or without", () => {
  const commandId = randomUUID();
  const blocks = { stopped: "No signing key.", holdsUp: ["The release"] };
  const plain = { commandId, question: "Ship it?", ...blocks };
  assert.deepEqual(outsideAsk(plain), plain);
  const chosen = outsideAsk({
    ...plain,
    options: [{ label: "Ship", effect: "Releases it" }],
  });
  assert.ok(typeof chosen !== "string" && "form" in chosen);
  assert.deepEqual(
    { stopped: chosen.stopped, holdsUp: chosen.holdsUp },
    blocks,
  );
});

test("a Notice's body holds its headline in notice and only the fields given", () => {
  const commandId = randomUUID();
  assert.deepEqual(outsideNotice({ notice: "Backup finished", commandId }), {
    commandId,
    notice: "Backup finished",
  });
  const full = {
    commandId,
    notice: "Backup finished",
    context: "No files were skipped.",
    expiresAt: "2026-12-16T18:00:00Z",
    subject: "Backups",
    threadId: randomUUID(),
    evidence: [{ kind: "fact" as const, label: "Size", value: "412 GB" }],
    source: { app: "github" as const, url: "https://github.com/o/r" },
  };
  assert.deepEqual(outsideNotice(full), full);
});

test("reading, listing and withdrawing ignore response fields the client does not know", async (t) => {
  const newer = {
    ...answered,
    added: "by a newer service",
    outside: { ...answered.outside, added: true },
  };
  const connection = await stub(t, (request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        apiVersion: 1,
        added: 1,
        ...(request.url?.endsWith("/decisions")
          ? { decisions: [newer], hasMore: false }
          : { decision: newer }),
      }),
    );
  });
  for (const read of [
    () => readDecision(connection, answered.id),
    async () => (await listDecisions(connection)).decisions[0]!,
    () =>
      withdrawDecision(connection, answered.id, { commandId: randomUUID() }),
  ]) {
    const decision = await read();
    assert.equal(decision.status, "answered");
    assert.deepEqual(decision.answers, answered.answers);
  }
});

test("a reply with a bad value in a known field is still refused", async (t) => {
  const { connection } = await recording(t, { ...answered, status: "maybe" });
  await assert.rejects(
    readDecision(connection, answered.id),
    (error) =>
      error instanceof OutsideClientError &&
      /not a decision/.test(error.message),
  );
});
