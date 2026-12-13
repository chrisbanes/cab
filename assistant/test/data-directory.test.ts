import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PasswordAuth } from "../server/auth.js";
import { AssistantService } from "../server/service.js";
import { createFixture, fakeCodex, runsOf, until } from "./fixtures.js";

const cli = fileURLToPath(new URL("../server/cli.js", import.meta.url));
const serviceModule = new URL("../server/service.js", import.meta.url).href;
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

test("of two services opening one data directory, only one serves it", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "cab-assistant-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const opened = await Promise.allSettled([
    AssistantService.open({ dataDir }),
    AssistantService.open({ dataDir }),
  ]);
  const served = opened.filter((o) => o.status === "fulfilled");
  assert.equal(served.length, 1);
  await served[0]!.value.close();
});

test("a data directory held by a killed service can be served again", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "cab-assistant-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const holder = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { AssistantService } = await import(${JSON.stringify(serviceModule)});
await AssistantService.open({ dataDir: ${JSON.stringify(dataDir)} });
console.log("held");
setInterval(() => {}, 1000);`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  t.after(() => holder.kill("SIGKILL"));
  await once(holder.stdout, "data");
  await assert.rejects(
    AssistantService.open({ dataDir }),
    /Another cab-assistant/,
  );
  holder.kill("SIGKILL");
  await once(holder, "exit");
  const service = await AssistantService.open({ dataDir });
  await service.close();
});

test("a serve that cannot bind its port changes no run, starts no agent and leaves the directory free", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "cab-assistant-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await PasswordAuth.initialize(join(dataDir, "auth.json"), "correct horse");
  // A task waiting for an agent: recovery would start it.
  const seeded = await AssistantService.open({ dataDir });
  seeded.start();
  await seeded.assistant.start(
    { commandId: randomUUID(), text: "Plan the trip" },
    seeded.access(),
  );
  await seeded.close();
  const fake = await fakeCodex(t, "");
  const bin = join(dataDir, "bin");
  await mkdir(bin);
  await symlink(fake.executable, join(bin, "codex"));
  await writeFile(
    join(dataDir, "config.json"),
    JSON.stringify({ agent: { runtime: "codex" } }),
  );
  const occupied = createServer();
  occupied.listen(0, "127.0.0.1");
  await once(occupied, "listening");
  t.after(() => occupied.close());
  const { port } = occupied.address() as { port: number };

  await assert.rejects(
    run(
      process.execPath,
      [cli, "serve", "--data-dir", dataDir, "--port", String(port)],
      {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      },
    ),
    /EADDRINUSE/,
  );
  assert.deepEqual(fake.received(), []);
  const service = await AssistantService.open({ dataDir });
  t.after(() => service.close());
  assert.equal(
    (
      service.db.prepare("SELECT COUNT(*) AS n FROM runs").get() as {
        n: number;
      }
    ).n,
    0,
  );
});
