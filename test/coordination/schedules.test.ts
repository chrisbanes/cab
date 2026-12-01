import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { builtInProject } from "../../src/core/project-names.js";
import { nextDueAt } from "../../src/core/schedules.js";
import type { Runtime } from "../../src/standalone/codex.js";
import {
  OperatorApi,
  OperatorApiError,
} from "../../src/standalone/operator-api.js";
import { StandaloneService } from "../../src/standalone/service.js";
import { databaseOf } from "../fixtures/service-internals.js";
import { tmpdir } from "../fixtures/temp.js";

const stubRuntime = () =>
  ({
    async start() {},
    async stop() {},
    onUnexpectedRequest() {},
  }) as unknown as Runtime;

const projectId = builtInProject.id;
const at = (iso: string) => Date.parse(iso);

/** A service on a controlled clock whose schedule pass runs when `tick` is called. */
function harness(t: { after: (fn: () => unknown) => void }) {
  const root = mkdtempSync(join(tmpdir(), "cab-schedules-"));
  const data = join(root, "data");
  const clock = { now: 0 };
  let tick = () => {};
  let service: StandaloneService | undefined;
  t.after(async () => {
    await service?.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const start = async () => {
    service = new StandaloneService(data, stubRuntime, undefined, {
      schedules: {
        now: () => clock.now,
        every: (_ms, wake) => {
          tick = wake;
          return () => {};
        },
      },
    });
    await service.start();
    return { service, api: new OperatorApi(service, [root]) };
  };
  return {
    clock,
    start,
    tick: () => tick(),
    stop: async () => {
      await service?.stop();
      service = undefined;
    },
  };
}

/** Each scheduled run as [title, due time, late], oldest first. */
function runs(service: StandaloneService) {
  const d = service.domain();
  return d
    .tasks(projectId)
    .map((task) => ({ task, run: d.schedules().run(String(task.id)) }))
    .filter((r) => r.run !== null)
    .sort((a, b) => (a.run?.dueAt ?? 0) - (b.run?.dueAt ?? 0))
    .map(({ task, run }) => [
      task.title,
      new Date(run?.dueAt ?? 0).toISOString(),
      run?.late,
    ]);
}

async function pausedProject(api: OperatorApi, service: StandaloneService) {
  // Paused, so the created tasks wait for admission instead of starting the stub runtime.
  await api.execute({
    type: "project.configure",
    key: randomUUID(),
    projectId,
    expectedVersion: Number(service.domain().project(projectId).version),
    paused: true,
  });
}

test("next due times follow the local clock across daylight saving changes", () => {
  const london = {
    time: "07:00",
    days: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as (
      | "sun"
      | "mon"
      | "tue"
      | "wed"
      | "thu"
      | "fri"
      | "sat"
    )[],
    timeZone: "Europe/London",
  };
  // Clocks go forward on 29 March 2026 and back on 25 October 2026.
  assert.equal(
    nextDueAt(london, at("2026-03-28T08:00:00Z")),
    at("2026-03-29T06:00:00Z"),
  );
  assert.equal(
    nextDueAt(london, at("2026-10-24T08:00:00Z")),
    at("2026-10-25T07:00:00Z"),
  );
  // A time skipped when clocks go forward runs after the gap; a repeated one runs once.
  assert.equal(
    nextDueAt({ ...london, time: "01:30" }, at("2026-03-28T12:00:00Z")),
    at("2026-03-29T01:30:00Z"),
  );
  assert.equal(
    nextDueAt({ ...london, time: "01:30" }, at("2026-10-24T12:00:00Z")),
    at("2026-10-25T00:30:00Z"),
  );
  assert.equal(
    nextDueAt({ ...london, time: "01:30" }, at("2026-10-25T00:30:00Z")),
    at("2026-10-26T01:30:00Z"),
  );
  // Weekdays only: Friday evening's next run is Monday morning.
  assert.equal(
    nextDueAt(
      {
        time: "09:15",
        days: ["mon", "tue", "wed", "thu", "fri"],
        timeZone: "America/New_York",
      },
      at("2026-12-04T23:00:00Z"),
    ),
    at("2026-12-07T14:15:00Z"),
  );
});

test("each due time creates one root task; times missed asleep or stopped make one late run", async (t) => {
  const h = harness(t);
  h.clock.now = at("2026-03-27T06:00:00Z");
  let { service, api } = await h.start();
  await pausedProject(api, service);
  const profileId = randomUUID();
  service.domain().execute({
    type: "profile.create",
    actor: "operator",
    key: randomUUID(),
    profileId,
    name: "Morning",
    instructions: "Summarise",
    capabilities: "Notes",
  });
  const scheduleId = randomUUID();
  const create = {
    type: "schedule.create" as const,
    key: randomUUID(),
    projectId,
    scheduleId,
    name: "Morning summary",
    instructions: "Summarise overnight mail",
    agentProfileId: profileId,
    timing: {
      time: "07:00",
      days: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const,
      timeZone: "Europe/London",
    },
  };
  // The agent must be the default or a permitted agent of the project.
  await assert.rejects(
    api.execute({
      ...create,
      timing: { ...create.timing, days: [...create.timing.days] },
    }),
    (error) => error instanceof OperatorApiError && error.status === 403,
  );
  await api.execute({
    type: "permitted-agents.configure",
    key: randomUUID(),
    projectId,
    expectedVersion: service.domain().permittedAgents(projectId).version,
    candidateProfileIds: [profileId],
  });
  const receipt = await api.execute({
    ...create,
    key: randomUUID(),
    timing: { ...create.timing, days: [...create.timing.days] },
  });
  assert.deepEqual(receipt, {
    kind: "schedule",
    key: receipt.key,
    recorded: true,
    scheduleId,
    projectId,
    version: 1,
    state: "active",
  });
  h.tick();
  assert.deepEqual(runs(service), []);

  // On time: one task, with the schedule's agent and instructions, as a root task.
  h.clock.now = at("2026-03-27T07:00:20Z");
  h.tick();
  h.tick();
  assert.deepEqual(runs(service), [
    ["Morning summary", "2026-03-27T07:00:00.000Z", false],
  ]);
  const [first] = service.domain().tasks(projectId);
  assert.ok(first);
  const firstId = String(first.id);
  assert.equal(first.outcome, "Summarise overnight mail");
  assert.equal(first.ready, 1);
  assert.equal(
    service
      .domain()
      .leadBindings()
      .find((b) => b.taskId === firstId)?.profileId,
    profileId,
  );
  assert.equal(service.domain().rootTaskOf(firstId), firstId);
  assert.deepEqual((await api.readTask(firstId)).data.scheduledRun, {
    scheduleId,
    dueAt: at("2026-03-27T07:00:00Z"),
    late: false,
  });

  // Asleep from Friday to Monday morning: three missed times make one late run.
  h.clock.now = at("2026-03-30T09:00:00Z");
  h.tick();
  assert.deepEqual(runs(service).slice(1), [
    ["Morning summary", "2026-03-28T07:00:00.000Z", true],
  ]);
  const [read] = (await api.readSchedules()).data.schedules;
  assert.equal(read?.nextDueAt, at("2026-03-31T06:00:00Z"));
  assert.equal(read?.agent?.name, "Morning");

  // Stopped through Tuesday's and Wednesday's times: the restart makes one late run.
  await h.stop();
  h.clock.now = at("2026-04-01T08:00:00Z");
  ({ service, api } = await h.start());
  assert.deepEqual(runs(service).slice(2), [
    ["Morning summary", "2026-03-31T06:00:00.000Z", true],
  ]);

  // Paused: due times pass without a run, and resuming owes only later ones.
  const version = async () =>
    (await api.readSchedules()).data.schedules[0]?.version ?? 0;
  const paused = await api.execute({
    type: "schedule.configure",
    key: randomUUID(),
    projectId,
    scheduleId,
    expectedVersion: await version(),
    paused: true,
  });
  assert.equal(paused.kind === "schedule" && paused.state, "paused");
  assert.equal((await api.readSchedules()).data.schedules[0]?.nextDueAt, null);
  h.clock.now = at("2026-04-03T08:00:00Z");
  h.tick();
  await api.execute({
    type: "schedule.configure",
    key: randomUUID(),
    projectId,
    scheduleId,
    expectedVersion: await version(),
    paused: false,
  });
  h.tick();
  assert.equal(runs(service).length, 3);
  assert.equal(
    (await api.readSchedules()).data.schedules[0]?.nextDueAt,
    at("2026-04-04T06:00:00Z"),
  );

  // Edited to weekdays at 08:30: Saturday's time no longer runs.
  await api.execute({
    type: "schedule.configure",
    key: randomUUID(),
    projectId,
    scheduleId,
    expectedVersion: await version(),
    name: "Weekday summary",
    timing: {
      time: "08:30",
      days: ["mon", "tue", "wed", "thu", "fri"],
      timeZone: "Europe/London",
    },
  });
  h.tick();
  h.clock.now = at("2026-04-06T07:30:10Z");
  h.tick();
  assert.deepEqual(runs(service).slice(3), [
    ["Weekday summary", "2026-04-06T07:30:00.000Z", false],
  ]);

  // Deleting the schedule keeps the tasks it created.
  const deleted = await api.execute({
    type: "schedule.delete",
    key: randomUUID(),
    projectId,
    scheduleId,
    expectedVersion: await version(),
  });
  assert.equal(deleted.kind === "schedule" && deleted.state, "deleted");
  assert.deepEqual((await api.readSchedules()).data.schedules, []);
  h.clock.now = at("2026-04-07T07:30:10Z");
  h.tick();
  assert.equal(runs(service).length, 4);
  assert.equal(
    (await api.readTask(firstId)).data.scheduledRun?.scheduleId,
    scheduleId,
  );
});

test("schedules due in one pass each create one task, on time and after a restart, and a broken one stops no other", async (t) => {
  const h = harness(t);
  h.clock.now = at("2026-05-04T06:00:00Z");
  let { service, api } = await h.start();
  await pausedProject(api, service);
  const create = (name: string) =>
    api.execute({
      type: "schedule.create",
      key: randomUUID(),
      projectId,
      scheduleId: randomUUID(),
      name,
      instructions: `Run ${name}`,
      agentProfileId: null,
      timing: {
        time: "07:00",
        days: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"],
        timeZone: "UTC",
      },
    });
  for (const name of ["A", "B", "C"]) await create(name);
  h.tick();
  const counts = () => {
    const c: Record<string, number> = {};
    for (const [title] of runs(service))
      c[String(title)] = (c[String(title)] ?? 0) + 1;
    return c;
  };

  // Each run's wake settles before counting, as a nested pass would run then.
  const settle = () => new Promise((done) => setTimeout(done, 50));
  h.clock.now = at("2026-05-04T07:00:05Z");
  h.tick();
  await settle();
  assert.deepEqual(counts(), { A: 1, B: 1, C: 1 });

  await h.stop();
  h.clock.now = at("2026-05-06T09:00:00Z");
  ({ service, api } = await h.start());
  await settle();
  assert.deepEqual(counts(), { A: 2, B: 2, C: 2 });

  // A row that no longer parses is reported and skipped; the others run and the service stays up.
  const b = service
    .domain()
    .schedules()
    .list()
    .find((s) => s.name === "B");
  databaseOf(service)
    .prepare("UPDATE schedules SET timing = '{' WHERE id = ?")
    .run(b?.id ?? "");
  h.clock.now = at("2026-05-07T07:00:05Z");
  h.tick();
  await settle();
  assert.deepEqual(counts(), { A: 3, B: 2, C: 3 });
  await create("D");
  assert.equal(service.domain().schedules().ids().length, 4);
});
