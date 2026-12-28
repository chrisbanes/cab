import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PasswordAuth } from "../server/auth.js";
import { migrations, openDatabase, schemaVersion } from "../server/db.js";
import { AssistantService } from "../server/service.js";
import {
  cleanup,
  createFixture,
  fakeCodex,
  runsOf,
  until,
} from "./fixtures.js";

const cli = fileURLToPath(new URL("../server/cli.js", import.meta.url));
const serviceModule = new URL("../server/service.js", import.meta.url).href;
const run = promisify(execFile);

/** A data directory whose database is at schema `level`, holding one thread titled "Kept". */
async function olderDatabase(
  t: TestContext,
  level: number,
  prepare = "",
): Promise<{ dataDir: string; file: string }> {
  const dataDir = await mkdtemp(join(tmpdir(), "cab-assistant-"));
  cleanup(t, () => rm(dataDir, { recursive: true, force: true }));
  const file = join(dataDir, "assistant.sqlite");
  const old = new DatabaseSync(file);
  for (const migration of migrations.slice(0, level)) old.exec(migration);
  old.exec(`INSERT INTO threads (id, title, createdAt) VALUES ('${randomUUID()}', 'Kept', 1);
    ${prepare}
    PRAGMA user_version = ${level};`);
  old.close();
  return { dataDir, file };
}

/** The database's schema version and thread titles, read without migrating it. */
function contents(file: string): { version: number; titles: unknown[] } {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return {
      version: db.prepare("PRAGMA user_version").get()!.user_version as number,
      titles: db
        .prepare("SELECT title FROM threads")
        .all()
        .map((row) => row.title),
    };
  } finally {
    db.close();
  }
}

/** Asserts `dataDir` holds exactly one complete snapshot of `level`, and returns its path. */
async function assertSnapshot(dataDir: string, level: number): Promise<string> {
  const names = (await readdir(join(dataDir, "snapshots"))).filter(
    (name) => !name.endsWith(".partial"),
  );
  assert.equal(names.length, 1);
  assert.equal((await stat(join(dataDir, "snapshots"))).mode & 0o777, 0o700);
  assert.match(
    names[0]!,
    new RegExp(`^assistant-${level}-to-${schemaVersion}-[0-9TZ.-]+\\.sqlite$`),
  );
  const file = join(dataDir, "snapshots", names[0]!);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.deepEqual(
      db
        .prepare("PRAGMA integrity_check")
        .all()
        .map((row) => row.integrity_check),
      ["ok"],
    );
  } finally {
    db.close();
  }
  assert.deepEqual(contents(file), { version: level, titles: ["Kept"] });
  return file;
}

for (const level of [1, schemaVersion - 1])
  test(`opening a database at schema ${level} snapshots it before migrating`, async (t) => {
    const { dataDir, file } = await olderDatabase(t, level);
    openDatabase(file).close();
    // Nothing else, no `.partial` included, is left in the directory.
    const snapshot = await assertSnapshot(dataDir, level);
    assert.deepEqual(await readdir(join(dataDir, "snapshots")), [
      basename(snapshot),
    ]);
    assert.deepEqual(contents(file), {
      version: schemaVersion,
      titles: ["Kept"],
    });
  });

test("a database whose snapshot cannot be written is not migrated", async (t) => {
  const { dataDir, file } = await olderDatabase(t, schemaVersion - 1);
  // A file where the directory belongs blocks the snapshot even for root.
  await writeFile(join(dataDir, "snapshots"), "");
  assert.throws(
    () => openDatabase(file),
    (error: Error) =>
      /Could not snapshot assistant\.sqlite into .*snapshots before migrating it from schema \d+ to \d+, so it was not migrated: .*snapshots is not a directory\. Move it aside/.test(
        error.message,
      ) && error.cause instanceof Error,
  );
  assert.deepEqual(contents(file), {
    version: schemaVersion - 1,
    titles: ["Kept"],
  });
});

test("a database whose snapshot fails its integrity check is not migrated", async (t) => {
  const level = schemaVersion - 1;
  const { dataDir, file } = await olderDatabase(
    t,
    level,
    "CREATE TABLE damaged (a TEXT); INSERT INTO damaged VALUES (NULL);",
  );
  // Declare the column NOT NULL after the fact: the copy carries the violating row.
  const damage = new DatabaseSync(file, { defensive: false });
  damage.exec(`PRAGMA writable_schema = ON;
    UPDATE sqlite_schema SET sql = 'CREATE TABLE damaged (a TEXT NOT NULL)'
      WHERE name = 'damaged';`);
  damage.close();
  assert.throws(
    () => openDatabase(file),
    /failed its integrity check, so assistant\.sqlite is likely damaged\. Check it/,
  );
  assert.deepEqual(contents(file), { version: level, titles: ["Kept"] });
  // Only the unverified copy is there, never under a snapshot's name.
  const names = await readdir(join(dataDir, "snapshots"));
  assert.equal(names.length, 1);
  assert.match(names[0]!, /\.sqlite\.partial$/);
});

test("a snapshot directory that is a symbolic link is refused, writing nothing through it", async (t) => {
  const level = schemaVersion - 1;
  const { dataDir, file } = await olderDatabase(t, level);
  const elsewhere = await mkdtemp(join(tmpdir(), "cab-assistant-elsewhere-"));
  cleanup(t, () => rm(elsewhere, { recursive: true, force: true }));
  await symlink(elsewhere, join(dataDir, "snapshots"));
  assert.throws(
    () => openDatabase(file),
    /snapshots is a symbolic link\. Replace it with a directory/,
  );
  assert.deepEqual(await readdir(elsewhere), []);
  assert.deepEqual(contents(file), { version: level, titles: ["Kept"] });
});

test("a migration that fails leaves the database at its old schema, with its snapshot", async (t) => {
  // A later pending migration creates `watches`; an earlier one succeeds first.
  const { dataDir, file } = await olderDatabase(
    t,
    1,
    "CREATE TABLE watches (id TEXT);",
  );
  assert.throws(() => openDatabase(file), /already exists/);
  assert.deepEqual(contents(file), { version: 1, titles: ["Kept"] });
  await assertSnapshot(dataDir, 1);
});

test("an interrupted snapshot left behind does not stop the next one", async (t) => {
  const { dataDir, file } = await olderDatabase(t, schemaVersion - 1);
  const stale = join(
    dataDir,
    "snapshots",
    `assistant-${schemaVersion - 1}-to-${schemaVersion}-old.sqlite.partial`,
  );
  await mkdir(join(dataDir, "snapshots"), { mode: 0o700 });
  await writeFile(stale, "torn");
  openDatabase(file).close();
  await assertSnapshot(dataDir, schemaVersion - 1);
  assert.equal(await readFile(stale, "utf8"), "torn");
  assert.equal(contents(file).version, schemaVersion);
});

test("a fresh or current database takes no snapshot", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "cab-assistant-"));
  cleanup(t, () => rm(dataDir, { recursive: true, force: true }));
  const file = join(dataDir, "assistant.sqlite");
  openDatabase(file).close();
  openDatabase(file).close();
  assert.equal(contents(file).version, schemaVersion);
  assert.ok(!(await readdir(dataDir)).includes("snapshots"));
});

test("a credential command snapshots an older database before migrating it", async (t) => {
  const { dataDir, file } = await olderDatabase(t, schemaVersion - 1);
  const issued = await run(process.execPath, [
    cli,
    "credential",
    "issue",
    "--data-dir",
    dataDir,
    "--name",
    "phone",
    "--scope",
    "read",
  ]);
  assert.match(issued.stdout, /^ens_/);
  await assertSnapshot(dataDir, schemaVersion - 1);
  assert.deepEqual(contents(file), {
    version: schemaVersion,
    titles: ["Kept"],
  });
});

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

test("a credential command that must migrate is refused while a service holds the directory", async (t) => {
  const fixture = await createFixture(t);
  fixture.db.exec(`PRAGMA user_version = ${schemaVersion - 1}`);
  await assert.rejects(
    run(process.execPath, [
      cli,
      "credential",
      "issue",
      "--data-dir",
      fixture.dataDir,
      "--name",
      "phone",
      "--scope",
      "read",
    ]),
    (error: { code?: number; stderr?: string }) =>
      error.code === 1 && /restart the service/.test(error.stderr ?? ""),
  );
  const row = fixture.db.prepare("PRAGMA user_version").get() as {
    user_version: number;
  };
  assert.equal(row.user_version, schemaVersion - 1);
});

test("a credential command migrates a pending schema under the lock when no service runs", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "cab-assistant-"));
  cleanup(t, () => rm(dataDir, { recursive: true, force: true }));
  const issued = await run(process.execPath, [
    cli,
    "credential",
    "issue",
    "--data-dir",
    dataDir,
    "--name",
    "phone",
    "--scope",
    "read",
  ]);
  assert.match(issued.stdout, /^ens_/);
  const check = new DatabaseSync(join(dataDir, "assistant.sqlite"));
  const row = check.prepare("PRAGMA user_version").get() as {
    user_version: number;
  };
  check.close();
  assert.equal(row.user_version, schemaVersion);
  // The lock was released.
  const service = await AssistantService.open({ dataDir });
  cleanup(t, () => service.close());
  assert.ok(service.credentials.verify(issued.stdout.trim()));
});

test("of two services opening one data directory, only one serves it", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "cab-assistant-"));
  cleanup(t, () => rm(dataDir, { recursive: true, force: true }));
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
  cleanup(t, () => rm(dataDir, { recursive: true, force: true }));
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
  cleanup(t, () => holder.kill("SIGKILL"));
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
  cleanup(t, () => rm(dataDir, { recursive: true, force: true }));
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
  cleanup(t, () => occupied.close());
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
  cleanup(t, () => service.close());
  assert.equal(
    (
      service.db.prepare("SELECT COUNT(*) AS n FROM runs").get() as {
        n: number;
      }
    ).n,
    0,
  );
});
