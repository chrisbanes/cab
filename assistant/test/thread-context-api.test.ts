import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  type AssistantThreadResponse,
  assistantThreadResponseSchema,
  assistantWatchResponseSchema,
} from "../server/contracts.js";
import {
  createFixture,
  type Fixture,
  sessionClient,
  until,
} from "./fixtures.js";

const threads = "/api/assistant/v1/threads";
const linksOf = (threadId: string) => `${threads}/${threadId}/context-links`;

async function started(t: { after: (fn: () => unknown) => void }) {
  const fixture = await createFixture(t);
  const web = await fixture.startWeb();
  return { fixture, web, client: await sessionClient(web) };
}

async function shown(response: Response): Promise<AssistantThreadResponse> {
  return assistantThreadResponseSchema.parse(await response.json());
}

async function code(response: Response) {
  return [
    response.status,
    ((await response.json()) as { error: { code: string } }).error.code,
  ] as const;
}

/** Every context link and receipt row, to show a refused request wrote nothing. */
function rows(fixture: Fixture) {
  return {
    links: fixture.db
      .prepare("SELECT * FROM context_links ORDER BY rowid")
      .all()
      .map((row) => ({ ...row })),
    receipts: fixture.db
      .prepare("SELECT * FROM receipts ORDER BY rowid")
      .all()
      .map((row) => ({ ...row })),
    threads: {
      ...fixture.db.prepare("SELECT count(*) AS n FROM threads").get(),
    },
  };
}

test("links and revokes are idempotent by commandId and refuse self links, unknown threads, no open request and changed payloads", async (t) => {
  const { fixture, client } = await started(t);
  const start = async (text: string, context?: unknown) => {
    const response = await client.post(threads, {
      commandId: randomUUID(),
      text,
      ...(context ? { context } : {}),
    });
    assert.equal(response.status, 201);
    return (await shown(response)).thread;
  };
  const budget = await start("Household budget");
  const trip = await start("Plan the holiday");
  assert.deepEqual(trip.context, {
    revision: 2,
    requestTaskId: trip.tasks[0]!.id,
    wiki: { status: "not-configured" },
    links: [],
  });

  const add = {
    commandId: randomUUID(),
    threadId: budget.id,
    lifetime: "request",
  };
  const created = await client.post(linksOf(trip.id), add);
  assert.equal(created.status, 201);
  const [link] = (await shown(created)).thread.context.links;
  assert.deepEqual(
    { ...link, id: undefined, createdAt: undefined },
    {
      id: undefined,
      threadId: budget.id,
      title: "Household budget",
      lifetime: "request",
      taskId: trip.tasks[0]!.id,
      createdAt: undefined,
      usable: true,
    },
  );
  const after = rows(fixture);
  const replay = await client.post(linksOf(trip.id), add);
  assert.equal(replay.status, 200);
  assert.deepEqual((await shown(replay)).thread.context.links, [link]);
  assert.deepEqual(rows(fixture), after);

  for (const [body, path, expected] of [
    [{ ...add, lifetime: "thread" }, linksOf(trip.id), [409, "conflict"]],
    [
      { commandId: randomUUID(), threadId: trip.id, lifetime: "thread" },
      linksOf(trip.id),
      [400, "invalid-input"],
    ],
    [
      { commandId: randomUUID(), threadId: randomUUID(), lifetime: "thread" },
      linksOf(trip.id),
      [404, "not-found"],
    ],
    [
      { commandId: randomUUID(), threadId: budget.id, lifetime: "thread" },
      linksOf(randomUUID()),
      [404, "not-found"],
    ],
    [
      { commandId: randomUUID(), threadId: budget.id, lifetime: "forever" },
      linksOf(trip.id),
      [400, "invalid-input"],
    ],
    [
      { commandId: randomUUID() },
      `${linksOf(trip.id)}/${randomUUID()}/revoke`,
      [404, "not-found"],
    ],
  ] as const)
    assert.deepEqual(await code(await client.post(path, body)), expected);
  assert.deepEqual(rows(fixture), after);

  // A request link needs an open request to bind to.
  fixture.db
    .prepare("UPDATE tasks SET state = 'done' WHERE id = ?")
    .run(trip.tasks[0]!.id);
  assert.deepEqual(
    await code(
      await client.post(linksOf(trip.id), {
        commandId: randomUUID(),
        threadId: budget.id,
        lifetime: "request",
      }),
    ),
    [409, "conflict"],
  );
  // Its request closed, so the link is no longer live; a thread link is kept.
  const kept = await client.post(linksOf(trip.id), {
    commandId: randomUUID(),
    threadId: budget.id,
    lifetime: "thread",
  });
  assert.equal(kept.status, 201);
  const [keptLink] = (await shown(kept)).thread.context.links;
  assert.equal(keptLink?.lifetime, "thread");
  assert.equal(keptLink?.taskId, null);

  const revoke = { commandId: randomUUID() };
  const revokePath = `${linksOf(trip.id)}/${keptLink!.id}/revoke`;
  const revoked = await client.post(revokePath, revoke);
  assert.equal(revoked.status, 200);
  assert.deepEqual((await shown(revoked)).thread.context.links, []);
  const settled = rows(fixture);
  const again = await client.post(revokePath, revoke);
  assert.equal(again.status, 200);
  assert.deepEqual(rows(fixture), settled);
  assert.deepEqual(
    await code(
      await client.post(`${linksOf(budget.id)}/${keptLink!.id}/revoke`, {
        commandId: randomUUID(),
      }),
    ),
    [404, "not-found"],
  );
});

test("a thread can start with context links, checked and hashed with its request", async (t) => {
  const { fixture, client } = await started(t);
  const budget = (
    await shown(
      await client.post(threads, {
        commandId: randomUUID(),
        text: "Household budget",
      }),
    )
  ).thread;
  const before = rows(fixture);
  for (const [context, expected] of [
    [[{ threadId: randomUUID(), lifetime: "request" }], [404, "not-found"]],
    [
      Array.from({ length: 9 }, () => ({
        threadId: randomUUID(),
        lifetime: "request",
      })),
      [400, "invalid-input"],
    ],
    [
      [
        { threadId: budget.id, lifetime: "request" },
        { threadId: budget.id, lifetime: "thread" },
      ],
      [400, "invalid-input"],
    ],
  ] as const)
    assert.deepEqual(
      await code(
        await client.post(threads, {
          commandId: randomUUID(),
          text: "Plan the holiday",
          context,
        }),
      ),
      expected,
    );
  assert.deepEqual(rows(fixture), before);

  const body = {
    commandId: randomUUID(),
    text: "Plan the holiday",
    context: [{ threadId: budget.id, lifetime: "request" }],
  };
  const created = await client.post(threads, body);
  assert.equal(created.status, 201);
  const trip = (await shown(created)).thread;
  assert.deepEqual(
    trip.context.links.map((l) => [l.threadId, l.lifetime, l.taskId]),
    [[budget.id, "request", trip.tasks[0]!.id]],
  );
  assert.equal((await client.post(threads, body)).status, 200);
  assert.deepEqual(
    await code(
      await client.post(threads, {
        ...body,
        context: [{ threadId: budget.id, lifetime: "thread" }],
      }),
    ),
    [409, "conflict"],
  );
  assert.deepEqual(
    await code(await client.post(threads, { ...body, context: undefined })),
    [409, "conflict"],
  );
  assert.equal(
    (
      fixture.db.prepare("SELECT count(*) AS n FROM context_links").get() as {
        n: number;
      }
    ).n,
    1,
  );
});

test("context changes refuse read-only credentials and cross-site requests, and a credential revoked mid-upload writes nothing", async (t) => {
  const { fixture, web, client } = await started(t);
  const start = async (text: string) =>
    (await shown(await client.post(threads, { commandId: randomUUID(), text })))
      .thread;
  const budget = await start("Household budget");
  const trip = await start("Plan the holiday");
  const linked = (
    await shown(
      await client.post(linksOf(trip.id), {
        commandId: randomUUID(),
        threadId: budget.id,
        lifetime: "thread",
      }),
    )
  ).thread.context.links[0]!;
  const before = rows(fixture);
  const add = () => ({
    commandId: randomUUID(),
    threadId: budget.id,
    lifetime: "request",
  });
  const revokePath = `${linksOf(trip.id)}/${linked.id}/revoke`;

  for (const [path, body] of [
    [linksOf(trip.id), add()],
    [revokePath, { commandId: randomUUID() }],
  ] as const) {
    assert.deepEqual(
      await code(
        await client.post(path, body, { origin: "http://evil.example" }),
      ),
      [403, "forbidden"],
    );
    assert.deepEqual(
      await code(await client.post(path, body, { "x-csrf-token": "wrong" })),
      [403, "forbidden"],
    );
    const reader = fixture.service.credentials.issue({
      name: "reader",
      scope: "read",
    }).token;
    assert.deepEqual(
      await code(
        await fetch(`${web.origin}${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${reader}`,
          },
          body: JSON.stringify(body),
        }),
      ),
      [403, "insufficient-scope"],
    );
  }
  assert.deepEqual(rows(fixture), before);

  const credentials = fixture.service.credentials;
  const issued = credentials.issue({ name: "writer", scope: "read-write" });
  const body = JSON.stringify(add());
  let finish!: () => void;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body.slice(0, 10)));
      finish = () => {
        controller.enqueue(new TextEncoder().encode(body.slice(10)));
        controller.close();
      };
    },
  });
  const response = fetch(`${web.origin}${linksOf(trip.id)}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${issued.token}`,
    },
    body: stream,
    duplex: "half",
  } as RequestInit);
  await until(
    () =>
      credentials.list().find((c) => c.id === issued.credential.id)
        ?.lastUsedAt != null,
  );
  credentials.revoke(issued.credential.id);
  finish();
  assert.deepEqual(await code(await response), [401, "credential-invalid"]);
  assert.deepEqual(rows(fixture), before);

  const writer = credentials.issue({ name: "cli", scope: "read-write" }).token;
  const written = await fetch(`${web.origin}${revokePath}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${writer}`,
    },
    body: JSON.stringify({ commandId: randomUUID() }),
  });
  assert.equal(written.status, 200);
  assert.deepEqual((await shown(written)).thread.context.links, []);
});

test("a start and a context command never share a commandId, in either order", async (t) => {
  const { fixture, client } = await started(t);
  const budget = (
    await shown(
      await client.post(threads, {
        commandId: randomUUID(),
        text: "Household budget",
      }),
    )
  ).thread;
  const startId = randomUUID();
  const trip = (
    await shown(
      await client.post(threads, {
        commandId: startId,
        text: "Plan the holiday",
      }),
    )
  ).thread;
  const before = rows(fixture);
  assert.deepEqual(
    await code(
      await client.post(linksOf(trip.id), {
        commandId: startId,
        threadId: budget.id,
        lifetime: "thread",
      }),
    ),
    [409, "conflict"],
  );
  assert.deepEqual(rows(fixture), before);

  const linkId = randomUUID();
  const linked = await client.post(linksOf(trip.id), {
    commandId: linkId,
    threadId: budget.id,
    lifetime: "thread",
  });
  assert.equal(linked.status, 201);
  const after = rows(fixture);
  assert.deepEqual(
    await code(
      await client.post(threads, { commandId: linkId, text: "Another plan" }),
    ),
    [409, "conflict"],
  );
  assert.deepEqual(rows(fixture), after);
  // Nor does a decision command reuse a start's key.
  await until(() => fixture.runtime.turns === 2);
  assert.equal(
    fixture.runtime.ask(2, { question: "Which day?" }).success,
    true,
  );
  const decision = (
    await fixture.service.assistant.today(fixture.service.access())
  ).decisions[0]!;
  assert.deepEqual(
    await code(
      await client.post(`/api/assistant/v1/decisions/${decision.id}/answer`, {
        commandId: startId,
        expectedRevision: decision.revision,
        answers: { answer: { optionIds: [], text: "Friday" } },
      }),
    ),
    [409, "conflict"],
  );
  assert.deepEqual(rows(fixture), after);
  // A replay of each still returns its own result.
  assert.equal(
    (
      await client.post(threads, {
        commandId: startId,
        text: "Plan the holiday",
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await client.post(linksOf(trip.id), {
        commandId: linkId,
        threadId: budget.id,
        lifetime: "thread",
      })
    ).status,
    200,
  );
});

test("the context revision rises with each link, revoke and task, not with a replay, and names the task a request link binds to", async (t) => {
  let now = Date.parse("2026-12-14T09:00:00Z");
  const fixture = await createFixture(
    t,
    { agent: { runtime: "claude" } },
    () => now,
  );
  const client = await sessionClient(await fixture.startWeb());
  const post = async (path: string, body: Record<string, unknown>) => {
    const response = await client.post(path, body);
    assert.ok(response.ok, `status ${response.status}`);
    return (await shown(response)).thread;
  };
  const read = async (threadId: string) =>
    (await shown(await client.get(`${threads}/${threadId}`))).thread;
  const budget = await post(threads, {
    commandId: randomUUID(),
    text: "Household budget",
  });
  const trip = await post(threads, {
    commandId: randomUUID(),
    text: "Plan the holiday",
  });
  const first = trip.tasks[0]!.id;
  assert.deepEqual(
    [trip.context.revision, trip.context.requestTaskId],
    [2, first],
  );

  const add = {
    commandId: randomUUID(),
    threadId: budget.id,
    lifetime: "request",
  };
  const linked = await post(linksOf(trip.id), add);
  assert.equal(linked.context.revision, 3);
  // A replay, and the same link under a new key, return the live link and change nothing.
  assert.equal((await post(linksOf(trip.id), add)).context.revision, 3);
  assert.equal(
    (await post(linksOf(trip.id), { ...add, commandId: randomUUID() })).context
      .revision,
    3,
  );
  const revokePath = `${linksOf(trip.id)}/${linked.context.links[0]!.id}/revoke`;
  const revoke = { commandId: randomUUID() };
  assert.equal((await post(revokePath, revoke)).context.revision, 4);
  assert.equal((await post(revokePath, revoke)).context.revision, 4);
  assert.equal(
    (await post(revokePath, { commandId: randomUUID() })).context.revision,
    4,
  );

  const followed = await post(`${threads}/${trip.id}/messages`, {
    commandId: randomUUID(),
    text: "Book the ferry too",
  });
  const second = followed.tasks[1]!.id;
  assert.deepEqual(
    [followed.context.revision, followed.context.requestTaskId],
    [5, second],
  );

  // A watch occurrence's task is newer, but a request link never binds to it.
  const turn = fixture.runtime.turns + 1;
  const created = await client.post("/api/assistant/v1/watches", {
    commandId: randomUUID(),
    homeThreadId: trip.id,
    instruction: "Check ferry prices",
    intervalMinutes: 60,
  });
  assert.equal(created.status, 201);
  const watch = assistantWatchResponseSchema.parse(await created.json()).watch;
  now += 60 * 60_000;
  fixture.service.watches.tick();
  await until(() => fixture.runtime.turns >= turn);
  const watched = await read(trip.id);
  assert.deepEqual(
    watched.tasks.map((task) => task.watchId),
    [undefined, undefined, watch.id],
  );
  assert.deepEqual(
    [watched.context.revision, watched.context.requestTaskId],
    [6, second],
  );

  // With no open request there is nothing to bind to.
  fixture.db
    .prepare("UPDATE tasks SET state = 'done' WHERE id IN (?, ?)")
    .run(first, second);
  assert.equal((await read(trip.id)).context.requestTaskId, null);
});
