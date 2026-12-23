import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  type AssistantDecision,
  assistantDecisionListResponseSchema,
  assistantDecisionResponseSchema,
  assistantTodayResponseSchema,
} from "../server/contracts.js";
import { createFixture, sessionClient, until } from "./fixtures.js";

const cli = fileURLToPath(new URL("../server/cli.js", import.meta.url));
const api = "/api/assistant/v1";

async function started(t: TestContext) {
  const fixture = await createFixture(t);
  const web = await fixture.startWeb();
  const { token } = fixture.service.credentials.issue({
    name: "Build bot",
    scope: "read-write",
    apps: ["t3", "web"],
  });
  /**
   * Runs `cab-assistant ask`, or `command`, against the web server. Every run's output is checked
   * for the credential, whatever the outcome.
   */
  const ask = async (
    args: string[],
    {
      env = { CAB_ASSISTANT_TOKEN: token },
      secret = token,
      command = "ask",
    }: {
      env?: Record<string, string>;
      secret?: string;
      command?: string;
    } = {},
  ) => {
    const {
      CAB_ASSISTANT_TOKEN: _t,
      CAB_ASSISTANT_URL: _u,
      ...rest
    } = process.env;
    const child = spawn(
      process.execPath,
      [cli, command, ...args, "--url", web.origin],
      { env: { ...rest, ...env } },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const [code] = (await once(child, "close")) as [number];
    assert.ok(!stdout.includes(secret), "the credential is in stdout");
    assert.ok(!stderr.includes(secret), "the credential is in stderr");
    return { code, stdout, stderr };
  };
  return { fixture, web, token, ask };
}

const decisionOf = (stdout: string) =>
  assistantDecisionResponseSchema.parse(JSON.parse(stdout)).decision;

/** The open decision Today shows for `question`, once the CLI has asked it. */
async function inToday(
  operator: Awaited<ReturnType<typeof sessionClient>>,
  question: string,
): Promise<AssistantDecision> {
  let found: AssistantDecision | undefined;
  await until(async () => {
    const today = assistantTodayResponseSchema.parse(
      await (await operator.get(`${api}/today`)).json(),
    );
    found = today.decisions.find(
      (d) =>
        d.question === question || d.form?.questions[0]?.label === question,
    );
    return found !== undefined;
  });
  return found!;
}

test("ask records a decision in Today and prints it", async (t) => {
  const { ask } = await started(t);
  const deadline = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
  const shipped = await ask([
    "Ship the release tonight?",
    "--context",
    "All checks passed.",
    "--option",
    "Ship=Publishes 4.2 to every user tonight",
    "--option",
    "Hold=Keeps 4.1 until Monday",
    "--recommended",
    "Ship",
    "--deadline",
    deadline,
    "--preparation-minutes",
    "30",
    "--subject",
    "Release 4.2",
  ]);
  assert.equal(shipped.code, 0, shipped.stderr);
  const decision = decisionOf(shipped.stdout);
  assert.equal(decision.status, "open");
  assert.equal(decision.outside?.name, "Build bot");
  assert.equal(decision.deadline, Date.parse(deadline));
  assert.equal(decision.preparationMinutes, 30);
  assert.deepEqual(decision.form, {
    version: 1,
    questions: [
      {
        id: "answer",
        kind: "single-choice",
        label: "Ship the release tonight?",
        description: "All checks passed.",
        required: true,
        customAllowed: false,
        options: [
          {
            id: "Ship",
            label: "Ship",
            description: "Publishes 4.2 to every user tonight",
          },
          { id: "Hold", label: "Hold", description: "Keeps 4.1 until Monday" },
        ],
        recommended: ["Ship"],
      },
    ],
  });

  // The same subject groups the next decision in the same thread.
  const next = await ask(["Tag the release?", "--subject", "Release 4.2"]);
  assert.equal(next.code, 0, next.stderr);
  const tagged = decisionOf(next.stdout);
  assert.equal(tagged.question, "Tag the release?");
  assert.equal(tagged.threadId, decision.threadId);
});

test("asking again with the same command id records the decision once", async (t) => {
  const { fixture, ask } = await started(t);
  const commandId = randomUUID();
  const first = await ask(["Renew the domain?", "--command-id", commandId]);
  const again = await ask(["Renew the domain?", "--command-id", commandId]);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(decisionOf(again.stdout).id, decisionOf(first.stdout).id);
  assert.deepEqual(
    { ...fixture.db.prepare("SELECT COUNT(*) AS n FROM outside_tasks").get() },
    { n: 1 },
  );
});

test("ask --wait prints the answer once the operator answers", async (t) => {
  const { web, ask } = await started(t);
  const operator = await sessionClient(web);
  const waiting = ask([
    "Approve the invoice?",
    "--option",
    "Approve=Pays it today",
    "--option",
    "Reject=Returns it to the supplier",
    "--wait",
  ]);
  const decision = await inToday(operator, "Approve the invoice?");
  const answered = await operator.post(
    `${api}/decisions/${decision.id}/answer`,
    {
      commandId: randomUUID(),
      expectedRevision: decision.revision,
      answers: { answer: { optionIds: ["Approve"], text: "" } },
    },
  );
  assert.equal(answered.status, 200);
  const done = await waiting;
  assert.equal(done.code, 0, done.stderr);
  const read = decisionOf(done.stdout);
  assert.equal(read.status, "answered");
  assert.deepEqual(read.answers, {
    answer: { optionIds: ["Approve"], text: "" },
  });
});

test("ask --wait exits 3 when the operator dismisses the decision", async (t) => {
  const { web, ask } = await started(t);
  const operator = await sessionClient(web);
  const waiting = ask(["Book the venue?", "--wait"]);
  const decision = await inToday(operator, "Book the venue?");
  const dismissed = await operator.post(
    `${api}/decisions/${decision.id}/dismiss`,
    { commandId: randomUUID(), expectedRevision: decision.revision },
  );
  assert.equal(dismissed.status, 200);
  const done = await waiting;
  assert.equal(done.code, 3, done.stderr);
  assert.equal(decisionOf(done.stdout).status, "dismissed");
});

test("ask --wait exits 4 with the open decision when the timeout passes", async (t) => {
  const { ask } = await started(t);
  const done = await ask(["Order more stock?", "--wait", "--timeout", "1"]);
  assert.equal(done.code, 4, done.stderr);
  const decision = decisionOf(done.stdout);
  assert.equal(decision.status, "open");
  assert.match(done.stderr, new RegExp(`--wait --id ${decision.id}`));
});

test("ask --wait --id keeps waiting while the assistant restarts", async (t) => {
  const { fixture, web, ask } = await started(t);
  const asked = await ask(["Rotate the keys?"]);
  assert.equal(asked.code, 0, asked.stderr);
  const decision = decisionOf(asked.stdout);
  const port = Number(new URL(web.origin).port);

  await web.close();
  const waiting = ask(["--wait", "--id", decision.id, "--timeout", "60"]);
  // Let the waiting CLI find the assistant down at least once.
  await delay(2500);
  const restarted = await fixture.startWeb(port);
  const operator = await sessionClient(restarted);
  const answered = await operator.post(
    `${api}/decisions/${decision.id}/answer`,
    {
      commandId: randomUUID(),
      expectedRevision: decision.revision,
      answers: { answer: { optionIds: [], text: "Rotate them" } },
    },
  );
  assert.equal(answered.status, 200);
  const done = await waiting;
  assert.equal(done.code, 0, done.stderr);
  assert.equal(decisionOf(done.stdout).status, "answered");
});

test("ask forwards --fact, --source and --evidence in command-line order", async (t) => {
  const { ask } = await started(t);
  const shipped = await ask([
    "Ship it?",
    "--fact",
    "Checks=All = green",
    "--evidence",
    '{"kind":"source","label":"Notes","quote":"Safe to ship"}',
    "--source",
    "Run=https://example.com/run/1",
    "--evidence",
    '[{"kind":"fact","label":"Tests","value":"412 passed","status":"ok"}]',
  ]);
  assert.equal(shipped.code, 0, shipped.stderr);
  assert.deepEqual(decisionOf(shipped.stdout).evidence, [
    { kind: "fact", label: "Checks", value: "All = green" },
    { kind: "source", label: "Notes", quote: "Safe to ship" },
    { kind: "source", label: "Run", url: "https://example.com/run/1" },
    { kind: "fact", label: "Tests", value: "412 passed", status: "ok" },
  ]);
});

test("ask --stopped and --holds-up say what the question blocks, which an update replaces, and a bad one exits 1 naming it", async (t) => {
  const { ask } = await started(t);
  const asked = decisionOf(
    (
      await ask([
        ...["Ship it?", "--stopped", "The release job is paused."],
        ...["--holds-up", "The 4.3 release", "--holds-up", "Docs"],
      ])
    ).stdout,
  );
  assert.equal(asked.stopped, "The release job is paused.");
  assert.deepEqual(asked.holdsUp, ["The 4.3 release", "Docs"]);
  const updated = decisionOf(
    (
      await ask([
        ...["Ship it?", "--update", "--id", asked.id],
        ...["--holds-up", "Docs"],
      ])
    ).stdout,
  );
  assert.equal(updated.stopped, undefined);
  assert.deepEqual(updated.holdsUp, ["Docs"]);
  const refused = await ask(["Ship it?", "--stopped", "x".repeat(201)]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /\(stopped\)/);
});

test("ask --from names the source, refusing a malformed one with 2 and one its credential does not list with 1", async (t) => {
  const { ask } = await started(t);
  const t3 = await ask(["Merge it?", "--from", "t3:env-1/thread_2"]);
  assert.equal(t3.code, 0, t3.stderr);
  assert.deepEqual(decisionOf(t3.stdout).source, {
    app: "t3",
    links: { app: "t3-thread://v2/env-1/thread_2", web: null },
  });
  const site = await ask([
    "Pick one?",
    "--from",
    "web:https://example.com/page",
    "--reply-webhook",
    "https://example.com/hook",
  ]);
  assert.equal(site.code, 0, site.stderr);
  assert.equal(
    decisionOf(site.stdout).source?.links.web,
    "https://example.com/page",
  );
  for (const args of [
    ["--from", "t3:env-only"],
    ["--from", "slack:https://example.com"],
    ["--from", "web:http://example.com/page"],
    ["--from", "t3:env/thread", "--reply-webhook", "https://example.com/hook"],
    ["--reply-webhook", "https://example.com/hook"],
  ]) {
    const result = await ask(["Merge it?", ...args]);
    assert.equal(result.code, 2, `${args.join(" ")}: ${result.stderr}`);
    assert.equal(result.stdout, "");
  }
  const github = await ask([
    "Approve it?",
    "--from",
    "github:https://github.com/o/r/pull/1",
  ]);
  assert.equal(github.code, 1);
  assert.match(github.stderr, /may not name github as a source/);
});

test("ask --from forwards the source as given, so a secret its canonical form would hide is refused and nothing is stored", async (t) => {
  const { fixture, ask } = await started(t);
  await fixture.secret("Private-Host");
  const result = await ask([
    "Pick one?",
    "--from",
    "web:https://Private-Host.example.com/",
  ]);
  assert.equal(result.code, 1, result.stderr);
  assert.equal(
    fixture.db.prepare("SELECT COUNT(*) AS n FROM questions").get()!.n,
    0,
  );
});

test("ask refuses bad evidence with 2, naming the problem, before any request", async (t) => {
  const { ask } = await started(t);
  const cases: [string[], RegExp][] = [
    [["--evidence", "{nope"], /--evidence is not valid JSON/],
    [["--fact", "Checks"], /--fact takes "LABEL=VALUE"/],
    [["--source", "=https://example.com"], /--source takes "LABEL=URL"/],
    [["--source", "Run=file:///etc/passwd"], /evidence\.0\.url/],
    [["--evidence", '{"kind":"fact","label":"x"}'], /evidence\.0\.value/],
  ];
  for (const [args, problem] of cases) {
    const result = await ask(["Ship it?", ...args]);
    assert.equal(result.code, 2, `${args.join(" ")}: ${result.stderr}`);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, problem);
  }
  const waiting = await ask(["--wait", "--id", randomUUID(), "--fact", "A=b"]);
  assert.equal(waiting.code, 2, waiting.stderr);
  assert.match(waiting.stderr, /--fact applies to a new question only/);
});

test("ask refuses bad usage with 2 and a refused credential with 1", async (t) => {
  const { token, ask } = await started(t);
  const usage = [
    ["Ship it?", "--recommended", "Ship"],
    ["Ship it?", "--timeout", "5"],
    ["Ship it?", "--option", "Ship"],
    ["Ship it?", "--option", "=Publishes it"],
    ["Ship it?", "--option", "Ship="],
    ["Ship it?", "--wait", "--id", randomUUID()],
    ["--id", randomUUID()],
    // No option takes the credential; refusing one does not echo its value.
    ["Ship it?", "--token", token],
    ["Ship it?", `--token=${token}`],
  ];
  for (const args of usage) {
    const result = await ask(args);
    assert.equal(result.code, 2, `${args.join(" ")}: ${result.stderr}`);
    assert.equal(result.stdout, "");
  }

  const none = await ask(["Ship it?"], { env: {} });
  assert.equal(none.code, 2);
  assert.match(none.stderr, /CAB_ASSISTANT_TOKEN/);

  const wrong = `cab_${randomUUID()}`;
  const refused = await ask(["Ship it?"], {
    env: { CAB_ASSISTANT_TOKEN: wrong },
    secret: wrong,
  });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /credential-invalid/);

  const dir = await mkdtemp(join(tmpdir(), "cab-ask-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "token");
  await writeFile(file, `${token}\n`, { mode: 0o600 });
  const fromFile = await ask(["Ship it?", "--token-file", file], { env: {} });
  assert.equal(fromFile.code, 0, fromFile.stderr);
  assert.equal(decisionOf(fromFile.stdout).question, "Ship it?");

  // A credential a header cannot carry is refused before any request, without echoing it.
  const secret = `cab_${randomUUID()}`;
  const newline = await ask(["Ship it?"], {
    env: { CAB_ASSISTANT_TOKEN: `${secret}\nsecond` },
    secret,
  });
  assert.equal(newline.code, 2, newline.stderr);
  assert.match(newline.stderr, /cannot carry/);
  const crFile = join(dir, "cr-token");
  await writeFile(crFile, `${secret}\rsecond\n`, { mode: 0o600 });
  const carriage = await ask(["Ship it?", "--token-file", crFile], {
    env: {},
    secret,
  });
  assert.equal(carriage.code, 2, carriage.stderr);
  assert.match(carriage.stderr, /cannot carry/);
});

test("a failed ask names the command id to retry with", async (t) => {
  const { web, ask } = await started(t);
  await web.close();
  const commandId = randomUUID();
  const failed = await ask(["Ship it?", "--command-id", commandId]);
  assert.equal(failed.code, 1, failed.stderr);
  assert.equal(failed.stdout, "");
  assert.match(
    failed.stderr,
    new RegExp(`retry with --command-id ${commandId}`),
  );
});

test("ask --expires sets an expiry, and ask --withdraw takes the decision back with a reason", async (t) => {
  const { ask } = await started(t);
  const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
  const asked = await ask(["Hold the meeting room?", "--expires", expiresAt]);
  assert.equal(asked.code, 0, asked.stderr);
  const decision = decisionOf(asked.stdout);
  assert.equal(decision.expiresAt, Date.parse(expiresAt));

  const commandId = randomUUID();
  const withdraw = [
    "--withdraw",
    "--id",
    decision.id,
    "--reason",
    "The meeting moved online.",
    "--command-id",
    commandId,
  ];
  const withdrawn = await ask(withdraw);
  assert.equal(withdrawn.code, 0, withdrawn.stderr);
  const shown = decisionOf(withdrawn.stdout);
  assert.deepEqual(
    [shown.id, shown.status, shown.withdrawReason],
    [decision.id, "withdrawn", "The meeting moved online."],
  );
  // A replay prints it as it stands.
  const replay = await ask(withdraw);
  assert.equal(replay.code, 0, replay.stderr);
  assert.deepEqual(decisionOf(replay.stdout), shown);

  for (const args of [
    ["--withdraw"],
    ["Ship it?", "--withdraw", "--id", decision.id],
    ["--withdraw", "--id", decision.id, "--wait"],
    ["--withdraw", "--id", decision.id, "--deadline", expiresAt],
    ["Ship it?", "--reason", "Not needed"],
  ]) {
    const result = await ask(args);
    assert.equal(result.code, 2, `${args.join(" ")}: ${result.stderr}`);
  }
  const unknown = await ask(["--withdraw", "--id", randomUUID()]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /not-found/);
});

test("ask --update replaces an open decision in place, and exits 1 once it is settled", async (t) => {
  const { web, ask } = await started(t);
  const asked = await ask(["Ship 4.2?", "--fact", "Tests=411 passed"]);
  const decision = decisionOf(asked.stdout);
  const args = [
    "Ship 4.3?",
    "--update",
    "--id",
    decision.id,
    "--option",
    "Ship=Releases 4.3 now",
    "--option",
    "Hold=Keeps 4.1 live",
    "--recommended",
    "Ship",
    "--fact",
    "Tests=412 passed",
    "--command-id",
    randomUUID(),
  ];
  const result = await ask(args);
  assert.equal(result.code, 0, result.stderr);
  const updated = decisionOf(result.stdout);
  assert.deepEqual(
    [updated.id, updated.threadId, updated.status, updated.question],
    [decision.id, decision.threadId, "open", "Ship 4.3?"],
  );
  assert.deepEqual(updated.evidence, [
    { kind: "fact", label: "Tests", value: "412 passed" },
  ]);
  assert.ok(updated.updatedAt);
  assert.deepEqual(decisionOf((await ask(args)).stdout), updated);

  for (const usage of [
    ["Ship it?", "--update"],
    ["--update", "--id", decision.id],
    ["Ship it?", "--update", "--id", decision.id, "--wait"],
    ["Ship it?", "--update", "--id", decision.id, "--withdraw"],
    ["Ship it?", "--update", "--id", decision.id, "--subject", "Release"],
    ["Ship it?", "--update", "--id", decision.id, "--thread", randomUUID()],
    ["Ship it?", "--update", "--id", decision.id, "--from", "web:https://a.b"],
    ["Ship it?", "--update", "--id", decision.id, "--recommended", "Ship"],
    ["--list", "--update"],
  ]) {
    const refused = await ask(usage);
    assert.equal(refused.code, 2, `${usage.join(" ")}: ${refused.stderr}`);
    assert.equal(refused.stdout, "");
  }

  await ask(["--withdraw", "--id", decision.id]);
  const settled = await ask(["Ship 4.4?", "--update", "--id", decision.id]);
  assert.equal(settled.code, 1);
  assert.match(settled.stderr, /was withdrawn.*Ask a new decision instead/);

  await web.close();
  const commandId = randomUUID();
  const lost = await ask([
    ...["Ship 4.4?", "--update", "--id", decision.id],
    ...["--command-id", commandId],
  ]);
  assert.equal(lost.code, 1);
  assert.match(lost.stderr, new RegExp(`retry with --command-id ${commandId}`));
});

test("ask --list prints this credential's decisions, refusing other modes' flags with 2", async (t) => {
  const { ask } = await started(t);
  const asked = decisionOf(
    (await ask(["Ship 4.2?", "--subject", "Release 4.2"])).stdout,
  );
  const withdrawn = decisionOf((await ask(["Book the venue?"])).stdout);
  assert.equal((await ask(["--withdraw", "--id", withdrawn.id])).code, 0);
  const list = async (args: string[]) => {
    const result = await ask(["--list", ...args]);
    assert.equal(result.code, 0, result.stderr);
    const parsed = assistantDecisionListResponseSchema.parse(
      JSON.parse(result.stdout),
    );
    return [parsed.decisions.map((d) => d.id), parsed.hasMore];
  };
  assert.deepEqual(await list([]), [[asked.id], false]);
  assert.deepEqual(await list(["--all", "--limit", "1"]), [
    [withdrawn.id],
    true,
  ]);
  assert.deepEqual(
    await list(["--subject", "Release 4.2", "--thread", asked.threadId]),
    [[asked.id], false],
  );

  for (const args of [
    ["--list", "Ship it?"],
    ["--list", "--id", asked.id],
    ["--list", "--wait"],
    ["--list", "--timeout", "5"],
    ["--list", "--withdraw"],
    ["--list", "--reason", "Done"],
    ["--list", "--command-id", randomUUID()],
    ["--list", "--deadline", new Date().toISOString()],
    ["--list", "--limit", "0"],
    ["--list", "--limit", "101"],
    ["--list", "--limit", "1.5"],
    ["--all"],
    ["Ship it?", "--limit", "5"],
  ]) {
    const result = await ask(args);
    assert.equal(result.code, 2, `${args.join(" ")}: ${result.stderr}`);
    assert.equal(result.stdout, "");
  }
  const refused = await ask(["--list", "--thread", "not-a-uuid"]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /invalid-input/);
});

test("notify posts a Notice, --update replaces it in place, and ask lists and withdraws it", async (t) => {
  const { web, ask } = await started(t);
  const notify = (args: string[]) => ask(args, { command: "notify" });
  const args = [
    "Backup running",
    ...["--context", "Half way.", "--fact", "Copied=206 GB"],
    ...["--from", "web:https://example.com/run", "--subject", "Backups"],
    ...["--command-id", randomUUID()],
  ];
  const posted = await notify(args);
  assert.equal(posted.code, 0, posted.stderr);
  const notice = decisionOf(posted.stdout);
  assert.deepEqual(
    [notice.kind, notice.status, notice.question, notice.context],
    ["notice", "open", "Backup running", "Half way."],
  );
  assert.deepEqual(notice.evidence, [
    { kind: "fact", label: "Copied", value: "206 GB" },
  ]);
  assert.equal(notice.source?.app, "web");
  assert.deepEqual(decisionOf((await notify(args)).stdout), notice);

  const expires = new Date(Date.now() + 60 * 60_000).toISOString();
  const updated = await notify([
    ...["Backup finished", "--update", "--id", notice.id],
    ...["--expires", expires],
  ]);
  assert.equal(updated.code, 0, updated.stderr);
  assert.deepEqual(
    assistantDecisionListResponseSchema
      .parse(JSON.parse((await ask(["--list"])).stdout))
      .decisions.map((d) => [d.id, d.question, d.expiresAt]),
    [[notice.id, "Backup finished", Date.parse(expires)]],
  );

  for (const usage of [
    [],
    ["Two", "words"],
    ["Done", "--option", "Keep=Keeps it"],
    ["Done", "--recommended", "Keep"],
    ["Done", "--deadline", expires],
    ["Done", "--preparation-minutes", "5"],
    ["Done", "--stopped", "No key"],
    ["Done", "--holds-up", "Docs"],
    ["Done", "--wait"],
    ["Done", "--from", "web:https://a.b", "--reply-webhook", "https://a.b"],
    ["Done", "--fact", "no value"],
    ["Done", "--update"],
    ["Done", "--id", notice.id],
    ["Done", "--update", "--id", notice.id, "--subject", "Other"],
  ]) {
    const refused = await notify(usage);
    assert.equal(refused.code, 2, `${usage.join(" ")}: ${refused.stderr}`);
    assert.equal(refused.stdout, "");
  }
  const late = await notify(["Done", "--expires", "2099-01-01T00:00:00Z"]);
  assert.equal(late.code, 1);
  assert.match(late.stderr, /at most 7 days ahead/);

  const withdrawn = await ask(["--withdraw", "--id", notice.id]);
  assert.equal(decisionOf(withdrawn.stdout).status, "withdrawn");
  await web.close();
  const commandId = randomUUID();
  const lost = await notify(["Done", "--command-id", commandId]);
  assert.equal(lost.code, 1);
  assert.match(lost.stderr, new RegExp(`retry with --command-id ${commandId}`));
});
