import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  assistantPushSubscriptionResponseSchema,
  assistantTodayResponseSchema,
} from "../server/contracts.js";
import { AssistantService, type Config } from "../server/service.js";
import {
  choiceForm,
  createFixture,
  recordingPush,
  sessionClient,
} from "./fixtures.js";

const api = "/api/assistant/v1";
const secret = "hunter2-very-private";

/** The lines cab logs, which the test keeps off its own output. */
function warnings(t: TestContext) {
  const warn = t.mock.method(console, "warn", () => {});
  return () => warn.mock.calls.map((call) => call.arguments.join(" "));
}

async function directory(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), "cab-config-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  return dataDir;
}

const refusals: [string, string, string][] = [
  [
    "an unknown key",
    '{"unknown":1}',
    "config.json unknown is not a known setting",
  ],
  [
    "a nested unknown key",
    '{"sources":{"t4":{}}}',
    "config.json sources.t4 is not a known setting",
  ],
  [
    "a wrong type",
    '{"wiki":7}',
    "config.json wiki: 7 Invalid input: expected string, received number",
  ],
  ["broken JSON", "{ not json", "config.json is not valid JSON"],
  [
    "a root that is no object",
    JSON.stringify(secret),
    "config.json: Invalid input: expected object, received string",
  ],
  [
    "a secret of the wrong type",
    `{"secrets":{"TOKEN":["${secret}"]}}`,
    "config.json secrets.TOKEN: Invalid input: expected string, received array",
  ],
  [
    "secrets that are one string",
    `{"secrets":"${secret}"}`,
    "config.json secrets: Invalid input: expected record, received string",
  ],
  [
    "a secret pasted as a name",
    `{"secrets":{"${secret}":"x"}}`,
    "config.json secrets: Invalid key in record",
  ],
  [
    "a URL holding a password",
    `{"sources":{"t3":{"webUrl":"https://u:${secret}@t3.example/"}}}`,
    "config.json sources.t3.webUrl: must be an https: origin, with no path, query, fragment or credentials",
  ],
  [
    "broken JSON next to a secret",
    `{"secrets":{"TOKEN":"${secret}" oops`,
    "config.json is not valid JSON",
  ],
];

test("start is refused for an invalid config.json, naming the entry and no secret", async (t) => {
  const dataDir = await directory(t);
  for (const [name, text, message] of refusals) {
    await writeFile(join(dataDir, "config.json"), text);
    await assert.rejects(AssistantService.open({ dataDir }), { message }, name);
  }
  await rm(join(dataDir, "config.json"));
  await (await AssistantService.open({ dataDir })).close();
});

test("a file that breaks while running keeps asks, alerts, question text and check-ins on the last good settings", async (t) => {
  const logged = warnings(t);
  const push = recordingPush();
  const config: Config = {
    agent: { runtime: "claude" },
    attention: {
      vapidSubject: "mailto:operator@example.com",
      checkIns: { weekdays: ["08:30"], timeZone: "UTC" },
    },
    secrets: { TOKEN: secret },
  };
  const now = Date.parse("2026-12-14T09:00:00Z");
  const f = await createFixture(t, config, () => now, push.transport);
  const web = await f.startWeb();
  const client = await sessionClient(web);
  const today = async () => {
    const response = await client.get(`${api}/today`);
    const text = await response.text();
    assert.ok(!text.includes(secret));
    return assistantTodayResponseSchema.parse(JSON.parse(text));
  };
  assistantPushSubscriptionResponseSchema.parse(
    await (
      await client.post(`${api}/push/subscriptions`, push.subscription())
    ).json(),
  );
  const before = await today();
  assert.equal(before.configWarning, undefined);
  const { credential } = f.service.credentials.issue({
    name: "Build bot",
    scope: "read-write",
  });
  const key = f.service.changeKey();

  await writeFile(
    join(f.dataDir, "config.json"),
    `{"secrets":{"TOKEN":"${secret}" oops`,
  );
  // An open Today hears of a hand edit.
  assert.notEqual(f.service.changeKey(), key);
  const ask = (label: string) =>
    f.service.assistant.askFromOutside(
      credential.id,
      {
        commandId: randomUUID(),
        form: {
          ...choiceForm,
          questions: [{ ...choiceForm.questions[0]!, label }],
        },
        deadline: new Date(now + 60_000).toISOString(),
      },
      f.service.access(),
      () => {},
    );
  // The last good secrets still redact.
  await assert.rejects(ask(`Ship with ${secret}?`), { code: "invalid-input" });
  await ask("Ship today?");
  await f.service.attention.evaluate();
  assert.equal(push.sent.length, 1);
  const broken = await today();
  assert.equal(broken.decisions[0]!.form!.questions[0]!.label, "Ship today?");
  assert.equal(broken.nextCheckInAt, before.nextCheckInAt);
  assert.equal(
    broken.configWarning,
    "config.json is not valid JSON. cab is using the previous settings.",
  );
  await today();
  const problem =
    "cab-assistant: config.json is not valid JSON; using the previous settings";
  assert.deepEqual(logged(), [problem]);

  // A secret rotated just before the file breaks: the run path's read keeps it redacted.
  const rotated = "rotated-very-private";
  await f.configure({ ...config, secrets: { TOKEN: rotated } });
  (
    f.service.runner as unknown as { options: { configured(): boolean } }
  ).options.configured();
  await f.configure({ ...config, secrets: { TOKEN: [secret] as never } });
  await assert.rejects(ask(`Ship with ${rotated}?`), { code: "invalid-input" });
  assert.equal(
    (await today()).configWarning,
    "config.json secrets.TOKEN is invalid. cab is using the previous settings.",
  );
  assert.equal(logged().length, 2);
  assert.ok(!logged().join().includes(secret));

  await f.configure(config);
  assert.equal((await today()).configWarning, undefined);
});

test("a client that leaves mid-upload is not logged", async (t) => {
  const logged = warnings(t);
  const f = await createFixture(t);
  const web = await f.startWeb();
  const client = await sessionClient(web);
  const upload = request(`${web.origin}${api}/threads`, {
    method: "POST",
    headers: {
      cookie: client.cookie,
      origin: web.origin,
      "x-csrf-token": client.csrf,
      "content-type": "application/json",
      "content-length": "100",
    },
  });
  upload.on("error", () => {});
  await new Promise<void>((sent) => upload.write('{"text":', () => sent()));
  await delay(50);
  upload.destroy();
  await delay(50);
  assert.deepEqual(logged(), []);
});

test("an unexpected error is logged with its stack frames and without its message", async (t) => {
  const logged = warnings(t);
  const f = await createFixture(t);
  const web = await f.startWeb();
  const client = await sessionClient(web);
  const text = "the private request body";
  const fail = () => {
    throw Object.assign(new TypeError(`${text}\n    at ${text}`), {
      code: "E_TEST",
    });
  };
  t.mock.method(f.service.assistant, "start", async () => fail());
  const response = await client.post(`${api}/threads`, {
    commandId: randomUUID(),
    text,
  });
  assert.equal(response.status, 503);
  t.mock.method(
    f.service.attention as unknown as { alert(): Promise<void> },
    "alert",
    async () => fail(),
  );
  await f.service.attention.evaluate();
  t.mock.method(
    f.service.replies as unknown as { pass(): Promise<void> },
    "pass",
    async () => fail(),
  );
  await f.service.replies.deliver();
  for (const what of [
    "request failed",
    "attention evaluation failed",
    "reply delivery failed",
  ]) {
    const line = logged().find((entry) => entry.includes(what));
    assert.match(
      line ?? "",
      new RegExp(`^cab-assistant: ${what}: TypeError \\(E_TEST\\)\\n +at `),
    );
    assert.ok(!line!.includes(text));
  }
});
