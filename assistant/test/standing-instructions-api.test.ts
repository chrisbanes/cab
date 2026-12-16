import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import {
  assistantDecisionResponseSchema,
  assistantStandingInstructionListResponseSchema,
  assistantStandingInstructionResponseSchema,
  assistantThreadResponseSchema,
  assistantTodayResponseSchema,
} from "../server/contracts.js";
import { migrations, openDatabase, schemaVersion } from "../server/db.js";
import { createFixture, sessionClient, until } from "./fixtures.js";

const api = "/api/assistant/v1";
const start = Date.parse("2026-12-16T09:00:00Z");
const aisle = "Always book aisle seats on trains.";

async function setup(t: TestContext) {
  let now = start;
  const f = await createFixture(t, { agent: { runtime: "claude" } }, () => now);
  const web = await f.startWeb();
  const client = await sessionClient(web);
  const s = {
    f,
    web,
    client,
    advance: (ms: number) => {
      now += ms;
    },
    async thread(text = "Book the train") {
      const turn = f.runtime.turns + 1;
      const response = await client.post(`${api}/threads`, {
        commandId: randomUUID(),
        text,
      });
      assert.equal(response.status, 201);
      const { thread } = assistantThreadResponseSchema.parse(
        await response.json(),
      );
      await until(() => f.runtime.turns === turn);
      return { threadId: thread.id, turn };
    },
    /** A turn that asked for `text`; returns its open decision as Today shows it. */
    async requested(text = aisle) {
      const { threadId, turn } = await s.thread();
      const result = f.runtime.askStandingInstruction(turn, { text });
      assert.equal(result.success, true, result.text);
      const decision = (await s.today()).decisions.find(
        (d) => d.threadId === threadId,
      );
      assert.ok(decision);
      return { threadId, turn, decision };
    },
    async today() {
      const response = await client.get(`${api}/today`);
      assert.equal(response.status, 200);
      return assistantTodayResponseSchema.parse(await response.json());
    },
    answer: (
      decision: { id: string; revision: number },
      option: string,
      post: (path: string, body: unknown) => Promise<Response> = client.post,
    ) =>
      post(`${api}/decisions/${decision.id}/answer`, {
        commandId: randomUUID(),
        expectedRevision: decision.revision,
        answers: {
          "standing-instruction": { optionIds: [option], text: "" },
        },
      }),
    async list(get: (path: string) => Promise<Response> = client.get) {
      const response = await get(`${api}/standing-instructions`);
      assert.equal(response.status, 200);
      return assistantStandingInstructionListResponseSchema.parse(
        await response.json(),
      ).standingInstructions;
    },
    withdraw: (id: string, body: unknown) =>
      client.post(`${api}/standing-instructions/${id}/withdraw`, body),
    stored: () =>
      (
        f.db
          .prepare("SELECT COUNT(*) AS n FROM standing_instructions")
          .get() as { n: number }
      ).n,
  };
  return s;
}

const code = async (response: Response) => [
  response.status,
  ((await response.json()) as { error: { code: string } }).error.code,
];

test("an agent's request is an open decision in Today, and only the operator's give records one active standing instruction", async (t) => {
  const s = await setup(t);
  const { threadId, turn, decision } = await s.requested(`  ${aisle}\n`);
  assert.equal(decision.status, "open");
  assert.equal(decision.kind, "form");
  const [question] = decision.form!.questions;
  assert.equal(question?.label, "Give a standing instruction?");
  // The agent's text, trimmed, is shown as the question's description, never as its options.
  assert.equal(question?.description, aisle);
  assert.ok(question?.kind === "single-choice");
  assert.deepEqual(
    question.options.map((o) => o.id),
    ["give", "decline"],
  );
  // Asking records nothing, and the agent has no way to accept its own request.
  assert.equal(s.stored(), 0);
  assert.deepEqual(await s.list(), []);
  assert.match(
    s.f.runtime.listStandingInstructions(turn).text,
    /"standingInstructions":\[\]/,
  );

  const answered = await s.answer(decision, "give");
  assert.equal(answered.status, 200);
  assert.equal(
    assistantDecisionResponseSchema.parse(await answered.json()).decision
      .status,
    "answered",
  );
  const [given, ...rest] = await s.list();
  assert.deepEqual(rest, []);
  assert.deepEqual(
    { ...given, id: undefined, grantedAt: undefined },
    {
      id: undefined,
      scope: "assistant",
      text: aisle,
      status: "active",
      grantedBy: "operator",
      grantedAt: undefined,
      withdrawnBy: null,
      withdrawnAt: null,
      revision: 1,
      threadId,
    },
  );
  assert.equal(given?.grantedAt, start);

  // The read tool returns the grant record, with the boundary.
  const listed = s.f.runtime.listStandingInstructions(turn);
  assert.equal(listed.success, true);
  const [json, boundary] = listed.text.split("\n");
  assert.deepEqual(JSON.parse(json!), {
    standingInstructions: [
      {
        id: given!.id,
        text: aisle,
        grantedBy: "operator",
        grantedAt: new Date(start).toISOString(),
      },
    ],
  });
  assert.match(boundary!, /doesn't enforce them/);

  // A second request is a new decision, never an instruction.
  assert.equal(
    s.f.runtime.askStandingInstruction(turn, { text: aisle }).success,
    true,
  );
  assert.equal(s.stored(), 1);
});

test("decline, dismissal, a withheld request and a bad request record nothing", async (t) => {
  const s = await setup(t);
  const declined = await s.requested();
  assert.equal((await s.answer(declined.decision, "decline")).status, 200);

  const dismissed = await s.requested("Never fly before 8am.");
  assert.equal(
    (
      await s.client.post(`${api}/decisions/${dismissed.decision.id}/dismiss`, {
        commandId: randomUUID(),
        expectedRevision: dismissed.decision.revision,
      })
    ).status,
    200,
  );

  // A request holding a secret is withheld: it can only be dismissed, never given.
  await s.f.secret("zebra-ledger-9");
  const withheld = await s.requested("Pay with card zebra-ledger-9.");
  assert.equal(withheld.decision.form, null);
  assert.deepEqual(await code(await s.answer(withheld.decision, "give")), [
    403,
    "forbidden",
  ]);

  // Refused requests write nothing, naming the field.
  const { turn } = withheld;
  for (const text of ["   ", "x".repeat(2001)]) {
    const refused = s.f.runtime.askStandingInstruction(turn, { text });
    assert.equal(refused.success, false);
    assert.match(refused.text, /^Request refused\. text:/);
  }
  assert.equal(
    s.f.runtime.askStandingInstruction(turn, { text: aisle, accept: true })
      .success,
    false,
  );
  assert.equal(s.stored(), 0);
  assert.deepEqual(await s.list(), []);
});

test("a read-write credential's give and withdrawal record the credential", async (t) => {
  const s = await setup(t);
  const { decision } = await s.requested();
  const issued = s.f.service.credentials.issue({
    name: "phone",
    scope: "read-write",
  });
  const bearer = (path: string, body?: unknown) =>
    fetch(`${s.web.origin}${path}`, {
      ...(body === undefined
        ? {}
        : { method: "POST", body: JSON.stringify(body) }),
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${issued.token}`,
      },
    });
  assert.equal(
    (await s.answer(decision, "give", (path, body) => bearer(path, body)))
      .status,
    200,
  );
  const [given] = await s.list((path) => bearer(path));
  assert.equal(given?.grantedBy, `credential:${issued.credential.id}`);
  const withdrawn = await bearer(
    `${api}/standing-instructions/${given!.id}/withdraw`,
    { commandId: randomUUID(), revision: 1 },
  );
  assert.equal(withdrawn.status, 200);
  assert.equal(
    assistantStandingInstructionResponseSchema.parse(await withdrawn.json())
      .standingInstruction.withdrawnBy,
    `credential:${issued.credential.id}`,
  );
});

test("withdrawing is idempotent by command id and survives a restart, as the instruction does", async (t) => {
  const s = await setup(t);
  const { decision } = await s.requested();
  await s.answer(decision, "give");
  const second = await s.requested("Never fly before 8am.");
  s.advance(60_000);
  await s.answer(second.decision, "give");
  const [newest, oldest] = await s.list();
  assert.equal(newest?.text, "Never fly before 8am.");
  assert.equal(oldest?.text, aisle);

  s.advance(60_000);
  const command = { commandId: randomUUID(), revision: 1 };
  const first = await s.withdraw(oldest!.id, command);
  assert.equal(first.status, 200);
  const withdrawn = assistantStandingInstructionResponseSchema.parse(
    await first.json(),
  ).standingInstruction;
  assert.deepEqual(
    {
      status: withdrawn.status,
      withdrawnBy: withdrawn.withdrawnBy,
      withdrawnAt: withdrawn.withdrawnAt,
      revision: withdrawn.revision,
    },
    {
      status: "withdrawn",
      withdrawnBy: "operator",
      withdrawnAt: start + 120_000,
      revision: 2,
    },
  );
  // The same command replays its result; a changed one, or a new one on a withdrawn
  // instruction, conflicts; an unknown one is not found.
  const replay = await s.withdraw(oldest!.id, command);
  assert.equal(replay.status, 200);
  assert.deepEqual(
    assistantStandingInstructionResponseSchema.parse(await replay.json())
      .standingInstruction,
    withdrawn,
  );
  assert.deepEqual(
    await code(await s.withdraw(oldest!.id, { ...command, revision: 2 })),
    [409, "conflict"],
  );
  assert.deepEqual(
    await code(
      await s.withdraw(oldest!.id, { commandId: randomUUID(), revision: 2 }),
    ),
    [409, "conflict"],
  );
  assert.deepEqual(
    await code(
      await s.withdraw(randomUUID(), { commandId: randomUUID(), revision: 1 }),
    ),
    [404, "not-found"],
  );
  // Active first, then withdrawn.
  assert.deepEqual(
    (await s.list()).map((i) => [i.text, i.status]),
    [
      ["Never fly before 8am.", "active"],
      [aisle, "withdrawn"],
    ],
  );

  const before = await s.list();
  await s.f.reopen();
  const client = await sessionClient(await s.f.startWeb());
  const after = assistantStandingInstructionListResponseSchema.parse(
    await (await client.get(`${api}/standing-instructions`)).json(),
  ).standingInstructions;
  assert.deepEqual(after, before);
  const replayed = await client.post(
    `${api}/standing-instructions/${oldest!.id}/withdraw`,
    command,
  );
  assert.equal(replayed.status, 200);
  assert.deepEqual(
    assistantStandingInstructionResponseSchema.parse(await replayed.json())
      .standingInstruction,
    withdrawn,
  );
});

test("a database from before standing instructions gains them on open, after a snapshot", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cab-standing-migration-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "assistant.sqlite");
  const old = new DatabaseSync(file);
  for (const migration of migrations.slice(0, schemaVersion - 1))
    old.exec(migration);
  old.exec(`PRAGMA user_version = ${schemaVersion - 1};`);
  old.close();
  const db = openDatabase(file);
  t.after(() => db.close());
  assert.equal(
    (db.prepare("PRAGMA user_version").get() as { user_version: number })
      .user_version,
    schemaVersion,
  );
  assert.deepEqual(db.prepare("SELECT * FROM standing_instructions").all(), []);
  assert.ok(
    db
      .prepare("SELECT name FROM pragma_table_info('questions')")
      .all()
      .some((c) => c.name === "standingInstruction"),
  );
  assert.deepEqual(
    (await readdir(join(dir, "snapshots"))).filter((name) =>
      name.startsWith(`assistant-${schemaVersion - 1}-to-${schemaVersion}-`),
    ).length,
    1,
  );
});
