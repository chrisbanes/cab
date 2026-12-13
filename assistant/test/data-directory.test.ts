import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AssistantService } from "../server/service.js";
import { createFixture, runsOf, until } from "./fixtures.js";

const cli = fileURLToPath(new URL("../server/cli.js", import.meta.url));
const run = promisify(execFile);

test("a second service on a data directory is refused while the first serves it", async (t) => {
  const fixture = await createFixture(t);
  await assert.rejects(
    AssistantService.open({ dataDir: fixture.dataDir }),
    /Another cab-assistant/,
  );
  // Closing releases the directory, as a restart does.
  await fixture.reopen();
});

test("credential commands leave the serving service's runs alone", async (t) => {
  const fixture = await createFixture(t);
  const { response } = await fixture.service.assistant.start(
    { commandId: randomUUID(), text: "Plan the trip" },
    fixture.service.access(),
  );
  const taskId = response.thread.tasks[0]!.id;
  await until(() => fixture.runtime.turns === 1);
  const before = fixture.db
    .prepare("SELECT id, state FROM runs")
    .all()
    .map((row) => ({ ...row }));
  const issued = await run(process.execPath, [
    cli,
    "credential",
    "issue",
    "--data-dir",
    fixture.dataDir,
    "--name",
    "phone",
    "--scope",
    "read",
  ]);
  assert.match(issued.stdout, /^ens_/);
  assert.deepEqual(
    fixture.db
      .prepare("SELECT id, state FROM runs")
      .all()
      .map((row) => ({ ...row })),
    before,
  );
  assert.equal(runsOf(fixture, taskId).length, 1);
  assert.equal(fixture.runtime.turns, 1);
  // The serving service still takes the new credential.
  assert.ok(fixture.service.credentials.verify(issued.stdout.trim()));
});
