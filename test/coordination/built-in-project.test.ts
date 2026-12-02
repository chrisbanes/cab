import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { builtInProject } from "../../src/core/project-names.js";
import {
  OperatorApi,
  OperatorApiError,
} from "../../src/standalone/operator-api.js";
import { createOperatorFixture } from "../fixtures/operator-web.js";
import { databaseOf } from "../fixtures/service-internals.js";

const { id: projectId } = builtInProject;
const status = (code: number) => (error: unknown) =>
  error instanceof OperatorApiError && error.status === code;

async function started(t: { after: (fn: () => unknown) => void }) {
  const fixture = await createOperatorFixture();
  t.after(() => fixture.close());
  return {
    fixture,
    api: new OperatorApi(fixture.service, [fixture.directory]),
  };
}

test("a fresh installation has the built-in project: running, at escalate-auto-review, with no default agent, permitted agents or repositories", async (t) => {
  const { api } = await started(t);
  const listed = (await api.readWorkspace()).data.projects.filter(
    (p) => p.builtIn,
  );
  assert.deepEqual(
    listed.map((p) => [p.id, p.name, p.paused, p.leadProfileId]),
    [[projectId, "Personal", false, null]],
  );
  const config = (await api.readProjectConfiguration(projectId)).data;
  assert.equal(config.project.builtIn, true);
  assert.equal(config.sandbox, "escalate-auto-review");
  assert.deepEqual(config.permittedAgents.candidateProfileIds, []);
  assert.deepEqual(config.repositories.links, []);
});

test("projects created before the escalate-auto-review default keep reading strict after a restart, with no row written", async (t) => {
  const { fixture, api } = await started(t);
  const create = async (name: string) => {
    const id = randomUUID();
    await api.execute({
      type: "project.create",
      key: randomUUID(),
      projectId: id,
      name,
      leadProfileId: null,
    });
    return id;
  };
  const older = await create("Older");
  const stored = await create("Stored strict");
  // Before ADR-1040 creation wrote no row; a stored level is the operator's choice.
  fixture.seedPersistedState((db) => {
    db.prepare(
      "DELETE FROM project_sandbox_level WHERE projectId IN (?, ?)",
    ).run(projectId, older);
    db.prepare(
      "UPDATE project_sandbox_level SET level = 'strict' WHERE projectId = ?",
    ).run(stored);
  });
  await fixture.reopen();
  const domain = fixture.service.domain();
  for (const id of [projectId, older, stored])
    assert.equal(domain.sandboxLevel(id), "strict", id);
  fixture.seedPersistedState((db) => {
    assert.deepEqual(
      db
        .prepare(
          "SELECT projectId FROM project_sandbox_level WHERE projectId IN (?, ?)",
        )
        .all(projectId, older),
      [],
    );
  });
  const reopened = new OperatorApi(fixture.service, [fixture.directory]);
  const later = randomUUID();
  await reopened.execute({
    type: "project.create",
    key: randomUUID(),
    projectId: later,
    name: "Later",
    leadProfileId: null,
  });
  assert.equal(
    (await reopened.readProjectConfiguration(later)).data.sandbox,
    "escalate-auto-review",
  );
});

test("an item created in the built-in project waits for its default agent, which the operator sets like any project's", async (t) => {
  const { fixture, api } = await started(t);
  const taskId = randomUUID();
  await api.execute({
    type: "task.create",
    key: randomUUID(),
    projectId,
    taskId,
    title: "Loose item",
    outcome: "Tidy up",
    ready: true,
  });
  const admission = async () =>
    (await api.readTaskListPage()).data.tasks.find((task) => task.id === taskId)
      ?.admission;
  assert.deepEqual((await admission())?.reasons, ["project-lead-unconfigured"]);

  const profileId = randomUUID();
  fixture.service.domain().execute({
    type: "profile.create",
    actor: "operator",
    key: randomUUID(),
    profileId,
    name: "Helper",
    instructions: "Help",
    capabilities: "Coordination",
  });
  const version = () =>
    fixture.service.domain().project(projectId).version as number;
  await api.execute({
    type: "project.configure",
    key: randomUUID(),
    projectId,
    expectedVersion: version(),
    leadProfileId: profileId,
    sandbox: "escalate-approval",
    paused: true,
  });
  const permitted = (await api.readProjectConfiguration(projectId)).data
    .permittedAgents;
  await api.execute({
    type: "permitted-agents.configure",
    key: randomUUID(),
    projectId,
    expectedVersion: permitted.version,
    candidateProfileIds: [profileId],
  });
  const config = (await api.readProjectConfiguration(projectId)).data;
  assert.equal(config.project.leadProfileId, profileId);
  assert.equal(config.project.paused, true);
  assert.equal(config.sandbox, "escalate-approval");
  assert.deepEqual(config.permittedAgents.candidateProfileIds, [profileId]);
  assert.deepEqual((await admission())?.reasons, ["project-paused"]);
});

test("archive and deletion refuse the built-in project", async (t) => {
  const { fixture, api } = await started(t);
  const domain = fixture.service.domain();
  await api.execute({
    type: "project.configure",
    key: randomUUID(),
    projectId,
    expectedVersion: Number(domain.project(projectId).version),
    paused: true,
  });
  const lifecycle = (await api.readProject(projectId)).data;
  if (lifecycle.state !== "live") throw Error("expected the built-in project");
  assert.equal(lifecycle.lifecycle.archiveEligible, false);
  assert.deepEqual(
    lifecycle.lifecycle.blockers.map((b) => b.kind),
    ["built-in"],
  );
  await assert.rejects(
    api.execute({
      type: "project.archive",
      key: randomUUID(),
      projectId,
      expectedVersion: lifecycle.project.version,
    }),
    status(409),
  );
  // Even a built-in project archived outside cab cannot be deleted.
  databaseOf(fixture.service)
    .prepare("UPDATE domain_projects SET archived = 1 WHERE id = ?")
    .run(projectId);
  await assert.rejects(api.readProjectDeletePreview(projectId), status(409));
  await assert.rejects(
    api.execute({
      type: "project.delete",
      key: randomUUID(),
      projectId,
      expectedVersion: Number(domain.project(projectId).version),
      confirmationName: String(domain.project(projectId).name),
      previewDigest: "0".repeat(64),
    }),
    status(409),
  );
  assert.equal(Number(domain.project(projectId).archived), 1);
});
