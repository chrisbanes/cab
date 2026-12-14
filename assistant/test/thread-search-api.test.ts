import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { type TestContext, test } from "node:test";
import {
  assistantInboxResponseSchema,
  assistantPinResponseSchema,
  assistantSearchResponseSchema,
  assistantThreadResponseSchema,
} from "../server/contracts.js";
import {
  createFixture,
  sessionClient,
  until,
  untilTaskWorkSettles,
} from "./fixtures.js";

const api = "/api/assistant/v1";

/** A signed-in client on a service whose clock the test moves a second per thread. */
async function setup(t: TestContext) {
  let now = Date.parse("2026-12-14T09:00:00Z");
  const f = await createFixture(t, undefined, () => now);
  const web = await f.startWeb();
  const client = await sessionClient(web);
  return {
    f,
    advance: (ms: number) => {
      now += ms;
    },
    web,
    client,
    /** Starts a thread with `text`; its agent's turn ends, replying `reply` when one is given. */
    async start(text: string, reply?: string) {
      now += 1000;
      const turn = f.runtime.turns + 1;
      const thread = assistantThreadResponseSchema.parse(
        await (
          await client.post(`${api}/threads`, { commandId: randomUUID(), text })
        ).json(),
      ).thread;
      await until(() => f.runtime.turns === turn);
      f.runtime.reply(turn, ...(reply === undefined ? [] : [reply]));
      await untilTaskWorkSettles(f, thread.tasks[0]!.id);
      return thread.id;
    },
    async search(q: string) {
      const response = await client.get(
        `${api}/search?q=${encodeURIComponent(q)}`,
      );
      assert.equal(response.status, 200);
      return assistantSearchResponseSchema.parse(await response.json()).results;
    },
    async pin(threadId: string, pinned: boolean) {
      const response = await client.post(`${api}/threads/${threadId}/pin`, {
        pinned,
      });
      assert.equal(response.status, 200);
      return assistantPinResponseSchema.parse(await response.json()).pinnedAt;
    },
  };
}

test("search matches shown titles and replies, newest first, and never shows excluded or withheld text", async (t) => {
  const s = await setup(t);
  const secret = "vault-7731-quartz";
  const train = await s.start("Check the TRAIN times", "The 8:04 is on time.");
  const vault = await s.start(`Open the ${secret}`, `Opened with ${secret}.`);
  const long = await s.start("Summarise the long report", "x".repeat(10));
  // The secret becomes private after both messages were stored.
  await s.f.secret(secret);
  // A reply too long to show is withheld; a withheld first message withholds the title.
  s.f.db
    .prepare("UPDATE messages SET text = ? WHERE threadId = ?")
    .run(`needle ${"y".repeat(70000)}`, long);

  const hits = await s.search("train");
  assert.deepEqual(
    hits.map((h) => [h.threadId, h.title, h.excerpt, h.parentPath]),
    [[train, "Check the TRAIN times", "Check the TRAIN times", []]],
  );
  assert.equal(hits[0]!.pinnedAt, null);
  assert.equal(hits[0]!.openDecisions, 0);
  // A reply matches, and its excerpt is the shown text.
  assert.deepEqual(
    (await s.search("8:04 IS")).map((h) => h.excerpt),
    ["The 8:04 is on time."],
  );

  // The excluded value, or any part of it, never matches and never shows.
  for (const q of [secret, "7731", "quartz"])
    assert.deepEqual(await s.search(q), [], q);
  const redacted = await s.search("opened with");
  assert.deepEqual(
    redacted.map((h) => [h.threadId, h.excerpt]),
    [[vault, "Opened with [redacted]."]],
  );
  // Withheld text never matches; the shown fallback title does, with no excerpt.
  assert.deepEqual(await s.search("needle"), []);
  assert.deepEqual(
    (await s.search("untitled")).map((h) => [h.threadId, h.excerpt]),
    [[long, null]],
  );

  // Newest activity first: the vault thread's reply is newer than the train thread's.
  assert.deepEqual(
    (await s.search("the")).map((h) => h.threadId),
    [vault, train],
  );

  // An excerpt is at most 160 characters around the match.
  const far = await s.start(`${"a".repeat(300)} beacon ${"b".repeat(300)}`);
  const [hit] = await s.search("BEACON");
  assert.equal(hit?.threadId, far);
  assert.equal(hit.excerpt?.length, 160);
  assert.match(hit.excerpt ?? "", /^a+ beacon b+$/);
});

test("search ignores case as whole words lower it, final sigma included", async (t) => {
  const s = await setup(t);
  const sigma = await s.start("ΟΣ ΚΑΙ ΚΌΣΜΟΣ", "Ο κόσμος είναι μεγάλος.");
  // Lowered as a whole, a word-final Σ is ς, so a query typed with ς finds it.
  assert.deepEqual(
    (await s.search("ος")).map((h) => [h.threadId, h.excerpt]),
    [[sigma, "ΟΣ ΚΑΙ ΚΌΣΜΟΣ"]],
  );
  // A query in capitals finds the lowercase word, and the excerpt is cut from the shown text.
  assert.deepEqual(
    (await s.search("ΚΌΣΜΟΣ ΕΊΝΑΙ")).map((h) => [h.threadId, h.excerpt]),
    [[sigma, "Ο κόσμος είναι μεγάλος."]],
  );
});

test("search covers archived and snoozed threads and returns at most 50 results", async (t) => {
  const s = await setup(t);
  const ids: string[] = [];
  for (let i = 0; i < 52; i++) ids.push(await s.start(`Errand ${i}`));
  const archived = await s.client.post(`${api}/threads/${ids[51]}/archive`, {
    commandId: randomUUID(),
  });
  assert.equal(archived.status, 200);
  const snoozed = await s.client.post(`${api}/threads/${ids[50]}/snooze`, {
    commandId: randomUUID(),
    until: Date.parse("2027-01-01T09:00:00Z"),
  });
  assert.equal(snoozed.status, 200);
  const results = await s.search("errand");
  assert.equal(results.length, 50);
  assert.deepEqual(
    results.map((r) => r.threadId),
    ids.slice(2).reverse(),
  );
});

test("a thread matched only by its shown title has no excerpt, even when its last reply is empty", async (t) => {
  const s = await setup(t);
  // A first line over 120 characters is shown cut, ending in an ellipsis no message holds.
  const id = await s.start("word ".repeat(40).trim(), "");
  assert.deepEqual(
    (await s.search("…")).map((r) => [r.threadId, r.excerpt]),
    [[id, null]],
  );
});

test("a pin persists across a restart, repeats safely and shows on the Inbox and the thread", async (t) => {
  const s = await setup(t);
  const id = await s.start("Plan the trip");
  const first = await s.pin(id, true);
  assert.ok(first);
  s.advance(60_000);
  assert.equal(await s.pin(id, true), first, "pinning again keeps pinnedAt");

  await s.f.reopen();
  const client = await sessionClient(await s.f.startWeb());
  const pinnedAt = async () => {
    const inbox = assistantInboxResponseSchema.parse(
      await (await client.get(`${api}/inbox`)).json(),
    ).rows;
    const thread = assistantThreadResponseSchema.parse(
      await (await client.get(`${api}/threads/${id}`)).json(),
    ).thread;
    return [inbox.find((r) => r.threadId === id)?.pinnedAt, thread.pinnedAt];
  };
  assert.deepEqual(await pinnedAt(), [first, first]);

  for (let i = 0; i < 2; i++) {
    const response = await client.post(`${api}/threads/${id}/pin`, {
      pinned: false,
    });
    assert.equal(response.status, 200);
    assert.equal(
      assistantPinResponseSchema.parse(await response.json()).pinnedAt,
      null,
    );
  }
  assert.deepEqual(await pinnedAt(), [null, null]);

  const unknown = await client.post(`${api}/threads/${randomUUID()}/pin`, {
    pinned: true,
  });
  assert.equal(unknown.status, 404);
});

test("search needs a signed-in session or credential and a single valid q; pin needs write access", async (t) => {
  const s = await setup(t);
  const id = await s.start("Renew the passport");
  const code = async (response: Response) => [
    response.status,
    ((await response.json()) as { error: { code: string } }).error.code,
  ];
  const url = (path: string) => s.web.origin + api + path;
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  assert.deepEqual(await code(await fetch(url("/search?q=passport"))), [
    401,
    "unauthenticated",
  ]);
  for (const query of [
    "",
    "?q=",
    "?q=%20%20",
    `?q=${"z".repeat(201)}`,
    "?q=a&q=b",
    "?q=a&view=archived",
    "?query=a",
  ])
    assert.deepEqual(
      await code(await s.client.get(`${api}/search${query}`)),
      [400, "invalid-input"],
      query,
    );
  assert.equal((await s.search(` ${"z".repeat(200)} `)).length, 0);

  const credentials = s.f.service.credentials;
  const reader = credentials.issue({ name: "reader", scope: "read" }).token;
  const read = await fetch(url("/search?q=passport"), {
    headers: bearer(reader),
  });
  assert.equal(read.status, 200);
  assert.deepEqual(
    assistantSearchResponseSchema
      .parse(await read.json())
      .results.map((r) => r.threadId),
    [id],
  );
  const pin = (headers: Record<string, string>) =>
    fetch(url(`/threads/${id}/pin`), {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ pinned: true }),
    });
  assert.deepEqual(await code(await pin(bearer(reader))), [
    403,
    "insufficient-scope",
  ]);
  assert.deepEqual(
    await code(
      await s.client.post(
        `${api}/threads/${id}/pin`,
        { pinned: true },
        { "x-csrf-token": "" },
      ),
    ),
    [403, "forbidden"],
  );
  assert.deepEqual(await code(await pin({})), [401, "unauthenticated"]);
  assert.deepEqual(
    await code(
      await s.client.post(`${api}/threads/${id}/pin`, {
        pinned: true,
        commandId: randomUUID(),
      }),
    ),
    [400, "invalid-input"],
  );
  const writer = credentials.issue({
    name: "writer",
    scope: "read-write",
  }).token;
  assert.equal((await pin(bearer(writer))).status, 200);
});
