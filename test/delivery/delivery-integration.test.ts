import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  createReleaseDeliveryFixture,
  until,
  scriptedDeliveryProvider,
} from "../fixtures/delivery-integration.js";
import {
  githubCompareUrl,
  gitlabCompareUrl,
  OperatorApi,
} from "../../src/standalone/operator-api.js";
import { DatabaseSync } from "node:sqlite";
import { absentBranchHead, DeliveryStore } from "../../src/core/delivery.js";
import {
  DeliveryArgumentsError,
  DeliveryCoordinator,
  deliveryInternalFailureText,
  deliveryToolFailureText,
} from "../../src/standalone/delivery.js";
import { DeliveryHoldError } from "../../src/core/domain-errors.js";
import { z } from "zod";
import { gitlabWorld } from "../fixtures/gitlab-delivery.js";

test("scripted provider refuses unknown endpoints instead of forwarding fetch", async () => {
  const f = scriptedDeliveryProvider();
  await assert.rejects(
    () =>
      f.provider.inspectPr(
        {
          repositoryId: "R1",
          prNumber: 99,
          expectedPrNodeId: "P99",
          expectedHeadSha: f.state.head,
        },
        {
          version: 1,
          mode: "reviewable-pr",
          credentialRef: null,
          grants: [],
          requiredChecks: [],
        },
      ),
    /Unhandled scripted endpoint/,
  );
  assert.equal(f.state.writes, 0);
});

async function pausedFeedback(
  f: Awaited<ReturnType<typeof createReleaseDeliveryFixture>>,
) {
  f.linkRepository();
  await f.register();
  await f.terminal(1);
  f.service.domain().execute({
    type: "project.configure",
    actor: "operator",
    key: randomUUID(),
    projectId: f.projectId,
    expectedVersion: 3,
    paused: true,
  });
  f.scripted.state.feedback = true;
  await f.service.refreshGitHub();
  await until(
    () =>
      f.service
        .list()
        .some((i) => i.workId.includes(":inbox:") && i.state === "ready"),
    "never-admitted inbox intent",
  );
  return f.service
    .turnRequests()
    .find((r) => r.state === "queued" && r.workId.includes(":inbox:"))!;
}

test("startup waits for complete provider/source revalidation before superseding paused inbox work", async () => {
  const f = await createReleaseDeliveryFixture();
  try {
    const queued = await pausedFeedback(f);
    let release!: () => void;
    f.scripted.state.sourceWait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reads = f.scripted.state.sourceReads;
    const reopening = f.reopen();
    await until(
      () => f.scripted.state.sourceReads > reads,
      "delayed startup source read",
    );
    assert.equal(f.runtime.turns, 0);
    // Read from SQLite: the service is unpublished until start-up finishes.
    assert.equal(
      f.readDb(
        (db) =>
          (
            db
              .prepare("SELECT state FROM turn_requests WHERE workId = ?")
              .get(queued.workId) as { state: string } | undefined
          )?.state,
      ),
      "queued",
    );
    assert.equal(
      f.readDb(
        (db) =>
          (
            db
              .prepare("SELECT COUNT(*) AS n FROM inbox_request_supersessions")
              .get() as { n: number }
          ).n,
      ),
      0,
    );
    release();
    await reopening;
    assert.equal(f.runtime.turns, 0);
    assert.equal(
      f.readDb(
        (db) =>
          (
            db
              .prepare("SELECT COUNT(*) AS n FROM inbox_request_supersessions")
              .get() as { n: number }
          ).n,
      ),
      1,
    );
  } finally {
    await f.close();
  }
});

test("an unproved status-mapping write does not stop startup from superseding paused inbox work, unlike an agent action", async () => {
  for (const actor of ["service", "agent"] as const) {
    const f = await createReleaseDeliveryFixture();
    try {
      const queued = await pausedFeedback(f);
      const operationId = randomUUID();
      const caller =
        actor === "service"
          ? {
              actor: "service",
              purpose: "status-mapping",
              projectId: f.projectId,
              taskId: f.taskId,
              mappingVersion: 1,
              event: "turnStarted",
            }
          : {
              projectId: f.projectId,
              taskId: f.taskId,
              taskVersion: 1,
              assignmentId: randomUUID(),
              assignmentVersion: 1,
              workId: "work",
              workRevision: 1,
              conversationRevision: 1,
            };
      f.seedPersistedState((db) =>
        db.prepare("INSERT INTO delivery_actions VALUES (?,?,?,?)").run(
          operationId,
          f.taskId,
          "0".repeat(64),
          JSON.stringify({
            operationId,
            request: {
              operationId,
              action: {
                kind: "issue.comment",
                target: { repositoryId: "R1", number: 1, nodeId: "I1" },
                body: "Unproved",
              },
            },
            binding: caller,
            policyVersion: 1,
            state: "uncertain",
            attempts: 1,
            beforeState: {},
            observation: {
              state: "uncertain",
              reason: "provider-effect-unproved",
              receipt: null,
            },
            createdAt: 1,
            updatedAt: 1,
          }),
        ),
      );
      assert.ok(queued);
      await f.reopen();
      assert.equal(
        (
          await new OperatorApi(f.service, [f.directory]).readTask(f.taskId)
        ).data.attention.codes.includes("external-action-uncertain"),
        actor === "agent",
      );
      assert.equal(
        f.readDb(
          (db) =>
            (
              db
                .prepare(
                  "SELECT COUNT(*) AS n FROM inbox_request_supersessions",
                )
                .get() as { n: number }
            ).n,
        ),
        actor === "service" ? 1 : 0,
        actor,
      );
    } finally {
      await f.close();
    }
  }
});

test("startup supersession rolls back the entire request and batch change after persistence failure", async () => {
  const f = await createReleaseDeliveryFixture();
  try {
    const queued = await pausedFeedback(f);
    const count = f.service.turnRequests().length;
    f.seedPersistedState((db) =>
      db.exec(
        "CREATE TRIGGER fixture_abort_supersession BEFORE INSERT ON inbox_request_supersessions BEGIN SELECT RAISE(ABORT, 'fixture transaction failure'); END",
      ),
    );
    await assert.rejects(() => f.reopen(), /fixture transaction failure/);
    assert.equal(f.runtime.turns, 0);
    f.readDb((db) => {
      assert.equal(
        (
          db.prepare("SELECT COUNT(*) AS n FROM turn_requests").get() as {
            n: number;
          }
        ).n,
        count,
      );
      assert.equal(
        (
          db
            .prepare("SELECT state FROM turn_requests WHERE workId=?")
            .get(queued.workId) as { state: string }
        ).state,
        "held",
      );
      assert.equal(
        (
          db
            .prepare("SELECT state FROM execution_intents WHERE workId=?")
            .get(queued.workId) as { state: string }
        ).state,
        "held",
      );
      assert.equal(
        (
          db
            .prepare("SELECT COUNT(*) AS n FROM inbox_request_supersessions")
            .get() as { n: number }
        ).n,
        0,
      );
      assert.ok(
        db
          .prepare(
            "SELECT 1 FROM coordination_delivery_batches WHERE deliveryWorkId=? AND state='queued'",
          )
          .get(queued.workId),
      );
    });
    f.seedPersistedState((db) =>
      db.exec("DROP TRIGGER fixture_abort_supersession"),
    );
    await f.service.start();
    assert.equal(f.runtime.turns, 0);
    assert.equal(f.service.turnRequests().length, count);
    assert.equal(
      f.readDb(
        (db) =>
          (
            db
              .prepare("SELECT COUNT(*) AS n FROM inbox_request_supersessions")
              .get() as { n: number }
          ).n,
      ),
      0,
    );
  } finally {
    await f.close();
  }
});

test("the delivery read links an imported task's registered change request in its own repository", async () => {
  const f = await createReleaseDeliveryFixture("reviewable-pr");
  try {
    f.linkRepository();
    await f.register();
    const read = (
      await new OperatorApi(f.service, [f.directory]).readTask(f.taskId)
    ).data.delivery?.changeRequests?.[0];
    assert.equal(read?.url, "https://github.com/org/repo/pull/7");
    assert.equal(read.repositoryName, "org/repo");
    assert.equal(read.withdrawn, false);
  } finally {
    await f.close();
  }
});

test("the delivery read gives no link and no source repository name for a registered change request in another repository", async () => {
  const f = await createReleaseDeliveryFixture("reviewable-pr");
  try {
    f.linkRepository();
    await f.register();
    f.seedPersistedState((db) =>
      db
        .prepare(
          "UPDATE delivery_change_requests SET repositoryId='R_kgDOcross', recordJson=json_set(recordJson,'$.observation.repositoryId','R_kgDOcross') WHERE taskId=?",
        )
        .run(f.taskId),
    );
    const read = (
      await new OperatorApi(f.service, [f.directory]).readTask(f.taskId)
    ).data.delivery?.changeRequests?.[0];
    assert.equal(read?.url, undefined);
    assert.equal(read?.repositoryName, "R_kgDOcross");
  } finally {
    await f.close();
  }
});

for (const fault of [
  "source",
  "permission",
  "held",
  "admitted",
  "Stop",
  "effect",
  "absent anchor",
  "cancelled then reopened",
] as const) {
  test(`startup never revives inbox work after ${fault} changes`, async () => {
    const f = await createReleaseDeliveryFixture();
    try {
      const queued = await pausedFeedback(f);
      if (fault === "cancelled then reopened")
        for (const state of ["cancelled", "open"] as const)
          f.service.domain().execute({
            type: "task.configure",
            actor: "operator",
            key: randomUUID(),
            projectId: f.projectId,
            taskId: f.taskId,
            expectedVersion: Number(f.service.domain().task(f.taskId).version),
            state,
          });
      if (fault === "source")
        f.scripted.state.sourceBody = "Changed outcome requiring review";
      if (fault === "permission")
        f.service.domain().execute({
          type: "delivery.configure",
          actor: "operator",
          key: randomUUID(),
          projectId: f.projectId,
          expectedVersion: 2,
          mode: "reviewable-pr",
          credentialRef: null,
          grants: [],
          requiredChecks: [],
        });
      if (fault === "absent anchor")
        f.seedPersistedState((db) =>
          db
            .prepare("DELETE FROM inbox_request_anchors WHERE workId=?")
            .run(queued.workId),
        );
      if (fault === "Stop") await f.service.stopTask(f.taskId);
      if (fault === "held")
        f.seedPersistedState((db) =>
          db
            .prepare(
              "UPDATE execution_intents SET state='held',reason='Independent uncertain execution' WHERE workId=?",
            )
            .run(queued.workId),
        );
      if (fault === "admitted")
        f.seedPersistedState((db) =>
          db
            .prepare(
              "UPDATE execution_intents SET threadId='known-admission' WHERE workId=?",
            )
            .run(queued.workId),
        );
      if (fault === "effect")
        f.seedPersistedState((db) =>
          db
            .prepare(
              "INSERT INTO execution_pending_effects VALUES (?,'fixture-effect','pending','uncertain')",
            )
            .run(queued.workId),
        );
      await f.reopen();
      assert.equal(f.runtime.turns, 0);
      assert.equal(
        f.readDb(
          (db) =>
            (
              db
                .prepare(
                  "SELECT COUNT(*) AS n FROM inbox_request_supersessions",
                )
                .get() as { n: number }
            ).n,
        ),
        0,
      );
      assert.equal(f.service.domain().task(f.taskId).state, "open");
    } finally {
      await f.close();
    }
  });
}

for (const control of ["Ready off/on", "dependency add/remove"] as const) {
  test(`startup preserves local task invalidation after ${control}`, async () => {
    const f = await createReleaseDeliveryFixture("reviewable-pr", {}, true);
    try {
      f.linkRepository();
      await f.register();
      await f.terminal(1);
      const d = f.service.domain();
      d.execute({
        type: "project.configure",
        actor: "operator",
        key: randomUUID(),
        projectId: f.projectId,
        expectedVersion: 3,
        paused: true,
      });
      const assignment = d.assignments(f.taskId)[0]!;
      await f.service.coordinationView().postOperatorMessage({
        key: randomUUID(),
        taskId: f.taskId,
        recipientAssignmentId: String(assignment.id),
        expectedAssignmentVersion: Number(assignment.version),
        message: "Literal local feedback C1",
      });
      await f.service.refreshGitHub();
      await until(
        () =>
          f.service
            .turnRequests()
            .some((r) => r.state === "queued" && r.workId.includes(":inbox:")),
        "local queued inbox",
      );
      if (control === "Ready off/on") {
        for (const ready of [false, true])
          d.execute({
            type: "task.configure",
            actor: "operator",
            key: randomUUID(),
            projectId: f.projectId,
            taskId: f.taskId,
            expectedVersion: Number(d.task(f.taskId).version),
            ready,
          });
      } else {
        const blockerTaskId = randomUUID();
        d.execute({
          type: "task.create",
          actor: "operator",
          key: randomUUID(),
          projectId: f.projectId,
          taskId: blockerTaskId,
          title: "Blocker",
          outcome: "Blocked",
          ready: false,
        });
        for (const type of ["dependency.add", "dependency.remove"] as const)
          d.execute({
            type,
            actor: "operator",
            key: randomUUID(),
            projectId: f.projectId,
            taskId: f.taskId,
            blockerTaskId,
            expectedVersion: Number(d.task(f.taskId).version),
          });
      }
      await f.reopen();
      assert.equal(f.runtime.turns, 0);
      assert.equal(
        f.readDb(
          (db) =>
            (
              db
                .prepare(
                  "SELECT COUNT(*) AS n FROM inbox_request_supersessions",
                )
                .get() as { n: number }
            ).n,
        ),
        0,
      );
      assert.equal(f.service.domain().task(f.taskId).state, "open");
    } finally {
      await f.close();
    }
  });
}

test("a compare link names a verified repository and the outside change only", () => {
  const last = "a".repeat(40),
    outside = "b".repeat(40);
  assert.equal(
    githubCompareUrl("acme/app", last, outside),
    `https://github.com/acme/app/compare/${last}...${outside}`,
  );
  assert.equal(
    githubCompareUrl("acme/app", null, outside),
    `https://github.com/acme/app/commit/${outside}`,
  );
  for (const name of [null, "../app", "acme/..", "acme/app/extra", "a b/c"])
    assert.equal(githubCompareUrl(name, last, outside), null, String(name));
  assert.equal(githubCompareUrl("acme/app", last, absentBranchHead), null);
});

test("a GitLab compare link names the link's verified project path and the outside change only", () => {
  const last = "a".repeat(40),
    outside = "b".repeat(40),
    host = "gitlab.example.com";
  assert.equal(
    gitlabCompareUrl("group/sub/app", last, outside, host),
    `https://${host}/group/sub/app/-/compare/${last}...${outside}`,
  );
  assert.equal(
    gitlabCompareUrl("group/sub/app", null, outside, host),
    `https://${host}/group/sub/app/-/commit/${outside}`,
  );
  for (const path of ["app", "group/../app", "group/./app", "group/app.git"])
    assert.equal(gitlabCompareUrl(path, last, outside, host), null, path);
  assert.equal(
    gitlabCompareUrl("group/app", last, absentBranchHead, host),
    null,
  );
});

test("a repository whose code host has no usable credential reads as credential-missing", async (t) => {
  const w = await gitlabWorld(t, "allow", { credential: false });
  try {
    const read = (
      await new OperatorApi(w.f.service, [
        w.f.directory,
      ]).readProjectConfiguration(w.f.projectId)
    ).data.delivery!;
    assert.deepEqual(read.repositories?.[0]?.codeHost, {
      status: "unavailable",
      reason: "credential-missing",
    });
    assert.equal(read.repositories?.[0]?.noRequiredChecks, null);
  } finally {
    await w.f.close();
  }
});

test("a code-host requirements read that does not answer in time is unavailable with a timeout", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new DeliveryStore(db);
    store.migrate();
    const projectId = randomUUID();
    const coordinator = new DeliveryCoordinator(store, {
      providerFactories: {
        github: () =>
          ({
            repositoryRequirements: () => new Promise(() => {}),
          }) as never,
        gitlab: () => ({}) as never,
      },
      codeHostOf: (_project: string, repositoryId: string) =>
        repositoryId === "42"
          ? { codeHost: "gitlab", host: "gitlab.example.com" }
          : { codeHost: "github", host: "github.com" },
    } as never);
    assert.deepEqual(
      await coordinator.repositoryRequirements(projectId, "R1", 10),
      { status: "unavailable", reason: "timeout" },
    );
    assert.deepEqual(
      await coordinator.repositoryRequirements(projectId, "42", 10),
      { status: "unavailable", reason: "unsupported" },
    );
  } finally {
    db.close();
  }
});

test("delivery failure text caps validation and never echoes values or untyped messages", () => {
  assert.equal(
    deliveryToolFailureText(new DeliveryHoldError("Task is held")),
    "Held: Task is held. Once it clears, send the action again with a new operationId; the operator resolves a task hold.",
  );
  const parsed = z
    .object({ a: z.string(), b: z.string(), c: z.string(), d: z.string() })
    .strict()
    .safeParse({ a: "ghp_secret", b: 1, c: 2, d: 3, extra: "/private/path" });
  assert.equal(parsed.success, false);
  // A provider payload's ZodError is not the agent's input to fix.
  assert.equal(
    deliveryToolFailureText(parsed.error),
    deliveryInternalFailureText,
  );
  const text = deliveryToolFailureText(
    new DeliveryArgumentsError(parsed.error),
  );
  assert.ok(text.length <= 500);
  assert.equal(text.split("; ").length, 3);
  const long = z
    .object({})
    .strict()
    .safeParse({ ["k".repeat(2000)]: 1 });
  assert.equal(long.success, false);
  assert.equal(
    deliveryToolFailureText(new DeliveryArgumentsError(long.error)).length,
    500,
  );
  assert.doesNotMatch(text, /ghp_secret|\/private\/path/);
  assert.equal(
    deliveryToolFailureText(new Error("token ghp_secret at /private/path")),
    deliveryInternalFailureText,
  );
});
