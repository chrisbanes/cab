import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { databaseDigest } from "../fixtures/database-digest.js";
import {
  deliveryWorld,
  loginCli,
  publicationWorld,
  startCliService,
} from "../fixtures/operator-cli.js";
import { labelAndFieldReady } from "../fixtures/task-publication.js";
import { recordLegacyBinding } from "../fixtures/legacy-delivery-action.js";

// biome-ignore lint/suspicious/noExplicitAny: parsed CLI envelopes are asserted structurally
type Json = Record<string, any>;

test("the CLI has no comment send, and delivery get still lists a comment an earlier build posted", async (t) => {
  const w = await deliveryWorld(t);
  const send = await w.cli("rw", ["delivery", "send-comment", w.f.taskId]);
  assert.equal(send.code, 2, send.out);
  assert.match(send.json().error.message, /Unknown command/);

  const operationId = randomUUID();
  w.f.seedPersistedState((db) =>
    db.prepare("INSERT INTO delivery_actions VALUES (?,?,?,?)").run(
      operationId,
      w.f.taskId,
      "0".repeat(64),
      JSON.stringify({
        operationId,
        request: {
          operationId,
          action: {
            kind: "issue.comment",
            target: { repositoryId: "R1", number: 1, nodeId: "I1" },
            body: "Posted before the send was removed",
          },
        },
        binding: {
          actor: "operator",
          principal: "installation-operator",
          projectId: w.f.projectId,
          taskId: w.f.taskId,
          taskVersion: 1,
          sourceId: randomUUID(),
          sourceRevision: 1,
          sourceDigest: "d".repeat(64),
          sourceNodeId: "I1",
          sourceRepositoryId: "R1",
          policyVersion: 1,
        },
        policyVersion: 1,
        state: "confirmed-success",
        attempts: 1,
        beforeState: null,
        observation: {
          state: "confirmed-success",
          reason: null,
          receipt: { nodeId: "IC_1" },
        },
        createdAt: 1,
        updatedAt: 1,
      }),
    ),
  );
  const get = await w.cli("ro", ["delivery", "get", w.f.taskId]);
  assert.equal(get.code, 0, get.err);
  const action = (get.json() as Json).data.delivery.actions.find(
    (a: Json) => a.operationId === operationId,
  );
  assert.equal(action.kind, "issue.comment");
  assert.equal(action.state, "confirmed-success");
  const human = await w.h.run([
    "delivery",
    "get",
    w.f.taskId,
    "--connection",
    "ro",
  ]);
  assert.match(human.out, new RegExp(`${operationId}.*confirmed-success`));
  assert.doesNotMatch(human.out, /Comments/);
});

test("delivery get lists registered change requests with their state, and marks a converted binding", async (t) => {
  const w = await deliveryWorld(t);
  await w.f.register();
  const human = async () =>
    (await w.h.run(["delivery", "get", w.f.taskId, "--connection", "ro"])).out;
  assert.match(
    await human(),
    /Registered change request: +org\/repo#7 OPEN head [0-9a-f]{12}/,
  );
  // Closed without a merge, it is withdrawn.
  w.scripted.closed = true;
  await w.f.service.refreshGitHub();
  assert.match(
    await human(),
    /Registered change request: +org\/repo#7 WITHDRAWN /,
  );
  // A request that merged keeps saying so, even once a reopen withdrew it.
  w.scripted.closed = false;
  w.f.seedPersistedState((db) =>
    db
      .prepare(
        "UPDATE delivery_change_requests SET recordJson=json_set(recordJson,'$.observation.state','MERGED','$.observation.merged',json('true'),'$.settled',json('true'))",
      )
      .run(),
  );
  assert.match(
    await human(),
    /Registered change request: +org\/repo#7 MERGED /,
  );
  assert.doesNotMatch(await human(), /Handback/);
  // A guarded binding converted at the upgrade is labelled as the record it is.
  const store = w.f.service.delivery();
  const observation = store.changeRequests(w.f.taskId)[0]!.observation;
  const assignment = w.f.service.domain().assignments(w.f.taskId)[0]!;
  w.f.seedPersistedState((db) =>
    recordLegacyBinding(
      db,
      {
        projectId: w.f.projectId,
        taskId: w.f.taskId,
        taskVersion: Number(w.f.service.domain().task(w.f.taskId).version),
        assignmentId: String(assignment.id),
        assignmentVersion: Number(assignment.version),
        workId: "legacy-work",
        workRevision: 1,
        conversationRevision: 1,
      },
      observation,
      String(assignment.id),
    ),
  );
  w.f.seedPersistedState((db) =>
    db
      .prepare(
        "UPDATE delivery_pr_bindings SET recordJson=json_set(recordJson,'$.converted',json('true'))",
      )
      .run(),
  );
  assert.match(await human(), /Pull request \(converted\): +org\/repo#7 /);
});

test("delivery get prints the status-mapping authority line, naming the Project by ID", async (t) => {
  const w = await deliveryWorld(t);
  await w.f.register();
  const human = () =>
    w.h.run(["delivery", "get", w.f.taskId, "--connection", "ro"]);
  assert.match((await human()).out, /Status mapping: +not set/);

  const domain = w.f.service.domain();
  const source = domain.githubConfiguration(w.f.projectId);
  domain.execute({
    type: "github.configure",
    actor: "operator",
    key: randomUUID(),
    projectId: w.f.projectId,
    expectedVersion: source.version,
    selections: [
      ...source.selections.map((s) => ({ id: s.id, keep: true as const })),
      { id: "project", kind: "project", projectNodeId: "PVT_1", filter: "" },
    ],
    readiness: null,
  });
  domain.execute({
    type: "status-mapping.configure",
    actor: "operator",
    key: randomUUID(),
    projectId: w.f.projectId,
    expectedVersion: domain.statusMapping(w.f.projectId).version,
    mapping: {
      selectionId: "project",
      projectNodeId: "PVT_1",
      fieldNodeId: "F_status",
      events: {
        turnStarted: null,
        handedBack: null,
        held: null,
        done: "O_done",
      },
    },
  });
  assert.match(
    (await human()).out,
    /Status mapping: +cab may set Status to O_done on Project PVT_1/,
  );
  const json = await w.ok("ro", ["delivery", "get", w.f.taskId]);
  assert.deepEqual(json.data.delivery.statusMappingAuthority, {
    tracker: "github",
    selectionId: "project",
    projectNodeId: "PVT_1",
    statuses: [{ id: "O_done", name: null }],
  });
});

test("delivery refresh is a receipted write that reports partial outcomes", async (t) => {
  const w = await deliveryWorld(t);
  await w.f.register();
  const before = databaseDigest(w.s.f);
  const requests = w.scripted.requests.length;
  const denied = await w.cli("ro", ["delivery", "refresh", w.f.taskId]);
  assert.equal(denied.code, 3, denied.out);
  assert.equal(databaseDigest(w.s.f), before);
  assert.equal(w.scripted.requests.length, requests);

  const refreshed = await w.ok("rw", ["delivery", "refresh", w.f.taskId]);
  assert.deepEqual(refreshed.data.receipt, {
    kind: "review",
    key: refreshed.request.key,
    recorded: true,
    taskId: w.f.taskId,
    operation: "delivery.refresh",
  });

  // A lost reply is unknown; the identical rerun refreshes again.
  const lost = await w.cli("rw", ["delivery", "refresh", w.f.taskId], {
    fetch: w.lostReply,
  });
  assert.equal(lost.code, 6, lost.out);
  assert.doesNotMatch(lost.json().error.message, /operation get/);
  const rerun = await w.ok("rw", ["delivery", "refresh", w.f.taskId]);
  assert.equal(rerun.request.key, lost.json().error.request.key);
});

test("delivery get names each gate that held a refused operation", async (t) => {
  const w = await deliveryWorld(t);
  const held = randomUUID(),
    plain = randomUUID();
  w.f.seedPersistedState((db) => {
    for (const [operationId, refusalReasons] of [
      [held, ["open-interaction", "merge-target-not-current-delivery"]],
      [plain, undefined],
    ] as const) {
      const request = {
          operationId,
          action: {
            kind: "issue.comment",
            target: { repositoryId: "R1", number: 1, nodeId: "I1" },
            body: "Hello",
          },
        },
        binding = {
          projectId: w.f.projectId,
          taskId: w.f.taskId,
          taskVersion: 1,
          assignmentId: randomUUID(),
          assignmentVersion: 1,
          workId: "work",
          workRevision: 1,
          conversationRevision: 1,
        };
      db.prepare("INSERT INTO delivery_actions VALUES (?,?,?,?)").run(
        operationId,
        w.f.taskId,
        "0".repeat(64),
        JSON.stringify({
          operationId,
          request,
          binding,
          policyVersion: 1,
          state: "confirmed-failure",
          attempts: 0,
          beforeState: null,
          observation: {
            state: "confirmed-failure",
            reason: "delivery-authority-stale-or-held",
            receipt: null,
            ...(refusalReasons ? { refusalReasons } : {}),
          },
          createdAt: 1,
          updatedAt: 1,
        }),
      );
    }
  });
  const json = await w.ok("ro", ["delivery", "get", w.f.taskId]);
  const action = (id: string) =>
    json.data.delivery.actions.find((a: Json) => a.operationId === id);
  assert.deepEqual(action(held).refusalReasons, [
    "open-interaction",
    "merge-target-not-current-delivery",
  ]);
  assert.equal("refusalReasons" in action(plain), false);
  const human = await w.h.run([
    "delivery",
    "get",
    w.f.taskId,
    "--connection",
    "ro",
  ]);
  assert.match(
    human.out,
    /delivery-authority-stale-or-held \(open-interaction, merge-target-not-current-delivery\)/,
  );
  assert.match(
    human.out,
    /confirmed-failure +delivery-authority-stale-or-held *\n/,
  );
});

test("delivery publish reviews, confirms and sends a local task as an issue, and a replay creates nothing more", async (t) => {
  const w = await publicationWorld(t);
  const taskId = w.f.task(true, "Ship it", "Do the work");
  const target = w.f.target(taskId, "repo").id;
  const version = w.f.version(taskId);
  const denied = await w.cli("ro", [
    "delivery",
    "publish-review",
    taskId,
    "--target",
    target,
    "--expected-task-version",
    String(version),
  ]);
  assert.notEqual(denied.code, 0);
  assert.equal(w.f.gh.posts, 0);

  const review = await w.ok("rw", [
    "delivery",
    "publish-review",
    taskId,
    "--target",
    target,
    "--expected-task-version",
    String(version),
  ]);
  const r = review.data.receipt as Json;
  assert.equal(r.kind, "publication-review");
  assert.equal(r.repository, "org/repo");
  assert.equal(r.decision, "pending");
  assert.equal(w.f.gh.posts, 0);
  const human = await w.h.run([
    "delivery",
    "publish-review",
    taskId,
    "--target",
    target,
    "--expected-task-version",
    String(version),
    "--connection",
    "rw",
  ]);
  assert.match(human.out, /Nothing was created on GitHub/);
  assert.match(human.out, /cannot delete or take back/);
  assert.match(human.out, /delivery publish-confirm/);

  const confirmArgs = [
    "delivery",
    "publish-confirm",
    taskId,
    "--review-id",
    r.reviewId,
    "--expected-revision",
    String(r.revision),
    "--material-hash",
    r.materialHash,
    "--decision",
    "approved",
  ];
  const confirmed = await w.ok("rw", confirmArgs);
  assert.equal(confirmed.data.receipt.decision, "approved");

  const sendArgs = [
    "delivery",
    "publish-send",
    taskId,
    "--review-id",
    r.reviewId,
    "--expected-task-version",
    String(version),
    "--request-id",
    "11111111-1111-4111-8111-111111111111",
  ];
  const sent = await w.ok("rw", sendArgs);
  assert.equal(sent.data.receipt.kind, "publication");
  assert.equal(sent.data.state, "converted");
  assert.equal(sent.data.issueNumber, 1);
  assert.equal(w.f.gh.posts, 1);
  // The same request replays the recorded outcome and posts nothing.
  const replay = await w.ok("rw", sendArgs);
  assert.equal(replay.data.state, "converted");
  assert.equal(w.f.gh.posts, 1);
  const read = await w.h.run(["task", "get", taskId, "--connection", "ro"]);
  assert.equal(read.code, 0, read.err);
});

test("delivery publish names the reason a task or target is unavailable and sends nothing", async (t) => {
  const w = await publicationWorld(t, {
    selections: ["repo", "search"],
    grants: ["create"],
  });
  const taskId = w.f.task(false);
  const search = w.f.target(taskId, "search").id;
  const base = [
    "delivery",
    "publish-review",
    taskId,
    "--expected-task-version",
  ];
  const version = String(w.f.version(taskId));
  const disabled = await w.h.run([
    ...base,
    version,
    "--target",
    search,
    "--connection",
    "rw",
  ]);
  assert.notEqual(disabled.code, 0);
  assert.match(disabled.err, /can't tell whether a new issue would match/);
  const missing = await w.h.run([...base, version, "--connection", "rw"]);
  assert.notEqual(missing.code, 0);
  assert.match(missing.err, /Name the target with --target ID/);
  assert.equal(w.f.gh.posts, 0);
});

test("delivery publish-link refuses an issue without the marker, and publish-abandon warns about a duplicate", async (t) => {
  const w = await publicationWorld(t);
  w.f.gh.createMode = "lost-unseen";
  const taskId = w.f.task(false);
  const { review } = await w.f.publish(taskId);
  const stranger = w.f.gh.add("x", "no marker");
  const link = await w.h.run([
    "delivery",
    "publish-link",
    taskId,
    "--publication-id",
    review.publicationId,
    "--issue",
    String(stranger.number),
    "--connection",
    "rw",
  ]);
  assert.notEqual(link.code, 0);
  assert.match(link.err, /does not carry this publication's marker/);
  const abandoned = await w.h.run([
    "delivery",
    "publish-abandon",
    taskId,
    "--publication-id",
    review.publicationId,
    "--connection",
    "rw",
  ]);
  assert.equal(abandoned.code, 0, abandoned.err);
  assert.match(abandoned.out, /may still have created the issue/);
  assert.match(abandoned.out, /State: +abandoned|abandoned/);
  assert.equal(w.f.gh.posts, 1);
});

test("delivery publish-send says a later step is waiting, not that the create is unknown, when only an item add waits for a retry", async (t) => {
  const w = await publicationWorld(t, {
    selections: ["project"],
    readiness: labelAndFieldReady,
  });
  w.f.gh.itemMode = "retry";
  const taskId = w.f.task(true);
  const review = w.f.service.reviewTaskPublication({
    key: randomUUID(),
    taskId,
    targetId: w.f.target(taskId, "project").id,
    expectedTaskVersion: w.f.version(taskId),
  });
  w.f.service.confirmTaskPublication({
    key: randomUUID(),
    taskId,
    reviewId: review.publicationId,
    expectedRevision: review.revision,
    materialHash: review.materialHash,
    decision: "approved",
  });
  const sent = await w.h.run([
    "delivery",
    "publish-send",
    taskId,
    "--review-id",
    review.publicationId,
    "--expected-task-version",
    String(w.f.version(taskId)),
    "--connection",
    "rw",
  ]);
  assert.equal(sent.code, 0, sent.err);
  assert.match(sent.out, /Issue #1 was created/);
  assert.match(sent.out, /Link and Abandon do not apply/);
  assert.doesNotMatch(sent.out, /outcome is not known/);
  assert.doesNotMatch(sent.out, /publish-link|publish-abandon/);
  assert.equal(w.f.gh.posts, 1);
});

/** A project linked to R1 and R2, served to the CLI with a read and a read-write connection. */
async function configureWorld(t: Parameters<typeof startCliService>[0]) {
  const s = await startCliService(t);
  s.f.seedPersistedState((db) =>
    db
      .prepare(
        "UPDATE project_repository_links SET version = 2, links = ? WHERE projectId = ?",
      )
      .run(
        JSON.stringify(
          ["R1", "R2"].map((repositoryId) => ({
            repositoryId,
            path: `/tmp/${repositoryId}`,
            ref: "main",
            gitCommonDirectory: `/tmp/${repositoryId}/.git`,
            codeHost: "github",
            host: "github.com",
          })),
        ),
        s.projectId,
      ),
  );
  const o = await loginCli(t, s);
  const delivery = () => s.f.service.delivery().configuration(s.projectId);
  const doc = () => join(o.h.dir, `${randomUUID()}.json`);
  const journal = () => {
    const path = join(o.h.configDir, "requests.jsonl");
    return existsSync(path)
      ? readFileSync(path, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as Json)
      : [];
  };
  return { ...o, s, delivery, doc, journal, project: s.projectId };
}

test("delivery configure refuses bad flags before writing a document", async (t) => {
  const w = await configureWorld(t);
  const out = w.doc();
  const refused = async (code: number, ...args: string[]) => {
    const r = await w.cli("ro", [
      "delivery",
      "configure",
      w.project,
      "--out",
      out,
      ...args,
    ]);
    assert.equal(r.code, code, `${args.join(" ")}: ${r.err}${r.out}`);
    assert.equal(existsSync(out), false, args.join(" "));
  };
  await refused(2, "--credential-ref", "gh:example.com");
  await refused(2, "--credential-ref", "GH_TOKEN");
  // The removed per-repository settings and branch prefix are unknown flags now.
  for (const flag of [
    "--repository",
    "--level",
    "--merge-method",
    "--branch-prefix",
  ])
    await refused(2, flag, "R1");
  await refused(2, "--branch-prefix-default");
  assert.equal(w.delivery().grants.length, 0);
  assert.deepEqual(w.journal(), []);
});

test("delivery configure prepares the exact delivery.configure, applies once and reads back", async (t) => {
  const w = await configureWorld(t);
  const doc = w.doc();
  const before = w.delivery();
  const prepared = await w.cli("ro", [
    "delivery",
    "configure",
    w.project,
    "--credential-ref",
    "gh:github.com",
    "--out",
    doc,
  ]);
  assert.equal(prepared.code, 0, prepared.err + prepared.out);
  assert.deepEqual(w.journal(), [], "prepare sends nothing");
  assert.equal(w.delivery().version, before.version);
  const document = prepared.json().data.document;
  assert.equal(document.kind, "delivery.configure");
  assert.equal(document.expected.version, before.version);
  assert.deepEqual(
    document.preview.changes.map((c: Json) => c.field),
    ["credentialRef"],
  );
  const { command } = document;
  assert.deepEqual(Object.keys(command).sort(), [
    "credentialRef",
    "expectedVersion",
    "grants",
    "projectId",
    "type",
  ]);
  assert.equal(command.credentialRef, "gh:github.com");
  assert.deepEqual(command.grants, []);
  assert.match(document.preview.notes.join(" "), /same OS user/);

  const human = await w.h.run([
    "delivery",
    "configure",
    w.project,
    "--credential-ref",
    "env:WORK_TOKEN",
    "--out",
    w.doc(),
    "--connection",
    "ro",
  ]);
  assert.match(human.out, /Prepared delivery\.configure for project:/);
  assert.match(human.out, /credentialRef: none -> env:WORK_TOKEN/);

  const applied = await w.cli("rw", ["project", "apply", "--file", doc]);
  assert.equal(applied.code, 0, applied.err + applied.out);
  const receipt = applied.json().data.receipt;
  assert.equal(receipt.result.commandType, "delivery.configure");
  assert.equal(receipt.result.credentialConfigured, true);
  assert.equal(applied.json().request.scope, `project:${w.project}`);
  assert.deepEqual(
    w.journal().map((l) => l.state),
    ["sending", "recorded"],
  );
  const after = w.delivery();
  assert.equal(after.version, before.version + 1);
  assert.equal(after.credentialRef, "gh:github.com");
  assert.equal(Object.hasOwn(after, "branchPrefix"), false);
  const recorded = await w.cli("ro", [
    "operation",
    "get",
    receipt.key,
    "--scope",
    `project:${w.project}`,
    "--type",
    "delivery.configure",
  ]);
  assert.deepEqual(recorded.json().data, { state: "recorded", receipt });

  // The same document replays its recorded receipt without another version.
  const again = await w.cli("rw", ["project", "apply", "--file", doc]);
  assert.equal(again.code, 0, again.err + again.out);
  assert.equal(w.delivery().version, after.version);
  assert.equal(again.json().data.replayed, true);
});

test("delivery configure keeps what it was not asked to change and reports no change and conflicts", async (t) => {
  const w = await configureWorld(t);
  w.s.f.service.domain().execute({
    type: "delivery.configure",
    actor: "operator",
    key: randomUUID(),
    projectId: w.project,
    expectedVersion: 1,
    credentialRef: null,
    grants: [{ action: "issue.edit", repositoryId: "R1", mode: "allow" }],
  });
  const configure = (out: string, ...args: string[]) =>
    w.cli("ro", ["delivery", "configure", w.project, ...args, "--out", out]);
  const first = w.doc();
  let r = await configure(first, "--credential-ref", "gh:github.com");
  assert.equal(r.code, 0, r.err + r.out);
  r = await w.cli("rw", ["project", "apply", "--file", first]);
  assert.equal(r.code, 0, r.err + r.out);
  const saved = w.delivery();
  assert.deepEqual(saved.grants, [
    { action: "issue.edit", repositoryId: "R1", mode: "allow" },
  ]);

  // Asking for what is already saved is no change, and writes no document.
  const noop = w.doc();
  r = await configure(noop, "--credential-ref", "gh:github.com");
  assert.equal(r.code, 2, r.err + r.out);
  assert.match(r.json().error.message, /No change/);
  assert.equal(existsSync(noop), false);

  // Clearing the credential keeps the grants.
  const clearDoc = w.doc();
  r = await configure(clearDoc, "--credential-ref", "none");
  assert.equal(r.code, 0, r.err + r.out);
  r = await w.cli("rw", ["project", "apply", "--file", clearDoc]);
  assert.equal(r.code, 0, r.err + r.out);
  const cleared = w.delivery();
  assert.equal(cleared.credentialRef, null);
  assert.deepEqual(cleared.grants, saved.grants);

  // A stale expected version conflicts; so does an apply after another change.
  r = await configure(
    w.doc(),
    "--credential-ref",
    "env:X_TOKEN",
    "--expected-version",
    "1",
  );
  assert.equal(r.code, 4, r.err + r.out);
  const stale = w.doc();
  r = await configure(stale, "--credential-ref", "env:STALE_TOKEN");
  assert.equal(r.code, 0, r.err + r.out);
  const other = w.doc();
  r = await configure(other, "--credential-ref", "env:OTHER_TOKEN");
  r = await w.cli("rw", ["project", "apply", "--file", other]);
  assert.equal(r.code, 0, r.err + r.out);
  const version = w.delivery().version;
  r = await w.cli("rw", ["project", "apply", "--file", stale]);
  assert.equal(r.code, 4, r.err + r.out);
  assert.equal(w.delivery().version, version);
});
