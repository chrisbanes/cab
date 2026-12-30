import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { type TestContext, test } from "node:test";
import {
  type AssistantDecision,
  assistantDecisionListResponseSchema,
  assistantDecisionResponseSchema,
  assistantTodayResponseSchema,
} from "../server/contracts.js";
import { createFixture, sessionClient } from "./fixtures.js";

// Random orders of what two signed-in browsers and the asking agent can do to questions, checked
// against a model written from docs/design/assistant-api.md, not from the service's responses.
// A failure prints its seed and steps; CAB_QUESTION_ORDER_SEED=<seed> runs that one again.

const api = "/api/assistant/v1";
const minute = 60_000;
const start = Date.parse("2026-12-14T09:00:00Z");
const defaultSeeds = 12;
const stepsPerSeed = 60;
const maxQuestions = 6;

type Action =
  | "ask"
  | "answer"
  | "dismiss"
  | "snooze"
  | "end-snooze"
  | "update"
  | "withdraw";

/** The contract lets only the asking credential send these; only a browser may send the rest. */
const isAgents = (action: Action) =>
  action === "ask" || action === "update" || action === "withdraw";

/** How often each step is drawn; `replay` resends a command and `reuse` sends another under its key. */
const draws = (
  [
    ["ask", 2],
    ["answer", 3],
    ["dismiss", 2],
    ["snooze", 4],
    ["end-snooze", 2],
    ["update", 3],
    ["withdraw", 1],
    ["replay", 5],
    ["reuse", 1],
    ["wait", 3],
  ] as const
).flatMap(([kind, weight]) =>
  Array<Action | "replay" | "reuse" | "wait">(weight).fill(kind),
);

/** Outcomes the default seeds must reach, so a change to the generator cannot hollow the test. */
const required = [
  ...[
    "ask",
    "answer",
    "dismiss",
    "snooze",
    "end-snooze",
    "update",
    "withdraw",
  ].flatMap((action) => [`${action} applied`, `${action} replayed`]),
  ...["answer", "dismiss", "snooze", "end-snooze", "update", "reuse"].map(
    (action) => `${action} refused`,
  ),
  "withdraw of a settled question",
  "expired",
  "old revision of an open question",
  "old snoozeRevision of an open question",
  "snooze ran out",
];

/** A question as the contract says it should stand. */
interface Question {
  id: string;
  status: AssistantDecision["status"];
  text: string;
  answer: string | null;
  withdrawReason: string | null;
  disposedAt: number | null;
  expiresAt: number | null;
  snoozedUntil: number | null;
  /** Counts the changes that move `revision` (expiry aside) and `snoozeRevision`. */
  version: number;
  snoozeVersion: number;
}

/** The revisions a read gave, with the model's counts when it gave them. */
interface Seen {
  revision: AssistantDecision["revision"];
  revisionKey: string;
  snoozeRevision: number;
  snoozeVersion: number;
}

interface Command {
  action: Action;
  path: string;
  body: Record<string, unknown> & { commandId: string };
  /** The question acted on, and what its sender had seen of it; absent for an ask. */
  target?: { index: number; seen: Seen };
  name: string;
}

/** What a read should show at `now`: expiry and a snooze's end come from the clock alone. */
function expected(question: Question, now: number) {
  const { expiresAt, snoozedUntil } = question;
  const lapsed =
    question.status === "open" && expiresAt !== null && expiresAt <= now;
  return {
    status: lapsed ? ("withdrawn" as const) : question.status,
    question: question.text,
    answer: question.answer,
    withdrawReason: question.withdrawReason,
    disposedAt: lapsed ? expiresAt : question.disposedAt,
    expiresAt,
    snoozedUntil:
      snoozedUntil !== null && snoozedUntil > now ? snoozedUntil : null,
  };
}

const observed = (d: AssistantDecision): ReturnType<typeof expected> => ({
  status: d.status,
  question: d.question ?? "",
  answer: d.answers?.answer?.text ?? null,
  withdrawReason: d.withdrawReason,
  disposedAt: d.disposedAt,
  expiresAt: d.expiresAt,
  snoozedUntil: d.snoozedUntil,
});

const revisionKey = (question: Question, now: number) =>
  `${question.version} ${expected(question, now).status}`;

/** mulberry32: a small seeded generator, so a seed replays its run. */
function generator(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function run(t: TestContext, seed: number, reached: Set<string>) {
  let now = start;
  const fixture = await createFixture(t, undefined, () => now);
  const web = await fixture.startWeb();
  const browsers = [
    { name: "phone", client: await sessionClient(web) },
    { name: "mac", client: await sessionClient(web) },
  ];
  const { token } = fixture.service.credentials.issue({
    name: "Build bot",
    scope: "read-write",
    apps: [],
  });
  const authorization = `Bearer ${token}`;

  const random = generator(seed);
  const pick = <T>(items: readonly T[]) =>
    items[Math.floor(random() * items.length)] as T;

  const questions: Question[] = [];
  const latest: Seen[] = [];
  /** Each browser's own view, often out of date. */
  const views = browsers.map(() => new Map<number, Seen>());
  /** A settled question's first settled read, which every later one must repeat. */
  const settled = new Map<number, unknown>();
  /** Each accepted command's key and the request it recorded. */
  const recorded = new Map<string, string>();
  const sent: Command[] = [];
  const log: string[] = [];

  const stored = () =>
    ["threads", "tasks", "questions", "runs", "replies", "receipts"].map(
      (table) => fixture.db.prepare(`SELECT * FROM ${table}`).all(),
    );

  /** A new command of `action`, from `browser` when it is one only a browser may send. */
  function build(action: Action, browser: number): Command {
    const commandId = randomUUID();
    const step = log.length + 1;
    const content = () => ({
      question: `Question ${step}?`,
      ...(random() < 0.5
        ? {
            expiresAt: new Date(now + pick([5, 30]) * minute).toISOString(),
          }
        : {}),
    });
    if (action === "ask")
      return {
        action,
        path: `${api}/decisions`,
        body: { commandId, ...content() },
        name: `agent ask #${step}`,
      };
    const open = questions.flatMap((q, i) =>
      expected(q, now).status === "open" ? [i] : [],
    );
    // Mostly open questions, so settling and snoozing keep happening.
    const index =
      open.length && random() < 0.75
        ? pick(open)
        : Math.floor(random() * questions.length);
    const byAgent = isAgents(action);
    const view = views[browser] as Map<number, Seen>;
    if (byAgent || !view.has(index) || random() < 0.4)
      view.set(index, latest[index] as Seen);
    const seen = view.get(index) as Seen;
    const path = `${api}/decisions/${(questions[index] as Question).id}/${action === "end-snooze" ? "snooze" : action}`;
    const expectedRevision = seen.revision;
    const snoozeCheck =
      random() < 0.6 ? { expectedSnoozeRevision: seen.snoozeRevision } : {};
    const body = {
      answer: () => ({
        commandId,
        expectedRevision,
        answers: { answer: { optionIds: [], text: `Answer ${step}` } },
      }),
      dismiss: () => ({ commandId, expectedRevision }),
      snooze: () => ({
        commandId,
        until: now + pick([2, 10, 45]) * minute,
        ...snoozeCheck,
      }),
      "end-snooze": () => ({ commandId, until: null, ...snoozeCheck }),
      update: () => ({ commandId, ...content() }),
      withdraw: () => ({ commandId, reason: `Reason ${step}` }),
    }[action]();
    const who = byAgent
      ? "agent"
      : (browsers[browser] as { name: string }).name;
    const stale =
      !byAgent && seen.revisionKey !== latest[index]?.revisionKey
        ? " (from an old view)"
        : "";
    return {
      action,
      path,
      body,
      target: { index, seen },
      name: `${who} ${action} q${index} #${step}${stale}`,
    };
  }

  /** Applies `command` to the model and says what the contract has the service do with it. */
  function apply(command: Command): "applied" | "replayed" | "refused" {
    const { action, body, target } = command;
    const request = JSON.stringify([command.path, body]);
    const prior = recorded.get(body.commandId);
    if (prior !== undefined) return prior === request ? "replayed" : "refused";
    const expiresAt =
      typeof body.expiresAt === "string" ? Date.parse(body.expiresAt) : null;
    if (target) {
      const q = questions[target.index] as Question;
      const open = expected(q, now).status === "open";
      if (action === "answer" || action === "dismiss") {
        const old = target.seen.revisionKey !== revisionKey(q, now);
        if (open && old) reached.add("old revision of an open question");
        if (!open || old) return "refused";
        q.status = action === "answer" ? "answered" : "dismissed";
        if (action === "answer")
          q.answer = (body.answers as { answer: { text: string } }).answer.text;
        q.disposedAt = now;
        q.version++;
      } else if (action === "snooze" || action === "end-snooze") {
        const old =
          "expectedSnoozeRevision" in body &&
          target.seen.snoozeVersion !== q.snoozeVersion;
        if (open && old) reached.add("old snoozeRevision of an open question");
        if (!open || old) return "refused";
        q.snoozedUntil = body.until as number | null;
        q.snoozeVersion++;
      } else if (action === "update") {
        if (!open) return "refused";
        q.text = body.question as string;
        q.expiresAt = expiresAt;
        q.version++;
      } else if (open) {
        q.status = "withdrawn";
        q.withdrawReason = body.reason as string;
        q.disposedAt = now;
        q.version++;
      } else reached.add("withdraw of a settled question");
    } else
      questions.push({
        id: "",
        status: "open",
        text: body.question as string,
        answer: null,
        withdrawReason: null,
        disposedAt: null,
        expiresAt,
        snoozedUntil: null,
        version: 0,
        snoozeVersion: 0,
      });
    recorded.set(body.commandId, request);
    return "applied";
  }

  async function send(command: Command, browser: number, label: string) {
    const asAgent = isAgents(command.action);
    const outcome = apply(command);
    const status =
      outcome === "refused"
        ? 409
        : command.action === "ask" && outcome === "applied"
          ? 201
          : 200;
    const line = `${label}: expect ${status} (${outcome})`;
    log.push(line);
    const before = outcome === "applied" ? undefined : stored();
    const response = asAgent
      ? await fetch(`${web.origin}${command.path}`, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(command.body),
        })
      : await (browsers[browser] as (typeof browsers)[number]).client.post(
          command.path,
          command.body,
        );
    const text = await response.text();
    assert.equal(response.status, status, `${line}; got ${text}`);
    if (before)
      assert.deepEqual(
        stored(),
        before,
        `a ${outcome} request changed what is stored`,
      );
    if (status === 409) return outcome;
    const { decision } = assistantDecisionResponseSchema.parse(
      JSON.parse(text),
    );
    let index = command.target?.index;
    if (index === undefined) {
      if (outcome === "applied") {
        const added = questions.at(-1) as Question;
        assert.ok(!questions.some((q) => q.id === decision.id), "a new id");
        added.id = decision.id;
      }
      index = questions.findIndex((q) => q.id === decision.id);
    }
    assert.deepEqual(
      observed(decision),
      expected(questions[index] as Question, now),
      `the response shows q${index} as it now stands`,
    );
    return outcome;
  }

  /** The rules that hold after every step, read back over the API. */
  async function check(browser: number) {
    const listed = assistantDecisionListResponseSchema.parse(
      await (
        await fetch(`${web.origin}${api}/decisions?status=all&limit=100`, {
          headers: { authorization },
        })
      ).json(),
    ).decisions;
    assert.equal(
      listed.length,
      questions.length,
      "no question but those asked",
    );
    for (const [index, q] of questions.entries()) {
      const d = listed.find((each) => each.id === q.id);
      assert.ok(d, `q${index} is listed`);
      assert.deepEqual(observed(d), expected(q, now), `q${index}`);
      const key = revisionKey(q, now);
      const before = latest[index];
      if (before) {
        assert.equal(
          d.revision !== before.revision,
          key !== before.revisionKey,
          `q${index}'s revision moves exactly when it is updated or settled`,
        );
        assert.equal(
          d.snoozeRevision !== before.snoozeRevision,
          q.snoozeVersion !== before.snoozeVersion,
          `q${index}'s snoozeRevision moves exactly on an applied snooze`,
        );
        if (
          before.snoozeVersion === q.snoozeVersion &&
          q.snoozedUntil !== null &&
          q.snoozedUntil <= now
        )
          reached.add("snooze ran out");
      } else assert.equal(d.snoozeRevision, 0);
      latest[index] = {
        revision: d.revision,
        revisionKey: key,
        snoozeRevision: d.snoozeRevision,
        snoozeVersion: q.snoozeVersion,
      };
      // Independent of the model: once settled, nothing about the outcome ever moves.
      if (d.status === "open")
        assert.ok(!settled.has(index), `q${index} reopened`);
      else {
        const { snoozedUntil, ...outcome } = observed(d);
        const kept = { ...outcome, revision: d.revision };
        if (settled.has(index))
          assert.deepEqual(kept, settled.get(index), `q${index} stays settled`);
        else settled.set(index, kept);
        if (d.status === "withdrawn" && d.disposedAt === d.expiresAt)
          reached.add("expired");
      }
    }

    const today = assistantTodayResponseSchema.parse(
      await (
        await (browsers[browser] as (typeof browsers)[number]).client.get(
          `${api}/today`,
        )
      ).json(),
    );
    const shown = questions.map((q) => expected(q, now));
    const ids = (keep: (each: (typeof shown)[number]) => boolean) =>
      questions.flatMap((q, i) => (keep(shown[i]!) ? [q.id] : [])).sort();
    assert.deepEqual(
      today.decisions.map((d) => d.id).sort(),
      ids((q) => q.status === "open" && q.snoozedUntil === null),
      "Today's waiting questions",
    );
    assert.deepEqual(
      today.snoozed.map((s) => [s.decision.id, s.until]).sort(),
      questions
        .flatMap((q, i) =>
          shown[i]!.status === "open" && shown[i]!.snoozedUntil !== null
            ? [[q.id, shown[i]!.snoozedUntil]]
            : [],
        )
        .sort(),
      "Today's snoozed questions",
    );
    assert.deepEqual(
      today.sent.map((d) => d.id).sort(),
      ids((q) => q.status === "answered"),
      "Today's answered questions",
    );
  }

  try {
    while (log.length < stepsPerSeed) {
      const browser = Math.floor(random() * browsers.length);
      let kind = pick(draws);
      if (!questions.length) kind = "ask";
      else if (kind === "ask" && questions.length >= maxQuestions)
        kind = "answer";
      if (kind === "wait") {
        const minutes = pick([1, 4, 15]);
        now += minutes * minute;
        log.push(`${log.length + 1}. wait ${minutes} min`);
      } else if (kind === "replay" && sent.length) {
        const command = pick(sent);
        const outcome = await send(
          command,
          browser,
          `${log.length + 1}. ${isAgents(command.action) ? "agent" : (browsers[browser] as { name: string }).name} resends [${command.name}]`,
        );
        if (outcome === "replayed") reached.add(`${command.action} replayed`);
      } else {
        const action =
          kind === "replay" || kind === "reuse"
            ? pick(["answer", "dismiss", "snooze"] as const)
            : kind;
        const command = build(action, browser);
        // Another command's key, so a recorded one must refuse this request.
        const reused = kind === "reuse" && sent.length > 0;
        if (reused) command.body.commandId = pick(sent).body.commandId;
        const outcome = await send(
          command,
          browser,
          `${log.length + 1}. ${command.name}${reused ? " under an earlier commandId" : ""}`,
        );
        sent.push(command);
        reached.add(`${reused ? "reuse" : action} ${outcome}`);
      }
      await check(browser);
    }
  } catch (error) {
    throw new Error(
      `Seed ${seed} failed at step ${log.length}. Run it again with CAB_QUESTION_ORDER_SEED=${seed}.\n${log.join("\n")}\n${(error as Error).message}`,
      { cause: error },
    );
  }
}

test("questions keep their rules whatever order two browsers and the asker act in", async (t) => {
  const chosen = process.env.CAB_QUESTION_ORDER_SEED;
  if (chosen !== undefined)
    assert.match(chosen, /^\d+$/, "CAB_QUESTION_ORDER_SEED is a whole number");
  const seeds = chosen
    ? [Number(chosen)]
    : Array.from({ length: defaultSeeds }, (_, i) => i + 1);
  const reached = new Set<string>();
  for (const seed of seeds)
    await t.test(`seed ${seed}`, (each) => run(each, seed, reached));
  // A chosen seed reaches only some outcomes.
  if (chosen === undefined)
    assert.deepEqual(
      required.filter((outcome) => !reached.has(outcome)),
      [],
      "every outcome was reached",
    );
});
