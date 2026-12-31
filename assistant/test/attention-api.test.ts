import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { alertTitle } from "../server/attention.js";
import {
  assistantAppAlertsResponseSchema,
  assistantDecisionResponseSchema,
  assistantInboxResponseSchema,
  assistantPushListResponseSchema,
  assistantPushSubscriptionResponseSchema,
  assistantThreadResponseSchema,
  assistantTodayResponseSchema,
  vapidSubjectSchema,
} from "../server/contracts.js";
import { fetchPushTransport, loadOrCreateVapidKeys } from "../server/push.js";
import { type Config, AssistantService } from "../server/service.js";
import {
  createFixture,
  recordingPush,
  sessionClient,
  until,
  untilTaskWorkSettles,
} from "./fixtures.js";

const api = "/api/assistant/v1";
const minute = 60_000;
const hour = 60 * minute;
const start = Date.parse("2026-12-14T09:00:00Z");
const iso = (at: number) => new Date(at).toISOString();
const vapidSubject = "mailto:operator@example.com";

/** A signed-in client on a service whose clock and push service the test controls. */
async function setup(
  t: TestContext,
  config: Config = {
    agent: { runtime: "claude" },
    attention: { vapidSubject },
  },
) {
  let now = start;
  const push = recordingPush();
  const f = await createFixture(t, config, () => now, push.transport);
  const web = await f.startWeb();
  const client = await sessionClient(web);
  const s = {
    f,
    web,
    push,
    client,
    get now() {
      return now;
    },
    advance: (ms: number) => {
      now += ms;
    },
    evaluate: () => f.service.attention.evaluate(),
    thread: async (id: string) =>
      assistantThreadResponseSchema.parse(
        await (await client.get(`${api}/threads/${id}`)).json(),
      ).thread,
    inbox: async (view = "") =>
      assistantInboxResponseSchema
        .parse(await (await client.get(`${api}/inbox${view}`)).json())
        .rows.map((row) => row.threadId),
    today: async () =>
      assistantTodayResponseSchema.parse(
        await (await client.get(`${api}/today`)).json(),
      ),
    /** Posts a command and returns its status and JSON body. */
    command: async (path: string, body: Record<string, unknown>) => {
      const response = await client.post(`${api}${path}`, {
        commandId: randomUUID(),
        ...body,
      });
      return { status: response.status, body: await response.json() };
    },
    /** Turns alerts on for a new browser endpoint, and returns that endpoint. */
    async subscribe() {
      const subscription = push.subscription();
      const response = await client.post(
        `${api}/push/subscriptions`,
        subscription,
      );
      assert.equal(response.status, 200);
      assert.deepEqual(
        assistantPushSubscriptionResponseSchema.parse(await response.json())
          .subscription,
        { active: true },
      );
      return subscription.endpoint;
    },
    /** Whether cab reports an endpoint active. */
    async active(endpoint: string) {
      const response = await client.post(`${api}/push/subscriptions/status`, {
        endpoint,
      });
      assert.equal(response.status, 200);
      return assistantPushSubscriptionResponseSchema.parse(
        await response.json(),
      ).subscription.active;
    },
    /** The decisions alerted so far, by the link each alert's decrypted payload carries. */
    alerted: () =>
      push.sent.map(
        (request) =>
          new URL(
            (push.decrypt(request) as { url: string }).url,
            "https://cab.invalid",
          ).searchParams.get("decision") ?? "",
      ),
    /**
     * Starts a thread whose agent asks each of `asks` in its first turn, which stays running so
     * the agent can still set deadlines. Returns the decision ids the tool results name.
     */
    async asked(asks: Record<string, unknown>[], text = "Plan the trip") {
      const turn = f.runtime.turns + 1;
      const opened = assistantThreadResponseSchema.parse(
        await (
          await client.post(`${api}/threads`, { commandId: randomUUID(), text })
        ).json(),
      ).thread;
      await until(() => f.runtime.turns === turn);
      const ids = asks.map((args) => {
        const asked = f.runtime.ask(turn, args);
        assert.equal(asked.success, true, asked.text);
        return /decision ([0-9a-f-]{36})/.exec(asked.text)?.[1] ?? "";
      });
      return {
        threadId: opened.id,
        taskId: opened.tasks[0]?.id ?? "",
        turn,
        ids,
      };
    },
  };
  return s;
}

const decisionPath = (id: string) => `/decisions/${id}`;

test("archiving a thread moves it from the Inbox to Archived and changes nothing else; restoring returns it", async (t) => {
  const s = await setup(t);
  const { threadId, taskId, turn } = await s.asked([
    { question: "Which train should I take?" },
  ]);
  s.f.runtime.reply(turn, "One choice before I book.");
  await untilTaskWorkSettles(s.f, taskId);
  const before = await s.thread(threadId);
  assert.equal(before.archivedAt, null);

  const archiveId = randomUUID();
  const archived = await s.client.post(`${api}/threads/${threadId}/archive`, {
    commandId: archiveId,
  });
  assert.equal(archived.status, 200);
  const after = assistantThreadResponseSchema.parse(
    await archived.json(),
  ).thread;
  assert.equal(after.archivedAt, s.now);
  assert.deepEqual({ ...after, archivedAt: null }, before);
  assert.deepEqual(await s.inbox(), []);
  assert.deepEqual(await s.inbox("?view=archived"), [threadId]);
  // Its open decision stays in Today.
  assert.deepEqual(
    (await s.today()).decisions.map((d) => d.threadId),
    [threadId],
  );

  s.advance(minute);
  const restored = await s.command(`/threads/${threadId}/restore`, {});
  assert.equal(restored.status, 200);
  assert.equal(restored.body.thread.archivedAt, null);
  assert.deepEqual(await s.inbox(), [threadId]);
  assert.deepEqual(await s.inbox("?view=archived"), []);
  assert.deepEqual(await s.thread(threadId), before);

  // A replay of the archive changes nothing more; the key with another request conflicts.
  const replay = await s.client.post(`${api}/threads/${threadId}/archive`, {
    commandId: archiveId,
  });
  assert.equal(replay.status, 200);
  assert.deepEqual(await s.inbox(), [threadId]);
  const reused = await s.client.post(`${api}/threads/${threadId}/restore`, {
    commandId: archiveId,
  });
  assert.equal(reused.status, 409);
  // Unknown queries and threads are refused.
  assert.equal((await s.client.get(`${api}/inbox?view=other`)).status, 400);
  assert.equal(
    (await s.command(`/threads/${randomUUID()}/archive`, {})).status,
    404,
  );
});

test("a follow-up neither restores nor unsnoozes a thread", async (t) => {
  const s = await setup(t);
  const { threadId, taskId, turn } = await s.asked([]);
  s.f.runtime.reply(turn, "Done.");
  await untilTaskWorkSettles(s.f, taskId);
  await s.command(`/threads/${threadId}/archive`, {});
  await s.command(`/threads/${threadId}/snooze`, { until: s.now + hour });
  const followed = await s.client.post(`${api}/threads/${threadId}/messages`, {
    commandId: randomUUID(),
    text: "And the return?",
  });
  assert.equal(followed.status, 201);
  const thread = await s.thread(threadId);
  assert.equal(thread.archivedAt, start);
  assert.equal(thread.snoozedUntil, start + hour);
  assert.equal(thread.tasks.length, 2);
});

test("a snoozed thread is listed under Snoozed, even with no reply or decision", async (t) => {
  const s = await setup(t);
  const { threadId } = await s.asked([]);
  await s.command(`/threads/${threadId}/snooze`, { until: s.now + hour });
  assert.deepEqual(await s.inbox(), []);
  assert.deepEqual(await s.inbox("?view=snoozed"), [threadId]);
  s.advance(hour);
  assert.deepEqual(await s.inbox("?view=snoozed"), []);
  assert.deepEqual(await s.inbox(), [threadId]);
});

test("a decision's and its thread's snoozes overlap independently: ending or outliving one leaves the other", async (t) => {
  const s = await setup(t);
  const {
    threadId,
    ids: [a = ""],
  } = await s.asked([{ question: "Which train should I take?" }]);
  const snooze = (path: string, until: number | null) =>
    s.command(`${path}/snooze`, { until });

  // Decision until +2h, thread until +4h: hidden until the later one.
  assert.equal((await snooze(decisionPath(a), s.now + 2 * hour)).status, 200);
  const thread = await snooze(`/threads/${threadId}`, s.now + 4 * hour);
  assert.equal(thread.body.thread.snoozedUntil, start + 4 * hour);
  let today = await s.today();
  assert.deepEqual(today.decisions, []);
  assert.deepEqual(
    today.snoozed.map((x) => [x.decision.id, x.until]),
    [[a, start + 4 * hour]],
  );
  assert.equal(today.snoozed[0]?.decision.snoozedUntil, start + 2 * hour);
  assert.deepEqual(await s.inbox(), []);

  // Ending the thread's snooze early leaves the decision's own.
  await snooze(`/threads/${threadId}`, null);
  assert.deepEqual(await s.inbox(), [threadId]);
  today = await s.today();
  assert.deepEqual(
    today.snoozed.map((x) => [x.decision.id, x.until]),
    [[a, start + 2 * hour]],
  );
  // It wakes by the clock.
  s.advance(2 * hour);
  today = await s.today();
  assert.deepEqual(
    today.decisions.map((d) => [d.id, d.snoozedUntil]),
    [[a, null]],
  );

  // Decision until +5h, thread until +3h: ending the decision's early leaves the thread's,
  // which then expires on its own.
  await snooze(decisionPath(a), s.now + 5 * hour);
  await snooze(`/threads/${threadId}`, s.now + 3 * hour);
  const ended = await snooze(decisionPath(a), null);
  assert.equal(ended.body.decision.snoozedUntil, null);
  today = await s.today();
  assert.deepEqual(
    today.snoozed.map((x) => [x.decision.id, x.until]),
    [[a, s.now + 3 * hour]],
  );
  s.advance(3 * hour);
  assert.deepEqual(
    (await s.today()).decisions.map((d) => d.id),
    [a],
  );
  assert.deepEqual(await s.inbox(), [threadId]);
  assert.equal((await s.thread(threadId)).snoozedUntil, null);

  // A snooze must end later than now.
  assert.equal((await snooze(decisionPath(a), s.now)).status, 400);
  assert.equal((await snooze(`/threads/${threadId}`, s.now - 1)).status, 400);
});

test("a decision answered or dismissed while snoozed is not revived when the snooze ends, and only an open one can be snoozed", async (t) => {
  const s = await setup(t);
  const {
    threadId,
    ids: [answered = "", dismissed = ""],
  } = await s.asked([
    { question: "Which train should I take?" },
    { question: "Which hotel should I book?" },
  ]);
  for (const id of [answered, dismissed])
    await s.command(`${decisionPath(id)}/snooze`, { until: s.now + hour });
  await s.command(`/threads/${threadId}/snooze`, { until: s.now + hour });
  const current = await s.thread(threadId);
  const revision = (id: string) =>
    current.decisions.find((d) => d.id === id)?.revision;
  // Snoozing changes no revision, so an answer prepared before it still applies.
  assert.equal(
    (
      await s.command(`${decisionPath(answered)}/answer`, {
        expectedRevision: revision(answered),
        answers: { answer: { optionIds: [], text: "The 9:15" } },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await s.command(`${decisionPath(dismissed)}/dismiss`, {
        expectedRevision: revision(dismissed),
      })
    ).status,
    200,
  );
  s.advance(2 * hour);
  const today = await s.today();
  assert.deepEqual(today.decisions, []);
  assert.deepEqual(today.snoozed, []);
  assert.deepEqual(
    (await s.thread(threadId)).decisions.map((d) => d.status),
    ["answered", "dismissed"],
  );
  assert.equal(
    (await s.command(`${decisionPath(answered)}/snooze`, { until: null }))
      .status,
    409,
  );
  assert.equal(
    (await s.command(`${decisionPath(randomUUID())}/snooze`, { until: null }))
      .status,
    404,
  );
});

test("only the endangered decision breaks through its thread's snooze, and only it alerts", async (t) => {
  const s = await setup(t);
  await s.subscribe();
  const {
    threadId,
    ids: [safe = "", endangered = ""],
  } = await s.asked([
    {
      question: "Which hotel should I book?",
      deadline: iso(start + 10 * hour),
    },
    { question: "Which train should I take?", deadline: iso(start + 6 * hour) },
  ]);
  // Snoozed for 8 hours: the next look is then, after the train's deadline but before the hotel's.
  await s.command(`/threads/${threadId}/snooze`, { until: s.now + 8 * hour });
  await s.evaluate();
  const today = await s.today();
  assert.deepEqual(
    today.decisions.map((d) => [d.id, d.atRisk]),
    [[endangered, true]],
  );
  assert.deepEqual(
    today.snoozed.map((x) => [x.decision.id, x.decision.atRisk]),
    [[safe, false]],
  );
  assert.deepEqual(s.alerted(), [endangered]);
  // The snooze itself stands.
  assert.equal((await s.thread(threadId)).snoozedUntil, start + 8 * hour);
});

test("a decision is at risk once the next check reaches its deadline less its preparation time", async (t) => {
  const s = await setup(t, {
    agent: { runtime: "claude" },
    attention: { checkIntervalMinutes: 60, vapidSubject },
  });
  await s.subscribe();
  // Deadline in 3h with 90 minutes to prepare: act by +90m; the next check is at +60m.
  const {
    ids: [id = ""],
  } = await s.asked([
    {
      question: "Which train should I take?",
      deadline: iso(start + 3 * hour),
      preparationMinutes: 90,
    },
  ]);
  const shown = async () =>
    (await s.today()).decisions.find((d) => d.id === id);
  assert.deepEqual(
    {
      deadline: (await shown())?.deadline,
      preparationMinutes: (await shown())?.preparationMinutes,
    },
    { deadline: start + 3 * hour, preparationMinutes: 90 },
  );
  await s.evaluate();
  assert.equal((await shown())?.atRisk, false);
  s.advance(29 * minute);
  await s.evaluate();
  assert.equal((await shown())?.atRisk, false);
  assert.deepEqual(s.alerted(), []);
  s.advance(minute);
  await s.evaluate();
  assert.equal((await shown())?.atRisk, true);
  assert.deepEqual(s.alerted(), [id]);

  // A snooze covering a decision moves its next check to the snooze's end.
  const {
    ids: [later = ""],
  } = await s.asked([
    { question: "Which hotel should I book?", deadline: iso(s.now + 5 * hour) },
  ]);
  await s.evaluate();
  assert.deepEqual(s.alerted(), [id]);
  await s.command(`${decisionPath(later)}/snooze`, { until: s.now + 5 * hour });
  await s.evaluate();
  assert.deepEqual(s.alerted(), [id, later]);
});

test("an unchanged risk alerts once, across a restart; a changed deadline or preparation time alerts again", async (t) => {
  const s = await setup(t);
  await s.subscribe();
  const {
    turn,
    ids: [id = ""],
  } = await s.asked([
    { question: "Which train should I take?", deadline: iso(start + hour) },
  ]);
  await s.evaluate();
  await s.evaluate();
  assert.deepEqual(s.alerted(), [id]);
  const setDeadline = (args: Record<string, unknown>) =>
    s.f.runtime.turn(turn).hooks.setDeadline({ decisionId: id, ...args });

  // The same deadline again is the same risk.
  assert.equal(setDeadline({ deadline: iso(start + hour) }).success, true);
  await s.evaluate();
  assert.deepEqual(s.alerted(), [id]);
  // A moved deadline is a new risk.
  assert.equal(
    setDeadline({ deadline: iso(start + 2 * hour) }).text,
    `Deadline set to ${iso(start + 2 * hour)}.`,
  );
  await s.evaluate();
  assert.deepEqual(s.alerted(), [id, id]);
  // So is a changed preparation time.
  setDeadline({ deadline: iso(start + 2 * hour), preparationMinutes: 15 });
  await s.evaluate();
  assert.deepEqual(s.alerted(), [id, id, id]);

  // A restart on the same data directory evaluates at start and alerts nothing it already sent.
  await s.f.reopen();
  await s.evaluate();
  s.advance(hour);
  await s.evaluate();
  assert.equal(s.push.sent.length, 3);
});

test("a clock jump past the preparation time, as after sleep, alerts once", async (t) => {
  const s = await setup(t);
  await s.subscribe();
  const {
    ids: [id = ""],
  } = await s.asked([
    {
      question: "Which train should I take?",
      deadline: iso(start + 2 * 24 * hour),
    },
  ]);
  await s.evaluate();
  assert.deepEqual(s.alerted(), []);
  s.advance(47 * hour);
  await Promise.all([s.evaluate(), s.evaluate(), s.evaluate()]);
  await s.evaluate();
  assert.deepEqual(s.alerted(), [id]);
});

test("an alert is content-free: a fixed title and the decision's link, encrypted to each active subscription", async (t) => {
  const s = await setup(t);
  await s.subscribe();
  const {
    threadId,
    ids: [id = ""],
  } = await s.asked([
    {
      question: "Should I book the Station Hotel at 120 a night?",
      context: "The Harbour Inn is 140.",
      deadline: iso(start + hour),
    },
  ]);
  await s.evaluate();
  assert.equal(s.push.sent.length, 1);
  const [request] = s.push.sent;
  assert.ok(request);
  assert.deepEqual(s.push.decrypt(request), {
    title: alertTitle,
    url: `/threads/${threadId}?decision=${id}`,
  });
  assert.equal(request.headers["content-encoding"], "aes128gcm");
  assert.match(
    request.headers.authorization ?? "",
    /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]{87}$/,
  );
  // The body is ciphertext: no question text crosses to the push service.
  assert.equal(request.body.includes("Station"), false);
});

test("a revoked subscription, or one its push service no longer knows, is sent nothing", async (t) => {
  const s = await setup(t);
  const kept = await s.subscribe();
  const revoked = await s.subscribe();
  // Revoking is safe to repeat, and an unknown endpoint is already inactive.
  for (const endpoint of [revoked, revoked, `${revoked}-unknown`]) {
    const revoke = await s.client.post(`${api}/push/subscriptions/revoke`, {
      endpoint,
    });
    assert.equal(revoke.status, 200);
    assert.deepEqual((await revoke.json()).subscription, { active: false });
  }
  assert.equal(await s.active(revoked), false);
  await s.asked([
    { question: "Which train should I take?", deadline: iso(start + hour) },
  ]);
  await s.evaluate();
  const endpoints = new Set(s.push.sent.map((r) => r.endpoint));
  assert.equal(endpoints.size, 1);
  // The push service says the kept one is gone: it is revoked, so the next risk sends nothing.
  const [endpoint] = endpoints;
  assert.ok(endpoint);
  s.push.status.set(endpoint, 410);
  await s.asked([
    { question: "Which hotel should I book?", deadline: iso(start + hour) },
  ]);
  await s.evaluate();
  assert.equal(s.push.sent.length, 2);
  assert.equal(await s.active(kept), false);
  await s.asked([
    { question: "Which day should I return?", deadline: iso(start + hour) },
  ]);
  await s.evaluate();
  assert.equal(s.push.sent.length, 2);
});

test("browsers with alerts on are listed without endpoints or keys, and one turned off by id is sent nothing until it subscribes afresh", async (t) => {
  const s = await setup(t);
  const list = async (body: unknown = {}) => {
    const response = await s.client.post(
      `${api}/push/subscriptions/list`,
      body,
    );
    assert.equal(response.status, 200);
    const text = await response.text();
    return {
      text,
      rows: assistantPushListResponseSchema.parse(JSON.parse(text))
        .subscriptions,
    };
  };
  const revoke = async (id: string, body: unknown = {}) => {
    const response = await s.client.post(
      `${api}/push/subscriptions/${id}/revoke`,
      body,
    );
    return { status: response.status, body: await response.json() };
  };
  const stored = () =>
    s.f.db
      .prepare("SELECT * FROM push_subscriptions ORDER BY endpoint")
      .all()
      .map((row) => ({ ...row }));
  const lost = s.push.subscription(
    "https://web.push.apple.com/secret-lost-path?token=secret-query",
  );
  const mine = s.push.subscription();
  for (const subscription of [lost, mine]) {
    assert.equal(
      (await s.client.post(`${api}/push/subscriptions`, subscription)).status,
      200,
    );
    s.advance(minute);
  }

  const { text, rows } = await list({ endpoint: mine.endpoint });
  assert.deepEqual(
    rows.map(({ id: _, ...row }) => row),
    [
      {
        service: "fcm.googleapis.com",
        createdAt: start + minute,
        thisBrowser: true,
      },
      { service: "web.push.apple.com", createdAt: start, thisBrowser: false },
    ],
  );
  for (const { endpoint, keys } of [lost, mine])
    for (const secret of [
      endpoint,
      new URL(endpoint).pathname,
      keys.p256dh,
      keys.auth,
    ])
      assert.equal(text.includes(secret), false);
  assert.equal(text.includes("secret"), false);
  // Without an endpoint no row is this browser's.
  assert.deepEqual(
    (await list()).rows.map((row) => row.thisBrowser),
    [false, false],
  );

  // An unknown id changes nothing, and answers as a real one does; a malformed one is refused.
  const before = stored();
  const unknown = await revoke("A".repeat(43));
  assert.equal(unknown.status, 200);
  assert.equal((await revoke("not-an-id")).status, 400);
  const lostId = rows[1]?.id ?? "";
  assert.equal((await revoke(lostId, { endpoint: lost.endpoint })).status, 400);
  assert.deepEqual(stored(), before);

  assert.deepEqual(await revoke(lostId), unknown);
  assert.equal(await s.active(lost.endpoint), false);
  assert.deepEqual(
    (await list()).rows.map((row) => row.id),
    [rows[0]?.id],
  );
  const after = stored();
  s.advance(minute);
  assert.deepEqual(await revoke(lostId), unknown);
  assert.deepEqual(stored(), after);

  await s.asked([
    { question: "Which train should I take?", deadline: iso(s.now + hour) },
  ]);
  await s.evaluate();
  assert.deepEqual(
    s.push.sent.map((request) => request.endpoint),
    [mine.endpoint],
  );

  // The lost browser's old endpoint stays refused; a fresh one is alerted again.
  const again = await s.client.post(`${api}/push/subscriptions`, lost);
  assert.deepEqual((await again.json()).subscription, { active: false });
  const fresh = await s.subscribe();
  await s.asked([
    { question: "Which hotel should I book?", deadline: iso(s.now + hour) },
  ]);
  await s.evaluate();
  assert.deepEqual(
    s.push.sent
      .slice(1)
      .map((request) => request.endpoint)
      .sort(),
    [mine.endpoint, fresh].sort(),
  );
});

test("listing browsers and turning one off by id need a signed-in browser session and its CSRF token", async (t) => {
  const s = await setup(t);
  const endpoint = await s.subscribe();
  const listed = await s.client.post(`${api}/push/subscriptions/list`, {});
  const id = assistantPushListResponseSchema.parse(await listed.json())
    .subscriptions[0]?.id;
  const { token } = s.f.service.credentials.issue({
    name: "script",
    scope: "read-write",
  });
  const anonymous = await fetch(`${s.web.origin}/api/session`);
  const cookie = anonymous.headers.get("set-cookie")?.split(";")[0] ?? "";
  const { csrfToken } = (await anonymous.json()) as { csrfToken: string };
  for (const path of ["list", `${id}/revoke`]) {
    const status = async (headers: Record<string, string>) =>
      (
        await fetch(`${s.web.origin}${api}/push/subscriptions/${path}`, {
          method: "POST",
          headers: {
            origin: s.web.origin,
            "content-type": "application/json",
            ...headers,
          },
          body: "{}",
        })
      ).status;
    assert.equal(await status({}), 401);
    assert.equal(await status({ cookie, "x-csrf-token": csrfToken }), 401);
    assert.equal(await status({ cookie: s.client.cookie }), 403);
    assert.equal(
      await status({ cookie: s.client.cookie, "x-csrf-token": csrfToken }),
      403,
    );
    assert.equal(await status({ authorization: `Bearer ${token}` }), 403);
  }
  assert.equal(await s.active(endpoint), true);
});

test("a risk found with no subscription is alerted once one is added", async (t) => {
  const s = await setup(t);
  const {
    ids: [id = ""],
  } = await s.asked([
    { question: "Which train should I take?", deadline: iso(start + hour) },
  ]);
  await s.evaluate();
  await s.subscribe();
  await s.evaluate();
  assert.deepEqual(s.alerted(), [id]);
});

/** The `sub` claim of an alert's VAPID JWT. */
const subjectOf = (authorization = "") =>
  (
    JSON.parse(
      Buffer.from(
        /^vapid t=[\w-]+\.([\w-]+)\./.exec(authorization)?.[1] ?? "",
        "base64url",
      ).toString(),
    ) as { sub: string }
  ).sub;

test("without attention.vapidSubject the service runs but alerts nothing, records no alert, refuses subscribing and still revokes", async (t) => {
  const s = await setup(t, { agent: { runtime: "claude" } });
  assert.deepEqual(await (await s.client.get(`${api}/push/key`)).json(), {
    apiVersion: 1,
    publicKey: null,
  });
  await assert.rejects(access(join(s.f.dataDir, "push-vapid.json")));
  // A browser subscribed while it was set; then it is removed.
  await s.f.configure({
    agent: { runtime: "claude" },
    attention: { vapidSubject },
  });
  const earlier = await s.subscribe();
  await s.f.configure({ agent: { runtime: "claude" } });

  const {
    turn,
    ids: [id = ""],
  } = await s.asked([
    { question: "Which train should I take?", deadline: iso(start + hour) },
  ]);
  s.f.runtime.reply(turn, "One choice before I book.");
  await s.evaluate();
  assert.deepEqual(s.alerted(), []);
  assert.deepEqual(s.f.db.prepare("SELECT * FROM alerts").all(), []);
  assert.equal((await s.today()).decisions[0]?.id, id);

  const refused = s.push.subscription();
  const response = await s.client.post(`${api}/push/subscriptions`, refused);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "conflict");
  assert.equal(await s.active(refused.endpoint), false);
  assert.deepEqual(
    s.f.db
      .prepare(
        "SELECT endpoint FROM push_subscriptions WHERE revokedAt IS NULL",
      )
      .all()
      .map((row) => row.endpoint),
    [earlier],
  );

  const revoke = await s.client.post(`${api}/push/subscriptions/revoke`, {
    endpoint: earlier,
  });
  assert.equal(revoke.status, 200);
  assert.equal(await s.active(earlier), false);
});

test("setting attention.vapidSubject without a restart lets a browser subscribe, alerts a risk found before, and signs each alert with the current subject", async (t) => {
  const s = await setup(t, { agent: { runtime: "claude" } });
  const {
    ids: [first = ""],
  } = await s.asked([
    { question: "Which train should I take?", deadline: iso(start + hour) },
  ]);
  await s.evaluate();

  await s.f.configure({
    agent: { runtime: "claude" },
    attention: { vapidSubject },
  });
  const { publicKey } = (await (
    await s.client.get(`${api}/push/key`)
  ).json()) as { publicKey: string };
  assert.match(publicKey, /^[\w-]{87}$/);
  await s.subscribe();
  await s.evaluate();
  assert.deepEqual(s.alerted(), [first]);
  assert.equal(subjectOf(s.push.sent[0]?.headers.authorization), vapidSubject);

  const changed = "https://example.com/contact";
  await s.f.configure({
    agent: { runtime: "claude" },
    attention: { vapidSubject: changed },
  });
  const {
    ids: [second = ""],
  } = await s.asked(
    [{ question: "Which hotel?", deadline: iso(start + hour) }],
    "Plan the hotel",
  );
  await s.evaluate();
  assert.deepEqual(s.alerted(), [first, second]);
  assert.equal(subjectOf(s.push.sent[1]?.headers.authorization), changed);
});

test("attention.vapidSubject is a mailto: address or https: URL on a public host name", () => {
  for (const subject of [
    "mailto:ops@example.com",
    "mailto:first.last+cab@mail.example.co.uk",
    "https://example.com/contact",
    "https://example.com:8443/contact?team=ops",
    "https://example.com/team/@ops",
    "HTTPS://example.com/contact",
    "MAILTO:ops@example.com",
  ])
    assert.equal(vapidSubjectSchema.safeParse(subject).success, true, subject);
  for (const subject of [
    "",
    "ops@example.com",
    "http://example.com",
    "mailto:operator@cab.invalid",
    "https://a.invalid",
    "mailto:x@localhost",
    "https://localhost",
    "https://foo.localhost",
    "mailto:x@127.0.0.1",
    "mailto:x@[::1]",
    "https://[::1]",
    "https://1.2.3.4",
    "https://0x7f.0x1",
    "https://u:p@example.com",
    "https://u@example.com",
    "https://example.com/#x",
    "https://example.com/#",
    "mailto:a@example.com,b@example.com",
    "mailto:a@example.com?subject=hi",
    "mailto:a%40b@example.com",
    "mailto:a b@example.com",
    "mailto:ops@example.com\n",
    "https://example.com/\u0000",
    " https://example.com",
    "mailto:ops#team@example.com",
    "mailto:ops/team@example.com",
    "https://@example.com",
    "https://:@example.com",
    "https:///example.com",
    "https://\\example.com",
    "https://example.com\\@a.invalid",
    "https://example.com/a\\b",
    "https://ex\u200Bample.com",
    "mailto:o\u00ADps@example.com",
    "https://example.com/\u202Eexe",
  ])
    assert.equal(vapidSubjectSchema.safeParse(subject).success, false, subject);
});

test("an invalid attention.vapidSubject stops the service starting, naming the field", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "cab-vapid-subject-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await writeFile(
    join(dataDir, "config.json"),
    JSON.stringify({
      attention: { vapidSubject: "mailto:operator@cab.invalid" },
    }),
  );
  await assert.rejects(AssistantService.open({ dataDir }), {
    message:
      'config.json attention.vapidSubject: "mailto:operator@cab.invalid" is not a mailto: or https: contact URI',
  });
});

test("a decision without a deadline never alerts, and one past its deadline stays open", async (t) => {
  const s = await setup(t);
  await s.subscribe();
  const {
    ids: [routine = "", urgent = ""],
  } = await s.asked([
    { question: "Which train should I take?" },
    { question: "Which hotel should I book?", deadline: iso(start + hour) },
  ]);
  s.advance(30 * 24 * hour);
  await s.evaluate();
  assert.deepEqual(s.alerted(), [urgent]);
  const today = await s.today();
  assert.deepEqual(
    today.decisions.map((d) => [d.id, d.status, d.deadline, d.atRisk]),
    [
      [routine, "open", null, false],
      [urgent, "open", start + hour, true],
    ],
  );
  // Still answerable.
  const answered = await s.command(`${decisionPath(urgent)}/answer`, {
    expectedRevision: today.decisions[1]?.revision,
    answers: { answer: { optionIds: [], text: "The Station" } },
  });
  assert.equal(
    assistantDecisionResponseSchema.parse(answered.body).decision.status,
    "answered",
  );
});

test("the question tools take a deadline only on the asking task's own open decisions", async (t) => {
  const s = await setup(t);
  const first = await s.asked([{ question: "Which train should I take?" }]);
  const ask = (args: Record<string, unknown>) =>
    s.f.runtime.ask(first.turn, args);
  const set = (args: Record<string, unknown>) =>
    s.f.runtime.turn(first.turn).hooks.setDeadline(args);
  const [own = ""] = first.ids;
  assert.match(
    ask({ question: "Which hotel?", preparationMinutes: 30 }).text,
    /`preparationMinutes` needs a `deadline`/,
  );
  assert.equal(
    ask({ question: "Which hotel?", deadline: "next Tuesday" }).success,
    false,
  );
  // A deadline before 1970 could not be read back, so neither tool takes one.
  assert.match(
    ask({ question: "Which hotel?", deadline: "1969-12-31T23:59:59Z" }).text,
    /Deadline must be after 1970/,
  );
  assert.match(
    set({ decisionId: own, deadline: "1969-12-31T23:59:59Z" }).text,
    /Deadline must be after 1970/,
  );
  assert.equal(
    ask({
      question: "Which hotel?",
      deadline: iso(start),
      preparationMinutes: 10081,
    }).success,
    false,
  );
  const form = ask({
    form: {
      version: 1,
      questions: [
        {
          id: "seat",
          kind: "single-choice",
          label: "Window or aisle?",
          required: true,
          customAllowed: false,
          options: [
            { id: "w", label: "Window", description: "Sit by the window." },
          ],
        },
      ],
    },
    deadline: "2026-12-14T12:00:00+02:00",
    preparationMinutes: 45,
  });
  assert.equal(form.success, true);
  const formId = /decision ([0-9a-f-]{36})/.exec(form.text)?.[1];
  const shown = (await s.thread(first.threadId)).decisions.find(
    (d) => d.id === formId,
  );
  assert.deepEqual(
    [shown?.deadline, shown?.preparationMinutes],
    [Date.parse("2026-12-14T10:00:00Z"), 45],
  );

  // Set, keep the preparation time, then clear.
  assert.equal(
    set({
      decisionId: own,
      deadline: iso(start + hour),
      preparationMinutes: 20,
    }).success,
    true,
  );
  assert.equal(
    set({ decisionId: own, deadline: iso(start + 2 * hour) }).success,
    true,
  );
  let decision = (await s.thread(first.threadId)).decisions[0];
  assert.deepEqual(
    [decision?.deadline, decision?.preparationMinutes],
    [start + 2 * hour, 20],
  );
  assert.equal(
    set({ decisionId: own, deadline: null }).text,
    "Deadline cleared.",
  );
  decision = (await s.thread(first.threadId)).decisions[0];
  assert.deepEqual(
    [decision?.deadline, decision?.preparationMinutes],
    [null, 0],
  );

  // Another task's decision, an unknown one and a settled one are refused.
  const other = await s.asked(
    [{ question: "Which day should I return?" }],
    "Plan the return",
  );
  const refused = /not an open decision this task asked/;
  assert.match(
    set({ decisionId: other.ids[0], deadline: iso(start + hour) }).text,
    refused,
  );
  assert.match(
    set({ decisionId: randomUUID(), deadline: iso(start + hour) }).text,
    refused,
  );
  const revision = (await s.thread(first.threadId)).decisions[0]?.revision;
  await s.command(`${decisionPath(own)}/dismiss`, {
    expectedRevision: revision,
  });
  assert.match(
    set({ decisionId: own, deadline: iso(start + hour) }).text,
    refused,
  );
});

test("push routes serve a signed-in browser only, make an endpoint active idempotently, refuse a non-push endpoint and cap active subscriptions", async (t) => {
  const s = await setup(t);
  const key = await s.client.get(`${api}/push/key`);
  assert.equal(key.status, 200);
  const { publicKey } = (await key.json()) as { publicKey: string };
  assert.match(publicKey, /^[\w-]{87}$/);
  // The key is kept: a restart serves the same one.
  await s.f.reopen();
  const web = await s.f.startWeb();
  const client = await sessionClient(web);
  assert.deepEqual(await (await client.get(`${api}/push/key`)).json(), {
    apiVersion: 1,
    publicKey,
  });

  const subscription = s.push.subscription();
  const post = (body: unknown) =>
    client.post(`${api}/push/subscriptions`, body);
  const rows = () =>
    s.f.db
      .prepare("SELECT endpoint, revokedAt FROM push_subscriptions")
      .all()
      .map((row) => ({ ...row }));
  const subscribed = async (body: unknown) => {
    const response = await post(body);
    assert.equal(response.status, 200);
    return (await response.json()).subscription.active as boolean;
  };
  const revoke = (endpoint: string) =>
    client.post(`${api}/push/subscriptions/revoke`, { endpoint });
  const active = async (endpoint: string) =>
    (
      await (
        await client.post(`${api}/push/subscriptions/status`, { endpoint })
      ).json()
    ).subscription.active as boolean;
  // Repeating it leaves one active row.
  assert.equal(await subscribed(subscription), true);
  assert.equal(await subscribed(subscription), true);
  assert.deepEqual(rows(), [
    { endpoint: subscription.endpoint, revokedAt: null },
  ]);
  // A revoked endpoint stays revoked: subscribing it again, as a delayed request would,
  // changes nothing. So does subscribing one revoked before cab first saw it.
  await revoke(subscription.endpoint);
  assert.equal(await subscribed(subscription), false);
  const unseen = s.push.subscription();
  await revoke(unseen.endpoint);
  assert.equal(await subscribed(unseen), false);
  assert.deepEqual(
    rows().map((row) => row.revokedAt),
    [start, start],
  );
  // A mixed-case host names the same endpoint on every route.
  const mixed = s.push.subscription();
  const shouted = mixed.endpoint.replace(
    "fcm.googleapis.com",
    "FCM.googleapis.com",
  );
  assert.equal(await subscribed({ ...mixed, endpoint: shouted }), true);
  assert.equal(await active(mixed.endpoint), true);
  assert.equal(await active(shouted), true);
  await revoke(shouted);
  assert.equal(await active(mixed.endpoint), false);
  // A revoke or status for something that is no push endpoint is inactive and writes nothing.
  const before = rows();
  for (const path of ["revoke", "status"]) {
    const response = await client.post(`${api}/push/subscriptions/${path}`, {
      endpoint: "https://evil.example/fcm/send/x",
    });
    assert.deepEqual(
      [response.status, (await response.json()).subscription],
      [200, { active: false }],
    );
  }
  assert.deepEqual(rows(), before);
  // Push requests carry no command id.
  assert.equal(
    (await post({ commandId: randomUUID(), ...subscription })).status,
    400,
  );

  for (const endpoint of [
    "http://fcm.googleapis.com/fcm/send/x",
    "https://evil.example/fcm/send/x",
    "https://fcm.googleapis.com:8443/fcm/send/x",
  ])
    assert.equal((await post({ ...subscription, endpoint })).status, 400);

  const capped = s.push.subscription();
  assert.equal(await subscribed(capped), true);
  for (let i = 1; i < 20; i++)
    assert.equal(await subscribed(s.push.subscription()), true);
  assert.equal((await post(s.push.subscription())).status, 409);
  // An endpoint already active is renewed at the cap.
  assert.equal(await subscribed(s.push.subscription(capped.endpoint)), true);

  // A bearer credential reaches no push route.
  const { token } = s.f.service.credentials.issue({
    name: "script",
    scope: "read-write",
  });
  const bearer = (path: string, init: RequestInit = {}) =>
    fetch(`${web.origin}${api}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
    });
  assert.equal((await bearer("/push/key")).status, 403);
  assert.equal(
    (
      await bearer("/push/subscriptions", {
        method: "POST",
        body: JSON.stringify(subscription),
      })
    ).status,
    403,
  );
  for (const path of ["revoke", "status"])
    assert.equal(
      (
        await bearer(`/push/subscriptions/${path}`, {
          method: "POST",
          body: JSON.stringify({ endpoint: subscription.endpoint }),
        })
      ).status,
      403,
    );
  // Archive and snooze accept one.
  const threadId = assistantThreadResponseSchema.parse(
    await (
      await client.post(`${api}/threads`, {
        commandId: randomUUID(),
        text: "Plan the trip",
      })
    ).json(),
  ).thread.id;
  assert.equal(
    (
      await bearer(`/threads/${threadId}/archive`, {
        method: "POST",
        body: JSON.stringify({ commandId: randomUUID() }),
      })
    ).status,
    200,
  );
});

test("a late 404 or 410 for a subscription's old keys leaves it renewed", async (t) => {
  const s = await setup(t);
  await s.subscribe();
  let release!: (status: number) => void;
  s.push.respond = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  t.mock.method(console, "warn", () => {});
  await s.asked([
    { question: "Which train should I take?", deadline: iso(start + hour) },
  ]);
  const evaluating = s.evaluate();
  await until(() => s.push.sent.length === 1);
  // The browser renews the same endpoint with new keys while the old send is in flight.
  const [held] = s.push.sent;
  assert.ok(held);
  assert.equal(
    (
      await s.client.post(
        `${api}/push/subscriptions`,
        s.push.subscription(held.endpoint),
      )
    ).status,
    200,
  );
  // Only the old keys are refused: the renewed ones are owed the alert.
  s.push.respond = undefined;
  release(410);
  await evaluating;
  await s.evaluate();
  assert.equal(s.push.sent.length, 2);
  assert.deepEqual(
    s.f.db
      .prepare("SELECT revokedAt FROM push_subscriptions")
      .all()
      .map((row) => ({ ...row })),
    [{ revokedAt: null }],
  );
});

test("stopping waits for every send to settle, even when one rejects, and writes nothing after", async (t) => {
  const s = await setup(t);
  await s.subscribe();
  await s.subscribe();
  let release!: (status: number) => void;
  s.push.respond = (request) =>
    request.endpoint === s.push.sent[0]?.endpoint
      ? Promise.reject(new Error("transport failed"))
      : new Promise((resolve) => {
          release = resolve;
        });
  await s.asked([
    { question: "Which train should I take?", deadline: iso(start + hour) },
  ]);
  void s.evaluate();
  await until(() => s.push.sent.length === 2);
  let stopped = false;
  const stopping = s.f.service.attention.stop().then(() => {
    stopped = true;
  });
  await delay(50);
  assert.equal(stopped, false);
  release(410);
  await stopping;
  // The held send's revocation landed before `stop` resolved.
  assert.equal(
    (
      s.f.db
        .prepare(
          "SELECT COUNT(*) AS n FROM push_subscriptions WHERE revokedAt IS NOT NULL",
        )
        .get() as { n: number }
    ).n,
    1,
  );
});

test("closing stops new turns before it waits for a held alert send", async (t) => {
  const s = await setup(t);
  await s.subscribe();
  // The alert the decision's deadline raises is held until closing has begun.
  let release!: (status: number) => void;
  s.push.respond = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const {
    threadId,
    taskId,
    turn,
    ids: [decisionId = ""],
  } = await s.asked([
    { question: "Which train should I take?", deadline: iso(start + hour) },
  ]);
  s.f.runtime.reply(turn, "One choice before I book.");
  await untilTaskWorkSettles(s.f, taskId);
  const revision = (await s.thread(threadId)).decisions[0]?.revision;
  await until(() => s.push.sent.length === 1);
  const { service } = s.f;
  let closingBegan = false;
  const close = service.close.bind(service);
  service.close = () => {
    closingBegan = true;
    return close();
  };
  const closing = s.f.reopen({ recover: false });
  await until(() => closingBegan);
  // An answer now owes the agent a turn, but none starts once closing has begun.
  try {
    await service.assistant.answer(
      decisionId,
      {
        commandId: randomUUID(),
        expectedRevision: revision,
        answers: { answer: { optionIds: [], text: "The 9:15" } },
      },
      service.access(),
      () => {},
    );
  } catch {
    // Refusing it is as good.
  }
  await delay(50);
  release(200);
  await closing;
  assert.equal(s.f.runtime.turns, turn);
});

test("a push that fails for a passing reason is retried at the next evaluation, for that browser only, until accepted", async (t) => {
  const s = await setup(t);
  const warn = t.mock.method(console, "warn", () => {});
  const accepted = await s.subscribe();
  const failing = await s.subscribe();
  const failures: (() => Promise<number | undefined>)[] = [
    () => Promise.reject(new TypeError(`could not reach ${failing}`)),
    async () => undefined,
    async () => 429,
    async () => 503,
  ];
  s.push.respond = async (request) =>
    request.endpoint === failing ? (failures.shift()?.() ?? 201) : 201;
  const sentTo = (endpoint: string) =>
    s.push.sent.filter((r) => r.endpoint === endpoint).length;
  await s.asked([
    { question: "Which train should I take?", deadline: iso(start + hour) },
  ]);
  for (let i = 0; i < 8; i++) await s.evaluate();
  assert.equal(sentTo(failing), 5);
  assert.equal(sentTo(accepted), 1);
  // Each failure logs its kind or status, never the endpoint.
  assert.deepEqual(
    warn.mock.calls.map((call) => call.arguments.join(" ")),
    ["TypeError", "429", "503"].map(
      (code) => `cab-assistant: push send failed: ${code}`,
    ),
  );
});

test("a push its service refuses with another 4xx is not retried, nor revoked", async (t) => {
  const s = await setup(t);
  t.mock.method(console, "warn", () => {});
  const endpoint = await s.subscribe();
  s.push.status.set(endpoint, 403);
  await s.asked([
    { question: "Which train should I take?", deadline: iso(start + hour) },
  ]);
  await s.evaluate();
  await s.evaluate();
  assert.equal(s.push.sent.length, 1);
  assert.equal(await s.active(endpoint), true);
});

test("no push is retried once the decision is answered, dismissed, expired or its browser revoked, and a moved deadline is a new alert", async (t) => {
  const s = await setup(t);
  t.mock.method(console, "warn", () => {});
  const endpoint = await s.subscribe();
  s.push.status.set(endpoint, 503);
  const deadline = iso(start + hour);
  const { threadId, turn, ids } = await s.asked([
    { question: "Which train should I take?", deadline },
    { question: "Which hotel should I book?", deadline },
    {
      question: "Which day should I return?",
      deadline,
      expiresAt: iso(start + 2 * hour),
    },
    { question: "Which seat should I choose?", deadline },
  ]);
  const [answered = "", dismissed = "", expired = "", moved = ""] = ids;
  const sentFor = async () => {
    // Evaluations the last change queued send first.
    await s.evaluate();
    const before = s.push.sent.length;
    await s.evaluate();
    return s.alerted().slice(before).sort();
  };
  assert.deepEqual(await sentFor(), [...ids].sort());
  const revision = async (id: string) =>
    (await s.thread(threadId)).decisions.find((d) => d.id === id)?.revision;
  await s.command(`${decisionPath(answered)}/answer`, {
    expectedRevision: await revision(answered),
    answers: { answer: { optionIds: [], text: "The 9:15" } },
  });
  await s.command(`${decisionPath(dismissed)}/dismiss`, {
    expectedRevision: await revision(dismissed),
  });
  assert.deepEqual(await sentFor(), [expired, moved].sort());

  s.advance(2 * hour);
  assert.deepEqual(await sentFor(), [moved]);
  s.f.runtime.turn(turn).hooks.setDeadline({
    decisionId: moved,
    deadline: iso(start + 30 * 24 * hour),
  });
  assert.deepEqual(await sentFor(), []);
  // The new deadline alerts again once it is at risk; the old one's push is gone for good.
  s.advance(30 * 24 * hour - 2 * hour);
  assert.deepEqual(await sentFor(), [moved]);

  await s.client.post(`${api}/push/subscriptions/revoke`, { endpoint });
  assert.deepEqual(await sentFor(), []);
});

test("a push still owed is retried after a restart, and retries leave the Mac app's alerts as they were", async (t) => {
  const s = await setup(t);
  t.mock.method(console, "warn", () => {});
  const endpoint = await s.subscribe();
  s.push.status.set(endpoint, 500);
  const { cursor } = await appPoll(s.client);
  await s.asked([
    { question: "Which train should I take?", deadline: iso(start + hour) },
  ]);
  await s.evaluate();
  const first = await appPoll(s.client, cursor);
  assert.equal(first.alerts.length, 1);

  await s.f.reopen();
  const client = await sessionClient(await s.f.startWeb());
  s.push.status.delete(endpoint);
  const before = s.push.sent.length;
  await s.evaluate();
  await s.evaluate();
  // The start's own evaluation or the first one here sends it, once.
  assert.equal(s.push.sent.length, before + 1);
  assert.deepEqual(await appPoll(client, cursor), first);
  assert.deepEqual((await appPoll(client, first.cursor)).alerts, []);
});

test("the push transport logs why it could not reach a push service, without the endpoint", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
  });
  const status = await fetchPushTransport(
    {
      endpoint: "https://fcm.googleapis.com/fcm/send/secret",
      headers: {},
      body: Buffer.alloc(0),
    },
    AbortSignal.timeout(1000),
  );
  assert.equal(status, undefined);
  assert.deepEqual(
    warn.mock.calls.map((call) => call.arguments),
    [["cab-assistant: push send failed: ENOTFOUND"]],
  );
});

test("Today lists decisions asked in the same millisecond in the order they were asked, across threads", async (t) => {
  const s = await setup(t);
  // The first thread asks last: thread order must not decide.
  const first = await s.asked([], "Plan the trip");
  const {
    ids: [hotel = ""],
  } = await s.asked(
    [{ question: "Which hotel should I book?" }],
    "Book a stay",
  );
  const asked = s.f.runtime.ask(first.turn, {
    question: "Which train should I take?",
  });
  assert.equal(asked.success, true, asked.text);
  const train = /decision ([0-9a-f-]{36})/.exec(asked.text)?.[1];
  assert.deepEqual(
    (await s.today()).decisions.map((d) => d.id),
    [hotel, train],
  );
});

const london = (checkIns: Record<string, unknown>) =>
  ({
    agent: { runtime: "claude" },
    attention: {
      checkIns: { timeZone: "Europe/London", ...checkIns },
      vapidSubject,
    },
  }) as Config;
const weekdays = ["08:30", "13:00", "17:30"];
const at = (utc: string) => Date.parse(utc);

test("without check-in times Today has no next check-in", async (t) => {
  const s = await setup(t);
  assert.equal((await s.today()).nextCheckInAt, null);
});

test("a decision due at the weekend is at risk once the last check-in before it has passed, and no weekend check-ins never fall back to the interval", async (t) => {
  const s = await setup(t, london({ weekdays, weekends: [] }));
  await s.subscribe();
  // Friday 13:00; the decision is due Saturday 12:00.
  s.advance(at("2026-12-18T13:00:00Z") - s.now);
  const {
    ids: [id = ""],
  } = await s.asked([
    {
      question: "Which train should I take?",
      deadline: "2026-12-19T12:00:00Z",
    },
  ]);
  const shown = async () => {
    const today = await s.today();
    return [
      today.decisions.find((d) => d.id === id)?.atRisk,
      today.nextCheckInAt,
    ];
  };
  await s.evaluate();
  assert.deepEqual(await shown(), [false, at("2026-12-18T17:30:00Z")]);
  assert.deepEqual(s.alerted(), []);

  s.advance(4 * hour + 31 * minute);
  await s.evaluate();
  await s.evaluate();
  assert.deepEqual(await shown(), [true, at("2026-12-21T08:30:00Z")]);
  assert.deepEqual(s.alerted(), [id]);

  // Saturday: the next check-in is still Monday's, not now plus the interval.
  s.advance(at("2026-12-19T09:00:00Z") - s.now);
  assert.deepEqual(await shown(), [true, at("2026-12-21T08:30:00Z")]);
});

test("weekend check-ins have their own times, or share the weekday times when omitted", async (t) => {
  const s = await setup(t, london({ weekdays, weekends: ["10:00"] }));
  s.advance(at("2026-12-19T08:00:00Z") - s.now);
  assert.equal((await s.today()).nextCheckInAt, at("2026-12-19T10:00:00Z"));
  // After Saturday's only check-in comes Sunday's.
  s.advance(3 * hour);
  assert.equal((await s.today()).nextCheckInAt, at("2026-12-20T10:00:00Z"));

  await s.f.configure(london({ weekdays }));
  s.advance(at("2026-12-19T09:00:00Z") - s.now);
  assert.equal((await s.today()).nextCheckInAt, at("2026-12-19T13:00:00Z"));
});

test("a check-in time the clocks skip falls at the transition, and one they repeat at its first occurrence", async (t) => {
  const s = await setup(
    t,
    london({ weekdays: ["12:00"], weekends: ["01:30"] }),
  );
  s.advance(at("2027-03-27T12:00:00Z") - s.now);
  assert.equal((await s.today()).nextCheckInAt, at("2027-03-28T01:00:00Z"));
  s.advance(at("2027-10-30T12:00:00Z") - s.now);
  assert.equal((await s.today()).nextCheckInAt, at("2027-10-31T00:30:00Z"));
});

test("a snooze ending after the next check-in governs whether a decision is at risk; one ending earlier does not", async (t) => {
  const s = await setup(t, london({ weekdays }));
  // Monday 09:00; the next check-in is 13:00 and both decisions are due at 15:00.
  const {
    ids: [late = "", early = ""],
  } = await s.asked([
    {
      question: "Which train should I take?",
      deadline: "2026-12-14T15:00:00Z",
    },
    {
      question: "Which hotel should I book?",
      deadline: "2026-12-14T15:00:00Z",
    },
  ]);
  const risk = async (id: string) =>
    (await s.today()).decisions.find((d) => d.id === id)?.atRisk;
  assert.deepEqual([await risk(late), await risk(early)], [false, false]);
  await s.command(`${decisionPath(late)}/snooze`, {
    until: at("2026-12-14T15:00:00Z"),
  });
  await s.command(`${decisionPath(early)}/snooze`, {
    until: at("2026-12-14T12:00:00Z"),
  });
  assert.equal(await risk(late), true);
  assert.equal((await s.today()).snoozed.length, 1);
  assert.equal((await s.today()).snoozed[0]?.decision.id, early);
});

test("an at-risk decision alerts once as evaluations and check-ins pass, and again when its deadline moves", async (t) => {
  const s = await setup(t, london({ weekdays: ["13:00", "17:30"] }));
  await s.subscribe();
  const {
    turn,
    ids: [id = ""],
  } = await s.asked([
    {
      question: "Which train should I take?",
      deadline: "2026-12-14T12:00:00Z",
    },
  ]);
  await s.evaluate();
  await s.evaluate();
  assert.deepEqual(s.alerted(), [id]);
  s.advance(4 * hour + minute);
  await s.evaluate();
  assert.deepEqual(s.alerted(), [id]);
  // 13:01 now: the next check-in is 17:30, after the new deadline.
  s.f.runtime
    .turn(turn)
    .hooks.setDeadline({ decisionId: id, deadline: "2026-12-14T17:00:00Z" });
  await s.evaluate();
  assert.deepEqual(s.alerted(), [id, id]);
});

test("check-in times default to the system's time zone", async (t) => {
  const s = await setup(t, {
    agent: { runtime: "claude" },
    attention: { checkIns: { weekdays: ["12:00"] }, vapidSubject },
  });
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const clock = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
  });
  // The first minute after the clock's start that reads 12:00 in the zone.
  let expected = start + minute;
  while (clock.format(expected) !== "12:00") expected += minute;
  assert.equal((await s.today()).nextCheckInAt, expected);
});

test("invalid check-in times stop the service starting, naming the field", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "cab-check-ins-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  for (const [checkIns, message] of [
    [
      { weekdays: ["08:30", "25:00"] },
      'attention.checkIns.weekdays[1]: "25:00" is not an HH:MM time',
    ],
    [
      { weekdays: ["08:30"], weekends: ["9:00"] },
      'attention.checkIns.weekends[0]: "9:00" is not an HH:MM time',
    ],
    [
      { weekdays: ["08:30", "08:30"] },
      "attention.checkIns.weekdays: lists a time twice",
    ],
    [{ weekdays: [] }, "attention.checkIns.weekdays: needs at least one time"],
    [
      { weekdays: ["08:30"], timeZone: "Mars/Base" },
      'attention.checkIns.timeZone: "Mars/Base" is not an IANA time zone',
    ],
  ] as const) {
    await writeFile(
      join(dataDir, "config.json"),
      JSON.stringify({ attention: { checkIns } }),
    );
    await assert.rejects(AssistantService.open({ dataDir }), {
      message: `config.json ${message}`,
    });
  }
});

test("the question tools take an expiry no earlier than the deadline, and cab_set_deadline moves or clears it", async (t) => {
  const s = await setup(t);
  const first = await s.asked([{ question: "Which train should I take?" }]);
  const ask = (args: Record<string, unknown>) =>
    s.f.runtime.ask(first.turn, args);
  const set = (args: Record<string, unknown>) =>
    s.f.runtime
      .turn(first.turn)
      .hooks.setDeadline({ decisionId: own, ...args });
  const [own = ""] = first.ids;
  const later = /`expiresAt` must be later than now/;
  const beforeDeadline = /`expiresAt` must not be before `deadline`/;
  assert.match(
    ask({ question: "Which hotel?", expiresAt: iso(start) }).text,
    later,
  );
  assert.match(
    ask({
      question: "Which hotel?",
      deadline: iso(start + 2 * hour),
      expiresAt: iso(start + hour),
    }).text,
    beforeDeadline,
  );
  const asked = ask({
    question: "Which hotel?",
    deadline: iso(start + hour),
    expiresAt: iso(start + 2 * hour),
  });
  assert.equal(asked.success, true, asked.text);
  const hotel = /decision ([0-9a-f-]{36})/.exec(asked.text)?.[1];
  const shown = async (id = own) =>
    (await s.thread(first.threadId)).decisions.find((d) => d.id === id);
  assert.deepEqual(
    [(await shown(hotel))?.deadline, (await shown(hotel))?.expiresAt],
    [start + hour, start + 2 * hour],
  );

  assert.match(set({}).text, /Pass `deadline`, `expiresAt` or both/);
  assert.match(set({ expiresAt: iso(start) }).text, later);
  assert.equal(
    set({ deadline: iso(start + hour), expiresAt: iso(start + 3 * hour) }).text,
    `Deadline set to ${iso(start + hour)}. Expires at ${iso(start + 3 * hour)}.`,
  );
  // The deadline is kept and checked against a new expiry, and the expiry against a new deadline.
  assert.match(
    set({ expiresAt: iso(start + 30 * minute) }).text,
    beforeDeadline,
  );
  assert.match(set({ deadline: iso(start + 4 * hour) }).text, beforeDeadline);
  assert.equal(set({ expiresAt: null }).text, "Expiry cleared.");
  assert.equal(set({ deadline: iso(start + 4 * hour) }).success, true);
  assert.deepEqual(
    [(await shown())?.deadline, (await shown())?.expiresAt],
    [start + 4 * hour, null],
  );

  // Once expired, neither field can change.
  assert.equal(set({ expiresAt: iso(start + 5 * hour) }).success, true);
  s.advance(5 * hour);
  assert.equal((await shown())?.status, "withdrawn");
  assert.match(
    set({ expiresAt: iso(s.now + hour) }).text,
    /not an open decision this task asked/,
  );
  assert.deepEqual(
    [(await shown())?.disposedAt, (await shown())?.expiresAt],
    [start + 5 * hour, start + 5 * hour],
  );
});

test("an expired decision never alerts or reads at risk, even with a deadline", async (t) => {
  const s = await setup(t);
  const {
    threadId,
    ids: [id = ""],
  } = await s.asked([
    {
      question: "Which train should I take?",
      deadline: iso(start + hour),
      expiresAt: iso(start + 2 * hour),
    },
  ]);
  assert.equal((await s.today()).decisions[0]?.atRisk, true);
  s.advance(2 * hour);
  // A risk found with no subscription alerts once one is added, unless it has expired by then.
  await s.subscribe();
  await s.evaluate();
  assert.deepEqual(s.alerted(), []);
  assert.equal(s.f.db.prepare("SELECT COUNT(*) AS n FROM alerts").get()!.n, 0);
  assert.deepEqual((await s.today()).decisions, []);
  const decision = (await s.thread(threadId)).decisions.find(
    (d) => d.id === id,
  );
  assert.deepEqual([decision?.status, decision?.atRisk], ["withdrawn", false]);
});

test("only a Time-Sensitive credential's at-risk asks alert; switching one back alerts its still-open ask, and every ask stays in Today", async (t) => {
  const s = await setup(t);
  const outside = async (name: string, delivery?: string) => {
    const { credential, token } = s.f.service.credentials.issue({
      name,
      scope: "read-write",
    });
    if (delivery)
      assert.equal(
        (
          await s.client.post(`${api}/credentials/${credential.id}/delivery`, {
            delivery,
          })
        ).status,
        200,
      );
    const response = await fetch(`${s.web.origin}${api}/decisions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        commandId: randomUUID(),
        question: `Ship it, ${name}?`,
        deadline: iso(start + hour),
      }),
    });
    assert.equal(response.status, 201);
    return {
      credentialId: credential.id,
      decisionId: assistantDecisionResponseSchema.parse(await response.json())
        .decision.id,
    };
  };
  const summary = await outside("Summary", "scheduled-summary");
  const muted = await outside("Muted", "muted");
  const urgent = await outside("Urgent");
  await s.subscribe();
  await s.evaluate();
  assert.deepEqual(s.alerted(), [urgent.decisionId]);
  // Suppressed asks record no alert, so a later switch can still alert them.
  assert.equal(s.f.db.prepare("SELECT COUNT(*) AS n FROM alerts").get()!.n, 1);
  assert.deepEqual(
    (await s.today()).decisions.map((d) => [d.id, d.atRisk]),
    [
      [summary.decisionId, true],
      [muted.decisionId, true],
      [urgent.decisionId, true],
    ],
  );

  const back = await s.client.post(
    `${api}/credentials/${summary.credentialId}/delivery`,
    { delivery: "time-sensitive" },
  );
  assert.equal(back.status, 200);
  await s.evaluate();
  assert.deepEqual(s.alerted(), [urgent.decisionId, summary.decisionId]);
});

test("an update alerts once for each new risk, and never for an unchanged one", async (t) => {
  const s = await setup(t);
  await s.subscribe();
  const { credential } = s.f.service.credentials.issue({
    name: "Build bot",
    scope: "read-write",
  });
  const { assistant } = s.f.service,
    access = s.f.service.access();
  const { response } = await assistant.askFromOutside(
    credential.id,
    {
      commandId: randomUUID(),
      question: "Ship it?",
      deadline: iso(start + 10 * hour),
    },
    access,
    () => {},
  );
  const { id } = response.decision;
  /** Updates the decision, then waits for the evaluation the update itself asked for. */
  const update = async (question: string, deadline?: string) => {
    await assistant.updateFromOutside(
      id,
      credential.id,
      { commandId: randomUUID(), question, ...(deadline ? { deadline } : {}) },
      access,
      () => {},
    );
    await s.evaluate();
  };
  await s.evaluate();
  // Not at risk yet, and still not: its next check comes first.
  await update("Ship 4.3?", iso(start + 9 * hour));
  assert.deepEqual(s.alerted(), []);
  await update("Ship 4.3?", iso(start + hour));
  assert.deepEqual(s.alerted(), [id]);
  // New words, same deadline: the same risk.
  await update("Ship 4.3 to everyone?", iso(start + hour));
  await s.evaluate();
  assert.deepEqual(s.alerted(), [id]);
  // Still at risk, but its deadline moved: a new risk, alerted once.
  await update("Ship 4.3 to everyone?", iso(start + hour / 2));
  await s.evaluate();
  assert.deepEqual(s.alerted(), [id, id]);
  // Its deadline is gone, and so is its risk.
  await update("Ship 4.4?");
  assert.deepEqual(s.alerted(), [id, id]);
  assert.equal((await s.today()).decisions[0]?.atRisk, false);
});

test("what a question says it blocks never changes whether or when it alerts, asked or updated", async (t) => {
  const s = await setup(t);
  await s.subscribe();
  const { assistant, credentials } = s.f.service;
  const access = s.f.service.access();
  const { credential } = credentials.issue({
    name: "Build bot",
    scope: "read-write",
  });
  const blocks = { stopped: "No signing key.", holdsUp: ["The release"] };
  const ask = async (body: Record<string, unknown>) =>
    (
      await assistant.askFromOutside(
        credential.id,
        { commandId: randomUUID(), question: "Ship it?", ...body },
        access,
        () => {},
      )
    ).response.decision.id;
  // At risk only once the clock moves on: the plain one and the others together.
  const deadline = iso(start + 10 * hour);
  const plain = await ask({ deadline });
  const claimed = await ask({ deadline, ...blocks });
  const updated = await ask({ deadline });
  await ask({});
  await ask(blocks);
  const update = (body: Record<string, unknown>) =>
    assistant.updateFromOutside(
      updated,
      credential.id,
      { commandId: randomUUID(), question: "Ship it?", deadline, ...body },
      access,
      () => {},
    );
  await update(blocks);
  await s.evaluate();
  assert.deepEqual(s.alerted(), []);
  // Each hour until the plain one alerts, the others have alerted exactly when it has.
  const due = [plain, claimed, updated].sort();
  while (!s.alerted().length && s.now < start + 10 * hour) {
    s.advance(hour);
    await s.evaluate();
    if (s.alerted().length) assert.deepEqual(s.alerted().sort(), due);
  }
  assert.deepEqual(s.alerted().sort(), due);
  // Nor does clearing or claiming again under the same deadline alert again.
  await update({});
  await update(blocks);
  await s.evaluate();
  assert.deepEqual(s.alerted().sort(), due);
});

test("a Notice never alerts, whatever its credential's delivery, even inside a check-in window", async (t) => {
  // 09:00 is the check-in the clock stands at.
  const s = await setup(t, {
    agent: { runtime: "claude" },
    attention: {
      vapidSubject,
      checkIns: { weekdays: ["09:00", "13:00"], timeZone: "UTC" },
    },
  });
  await s.subscribe();
  const { assistant, credentials } = s.f.service;
  const access = s.f.service.access();
  const silent = async () => {
    await s.evaluate();
    assert.deepEqual(s.alerted(), []);
    assert.equal(
      s.f.db.prepare("SELECT COUNT(*) AS n FROM alerts").get()!.n,
      0,
    );
  };
  const posted: { id: string; again: () => Promise<unknown> }[] = [];
  for (const delivery of [
    "time-sensitive",
    "scheduled-summary",
    "muted",
  ] as const) {
    const { credential } = credentials.issue({
      name: delivery,
      scope: "read-write",
    });
    assert.equal(
      (
        await s.client.post(`${api}/credentials/${credential.id}/delivery`, {
          delivery,
        })
      ).status,
      200,
    );
    const body = {
      commandId: randomUUID(),
      notice: "Backup finished",
      expiresAt: iso(s.now + hour),
    };
    const post = () =>
      assistant.askFromOutside(credential.id, body, access, () => {});
    const { id } = (await post()).response.decision;
    posted.push({
      id,
      again: async () => {
        await assistant.updateFromOutside(
          id,
          credential.id,
          { ...body, commandId: randomUUID(), notice: "Backup verified" },
          access,
          () => {},
        );
        await silent();
        assert.equal((await post()).created, false);
        await silent();
      },
    });
  }
  await silent();
  assert.deepEqual(
    (await s.today()).decisions.map((d) => [d.id, d.atRisk]),
    posted.map(({ id }) => [id, false]),
  );
  // Nor does updating one, or replaying its first request.
  for (const { again } of posted) await again();
  // Even a stored deadline, which no route gives a Notice, alerts nothing and records nothing.
  s.f.db.prepare("UPDATE questions SET deadline = ?").run(s.now + hour / 2);
  await silent();
});

/** The Mac app's poll, by its signed-in page; without `after`, as a new install asks. */
async function appPoll(
  client: Awaited<ReturnType<typeof sessionClient>>,
  after?: number,
) {
  const response = await client.post(
    `${api}/alerts/app`,
    after === undefined ? {} : { after },
  );
  assert.equal(response.status, 200);
  return assistantAppAlertsResponseSchema.parse(await response.json());
}

test("a polling Mac app is alerted once for an at-risk decision, across restarts of either, with push unconfigured", async (t) => {
  const s = await setup(t, { agent: { runtime: "claude" } });
  const recorded = () =>
    s.f.db.prepare("SELECT COUNT(*) AS n FROM alerts").get()!.n;
  const {
    threadId,
    turn,
    ids: [id = ""],
  } = await s.asked([
    { question: "Which train should I take?", deadline: iso(start + hour) },
  ]);
  // Neither a subscription nor an app: nothing is recorded, so the app is alerted once it is there.
  await s.evaluate();
  assert.equal(recorded(), 0);
  const first = await appPoll(s.client);
  assert.deepEqual(first, { apiVersion: 1, cursor: 0, alerts: [] });
  await s.evaluate();
  const alert = {
    id,
    title: alertTitle,
    path: `/threads/${threadId}?decision=${id}`,
  };
  const second = await appPoll(s.client, first.cursor);
  assert.deepEqual(second.alerts, [alert]);
  assert.deepEqual((await appPoll(s.client, second.cursor)).alerts, []);

  // The app restarts with its cursor, or is installed afresh without one.
  await s.evaluate();
  assert.deepEqual((await appPoll(s.client, second.cursor)).alerts, []);
  assert.deepEqual(await appPoll(s.client), { ...second, alerts: [] });
  // A moved deadline is a new risk; only the latest is given.
  s.f.runtime
    .turn(turn)
    .hooks.setDeadline({ decisionId: id, deadline: iso(start + 2 * hour) });
  await s.evaluate();
  assert.equal(recorded(), 2);
  const third = await appPoll(s.client, first.cursor);
  assert.deepEqual(third.alerts, [alert]);

  // The service restarts.
  await s.f.reopen();
  const client = await sessionClient(await s.f.startWeb());
  assert.deepEqual((await appPoll(client, third.cursor)).alerts, []);
  await s.evaluate();
  assert.deepEqual((await appPoll(client, third.cursor)).alerts, []);
  assert.equal(recorded(), 2);
  // A cursor another database gave reads no history.
  assert.deepEqual(await appPoll(client, 99), { ...third, alerts: [] });
});

test("an app that stopped polling is nowhere to send an alert, and a settled decision's alert is not given to one that comes back", async (t) => {
  const s = await setup(t, { agent: { runtime: "claude" } });
  const { cursor } = await appPoll(s.client);
  const {
    threadId,
    ids: [settled = "", open = ""],
  } = await s.asked([
    { question: "Which train should I take?", deadline: iso(start + hour) },
    { question: "Which hotel should I book?", deadline: iso(start + hour) },
  ]);
  await s.evaluate();
  assert.equal(
    (
      await s.command(`${decisionPath(settled)}/dismiss`, {
        expectedRevision: (
          await s.thread(threadId)
        ).decisions.find((d) => d.id === settled)?.revision,
      })
    ).status,
    200,
  );
  s.advance(2 * minute);
  await s.asked(
    [{ question: "Which seat?", deadline: iso(start + hour) }],
    "Pick a seat",
  );
  await s.evaluate();
  assert.equal(s.f.db.prepare("SELECT COUNT(*) AS n FROM alerts").get()!.n, 2);
  assert.deepEqual(
    (await appPoll(s.client, cursor)).alerts.map((a) => a.id),
    [open],
  );
});

test("a polling Mac app gets no alert for a credential that is not Time-Sensitive, and browsers get theirs as before", async (t) => {
  const s = await setup(t);
  await s.subscribe();
  const { cursor } = await appPoll(s.client);
  const ask = async (name: string, delivery: string) => {
    const { credential } = s.f.service.credentials.issue({
      name,
      scope: "read-write",
    });
    assert.equal(
      (
        await s.client.post(`${api}/credentials/${credential.id}/delivery`, {
          delivery,
        })
      ).status,
      200,
    );
    const { response } = await s.f.service.assistant.askFromOutside(
      credential.id,
      {
        commandId: randomUUID(),
        question: `Ship it, ${name}?`,
        deadline: iso(start + hour),
      },
      s.f.service.access(),
      () => {},
    );
    return response.decision.id;
  };
  await ask("Summary", "scheduled-summary");
  await ask("Muted", "muted");
  await s.evaluate();
  assert.deepEqual((await appPoll(s.client, cursor)).alerts, []);
  const urgent = await ask("Urgent", "time-sensitive");
  await s.evaluate();
  assert.deepEqual(
    (await appPoll(s.client, cursor)).alerts.map((a) => a.id),
    [urgent],
  );
  assert.deepEqual(s.alerted(), [urgent]);

  // Muted after its alert was recorded, it is not given to an app that comes back.
  const muted = s.f.service.credentials
    .list()
    .find((credential) => credential.name === "Urgent");
  assert.equal(
    (
      await s.client.post(`${api}/credentials/${muted?.id}/delivery`, {
        delivery: "muted",
      })
    ).status,
    200,
  );
  assert.deepEqual((await appPoll(s.client, cursor)).alerts, []);
});

test("push keys that can't be read record nothing while a browser has alerts on, so it and a polling Mac app are both alerted once they can", async (t) => {
  const s = await setup(t);
  const keyFile = join(s.f.dataDir, "push-vapid.json");
  await mkdir(keyFile);
  const { cursor } = await appPoll(s.client);
  await s.subscribe();
  const {
    ids: [id = ""],
  } = await s.asked([
    { question: "Which train should I take?", deadline: iso(start + hour) },
  ]);
  await s.evaluate();
  assert.equal(s.f.db.prepare("SELECT COUNT(*) AS n FROM alerts").get()!.n, 0);
  assert.deepEqual((await appPoll(s.client, cursor)).alerts, []);

  await rm(keyFile, { recursive: true });
  await s.evaluate();
  assert.deepEqual(s.alerted(), [id]);
  assert.deepEqual(
    (await appPoll(s.client, cursor)).alerts.map((a) => a.id),
    [id],
  );
});

test("only a signed-in page counts as the Mac app", async (t) => {
  const s = await setup(t, { agent: { runtime: "claude" } });
  const { token } = s.f.service.credentials.issue({
    name: "script",
    scope: "read-write",
  });
  const refused = await fetch(`${s.web.origin}${api}/alerts/app`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: "{}",
  });
  assert.equal(refused.status, 403);
  assert.equal(
    (await s.client.post(`${api}/alerts/app`, {}, { "x-csrf-token": "other" }))
      .status,
    403,
  );
  assert.equal(
    (await s.client.post(`${api}/alerts/app`, { after: -1 })).status,
    400,
  );
  await s.asked([
    { question: "Which train should I take?", deadline: iso(start + hour) },
  ]);
  await s.evaluate();
  assert.equal(s.f.db.prepare("SELECT COUNT(*) AS n FROM alerts").get()!.n, 0);
});

test("racing creators keep one push key and leave no temporary file", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cab-vapid-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "push-vapid.json");
  const keys = await Promise.all(
    [1, 2, 3].map(() => loadOrCreateVapidKeys(file)),
  );
  assert.equal(new Set(keys.map((key) => key.publicKey)).size, 1);
  assert.deepEqual(await readdir(dir), ["push-vapid.json"]);
});
