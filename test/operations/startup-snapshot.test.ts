import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { CoordinationStore } from "../../src/core/coordination.js";
import { DomainStore } from "../../src/core/domain.js";
import { builtInProject } from "../../src/core/project-names.js";
import { widenCheck } from "../../src/core/store.js";
import type { Runtime } from "../../src/standalone/codex.js";
import { StandaloneDataDirectory } from "../../src/standalone/data-directory.js";
import {
  createSnapshot,
  restoreSnapshot,
  verifySnapshot,
} from "../../src/standalone/operations.js";
import { StandaloneService } from "../../src/standalone/service.js";
import {
  MIGRATION_LEVEL,
  readStartupState,
  type StartupFaultPoint,
} from "../../src/standalone/startup-snapshot.js";
import { tmpdir } from "../fixtures/temp.js";

const stubRuntime = () =>
  ({
    async start() {},
    async stop() {},
    onUnexpectedRequest() {},
  }) as unknown as Runtime;

type Fault = (point: StartupFaultPoint) => void;

function layout() {
  const root = mkdtempSync(join(tmpdir(), "cab-startup-snapshot-"));
  return {
    root,
    data: join(root, "data"),
    snapshots: join(root, "snapshots"),
    statePath: join(root, "data", "startup-state.json"),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** Levels the tests start at; the service applies `level` as if it were this build's. */
const PRIOR = 1;
const NEXT = 2;

async function run(data: string, level = MIGRATION_LEVEL, fault?: Fault) {
  const service = new StandaloneService(data, stubRuntime, undefined, {
    startupSnapshot: { level, ...(fault ? { fault } : {}) },
  });
  await service.start();
  await service.stop();
}

/** Start and stop at `from`, then remove tables that a later startup recreates. */
async function olderDatabase(data: string, from = PRIOR) {
  await run(data, from);
  const db = new DatabaseSync(join(data, "standalone.sqlite"));
  db.exec("DROP TABLE status_mappings; DROP TABLE project_repository_links");
  db.close();
}

/** The level a completed startup recorded in the database; undefined without the table. */
function recordedLevel(data: string): number | undefined {
  const db = new DatabaseSync(join(data, "standalone.sqlite"), {
    readOnly: true,
  });
  try {
    return (
      db.prepare("SELECT level FROM startup_migration_level").get() as
        | { level: number }
        | undefined
    )?.level;
  } finally {
    db.close();
  }
}

/** user_version, the schema text and every table's row count. */
function schemaState(data: string) {
  const db = new DatabaseSync(join(data, "standalone.sqlite"), {
    readOnly: true,
  });
  try {
    const master = db
      .prepare(
        "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
      )
      .all() as Array<{ type: string; name: string; sql: string | null }>;
    return JSON.stringify({
      version: db.prepare("PRAGMA user_version").get(),
      master,
      counts: master
        .filter((row) => row.type === "table")
        .map(
          (row) =>
            db.prepare(`SELECT count(*) AS n FROM "${row.name}"`).get()?.n,
        ),
    });
  } finally {
    db.close();
  }
}

const refusal = (code: string) => (error: Error & { code?: string }) => {
  assert.equal(error.code, code);
  return true;
};

const startupSnapshots = (snapshots: string) =>
  existsSync(snapshots) ? readdirSync(snapshots).sort() : [];

test("startup refuses while another process owns the data directory and changes nothing", async () => {
  const dirs = layout();
  try {
    await olderDatabase(dirs.data);
    const before = schemaState(dirs.data);
    const owner = StandaloneDataDirectory.openExclusive(dirs.data);
    try {
      await assert.rejects(run(dirs.data, NEXT), /already owned/);
    } finally {
      owner.close();
    }
    assert.deepEqual(startupSnapshots(dirs.snapshots), []);
    assert.equal(schemaState(dirs.data), before);

    const running = new StandaloneService(dirs.data, stubRuntime, undefined, {
      startupSnapshot: { level: NEXT },
    });
    await running.start();
    try {
      await assert.rejects(
        createSnapshot(dirs.data, join(dirs.root, "manual")),
        /already owned/,
      );
    } finally {
      await running.stop();
    }
  } finally {
    dirs.cleanup();
  }
});

test("pending migrations are snapshotted and verified before they run, whatever the package version", async () => {
  const dirs = layout();
  try {
    await olderDatabase(dirs.data);
    assert.equal(recordedLevel(dirs.data), PRIOR);
    await run(dirs.data, NEXT);

    const [name, ...others] = startupSnapshots(dirs.snapshots);
    assert.equal(others.length, 0);
    assert.match(name ?? "", /^startup\.1-to-2\.\d{8}T\d{9}Z-[0-9a-f]{4}$/);
    const path = join(dirs.snapshots, name as string);
    await verifySnapshot(path);
    const snapshotDb = new DatabaseSync(join(path, "standalone.sqlite"), {
      readOnly: true,
    });
    assert.equal(
      snapshotDb
        .prepare(
          "SELECT count(*) AS n FROM sqlite_master WHERE name IN ('status_mappings', 'project_repository_links')",
        )
        .get()?.n,
      0,
    );
    snapshotDb.close();
    assert.match(schemaState(dirs.data), /status_mappings/);
    assert.match(schemaState(dirs.data), /project_repository_links/);
    assert.equal(recordedLevel(dirs.data), NEXT);
    const state = readStartupState(dirs.data);
    assert.equal(state?.format, "cab-startup-state-v2");
    assert.equal(state?.snapshot?.path, path);
    assert.equal(state?.snapshot?.from, PRIOR);
    assert.equal(state?.snapshot?.to, NEXT);
  } finally {
    dirs.cleanup();
  }
});

test("a database from before shared task comments is snapshotted without their tables, then gains them", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, MIGRATION_LEVEL - 1);
    const db = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    db.exec(
      "DROP TABLE coordination_task_comment_deliveries; DROP TABLE coordination_task_comments",
    );
    db.close();
    await run(dirs.data);

    const [name, ...others] = startupSnapshots(dirs.snapshots);
    assert.equal(others.length, 0);
    const path = join(dirs.snapshots, name as string);
    await verifySnapshot(path);
    const tables = (file: string) => {
      const database = new DatabaseSync(file, { readOnly: true });
      try {
        return database
          .prepare(
            "SELECT name FROM sqlite_master WHERE name LIKE 'coordination_task_comment%' AND type = 'table' ORDER BY name",
          )
          .all()
          .map((row) => row.name);
      } finally {
        database.close();
      }
    };
    assert.deepEqual(tables(join(path, "standalone.sqlite")), []);
    assert.deepEqual(tables(join(dirs.data, "standalone.sqlite")), [
      "coordination_task_comment_deliveries",
      "coordination_task_comments",
    ]);
    assert.equal(recordedLevel(dirs.data), MIGRATION_LEVEL);
  } finally {
    dirs.cleanup();
  }
});

test("the deletion migration snapshots level 12 without tombstones and preserves private exclusions", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 12);
    const db = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    db.exec("DROP TABLE project_tombstones");
    db.prepare(
      "INSERT INTO deleted_project_redaction_values (value) VALUES (?)",
    ).run("retained-migration-private-value");
    db.close();
    await run(dirs.data);
    const names = startupSnapshots(dirs.snapshots);
    assert.equal(names.length, 1);
    const snapshot = join(dirs.snapshots, names[0]!);
    await verifySnapshot(snapshot);
    const inspect = (file: string) => {
      const database = new DatabaseSync(file, { readOnly: true });
      try {
        return {
          tombstone: database
            .prepare(
              "SELECT name FROM sqlite_schema WHERE type='table' AND name='project_tombstones'",
            )
            .get()?.name,
          values: database
            .prepare(
              "SELECT value FROM deleted_project_redaction_values ORDER BY value",
            )
            .all()
            .map((row) => row.value),
        };
      } finally {
        database.close();
      }
    };
    const before = inspect(join(snapshot, "standalone.sqlite")),
      after = inspect(join(dirs.data, "standalone.sqlite"));
    assert.equal(before.tombstone, undefined);
    assert.equal(after.tombstone, "project_tombstones");
    assert.deepEqual(before.values, ["retained-migration-private-value"]);
    assert.deepEqual(after.values, before.values);
    assert.equal(readStartupState(dirs.data)?.snapshot?.from, 12);
    assert.equal(readStartupState(dirs.data)?.snapshot?.to, MIGRATION_LEVEL);
    assert.equal(recordedLevel(dirs.data), MIGRATION_LEVEL);
  } finally {
    dirs.cleanup();
  }
});

test("the snapshot taken before the issue.status strip keeps the grants the migration deletes", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, MIGRATION_LEVEL - 1);
    const policy = (grants: unknown[]) =>
      JSON.stringify({
        mode: "reviewable-pr",
        credentialRef: null,
        grants,
        requiredChecks: [],
        repositories: [],
      });
    const comment = {
      action: "issue.comment",
      repositoryId: "J1",
      mode: "allow",
    };
    const status = {
      action: "issue.status",
      repositoryId: "J1",
      mode: "allow",
      statusIds: ["10003"],
    };
    const seeded = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    seeded.exec("PRAGMA foreign_keys = OFF");
    seeded
      .prepare("INSERT INTO delivery_policies VALUES (?, ?, ?)")
      .run("project-1", 5, policy([comment, status]));
    seeded.close();
    await run(dirs.data);

    const [name, ...others] = startupSnapshots(dirs.snapshots);
    assert.equal(others.length, 0);
    const path = join(dirs.snapshots, name as string);
    await verifySnapshot(path);
    const grants = (file: string) => {
      const database = new DatabaseSync(file, { readOnly: true });
      try {
        const row = database
          .prepare("SELECT version, policyJson FROM delivery_policies")
          .get() as { version: number; policyJson: string };
        return {
          version: row.version,
          grants: JSON.parse(row.policyJson).grants,
        };
      } finally {
        database.close();
      }
    };
    assert.deepEqual(grants(join(path, "standalone.sqlite")), {
      version: 5,
      grants: [comment, status],
    });
    assert.deepEqual(grants(join(dirs.data, "standalone.sqlite")), {
      version: 5,
      grants: [comment],
    });
  } finally {
    dirs.cleanup();
  }
});

test("a start with no pending migrations takes no snapshot and keeps the recorded one", async () => {
  const dirs = layout();
  try {
    await olderDatabase(dirs.data);
    await run(dirs.data, NEXT);
    const [taken] = startupSnapshots(dirs.snapshots);
    const recorded = readStartupState(dirs.data);
    assert.ok(recorded?.snapshot);

    await run(dirs.data, NEXT);
    await run(dirs.data, NEXT);
    assert.deepEqual(startupSnapshots(dirs.snapshots), [taken]);
    assert.deepEqual(readStartupState(dirs.data), recorded);

    const fresh = layout();
    try {
      await run(fresh.data);
      await run(fresh.data);
      assert.deepEqual(startupSnapshots(fresh.snapshots), []);
      assert.equal(recordedLevel(fresh.data), MIGRATION_LEVEL);
      // Nothing to protect or remember: no state file.
      assert.equal(readStartupState(fresh.data), undefined);
    } finally {
      fresh.cleanup();
    }
  } finally {
    dirs.cleanup();
  }
});

test("data from before levels were recorded is level 0 and is snapshotted once", async () => {
  const dirs = layout();
  try {
    await run(dirs.data);
    const db = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    db.exec("DROP TABLE startup_migration_level");
    db.close();

    await run(dirs.data);
    const [name, ...others] = startupSnapshots(dirs.snapshots);
    assert.equal(others.length, 0);
    assert.match(
      name ?? "",
      new RegExp(`^startup\\.0-to-${MIGRATION_LEVEL}\\.`),
    );
    assert.equal(recordedLevel(dirs.data), MIGRATION_LEVEL);

    await run(dirs.data);
    assert.deepEqual(startupSnapshots(dirs.snapshots), [name]);
  } finally {
    dirs.cleanup();
  }
});

test("a directory restored from a snapshot already at the current level takes no snapshot", async () => {
  const dirs = layout();
  try {
    await run(dirs.data);
    const manual = join(dirs.root, "manual");
    await createSnapshot(dirs.data, manual);
    const restored = join(dirs.root, "restored");
    await restoreSnapshot(manual, restored);
    assert.equal(existsSync(join(restored, "startup-state.json")), false);

    await run(restored);
    assert.deepEqual(startupSnapshots(dirs.snapshots), []);
    assert.equal(recordedLevel(restored), MIGRATION_LEVEL);

    // A snapshot from before the migration is behind this build, so it is still protected.
    const behind = join(dirs.root, "behind");
    await olderDatabase(behind);
    const old = join(dirs.root, "old");
    await createSnapshot(behind, old);
    const oldRestored = join(dirs.root, "old-restored");
    await restoreSnapshot(old, oldRestored);
    await run(oldRestored, NEXT);
    assert.equal(
      startupSnapshots(dirs.snapshots).filter((name) =>
        name.startsWith("startup.1-to-2."),
      ).length,
      1,
    );
  } finally {
    dirs.cleanup();
  }
});

for (const [name, point, message] of [
  ["creation", "before-snapshot-commit", /injected creation/],
  ["verification", "before-startup-snapshot-verification", /createdAt/],
] as const) {
  test(`a failed snapshot ${name} refuses startup with the database unmigrated`, async () => {
    const dirs = layout();
    try {
      await olderDatabase(dirs.data);
      const schema = schemaState(dirs.data);
      await assert.rejects(
        run(dirs.data, NEXT, (stage) => {
          if (stage !== point) return;
          if (point === "before-snapshot-commit")
            throw new Error("injected creation failure");
          const [created] = startupSnapshots(dirs.snapshots);
          writeFileSync(
            join(dirs.snapshots, created as string, "manifest.json"),
            "{}",
          );
        }),
        (error: Error & { code?: string; cause?: Error }) => {
          assert.equal(error.code, "startup-snapshot-failed");
          assert.match(error.cause?.message ?? "", message);
          return true;
        },
      );
      assert.equal(schemaState(dirs.data), schema);
      assert.equal(existsSync(dirs.statePath), false);
    } finally {
      dirs.cleanup();
    }
  });
}

test("a start after an interrupted snapshot takes a new one and leaves the partial untouched", async () => {
  const dirs = layout();
  try {
    await olderDatabase(dirs.data);
    await assert.rejects(
      run(dirs.data, NEXT, (stage) => {
        if (stage === "before-snapshot-commit") throw new Error("interrupted");
      }),
      /could not be taken and verified/,
    );
    const [partial] = startupSnapshots(dirs.snapshots);
    assert.deepEqual(readdirSync(join(dirs.snapshots, partial as string)), [
      "standalone.sqlite",
    ]);

    await run(dirs.data, NEXT);
    const names = startupSnapshots(dirs.snapshots);
    assert.equal(names.length, 2);
    // The completed upgrade's snapshot stays recorded across later restarts.
    const completed = readStartupState(dirs.data)?.snapshot;
    assert.ok(completed);
    await run(dirs.data, NEXT);
    assert.deepEqual(readStartupState(dirs.data)?.snapshot, completed);
    assert.deepEqual(readdirSync(join(dirs.snapshots, partial as string)), [
      "standalone.sqlite",
    ]);
    const recorded = readStartupState(dirs.data)?.snapshot?.path;
    assert.notEqual(recorded, join(dirs.snapshots, partial as string));
    await verifySnapshot(recorded as string);
  } finally {
    dirs.cleanup();
  }
});

test("repeated starts reuse a verified snapshot and take no duplicate", async () => {
  const dirs = layout();
  try {
    await olderDatabase(dirs.data);
    await assert.rejects(
      run(dirs.data, NEXT, (stage) => {
        if (stage === "after-startup-snapshot-record")
          throw new Error("failed after the snapshot");
      }),
      /failed after the snapshot/,
    );
    // Level and state record a completed start only: the interrupted one left the old level.
    assert.equal(recordedLevel(dirs.data), PRIOR);
    assert.equal(startupSnapshots(dirs.snapshots).length, 1);

    await run(dirs.data, NEXT);
    assert.equal(startupSnapshots(dirs.snapshots).length, 1);
    assert.equal(recordedLevel(dirs.data), NEXT);
    await run(dirs.data, NEXT);
    assert.equal(startupSnapshots(dirs.snapshots).length, 1);
  } finally {
    dirs.cleanup();
  }
});

test("a database at a higher migration level or schema version is refused without writing", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, NEXT);
    const database = join(dirs.data, "standalone.sqlite");
    const bytes = readFileSync(database);
    const schema = schemaState(dirs.data);
    // schemaState's read-only connection leaves these; a refused start must not add them.
    for (const suffix of ["-wal", "-shm"])
      rmSync(`${database}${suffix}`, { force: true });
    await assert.rejects(
      run(dirs.data, PRIOR),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, "startup-schema-newer");
        assert.match(error.message, /migration level 2, newer than the 1/);
        return true;
      },
    );
    assert.deepEqual(readFileSync(database), bytes);
    for (const suffix of ["-wal", "-shm"])
      assert.equal(existsSync(`${database}${suffix}`), false, suffix);
    assert.equal(schemaState(dirs.data), schema);
    assert.equal(existsSync(dirs.statePath), false);
    assert.deepEqual(startupSnapshots(dirs.snapshots), []);

    const db = new DatabaseSync(database);
    db.exec("PRAGMA user_version = 7");
    db.close();
    const newerSchema = readFileSync(database);
    await assert.rejects(
      run(dirs.data, 3),
      /schema 7 is newer than supported schema 6/,
    );
    assert.deepEqual(readFileSync(database), newerSchema);
    assert.equal(existsSync(`${database}-wal`), false);
    assert.equal(existsSync(dirs.statePath), false);
    assert.deepEqual(startupSnapshots(dirs.snapshots), []);
  } finally {
    dirs.cleanup();
  }
});

test("a snapshot is not reused once a start has completed at the recorded level", async () => {
  const dirs = layout();
  try {
    await olderDatabase(dirs.data);
    await assert.rejects(
      run(dirs.data, NEXT, (stage) => {
        if (stage === "after-startup-snapshot-record")
          throw new Error("failed");
      }),
      /failed/,
    );
    const [first] = startupSnapshots(dirs.snapshots);
    // The database stays at the old level, whose build then completes a start.
    await run(dirs.data, PRIOR);
    assert.equal(readStartupState(dirs.data)?.snapshot, undefined);
    await run(dirs.data, NEXT);
    const names = startupSnapshots(dirs.snapshots);
    assert.equal(names.length, 2);
    assert.notEqual(
      readStartupState(dirs.data)?.snapshot?.path,
      join(dirs.snapshots, first as string),
    );
  } finally {
    dirs.cleanup();
  }
});

test("a retained snapshot for another level change or that no longer verifies is not reused", async () => {
  const dirs = layout();
  try {
    await olderDatabase(dirs.data);
    const interrupted: Fault = (stage) => {
      if (stage === "after-startup-snapshot-record") throw new Error("failed");
    };
    await assert.rejects(run(dirs.data, NEXT, interrupted), /failed/);
    // Another target level: the retained 1-to-2 snapshot does not apply.
    await assert.rejects(run(dirs.data, 3, interrupted), /failed/);
    assert.equal(startupSnapshots(dirs.snapshots).length, 2);
    assert.equal(readStartupState(dirs.data)?.snapshot?.to, 3);

    // The retained snapshot fails verification: a new one is taken.
    const retained = readStartupState(dirs.data)?.snapshot?.path as string;
    writeFileSync(join(retained, "manifest.json"), "{}");
    await run(dirs.data, 3);
    assert.equal(startupSnapshots(dirs.snapshots).length, 3);
    await verifySnapshot(readStartupState(dirs.data)?.snapshot?.path as string);
  } finally {
    dirs.cleanup();
  }
});

test("an invalid state file or a database that is not SQLite refuses startup without writing", async () => {
  const dirs = layout();
  try {
    await olderDatabase(dirs.data);
    const database = join(dirs.data, "standalone.sqlite");
    const bytes = readFileSync(database);
    writeFileSync(dirs.statePath, "not json");
    await assert.rejects(
      run(dirs.data, NEXT),
      refusal("startup-state-invalid"),
    );
    for (const invalid of [
      { format: "cab-startup-state-v1", release: "0.0.1", extra: 1 },
      { format: "cab-startup-state-v2", release: "0.0.1" },
    ]) {
      writeFileSync(dirs.statePath, JSON.stringify(invalid));
      await assert.rejects(
        run(dirs.data, NEXT),
        refusal("startup-state-invalid"),
      );
    }
    assert.deepEqual(readFileSync(database), bytes);

    writeFileSync(
      dirs.statePath,
      JSON.stringify({ format: "cab-startup-state-v2" }),
    );
    writeFileSync(database, "x".repeat(200));
    await assert.rejects(
      run(dirs.data, NEXT),
      refusal("startup-database-invalid"),
    );
    assert.deepEqual(startupSnapshots(dirs.snapshots), []);
  } finally {
    dirs.cleanup();
  }
});

test("a v1 state file is accepted, names no reusable snapshot and is rewritten as v2", async () => {
  const dirs = layout();
  try {
    await olderDatabase(dirs.data);
    // A snapshot that verifies, so only the format keeps it from being reused.
    const legacy = join(dirs.root, "legacy-snapshot");
    await createSnapshot(dirs.data, legacy);
    writeFileSync(
      dirs.statePath,
      JSON.stringify({
        format: "cab-startup-state-v1",
        release: "0.0.1",
        snapshot: {
          from: "0.0.1",
          to: "0.1.0",
          path: legacy,
          verifiedAt: new Date().toISOString(),
        },
      }),
    );
    assert.equal(readStartupState(dirs.data)?.format, "cab-startup-state-v1");
    assert.equal(readStartupState(dirs.data)?.snapshot, undefined);

    await run(dirs.data, NEXT);
    const [name, ...others] = startupSnapshots(dirs.snapshots);
    assert.equal(others.length, 0);
    const state = readStartupState(dirs.data);
    assert.equal(state?.format, "cab-startup-state-v2");
    assert.equal(state?.snapshot?.path, join(dirs.snapshots, name as string));

    // With nothing pending the old file is still rewritten, without the snapshot it named.
    writeFileSync(
      dirs.statePath,
      JSON.stringify({ format: "cab-startup-state-v1", release: "0.1.0" }),
    );
    await run(dirs.data, NEXT);
    assert.deepEqual(readStartupState(dirs.data), {
      format: "cab-startup-state-v2",
    });
    assert.equal(startupSnapshots(dirs.snapshots).length, 1);
  } finally {
    dirs.cleanup();
  }
});

test("a schema version only a crash-left WAL records still refuses startup", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, NEXT);
    const database = join(dirs.data, "standalone.sqlite");
    const live = new DatabaseSync(database);
    live.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
    live.exec("PRAGMA user_version = 7");
    // What a crash leaves: the main file at version 6 and the committed change in the WAL.
    copyFileSync(database, `${database}.copy`);
    copyFileSync(`${database}-wal`, `${database}.copy-wal`);
    live.close();
    for (const suffix of ["", "-wal", "-shm"])
      rmSync(`${database}${suffix}`, { force: true });
    copyFileSync(`${database}.copy`, database);
    copyFileSync(`${database}.copy-wal`, `${database}-wal`);
    await assert.rejects(run(dirs.data, 3), refusal("startup-schema-newer"));
    assert.deepEqual(startupSnapshots(dirs.snapshots), []);
  } finally {
    dirs.cleanup();
  }
});

test("a snapshot directory the service account does not exclusively own refuses startup", async () => {
  const dirs = layout();
  try {
    await olderDatabase(dirs.data);
    const schema = schemaState(dirs.data);
    mkdirSync(dirs.snapshots, { mode: 0o755 });
    chmodSync(dirs.snapshots, 0o755);
    await assert.rejects(run(dirs.data, NEXT), /private directory/);
    assert.equal(schemaState(dirs.data), schema);

    rmSync(dirs.snapshots, { recursive: true });
    const elsewhere = join(dirs.root, "elsewhere");
    mkdirSync(elsewhere, { mode: 0o700 });
    symlinkSync(elsewhere, dirs.snapshots, "dir");
    await assert.rejects(run(dirs.data, NEXT), /private directory/);
    assert.equal(schemaState(dirs.data), schema);
    assert.deepEqual(readdirSync(elsewhere), []);
  } finally {
    dirs.cleanup();
  }
});

/**
 * Digest of the schema a fresh start creates: the stored SQL of every table, index, trigger and
 * view, which includes column, CHECK, UNIQUE and foreign-key constraints. A spelling-only
 * change also changes it and forces a level bump, the safe direction.
 */
function schemaDigest(data: string): string {
  const db = new DatabaseSync(join(data, "standalone.sqlite"), {
    readOnly: true,
  });
  try {
    const objects = db
      .prepare(
        "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
      )
      .all();
    return createHash("sha256").update(JSON.stringify(objects)).digest("hex");
  } finally {
    db.close();
  }
}

/** Level 28 added result workspace state and dropped retained result evidence; the prior DDL verbatim. */
const undoLevel28 = `DROP TABLE coordination_result_workspaces;
    CREATE TABLE IF NOT EXISTS retained_result_evidence (
      resultId TEXT PRIMARY KEY REFERENCES coordination_results(resultId) ON DELETE CASCADE,
      taskId TEXT NOT NULL REFERENCES domain_tasks(id),
      assignmentId TEXT NOT NULL REFERENCES domain_assignments(id),
      assignmentVersion INTEGER NOT NULL CHECK(assignmentVersion > 0),
      workId TEXT NOT NULL,
      workRevision INTEGER NOT NULL CHECK(workRevision > 0),
      requestSequence INTEGER NOT NULL CHECK(requestSequence > 0),
      conversationRevision INTEGER NOT NULL CHECK(conversationRevision > 0),
      instructionsRevision INTEGER NOT NULL CHECK(instructionsRevision > 0),
      profileRevision INTEGER NOT NULL CHECK(profileRevision > 0),
      profileId TEXT NOT NULL,
      taskVersion INTEGER NOT NULL CHECK(taskVersion > 0),
      captureTaskVersion INTEGER NOT NULL CHECK(captureTaskVersion > 0),
      threadId TEXT NOT NULL,
      turnId TEXT NOT NULL,
      evidenceId TEXT NOT NULL UNIQUE,
      capturedAt INTEGER NOT NULL CHECK(capturedAt >= 0),
      comparisonId TEXT,
      comparisonCaptureState TEXT NOT NULL CHECK(comparisonCaptureState IN ('missing','pending','unsettled','finished')),
      comparisonOutcome TEXT CHECK(comparisonOutcome IS NULL OR comparisonOutcome IN ('running','completed','failed','unknown')),
      comparisonObservedAt INTEGER,
      state TEXT NOT NULL CHECK(state IN ('empty','available','partial','gap')),
      payloadBytes INTEGER NOT NULL CHECK(payloadBytes >= 0),
      manifestJson TEXT NOT NULL,
      UNIQUE(resultId,taskId,assignmentId,assignmentVersion,workId,workRevision)
    );
    CREATE INDEX IF NOT EXISTS retained_result_evidence_task
      ON retained_result_evidence(taskId,resultId);
    CREATE TABLE IF NOT EXISTS retained_result_evidence_items (
      itemId TEXT PRIMARY KEY,
      resultId TEXT NOT NULL REFERENCES retained_result_evidence(resultId) ON DELETE CASCADE,
      taskId TEXT NOT NULL REFERENCES domain_tasks(id),
      kind TEXT NOT NULL CHECK(kind IN ('file','diff')),
      state TEXT NOT NULL CHECK(state IN ('available','gap')),
      reason TEXT,
      source TEXT NOT NULL CHECK(source IN ('artifact-file','change-file','observed-diff')),
      repositoryId TEXT,
      path TEXT,
      originRoot TEXT,
      artifactId TEXT REFERENCES task_review_artifact_ids(artifactId) ON DELETE CASCADE,
      mime TEXT,
      sha256 TEXT,
      size INTEGER NOT NULL CHECK(size >= 0),
      capturedAt INTEGER NOT NULL CHECK(capturedAt >= 0),
      observedAt INTEGER,
      provenanceJson TEXT NOT NULL,
      content BLOB,
      CHECK((state = 'available' AND content IS NOT NULL AND mime IS NOT NULL AND sha256 IS NOT NULL AND path IS NOT NULL AND originRoot IS NOT NULL AND reason IS NULL) OR
            (state = 'gap' AND content IS NULL AND mime IS NULL AND sha256 IS NULL AND path IS NULL AND originRoot IS NULL AND reason IS NOT NULL AND size = 0))
    );
    CREATE INDEX IF NOT EXISTS retained_result_items_result
      ON retained_result_evidence_items(resultId,itemId);
    CREATE INDEX IF NOT EXISTS retained_result_items_task
      ON retained_result_evidence_items(taskId,resultId,itemId);
`;

/** Level 24 added only the binding tables' `holdReleasable` column. */
const undoLevel24 =
  "ALTER TABLE task_workspace_bindings DROP COLUMN holdReleasable; ALTER TABLE drafting_workspace_bindings DROP COLUMN holdReleasable; ";

/** Reconstruct the drafting runs table from before instruction runs, keeping its rows. */
function restoreDraftingSchema25(db: DatabaseSync) {
  const kept =
    "runId, projectId, idea, harness, profileId, profileRevision, instructionsRevision, state, reason, title, outcome, createdAt, proposedAt, kind, taskId, sourceNodeId, observedTitle, observedBody";
  db.exec("ALTER TABLE drafting_runs RENAME TO drafting_runs_new");
  // Preserve the prior schema's exact SQL spelling for its pinned digest.
  db.exec(`CREATE TABLE drafting_runs (
      runId TEXT PRIMARY KEY,
      projectId TEXT NOT NULL,
      idea TEXT NOT NULL,
      harness TEXT NOT NULL,
      profileId TEXT NOT NULL,
      profileRevision INTEGER NOT NULL,
      instructionsRevision INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued','running','stopping','proposed','interrupted','failed','accepted','discarded','expired')),
      reason TEXT,
      title TEXT,
      outcome TEXT,
      createdAt INTEGER NOT NULL,
      proposedAt INTEGER,
      kind TEXT NOT NULL DEFAULT 'brief' CHECK(kind IN ('brief','issue')),
      taskId TEXT,
      sourceNodeId TEXT,
      observedTitle TEXT,
      observedBody TEXT
    )`);
  db.exec(`INSERT INTO drafting_runs (${kept}) SELECT ${kept} FROM drafting_runs_new;
    DROP TABLE drafting_runs_new;`);
}

/** Undo level 55, which added only subject threads and their messages. */
function undoAssistantThreads(db: DatabaseSync) {
  db.exec("DROP TABLE assistant_messages; DROP TABLE assistant_threads");
}

/** Undo level 55 and level 54, which added only what a sandbox review or escalation decides. */
function undoSandboxActionKind(db: DatabaseSync) {
  undoAssistantThreads(db);
  for (const table of ["sandbox_reviews", "sandbox_escalations"])
    db.exec(`ALTER TABLE ${table} DROP COLUMN actionKind`);
}

/** Undo level 54 and level 53, which added only each agent's connector tool list. */
function undoConnectorTools(db: DatabaseSync) {
  undoSandboxActionKind(db);
  db.exec("ALTER TABLE profiles DROP COLUMN connectorTools");
}

/** Undo level 53; levels 52 and 51 changed only data and level 50 added only the message a message item carries. */
function undoTaskMessages(db: DatabaseSync) {
  undoConnectorTools(db);
  db.exec("ALTER TABLE domain_tasks DROP COLUMN message");
}

/** Undo level 50; levels 49 and 48 changed only data and level 47 added only the schedule tables. */
function undoSchedules(db: DatabaseSync) {
  undoTaskMessages(db);
  db.exec(
    "DROP TABLE IF EXISTS schedules; DROP TABLE IF EXISTS scheduled_runs;",
  );
}

/** Undo level 46, which added only each task's priority, who set it and its snooze end. */
function undoSnoozePriority(db: DatabaseSync) {
  undoSchedules(db);
  db.exec(`ALTER TABLE domain_tasks DROP COLUMN priority;
    ALTER TABLE domain_tasks DROP COLUMN prioritySetBy;
    ALTER TABLE domain_tasks DROP COLUMN snoozedUntil;`);
}

/** Undo levels 47 and 46; levels 45 and 44 changed only data, 44 adding the built-in project's rows. */
function undoBuiltInProject(db: DatabaseSync) {
  undoSnoozePriority(db);
  for (const table of [
    "project_sandbox_level",
    "project_repository_links",
    "project_task_sources",
    "project_routing",
    "project_instruction_revisions",
  ])
    db.prepare(`DELETE FROM ${table} WHERE projectId = ?`).run(
      builtInProject.id,
    );
  db.prepare("DELETE FROM domain_projects WHERE id = ?").run(builtInProject.id);
  db.prepare("DELETE FROM projects WHERE id = ?").run(builtInProject.id);
}

/**
 * Undo level 43, which added only the agent-created task tables (roots, resumes, dependency
 * edit versions and cap refusals) and who added each local dependency.
 */
function undoAgentCreatedTasks(db: DatabaseSync) {
  undoSnoozePriority(db);
  db.exec(`DROP TABLE agent_created_tasks; DROP TABLE dependency_resumes;
    DROP TABLE dependency_edit_versions; DROP TABLE creation_cap_refusals;
    ALTER TABLE local_dependencies DROP COLUMN agentAdded;`);
}

/** Undo level 43; level 42 added only the agent avatar column. */
function undoAgentAvatar(db: DatabaseSync) {
  undoAgentCreatedTasks(db);
  db.exec("ALTER TABLE profiles DROP COLUMN avatar");
}

/** Undo level 42; level 41 added only the agent-owned change request table. */
function undoAgentChangeRequests(db: DatabaseSync) {
  undoAgentAvatar(db);
  db.exec("DROP TABLE delivery_change_requests");
}

/**
 * Undo level 41; level 40 removed routing and delegation: it dropped the routing wake indexes
 * and lets cab record a withdrawal. Restoring both gives the level 39 DDL verbatim.
 */
function undoDelegationRemoval(db: DatabaseSync) {
  undoAgentChangeRequests(db);
  widenCheck(
    db,
    "assignment_withdrawals",
    "CHECK(actor IN ('operator','lead','cab'))",
    "CHECK(actor IN ('operator','lead'))",
  );
  db.exec(`
      CREATE INDEX IF NOT EXISTS scheduler_wake_routing_fallbacks
        ON routing_operations(id)
        WHERE disposition GLOB 'lead-review:*';
      CREATE INDEX IF NOT EXISTS scheduler_wake_open_routing_attempts
        ON routing_attempt_operations(createdAt, operationId)
        WHERE status <> 'stale';
    `);
}

/** Undo level 40; level 39 added only the closed-task leftover settlement table. */
function undoLeftoverSettlements(db: DatabaseSync) {
  undoDelegationRemoval(db);
  db.exec("DROP TABLE closed_task_leftover_settlements");
}

/** Undo level 39; level 38 added only the workspace lifecycle tables. */
function undoWorkspaceLifecycle(db: DatabaseSync) {
  undoLeftoverSettlements(db);
  undoArchivalHoldOwner(db);
  db.exec(
    "DROP TABLE IF EXISTS workspace_lifecycle_events; DROP TABLE IF EXISTS workspace_maintenance_operations; DROP TABLE IF EXISTS workspace_generations",
  );
}

/** Level 38 also added the archival hold's owner token; the level 37 DDL verbatim. */
function undoArchivalHoldOwner(db: DatabaseSync) {
  db.exec(`ALTER TABLE task_archival_holds RENAME TO task_archival_holds_owned;
    CREATE TABLE IF NOT EXISTS task_archival_holds (
      taskId TEXT PRIMARY KEY, reason TEXT NOT NULL
    );
    INSERT INTO task_archival_holds SELECT taskId, reason FROM task_archival_holds_owned;
    DROP TABLE task_archival_holds_owned;`);
}

/** Level 37 added only the execution allowance tables. */
function undoAllowanceLedger(db: DatabaseSync) {
  db.exec(`DROP TABLE task_execution_charges;
    DROP TABLE task_execution_allowances;
    DROP TABLE task_execution_allowance_unprovable`);
}

/** Undo levels 38 and 37, then narrow level 36, preserving the exact level 35 table spelling. */
function undoCompletedRecipient(db: DatabaseSync) {
  undoWorkspaceLifecycle(db);
  undoAllowanceLedger(db);
  widenCheck(
    db,
    "coordination_undeliverable_inbox_events",
    "CHECK(reason IN ('delegate-withdrawn','sandbox-escalation','recipient-completed'))",
    "CHECK(reason IN ('delegate-withdrawn','sandbox-escalation'))",
  );
}

/** Remove only level 35 additions, preserving the pinned prior DDL and its rows. */
function undoReasoningStorage(db: DatabaseSync) {
  undoCompletedRecipient(db);
  db.exec(`DROP TABLE conversation_reasoning_summaries;
    ALTER TABLE project_reasoning_summaries DROP COLUMN generation;
    ALTER TABLE execution_intent_reasoning_summaries DROP COLUMN captureMode;
    ALTER TABLE execution_intent_reasoning_summaries DROP COLUMN generation`);
}

/** Level 34 widened two CHECKs and added the review table; narrowing restores the prior DDL. */
function undoAutoReview(db: DatabaseSync) {
  undoReasoningStorage(db);
  db.exec("DROP TABLE sandbox_reviews");
  // Before level 34 no project could be at escalate-auto-review, and creation wrote no row for it.
  db.exec(
    "DELETE FROM project_sandbox_level WHERE level = 'escalate-auto-review'",
  );
  for (const table of [
    "project_sandbox_level",
    "execution_intent_sandbox_level",
  ])
    widenCheck(
      db,
      table,
      "CHECK(level IN ('strict', 'escalate-approval', 'escalate-auto-review', 'unsandboxed'))",
      "CHECK(level IN ('strict', 'escalate-approval', 'unsandboxed'))",
    );
}

/** Level 34 changed only the review tables; then level 33 is undone. */
function undoLevel34(db: DatabaseSync) {
  undoAutoReview(db);
  undoLevel33(db);
}

/** Level 33 widened two CHECKs and added the escalation table; narrowing restores the prior DDL. */
function undoEscalateApproval(db: DatabaseSync) {
  db.exec("DROP TABLE sandbox_escalations");
  for (const table of [
    "project_sandbox_level",
    "execution_intent_sandbox_level",
  ])
    widenCheck(
      db,
      table,
      "CHECK(level IN ('strict', 'escalate-approval', 'unsandboxed'))",
      "CHECK(level IN ('strict', 'unsandboxed'))",
    );
  widenCheck(
    db,
    "coordination_undeliverable_inbox_events",
    "CHECK(reason IN ('delegate-withdrawn','sandbox-escalation'))",
    "CHECK(reason IN ('delegate-withdrawn'))",
  );
}

/** Level 33 changed only the escalation tables; then level 32 is undone. */
function undoLevel33(db: DatabaseSync) {
  undoEscalateApproval(db);
  undoLevel32(db);
}

/** Level 32 replaced the skip-sandbox booleans with the sandbox level; the prior DDL verbatim. */
const undoSandboxLevel = `DROP TABLE project_sandbox_level;
    DROP TABLE execution_intent_sandbox_level;
    CREATE TABLE project_dangerously_skip_sandbox (
          projectId TEXT PRIMARY KEY REFERENCES domain_projects(id),
          enabled INTEGER NOT NULL CHECK(enabled IN (0, 1))
        );
    CREATE TABLE execution_intent_dangerously_skip_sandbox (
      intentId TEXT PRIMARY KEY REFERENCES execution_intents(id),
      enabled INTEGER NOT NULL CHECK(enabled IN (0, 1))
    );`;

/** Level 32 changed only the sandbox setting tables; then level 31 is undone. */
function undoLevel32(db: DatabaseSync) {
  db.exec(undoSandboxLevel);
  undoLevel31(db);
}

/** Level 31 added only the result review table; then level 30 is undone. */
function undoLevel31(db: DatabaseSync) {
  db.exec("DROP TABLE coordination_result_reviews");
  undoLevel30(db);
}

/** Level 30 added only the held-turn release table; then level 29 is undone. */
function undoLevel30(db: DatabaseSync) {
  db.exec("DROP TABLE execution_held_turn_releases");
  undoLevel29(db);
}

/** Level 29 allowed the `withdrawn` assignment state and added the withdrawal tables. */
function undoLevel29(db: DatabaseSync) {
  db.exec(
    "DROP TABLE assignment_withdrawals; DROP TABLE coordination_undeliverable_inbox_events",
  );
  rebuildAssignmentCheck(
    db,
    "CHECK(state IN ('pending','running','completed','held','withdrawn'))",
    "CHECK(state IN ('pending','running','completed','held'))",
  );
}

/** Rebuild `domain_assignments` with a changed CHECK, keeping its exact SQL, rows and rowids. */
function rebuildAssignmentCheck(db: DatabaseSync, from: string, to: string) {
  const { sql } = db
    .prepare(
      "SELECT sql FROM sqlite_schema WHERE type='table' AND name='domain_assignments'",
    )
    .get() as { sql: string };
  assert.ok(sql.includes(from));
  const columns = (
    db.prepare("PRAGMA table_info(domain_assignments)").all() as Array<{
      name: string;
    }>
  )
    .map(({ name }) => name)
    .join(", ");
  db.exec(`PRAGMA foreign_keys = OFF;
    CREATE TEMP TABLE assignments_copy AS SELECT rowid AS copiedRowid, ${columns} FROM domain_assignments;
    DROP TABLE domain_assignments;
    ${sql.replace(from, to)};
    INSERT INTO domain_assignments (rowid, ${columns})
      SELECT copiedRowid, ${columns} FROM temp.assignments_copy;
    DROP TABLE temp.assignments_copy;
    CREATE INDEX domain_assignments_taskId ON domain_assignments(taskId);
    PRAGMA foreign_keys = ON;`);
}

/** Reconstruct the previous schema without changing its retained rows. */
function restoreRequestSchema21(db: DatabaseSync) {
  db.exec(`DROP TABLE assignment_request_refusals;
    CREATE TABLE turn_request_restarts_old (
      refusedWorkId TEXT PRIMARY KEY REFERENCES execution_intents(workId),
      workId TEXT NOT NULL UNIQUE,
      taskId TEXT NOT NULL,
      key TEXT NOT NULL
    );
    INSERT INTO turn_request_restarts_old SELECT * FROM turn_request_restarts;
    DROP TABLE turn_request_restarts;`);
  // Preserve the prior schema's exact SQL spelling for its pinned digest.
  db.exec(`CREATE TABLE turn_request_restarts (
      refusedWorkId TEXT PRIMARY KEY REFERENCES execution_intents(workId),
      workId TEXT NOT NULL UNIQUE,
      taskId TEXT NOT NULL,
      key TEXT NOT NULL
    );
    INSERT INTO turn_request_restarts SELECT * FROM turn_request_restarts_old;
    DROP TABLE turn_request_restarts_old;`);
}

/** The schema digest each migration level created. Append an entry with every level bump. */
const SCHEMA_PINS: Record<number, string> = {
  // Subject threads and their messages.
  55: "fe01983c8a2fbd2e3bb4ed4b5d71b877b037aea9d08e48e863293ee225dd549d",
  // What a sandbox review or escalation decides: a command or a connector call.
  54: "9a6379d62c7e2a4ad3bedf5e0e033dab407a3716db14c5f85968c46f7689be66",
  // The connector tool list column on profiles.
  53: "16869d68e2b47553c1f5cb19d30deea4f76dcb79f7daa1827b1c0865d07ebdbd",
  // Data only: a policy's branch grants and branch prefix are dropped; a refused-push Inbox blocker reads as unpushed.
  52: "af7f74949c83cfff52232c0c47a496f1cc4b79b612e515ef724db4dcf289f98b",
  // Data only: a push an earlier build's workspace removal never finished is settled.
  51: "af7f74949c83cfff52232c0c47a496f1cc4b79b612e515ef724db4dcf289f98b",
  // The message a message item carries.
  50: "af7f74949c83cfff52232c0c47a496f1cc4b79b612e515ef724db4dcf289f98b",
  // Data only: a registered change request's observation drops the merge gate's fields.
  49: "cd3f51440087e7645c650abdb355089c9e29c8f6fcb555a6a9a9093f9a72c81f",
  // Data only: a delivery policy keeps its credential, branch prefix and the grants a project still configures.
  48: "cd3f51440087e7645c650abdb355089c9e29c8f6fcb555a6a9a9093f9a72c81f",
  // Schedules and the root tasks their runs created.
  47: "cd3f51440087e7645c650abdb355089c9e29c8f6fcb555a6a9a9093f9a72c81f",
  // Each task's priority, who set it, and when its snooze ends.
  46: "aa58e21cd7ca8ce2656bf491ab063d8c5f0cdc4049f215301c47bb10d8de48c9",
  // Data only: guarded PR bindings become agent-owned change requests.
  45: "c3d01e793de02f6c50c46b53778d6ba20b9a26965be30978e1e6c036bf9908d5",
  // Data only: the built-in project.
  44: "c3d01e793de02f6c50c46b53778d6ba20b9a26965be30978e1e6c036bf9908d5",
  // The tasks agents created, with their root task, and the dependents to resume.
  43: "c3d01e793de02f6c50c46b53778d6ba20b9a26965be30978e1e6c036bf9908d5",
  // The agent avatar column on profiles.
  42: "8d78690b43d2b1fa38fd7c70aa3787dd3e003d3f0e06b91c9af3a5c6f8726587",
  // The change requests agents opened themselves and registered.
  41: "2f431682227fb74bac7c332cf8360b430b243f4b2f731a49765a6b3aae16596c",
  // Routing and delegation removed: no routing wake indexes; cab records a withdrawal.
  40: "dd01ad5c3ca50de8ca9ee7ecfc8edb1ac3dc023e07c61a9072edf53e032a285d",
  // What settled a closed task's leftover execution.
  39: "21085732faa0bfd27c31f4bc8248245b775a894c3e93b7ea50ad68e94915b5c0",
  // The workspace generation, lifecycle event and maintenance operation tables, and the
  // archival hold's owner token.
  38: "b309bded2b802f5d286db17450407f99b2e11d800432b1671772d69549965464",
  // The execution allowance charge ledger, allowance and unprovable-history tables.
  37: "0c31b5b745f6ff687b839528dc5481597b0fd7ef18354b8a7507697eac322795",
  36: "64917f9796266e55145f76694c1a4418b1bd73982afcfaeba189d55eabee8c9f",
  35: "fb5fc772157781630dec0b40f1f139c30217307c3607de8a37a9d804829aa422",
  // The escalate-auto-review sandbox level and the sandbox review evidence table.
  34: "bfb71a91662c303a6e67e3df9fd396f29af3ce24193057b8ecacd95f6b374b05",
  // The escalate-approval sandbox level and the sandbox escalation evidence table.
  33: "32cf308ca80fb6b48f420e7954c95604e67a29e6bf99ebba6197615af198e0ce",
  // The skip-sandbox booleans become the sandbox level.
  32: "bb66c2e6fa83032ecf21112535bf7cdc2d804aeb706314378bdbd5cac0413b14",
  // Result review requests.
  31: "3e1f1837f1922efdeb55b28417abf39772cdf1eaa91dded882662a4d693900d6",
  // Held-turn interrupts and releases.
  30: "5bcbe72cb8692595b2e1ae1d1d6280ed2e9b05546f7e3f07b7d69fd9e8b6f32c",
  // Assignments may be withdrawn; withdrawal records and undeliverable inbox events.
  29: "54aa9d42e9f21c6ac971dad9cbfac5b7a18404eaab06cc85bb85e365ecd57318",
  // Results record workspace state; retained result evidence tables are dropped.
  28: "7534f97c295597a77a9b7fd29640d7270581f03ba55d2def481937ad24aae8dd",
  // Data only: reversible delivery grants switch from approval to allow.
  27: "3731abbd6375466b3bb6401734f5df48be6339f2a21f35df6b3d3dcca8bb91c6",
  // Drafting runs admit instruction runs and record their target and feedback.
  26: "3731abbd6375466b3bb6401734f5df48be6339f2a21f35df6b3d3dcca8bb91c6",
  // Data only: repositories at a delivery preset gain its pr.update-branch grant.
  25: "c4d5b1034030e6af97c598f25f8882df5517ac74648fc2d1ac36898e56d7e5de",
  // Workspace bindings record whether a hold came only from a failed identity read.
  24: "c4d5b1034030e6af97c598f25f8882df5517ac74648fc2d1ac36898e56d7e5de",
  // Inbox lifecycle and visibility command receipts.
  23: "51b28528321bf63fe8328ab1f4c2ab36d06f4bfb107f19484644383932d68ebc",
  22: "eb44198cc5d906ff18e6de43cc4c77c217ffb8a135fffc08f35610e8fe668e2a",
  // Pre-turn refusals record their stage and failure class.
  21: "fa0d59290d2982c50fb1b80fc81f6bf5c30015fa4b57131e34678192f30c0f1e",
  // Reasoning summaries add the project setting and per-turn opt-in tables.
  20: "e859135b764a04ca14786b9e75948f7971cc88bb88e27b44b65a9677245eddd3",
  // Source hold release records and their lead/assignee Inbox events.
  19: "b6c05bb7d274d9d74657fe3ee992975a141341d8fe2497da1e7dc6d98caeb2e4",
  // Capacity reservations record lead and agent; lead slots and agent caps.
  18: "3bb5f450441df390a887a1a456422d556c45cb6c7f54f97bea9153a6998f31aa",
  17: "8ba6991a76347b881e3a144d747ae5bcf16daa9a55d54560d9977640bfb5232f",
  16: "1beeceba2ba659c1f1d49fb2ec194f0b7eed75d8a70c14255a03ec497c1ecd32",
  15: "8c62eb6e45b35bd0b6de4961ebdf351f23d9e9723eaa6b9d66fcebc8c740057a",
  14: "f0cc50cf3e479a85922ecfe951a4337fafbfd8af243328b38f2838e2ac328117",
  1: "70a7b6cd96317bf46d0857b2816ad74bf84046906c740923689c885c68d31d4f",
  2: "ee099e33a7150ba0bd23bdd3f46636e8847878b6c436b0919b6292d14dbc6476",
  3: "27824170c346f251b4e2c42b751994100e0e51d4b0089a8885259155acdb38b4",
  4: "9c4e7e36d6713e23de3841986b133910a03b8a9c91c5e517f8680f115578ee44",
  5: "4ab965d918e98307e96e66675cda7c0f4ec578774729876f1ad3e53025d88f9a",
  6: "0a25b3231ade756ae83f66cd224366011da0edd17681c3ba7a9695c4522574c4",
  7: "0a25b3231ade756ae83f66cd224366011da0edd17681c3ba7a9695c4522574c4",
  8: "f3dcc59069f5df2e6d18b39c7a48aa3c80dd4b8bff05c119c4ee6739bbb453ee",
  9: "d9f5956ac94f581bb96dbe9b64834101e1205da1153d4357352c4bf758d6ad91",
  10: "166659f79dd8253d641808c6b0ac6f0915fdb5a7fb038701734b32151dd53c47",
  // Data only: the delivery policies lose their retired issue.status grants.
  11: "166659f79dd8253d641808c6b0ac6f0915fdb5a7fb038701734b32151dd53c47",
  12: "2f824de0d7791f4d7dcf8d040eccfc0a7fcd7712cffe96007feedb084fc5d10a",
  13: "b7c29027a2536017cc045f1b1bb78dd1a60621b069057b3ed900d505533470ea",
};

test("the migration level matches the schema this build creates", async () => {
  const dirs = layout();
  try {
    await run(dirs.data);
    const pinned = Object.keys(SCHEMA_PINS).map(Number);
    assert.equal(
      Math.max(...pinned),
      MIGRATION_LEVEL,
      "Bump MIGRATION_LEVEL to the highest pinned level, or pin the new level here.",
    );
    assert.equal(
      schemaDigest(dirs.data),
      SCHEMA_PINS[MIGRATION_LEVEL],
      "The schema a fresh start creates changed: bump MIGRATION_LEVEL in src/standalone/startup-snapshot.ts and add the new schema digest for the new level to SCHEMA_PINS.",
    );
  } finally {
    dirs.cleanup();
  }
});

test("the service entry reports a refused startup in its log with nothing listening", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, MIGRATION_LEVEL + 1);
    const result = spawnSync(
      process.execPath,
      [
        resolve("dist/test/fixtures/service-entry.js"),
        "plain",
        "serve",
        dirs.data,
      ],
      { encoding: "utf8", timeout: 20_000 },
    );
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    const records = result.stderr
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.equal(records.length, 1);
    assert.equal(records[0].reason, "crash");
    // The log carries only the stable name and code before the database is open.
    assert.equal(records[0].error.name, "StartupRefusedError");
    assert.equal(records[0].error.code, "startup-schema-newer");
  } finally {
    dirs.cleanup();
  }
});

test("reasoning migration protects the level 19 schema before adding either table and refuses older builds", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 19);
    const database = join(dirs.data, "standalone.sqlite");
    const projectId = randomUUID(),
      intentId = randomUUID();
    const before = new DatabaseSync(database);
    try {
      new DomainStore(before).execute({
        type: "project.create",
        actor: "operator",
        key: randomUUID(),
        projectId,
        name: "Retained project",
        leadProfileId: null,
        instructions: "Retained instructions",
      });
      before
        .prepare(`INSERT INTO execution_intents
        (id, workId, prompt, workspace, state, threadId, turnId, accountType, sandbox, approval)
        VALUES (?, 'retained-work', 'Retained prompt', '/retained/workspace', 'completed',
          'retained-thread', 'retained-turn', 'chatgpt', 'workspaceWrite', 'never')`)
        .run(intentId);
      undoLevel34(before);
      restoreRequestSchema21(before);
      restoreDraftingSchema25(before);
      before.exec(
        `${undoLevel28}${undoLevel24}DROP TABLE inbox_lifecycle_receipts; DROP TABLE inbox_lifecycle; DROP TABLE project_reasoning_summaries; DROP TABLE execution_intent_reasoning_summaries; DROP TABLE execution_pre_turn_refusals`,
      );
      before
        .prepare(
          "INSERT INTO project_dangerously_skip_sandbox (projectId, enabled) VALUES (?, 1)",
        )
        .run(projectId);
      before
        .prepare(
          "INSERT INTO execution_intent_dangerously_skip_sandbox (intentId, enabled) VALUES (?, 1)",
        )
        .run(intentId);
    } finally {
      before.close();
    }
    // Pin the whole prior main schema, including its sandbox settings.
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[19]);
    const read = (file: string) => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return {
          project: new DomainStore(db).project(projectId),
          turn: db
            .prepare("SELECT * FROM execution_intents WHERE id = ?")
            .get(intentId),
          // The skip-sandbox booleans before level 32, the sandbox levels after it.
          sandbox: db
            .prepare("SELECT 1 FROM sqlite_schema WHERE name = ?")
            .get("project_sandbox_level")
            ? [
                db
                  .prepare(
                    "SELECT level FROM project_sandbox_level WHERE projectId = ?",
                  )
                  .get(projectId)?.level,
                db
                  .prepare(
                    "SELECT level FROM execution_intent_sandbox_level WHERE intentId = ?",
                  )
                  .get(intentId)?.level,
              ]
            : [
                db
                  .prepare(
                    "SELECT enabled FROM project_dangerously_skip_sandbox WHERE projectId = ?",
                  )
                  .get(projectId)?.enabled,
                db
                  .prepare(
                    "SELECT enabled FROM execution_intent_dangerously_skip_sandbox WHERE intentId = ?",
                  )
                  .get(intentId)?.enabled,
              ],
          tables: db
            .prepare(
              "SELECT name FROM sqlite_schema WHERE name IN ('project_reasoning_summaries', 'execution_intent_reasoning_summaries') ORDER BY name",
            )
            .all(),
        };
      } finally {
        db.close();
      }
    };
    const retained = read(database);
    assert.deepEqual(retained.tables, []);
    assert.deepEqual(retained.sandbox, [1, 1]);
    await assert.rejects(
      run(dirs.data, MIGRATION_LEVEL, (point) => {
        if (point === "after-startup-snapshot-record") {
          assert.deepEqual(read(database), retained);
          assert.equal(recordedLevel(dirs.data), 19);
          throw new Error(
            "Stopped after verified reasoning migration snapshot",
          );
        }
      }),
      /Stopped after verified reasoning migration snapshot/,
    );
    const state = readStartupState(dirs.data);
    assert.equal(state?.snapshot?.from, 19);
    assert.equal(state?.snapshot?.to, MIGRATION_LEVEL);
    const snapshot = state?.snapshot?.path;
    assert.ok(snapshot);
    await verifySnapshot(snapshot);
    assert.equal(schemaDigest(snapshot), SCHEMA_PINS[19]);
    assert.deepEqual(read(join(snapshot, "standalone.sqlite")), retained);
    assert.deepEqual(read(database), retained);
    await run(dirs.data);
    const migrated = read(database);
    assert.deepEqual(migrated.project, retained.project);
    assert.deepEqual(migrated.turn, retained.turn);
    assert.deepEqual(migrated.sandbox, ["unsandboxed", "unsandboxed"]);
    assert.deepEqual(
      migrated.tables.map((row) => row.name),
      ["execution_intent_reasoning_summaries", "project_reasoning_summaries"],
    );
    const current = new DatabaseSync(database, { readOnly: true });
    try {
      for (const table of [
        "project_reasoning_summaries",
        "execution_intent_reasoning_summaries",
      ])
        assert.equal(
          current.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n,
          0,
        );
      assert.equal(
        new DomainStore(current).reasoningSummaries(projectId),
        false,
      );
      assert.deepEqual(current.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      current.close();
    }
    assert.equal(recordedLevel(dirs.data), MIGRATION_LEVEL);
    const snapshots = startupSnapshots(dirs.snapshots);
    assert.equal(snapshots.length, 1);
    await run(dirs.data);
    assert.deepEqual(read(database), migrated);
    assert.deepEqual(startupSnapshots(dirs.snapshots), snapshots);
    assert.deepEqual(readStartupState(dirs.data), state);
    const bytes = readFileSync(database);
    await assert.rejects(run(dirs.data, 19), refusal("startup-schema-newer"));
    assert.deepEqual(readFileSync(database), bytes);
    assert.deepEqual(readStartupState(dirs.data), state);
    assert.deepEqual(startupSnapshots(dirs.snapshots), snapshots);
  } finally {
    dirs.cleanup();
  }
});

test("pre-turn refusal migration snapshots the level 20 schema and adds its table empty", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 20);
    const database = join(dirs.data, "standalone.sqlite");
    const before = new DatabaseSync(database);
    undoLevel34(before);
    restoreRequestSchema21(before);
    restoreDraftingSchema25(before);
    before.exec(
      `${undoLevel28}${undoLevel24}DROP TABLE inbox_lifecycle_receipts; DROP TABLE inbox_lifecycle; DROP TABLE execution_pre_turn_refusals`,
    );
    before.close();
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[20]);
    await run(dirs.data);
    const snapshots = startupSnapshots(dirs.snapshots);
    assert.equal(snapshots.length, 1);
    const snapshot = join(dirs.snapshots, snapshots[0]!);
    await verifySnapshot(snapshot);
    assert.equal(schemaDigest(snapshot), SCHEMA_PINS[20]);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
    const current = new DatabaseSync(database, { readOnly: true });
    try {
      assert.equal(
        current
          .prepare("SELECT COUNT(*) AS n FROM execution_pre_turn_refusals")
          .get()?.n,
        0,
      );
    } finally {
      current.close();
    }
    const bytes = readFileSync(database);
    await assert.rejects(run(dirs.data, 20), refusal("startup-schema-newer"));
    assert.deepEqual(readFileSync(database), bytes);
  } finally {
    dirs.cleanup();
  }
});

test("agent plan migration snapshots level 15 and adds the plan table empty", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 15);
    const before = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    before.exec("DROP TABLE conversation_plan_updates");
    before.close();
    await run(dirs.data);
    const snapshots = startupSnapshots(dirs.snapshots);
    assert.equal(snapshots.length, 1);
    const snapshot = join(dirs.snapshots, snapshots[0]!);
    await verifySnapshot(snapshot);
    const prior = new DatabaseSync(join(snapshot, "standalone.sqlite"), {
      readOnly: true,
    });
    const current = new DatabaseSync(join(dirs.data, "standalone.sqlite"), {
      readOnly: true,
    });
    try {
      assert.equal(
        prior
          .prepare("SELECT name FROM sqlite_schema WHERE name = ?")
          .get("conversation_plan_updates"),
        undefined,
      );
      assert.equal(
        current
          .prepare("SELECT COUNT(*) AS n FROM conversation_plan_updates")
          .get()?.n,
        0,
      );
    } finally {
      prior.close();
      current.close();
    }
    assert.equal(readStartupState(dirs.data)?.snapshot?.from, 15);
    assert.equal(readStartupState(dirs.data)?.snapshot?.to, MIGRATION_LEVEL);
    assert.equal(recordedLevel(dirs.data), MIGRATION_LEVEL);
  } finally {
    dirs.cleanup();
  }
});

test("local listening migration snapshots level 14 and adds both tables empty, so every project stays off", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 14);
    const before = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    before.exec(
      "DROP TABLE project_local_listening; DROP TABLE execution_intent_local_listening",
    );
    before.close();
    await run(dirs.data);
    const snapshots = startupSnapshots(dirs.snapshots);
    assert.equal(snapshots.length, 1);
    const snapshot = join(dirs.snapshots, snapshots[0]!);
    await verifySnapshot(snapshot);
    const prior = new DatabaseSync(join(snapshot, "standalone.sqlite"), {
      readOnly: true,
    });
    const current = new DatabaseSync(join(dirs.data, "standalone.sqlite"), {
      readOnly: true,
    });
    try {
      for (const table of [
        "project_local_listening",
        "execution_intent_local_listening",
      ]) {
        assert.equal(
          prior
            .prepare("SELECT name FROM sqlite_schema WHERE name = ?")
            .get(table),
          undefined,
        );
        assert.equal(
          current.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n,
          0,
        );
      }
      assert.deepEqual(current.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      prior.close();
      current.close();
    }
    assert.equal(readStartupState(dirs.data)?.snapshot?.from, 14);
    assert.equal(readStartupState(dirs.data)?.snapshot?.to, MIGRATION_LEVEL);
    assert.equal(recordedLevel(dirs.data), MIGRATION_LEVEL);
  } finally {
    dirs.cleanup();
  }
});

test("sandbox level migration maps level 31 skip-sandbox rows and drops the old tables", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 31);
    const database = join(dirs.data, "standalone.sqlite");
    const projects = [randomUUID(), randomUUID(), randomUUID()],
      intents = [randomUUID(), randomUUID(), randomUUID()];
    const before = new DatabaseSync(database);
    try {
      const domain = new DomainStore(before);
      for (const [index, projectId] of projects.entries())
        domain.execute({
          type: "project.create",
          actor: "operator",
          key: randomUUID(),
          projectId,
          name: `Sandbox project ${index}`,
          leadProfileId: null,
          instructions: "Retained instructions",
        });
      for (const intentId of intents)
        before
          .prepare(
            `INSERT INTO execution_intents
          (id, workId, prompt, workspace, state, accountType, sandbox, approval)
          VALUES (?, ?, 'p', '/w', 'completed', 'chatgpt', 'workspaceWrite', 'never')`,
          )
          .run(intentId, randomUUID());
      undoAutoReview(before);
      undoEscalateApproval(before);
      before.exec(undoSandboxLevel);
      // On, off, and (the third of each) no row.
      for (const [index, enabled] of [1, 0].entries()) {
        before
          .prepare(
            "INSERT INTO project_dangerously_skip_sandbox (projectId, enabled) VALUES (?, ?)",
          )
          .run(projects[index]!, enabled);
        before
          .prepare(
            "INSERT INTO execution_intent_dangerously_skip_sandbox (intentId, enabled) VALUES (?, ?)",
          )
          .run(intents[index]!, enabled);
      }
    } finally {
      before.close();
    }
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[31]);
    await run(dirs.data);
    const snapshot = readStartupState(dirs.data)?.snapshot;
    assert.equal(snapshot?.from, 31);
    assert.ok(snapshot?.path);
    assert.equal(schemaDigest(snapshot.path), SCHEMA_PINS[31]);
    const current = new DatabaseSync(database, { readOnly: true });
    try {
      const domain = new DomainStore(current);
      assert.deepEqual(
        projects.map((projectId) => domain.sandboxLevel(projectId)),
        ["unsandboxed", "strict", "strict"],
      );
      assert.deepEqual(
        intents.map(
          (intentId) =>
            (
              current
                .prepare(
                  "SELECT level FROM execution_intent_sandbox_level WHERE intentId = ?",
                )
                .get(intentId) as { level: string } | undefined
            )?.level ?? null,
        ),
        ["unsandboxed", "strict", null],
      );
      assert.deepEqual(
        current
          .prepare(
            "SELECT name FROM sqlite_schema WHERE name IN ('project_dangerously_skip_sandbox', 'execution_intent_dangerously_skip_sandbox')",
          )
          .all(),
        [],
      );
      assert.deepEqual(current.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      current.close();
    }
    assert.equal(recordedLevel(dirs.data), MIGRATION_LEVEL);
  } finally {
    dirs.cleanup();
  }
});

test("escalate-auto-review migration widens level 33 sandbox levels in place and adds the review table empty", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 33);
    const database = join(dirs.data, "standalone.sqlite");
    const projectId = randomUUID(),
      intentId = randomUUID();
    const before = new DatabaseSync(database);
    try {
      new DomainStore(before).execute({
        type: "project.create",
        actor: "operator",
        key: randomUUID(),
        projectId,
        name: "Review project",
        leadProfileId: null,
        instructions: "Retained instructions",
      });
      before
        .prepare(
          `INSERT INTO execution_intents
          (id, workId, prompt, workspace, state, accountType, sandbox, approval)
          VALUES (?, ?, 'p', '/w', 'completed', 'chatgpt', 'workspaceWrite', 'never')`,
        )
        .run(intentId, randomUUID());
      undoAutoReview(before);
      before
        .prepare(
          "INSERT INTO project_sandbox_level (projectId, level) VALUES (?, 'escalate-approval')",
        )
        .run(projectId);
      before
        .prepare(
          "INSERT INTO execution_intent_sandbox_level (intentId, level) VALUES (?, 'escalate-approval')",
        )
        .run(intentId);
      assert.throws(() =>
        before
          .prepare(
            "UPDATE project_sandbox_level SET level = 'escalate-auto-review'",
          )
          .run(),
      );
    } finally {
      before.close();
    }
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[33]);
    await run(dirs.data);
    const snapshot = readStartupState(dirs.data)?.snapshot;
    assert.equal(snapshot?.from, 33);
    assert.ok(snapshot?.path);
    assert.equal(schemaDigest(snapshot.path), SCHEMA_PINS[33]);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
    const current = new DatabaseSync(database);
    try {
      assert.equal(
        new DomainStore(current).sandboxLevel(projectId),
        "escalate-approval",
      );
      assert.equal(
        current
          .prepare(
            "SELECT level FROM execution_intent_sandbox_level WHERE intentId = ?",
          )
          .get(intentId)?.level,
        "escalate-approval",
      );
      current
        .prepare(
          "UPDATE project_sandbox_level SET level = 'escalate-auto-review'",
        )
        .run();
      current
        .prepare(
          "UPDATE execution_intent_sandbox_level SET level = 'escalate-auto-review'",
        )
        .run();
      assert.equal(
        current.prepare("SELECT COUNT(*) AS n FROM sandbox_reviews").get()?.n,
        0,
      );
      assert.deepEqual(current.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      current.close();
    }
    // A further start finds nothing to migrate and keeps the widened tables and their rows.
    await run(dirs.data);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
    const reopened = new DatabaseSync(database, { readOnly: true });
    try {
      assert.equal(
        new DomainStore(reopened).sandboxLevel(projectId),
        "escalate-auto-review",
      );
    } finally {
      reopened.close();
    }
    assert.equal(recordedLevel(dirs.data), MIGRATION_LEVEL);
  } finally {
    dirs.cleanup();
  }
});

test("escalate-approval migration widens level 32 sandbox levels in place and adds the escalation table empty", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 32);
    const database = join(dirs.data, "standalone.sqlite");
    const projectId = randomUUID(),
      intentId = randomUUID();
    const before = new DatabaseSync(database);
    try {
      new DomainStore(before).execute({
        type: "project.create",
        actor: "operator",
        key: randomUUID(),
        projectId,
        name: "Escalation project",
        leadProfileId: null,
        instructions: "Retained instructions",
      });
      before
        .prepare(
          `INSERT INTO execution_intents
          (id, workId, prompt, workspace, state, accountType, sandbox, approval)
          VALUES (?, ?, 'p', '/w', 'completed', 'chatgpt', 'workspaceWrite', 'never')`,
        )
        .run(intentId, randomUUID());
      undoAutoReview(before);
      undoEscalateApproval(before);
      before
        .prepare(
          "INSERT INTO project_sandbox_level (projectId, level) VALUES (?, 'unsandboxed')",
        )
        .run(projectId);
      before
        .prepare(
          "INSERT INTO execution_intent_sandbox_level (intentId, level) VALUES (?, 'unsandboxed')",
        )
        .run(intentId);
      assert.throws(() =>
        before
          .prepare(
            "UPDATE project_sandbox_level SET level = 'escalate-approval'",
          )
          .run(),
      );
    } finally {
      before.close();
    }
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[32]);
    await run(dirs.data);
    const snapshot = readStartupState(dirs.data)?.snapshot;
    assert.equal(snapshot?.from, 32);
    assert.ok(snapshot?.path);
    assert.equal(schemaDigest(snapshot.path), SCHEMA_PINS[32]);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
    const current = new DatabaseSync(database);
    try {
      assert.equal(
        new DomainStore(current).sandboxLevel(projectId),
        "unsandboxed",
      );
      assert.equal(
        current
          .prepare(
            "SELECT level FROM execution_intent_sandbox_level WHERE intentId = ?",
          )
          .get(intentId)?.level,
        "unsandboxed",
      );
      current
        .prepare("UPDATE project_sandbox_level SET level = 'escalate-approval'")
        .run();
      current
        .prepare(
          "UPDATE execution_intent_sandbox_level SET level = 'escalate-approval'",
        )
        .run();
      assert.equal(
        current.prepare("SELECT COUNT(*) AS n FROM sandbox_escalations").get()
          ?.n,
        0,
      );
      assert.deepEqual(current.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      current.close();
    }
    // A further start finds nothing to migrate and keeps the widened tables and their rows.
    await run(dirs.data);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
    const reopened = new DatabaseSync(database, { readOnly: true });
    try {
      assert.equal(
        new DomainStore(reopened).sandboxLevel(projectId),
        "escalate-approval",
      );
    } finally {
      reopened.close();
    }
    assert.equal(recordedLevel(dirs.data), MIGRATION_LEVEL);
  } finally {
    dirs.cleanup();
  }
});

test("sandbox level migration snapshots level 16 and adds both tables empty, so every project stays strict", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 16);
    const before = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    before.exec(
      "DROP TABLE project_sandbox_level; DROP TABLE execution_intent_sandbox_level",
    );
    before.close();
    await run(dirs.data);
    const snapshots = startupSnapshots(dirs.snapshots);
    assert.equal(snapshots.length, 1);
    const snapshot = join(dirs.snapshots, snapshots[0]!);
    await verifySnapshot(snapshot);
    const prior = new DatabaseSync(join(snapshot, "standalone.sqlite"), {
      readOnly: true,
    });
    const current = new DatabaseSync(join(dirs.data, "standalone.sqlite"), {
      readOnly: true,
    });
    try {
      for (const table of [
        "project_sandbox_level",
        "execution_intent_sandbox_level",
      ]) {
        assert.equal(
          prior
            .prepare("SELECT name FROM sqlite_schema WHERE name = ?")
            .get(table),
          undefined,
        );
        assert.equal(
          current.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n,
          0,
        );
      }
      for (const table of [
        "project_dangerously_skip_sandbox",
        "execution_intent_dangerously_skip_sandbox",
      ])
        assert.equal(
          current
            .prepare("SELECT name FROM sqlite_schema WHERE name = ?")
            .get(table),
          undefined,
        );
      assert.deepEqual(current.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      prior.close();
      current.close();
    }
    assert.equal(readStartupState(dirs.data)?.snapshot?.from, 16);
    assert.equal(readStartupState(dirs.data)?.snapshot?.to, MIGRATION_LEVEL);
    assert.equal(recordedLevel(dirs.data), MIGRATION_LEVEL);
  } finally {
    dirs.cleanup();
  }
});

test("Unstack journal migration snapshots level 13 before creating task-owned rows and preserves retained private values", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 13);
    const before = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    before.exec("DROP TABLE delivery_unstack_operations");
    before
      .prepare("INSERT INTO deleted_project_redaction_values VALUES (?)")
      .run("retained-unstack-migration-private");
    before.close();
    await run(dirs.data);
    const snapshots = startupSnapshots(dirs.snapshots);
    assert.equal(snapshots.length, 1);
    const snapshot = join(dirs.snapshots, snapshots[0]!);
    await verifySnapshot(snapshot);
    const prior = new DatabaseSync(join(snapshot, "standalone.sqlite"), {
      readOnly: true,
    });
    const current = new DatabaseSync(join(dirs.data, "standalone.sqlite"), {
      readOnly: true,
    });
    try {
      assert.equal(
        prior
          .prepare(
            "SELECT name FROM sqlite_schema WHERE name='delivery_unstack_operations'",
          )
          .get(),
        undefined,
      );
      assert.equal(
        current
          .prepare("SELECT COUNT(*) AS n FROM delivery_unstack_operations")
          .get()?.n,
        0,
      );
      assert.deepEqual(
        current.prepare("SELECT * FROM deleted_project_redaction_values").all(),
        prior.prepare("SELECT * FROM deleted_project_redaction_values").all(),
      );
      assert.deepEqual(current.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      prior.close();
      current.close();
    }
    assert.equal(readStartupState(dirs.data)?.snapshot?.from, 13);
    assert.equal(readStartupState(dirs.data)?.snapshot?.to, MIGRATION_LEVEL);
    assert.equal(recordedLevel(dirs.data), MIGRATION_LEVEL);
  } finally {
    dirs.cleanup();
  }
});

test("Inbox lifecycle migration snapshots level 22 and initializes both tables without ownership changes", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 22);
    const database = join(dirs.data, "standalone.sqlite"),
      before = new DatabaseSync(database);
    undoLevel34(before);
    before.exec(
      `${undoLevel28}${undoLevel24}DROP TABLE inbox_lifecycle_receipts; DROP TABLE inbox_lifecycle`,
    );
    restoreDraftingSchema25(before);
    before.close();
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[22]);
    await run(dirs.data);
    const snapshots = startupSnapshots(dirs.snapshots);
    assert.equal(snapshots.length, 1);
    const snapshot = join(dirs.snapshots, snapshots[0]!);
    await verifySnapshot(snapshot);
    assert.equal(schemaDigest(snapshot), SCHEMA_PINS[22]);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
    const current = new DatabaseSync(database, { readOnly: true });
    try {
      for (const table of ["inbox_lifecycle", "inbox_lifecycle_receipts"])
        assert.equal(
          current.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n,
          0,
        );
    } finally {
      current.close();
    }
  } finally {
    dirs.cleanup();
  }
});

test("request-only refusal migration snapshots level 21 and preserves restart lineage", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 21);
    const db = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    undoLevel34(db);
    restoreRequestSchema21(db);
    restoreDraftingSchema25(db);
    db.exec(
      `${undoLevel28}${undoLevel24}DROP TABLE inbox_lifecycle_receipts; DROP TABLE inbox_lifecycle`,
    );
    db.exec(`INSERT INTO execution_intents (id,workId,prompt,workspace,state,threadId,turnId,accountType,sandbox,approval)
      VALUES ('00000000-0000-4000-8000-000000000001','legacy-refused','p','/legacy','completed',NULL,NULL,'chatgpt','workspaceWrite','never');
      INSERT INTO turn_requests (requestKey,workId,kind,prompt,state) VALUES ('legacy-key','legacy-refused','direct','p','completed');
      INSERT INTO turn_request_restarts VALUES ('legacy-refused','legacy-successor','legacy-task','legacy-command');`);
    const lineage = db.prepare("SELECT * FROM turn_request_restarts").all();
    db.close();
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[21]);
    await run(dirs.data);
    const snapshots = startupSnapshots(dirs.snapshots);
    assert.equal(snapshots.length, 1);
    const snapshot = join(dirs.snapshots, snapshots[0]!);
    await verifySnapshot(snapshot);
    assert.equal(schemaDigest(snapshot), SCHEMA_PINS[21]);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
    const current = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    assert.equal(
      current
        .prepare("SELECT COUNT(*) AS n FROM assignment_request_refusals")
        .get()?.n,
      0,
    );
    assert.equal(
      current.prepare("PRAGMA foreign_key_list(turn_request_restarts)").get()
        ?.table,
      "turn_requests",
    );
    assert.deepEqual(
      current.prepare("SELECT * FROM turn_request_restarts").all(),
      lineage,
    );
    current.close();
    await assert.rejects(run(dirs.data, 21), refusal("startup-schema-newer"));
  } finally {
    dirs.cleanup();
  }
});

test("withdrawn-state migration rebuilds level 28 assignments and keeps every row", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 28);
    const database = join(dirs.data, "standalone.sqlite");
    const before = new DatabaseSync(database);
    const projectId = randomUUID(),
      taskId = randomUUID(),
      profileId = randomUUID(),
      children = [randomUUID(), randomUUID(), randomUUID()];
    try {
      undoLevel34(before);
      // Today's store seeds the rows; it reads the avatar column and writes a project's sandbox
      // level, both dropped again below.
      before.exec(
        "ALTER TABLE profiles ADD COLUMN avatar TEXT; CREATE TABLE project_sandbox_level (projectId TEXT PRIMARY KEY, level TEXT NOT NULL)",
      );
      const domain = new DomainStore(before);
      domain.execute({
        type: "profile.create",
        actor: "operator",
        key: randomUUID(),
        profileId,
        name: "Retained lead",
        instructions: "Lead",
        capabilities: "delegate",
      });
      domain.execute({
        type: "project.create",
        actor: "operator",
        key: randomUUID(),
        projectId,
        name: "Retained project",
        leadProfileId: profileId,
      });
      domain.execute({
        type: "task.create",
        actor: "operator",
        key: randomUUID(),
        projectId,
        taskId,
        title: "Retained task",
        outcome: "Deliver",
        ready: true,
      });
      const lead = String(domain.ensureLeadAssignment(taskId)?.id);
      let requester = lead;
      for (const id of children) {
        domain.execute({
          type: "assignment.create",
          actor: "agent",
          key: randomUUID(),
          projectId,
          taskId,
          assignmentId: id,
          profileId,
          brief: "Retained delegate",
          resultDestination: "requester",
          requesterAssignmentId: requester,
        });
        requester = id;
      }
      before.exec(`UPDATE domain_assignments SET state = 'running' WHERE id = '${children[0]}';
        UPDATE domain_assignments SET state = 'completed' WHERE id = '${children[1]}';
        UPDATE domain_assignments SET state = 'held' WHERE id = '${children[2]}';`);
      before.exec(
        "ALTER TABLE profiles DROP COLUMN avatar; DROP TABLE project_sandbox_level",
      );
    } finally {
      before.close();
    }
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[28]);
    const rows = (file: string) => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db
          .prepare(
            "SELECT rowid AS rowid, * FROM domain_assignments ORDER BY rowid",
          )
          .all();
      } finally {
        db.close();
      }
    };
    const retained = rows(database);
    assert.deepEqual(
      retained.map((row) => row.state),
      ["pending", "running", "completed", "held"],
    );
    await run(dirs.data);
    const snapshots = startupSnapshots(dirs.snapshots);
    assert.equal(snapshots.length, 1);
    const snapshot = join(dirs.snapshots, snapshots[0]!);
    await verifySnapshot(snapshot);
    assert.equal(schemaDigest(snapshot), SCHEMA_PINS[28]);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
    assert.deepEqual(rows(database), retained);
    const current = new DatabaseSync(database);
    try {
      assert.deepEqual(current.prepare("PRAGMA foreign_key_check").all(), []);
      assert.ok(
        current
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'domain_assignments_taskId'",
          )
          .get(),
      );
      current
        .prepare(
          "UPDATE domain_assignments SET state = 'withdrawn' WHERE id = ?",
        )
        .run(children[0]!);
      assert.throws(
        () =>
          current
            .prepare(
              "UPDATE domain_assignments SET state = 'cancelled' WHERE id = ?",
            )
            .run(children[0]!),
        /CHECK constraint failed/,
      );
    } finally {
      current.close();
    }
    const bytes = readFileSync(database);
    await assert.rejects(run(dirs.data, 28), refusal("startup-schema-newer"));
    assert.deepEqual(readFileSync(database), bytes);
  } finally {
    dirs.cleanup();
  }
});

test("withdrawn-state migration refuses an assignment schema it does not recognize", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 28);
    const database = join(dirs.data, "standalone.sqlite");
    const before = new DatabaseSync(database);
    undoLevel34(before);
    rebuildAssignmentCheck(
      before,
      "CHECK(state IN ('pending','running','completed','held'))",
      "CHECK(state IN ('pending','running','completed','held','paused'))",
    );
    before.close();
    await assert.rejects(run(dirs.data), /Unrecognized assignment schema/);
    const after = new DatabaseSync(database, { readOnly: true });
    try {
      assert.match(
        (
          after
            .prepare(
              "SELECT sql FROM sqlite_schema WHERE name = 'domain_assignments'",
            )
            .get() as { sql: string }
        ).sql,
        /'paused'\)\)/,
      );
    } finally {
      after.close();
    }
  } finally {
    dirs.cleanup();
  }
});

test("summary storage upgrades the pinned level 34 without inventing historical admission facts", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 34);
    const database = join(dirs.data, "standalone.sqlite");
    const before = new DatabaseSync(database);
    const projectId = randomUUID(),
      intentId = randomUUID();
    new DomainStore(before).execute({
      type: "project.create",
      actor: "operator",
      key: randomUUID(),
      projectId,
      name: "Retained reasoning project",
      leadProfileId: null,
    });
    before
      .prepare(
        "INSERT INTO project_reasoning_summaries (projectId,enabled) VALUES (?,1)",
      )
      .run(projectId);
    before
      .prepare(`INSERT INTO execution_intents
      (id,workId,prompt,workspace,state,accountType,sandbox,approval)
      VALUES (?,?,'retained','/tmp/retained','ready','existing-login','workspaceWrite','never')`)
      .run(intentId, `work:${intentId}`);
    before
      .prepare(
        "INSERT INTO execution_intent_reasoning_summaries (intentId,enabled,captureMode,generation) VALUES (?,1,'enhanced',0)",
      )
      .run(intentId);
    undoReasoningStorage(before);
    before.close();
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[34]);
    await run(dirs.data);
    const snapshot = readStartupState(dirs.data)?.snapshot;
    assert.equal(snapshot?.from, 34);
    assert.ok(snapshot?.path);
    assert.equal(schemaDigest(snapshot.path), SCHEMA_PINS[34]);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
    const after = new DatabaseSync(database);
    try {
      assert.deepEqual(
        {
          ...after
            .prepare(
              "SELECT enabled,captureMode,generation FROM execution_intent_reasoning_summaries WHERE intentId=?",
            )
            .get(intentId),
        },
        { enabled: 1, captureMode: null, generation: null },
      );
      assert.equal(new DomainStore(after).reasoningSummaries(projectId), true);
      assert.equal(
        after
          .prepare("SELECT COUNT(*) AS n FROM conversation_reasoning_summaries")
          .get()?.n,
        0,
      );
    } finally {
      after.close();
    }
    await assert.rejects(run(dirs.data, 34), refusal("startup-schema-newer"));
  } finally {
    dirs.cleanup();
  }
});

test("completed-recipient migration preserves level 35 rows, foreign keys and exact schema on repeated startup", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 35);
    const database = join(dirs.data, "standalone.sqlite");
    const before = new DatabaseSync(database);
    const domain = new DomainStore(before);
    const projectId = randomUUID(),
      profileId = randomUUID(),
      taskId = randomUUID();
    domain.execute({
      type: "profile.create",
      actor: "operator",
      key: randomUUID(),
      profileId,
      name: "Lead",
      instructions: "Deliver",
      capabilities: "code",
    });
    domain.execute({
      type: "project.create",
      actor: "operator",
      key: randomUUID(),
      projectId,
      name: "Retained result history",
      leadProfileId: profileId,
    });
    domain.execute({
      type: "task.create",
      actor: "operator",
      key: randomUUID(),
      projectId,
      taskId,
      title: "Task",
      outcome: "Deliver",
      ready: false,
    });
    const assignmentId = String(domain.ensureLeadAssignment(taskId)!.id);
    for (const reason of ["delegate-withdrawn", "sandbox-escalation"]) {
      const eventId = randomUUID();
      before
        .prepare(
          "INSERT INTO coordination_inbox_events (eventId,taskId,recipientAssignmentId,eventType,payload) VALUES (?,?,?,'operator-message','{}')",
        )
        .run(eventId, taskId, assignmentId);
      before
        .prepare(
          "INSERT INTO coordination_undeliverable_inbox_events (eventId,assignmentId,reason) VALUES (?,?,?)",
        )
        .run(eventId, assignmentId, reason);
    }
    const retained = before
      .prepare(
        "SELECT * FROM coordination_undeliverable_inbox_events ORDER BY eventId",
      )
      .all();
    undoCompletedRecipient(before);
    before.close();
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[35]);
    await run(dirs.data);
    const snapshot = readStartupState(dirs.data)?.snapshot;
    assert.equal(snapshot?.from, 35);
    assert.ok(snapshot?.path);
    assert.equal(schemaDigest(snapshot.path), SCHEMA_PINS[35]);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
    const after = new DatabaseSync(database);
    try {
      assert.deepEqual(
        after
          .prepare(
            "SELECT * FROM coordination_undeliverable_inbox_events ORDER BY eventId",
          )
          .all(),
        retained,
      );
      assert.deepEqual(after.prepare("PRAGMA foreign_key_check").all(), []);
      const eventId = randomUUID();
      after
        .prepare(
          "INSERT INTO coordination_inbox_events (eventId,taskId,recipientAssignmentId,eventType,payload) VALUES (?,?,?,'assignment-result','{}')",
        )
        .run(eventId, taskId, assignmentId);
      after
        .prepare(
          "INSERT INTO coordination_undeliverable_inbox_events (eventId,assignmentId,reason) VALUES (?,?,'recipient-completed')",
        )
        .run(eventId, assignmentId);
    } finally {
      after.close();
    }
    const settled = schemaState(dirs.data);
    await run(dirs.data);
    assert.equal(schemaState(dirs.data), settled);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
  } finally {
    dirs.cleanup();
  }
});

test("completed-recipient migration refuses an unknown CHECK atomically", async () => {
  const dirs = layout();
  try {
    await run(dirs.data);
    const db = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    try {
      widenCheck(
        db,
        "coordination_undeliverable_inbox_events",
        "CHECK(reason IN ('delegate-withdrawn','sandbox-escalation','recipient-completed'))",
        "CHECK(reason IN ('delegate-withdrawn','unexpected'))",
      );
      const before = schemaState(dirs.data);
      assert.throws(
        () => new CoordinationStore(db, new DomainStore(db)).migrate(),
        /Unrecognized coordination_undeliverable_inbox_events schema; migration refused/,
      );
      assert.equal(schemaState(dirs.data), before);
    } finally {
      db.close();
    }
  } finally {
    dirs.cleanup();
  }
});

test("snooze and priority migration snapshots level 45 and leaves every task at normal priority, set by no one and not snoozed", async () => {
  const dirs = layout();
  const projectId = randomUUID(),
    profileId = randomUUID(),
    taskId = randomUUID();
  try {
    await run(dirs.data, 45);
    const before = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    const seed = new DomainStore(before);
    const operator = (body: Record<string, unknown>) =>
      seed.execute({ key: randomUUID(), actor: "operator", ...body } as never);
    operator({
      type: "profile.create",
      profileId,
      name: "Lead",
      instructions: "Work",
      capabilities: "work",
    });
    operator({
      type: "project.create",
      projectId,
      name: "Retained tasks",
      leadProfileId: profileId,
    });
    operator({
      type: "task.create",
      projectId,
      taskId,
      title: "Existing",
      outcome: "Do it",
    });
    undoSnoozePriority(before);
    before.close();
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[45]);
    await run(dirs.data);
    const snapshot = readStartupState(dirs.data)?.snapshot;
    assert.equal(snapshot?.from, 45);
    assert.ok(snapshot?.path);
    assert.equal(schemaDigest(snapshot.path), SCHEMA_PINS[45]);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
    const after = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    try {
      assert.deepEqual(new DomainStore(after).taskInbox(taskId), {
        priority: "normal",
        prioritySetBy: null,
        snoozedUntil: null,
      });
    } finally {
      after.close();
    }
  } finally {
    dirs.cleanup();
  }
});

test("message item migration snapshots level 49 and leaves every task without a message", async () => {
  const dirs = layout();
  const projectId = randomUUID(),
    profileId = randomUUID(),
    taskId = randomUUID();
  try {
    await run(dirs.data, 49);
    const before = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    const seed = new DomainStore(before);
    const operator = (body: Record<string, unknown>) =>
      seed.execute({ key: randomUUID(), actor: "operator", ...body } as never);
    operator({
      type: "profile.create",
      profileId,
      name: "Lead",
      instructions: "Work",
      capabilities: "work",
    });
    operator({
      type: "project.create",
      projectId,
      name: "Retained tasks",
      leadProfileId: profileId,
    });
    operator({
      type: "task.create",
      projectId,
      taskId,
      title: "Existing",
      outcome: "Do it",
    });
    undoTaskMessages(before);
    before.close();
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[49]);
    await run(dirs.data);
    const snapshot = readStartupState(dirs.data)?.snapshot;
    assert.equal(snapshot?.from, 49);
    assert.ok(snapshot?.path);
    assert.equal(schemaDigest(snapshot.path), SCHEMA_PINS[49]);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
    const after = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    try {
      assert.equal(new DomainStore(after).taskMessage(taskId), null);
    } finally {
      after.close();
    }
  } finally {
    dirs.cleanup();
  }
});

test("connector tool list migration snapshots level 52 and gives existing agents an empty list", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 52);
    const before = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    const profileId = randomUUID();
    new DomainStore(before).execute({
      type: "profile.create",
      key: randomUUID(),
      actor: "operator",
      profileId,
      name: "Existing",
      instructions: "Work",
      capabilities: "work",
    });
    undoConnectorTools(before);
    before.close();
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[52]);
    await run(dirs.data);
    assert.equal(readStartupState(dirs.data)?.snapshot?.from, 52);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
    const after = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    try {
      assert.deepEqual(
        new DomainStore(after).profileConnectorTools(profileId),
        [],
      );
    } finally {
      after.close();
    }
  } finally {
    dirs.cleanup();
  }
});

test("subject thread migration snapshots level 54 and adds both tables empty", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 54);
    const before = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    undoAssistantThreads(before);
    before.close();
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[54]);
    await run(dirs.data);
    assert.equal(readStartupState(dirs.data)?.snapshot?.from, 54);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
    const after = new DatabaseSync(join(dirs.data, "standalone.sqlite"), {
      readOnly: true,
    });
    try {
      for (const table of ["assistant_threads", "assistant_messages"])
        assert.deepEqual(
          { ...after.prepare(`SELECT count(*) AS n FROM ${table}`).get() },
          { n: 0 },
          table,
        );
    } finally {
      after.close();
    }
  } finally {
    dirs.cleanup();
  }
});

test("sandbox action kind migration snapshots level 53 and adds the column to reviews and escalations", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 53);
    const before = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    undoSandboxActionKind(before);
    before.close();
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[53]);
    await run(dirs.data);
    assert.equal(readStartupState(dirs.data)?.snapshot?.from, 53);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
  } finally {
    dirs.cleanup();
  }
});

test("schedule migration snapshots level 46 and adds the empty schedule tables", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 46);
    const before = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    undoSchedules(before);
    before.close();
    await run(dirs.data);
    assert.equal(readStartupState(dirs.data)?.snapshot?.from, 46);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
  } finally {
    dirs.cleanup();
  }
});

test("built-in project migration snapshots level 43 and gives an existing installation the built-in project", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 43);
    const before = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    undoBuiltInProject(before);
    before.close();
    await run(dirs.data);
    const snapshot = readStartupState(dirs.data)?.snapshot;
    assert.equal(snapshot?.from, 43);
    assert.ok(snapshot?.path);
    const projects = (path: string) => {
      const db = new DatabaseSync(join(path, "standalone.sqlite"), {
        readOnly: true,
      });
      try {
        return db
          .prepare(
            "SELECT id, name, paused, leadProfileId FROM domain_projects",
          )
          .all()
          .map((row) => ({ ...row }));
      } finally {
        db.close();
      }
    };
    assert.deepEqual(projects(snapshot.path), []);
    assert.deepEqual(projects(dirs.data), [
      {
        id: builtInProject.id,
        name: "Personal",
        paused: 0,
        leadProfileId: null,
      },
    ]);
  } finally {
    dirs.cleanup();
  }
});

test("an upgrade where a project is already named Personal gives the built-in project the next free name", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 43);
    const before = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    undoBuiltInProject(before);
    const ownId = randomUUID();
    new DomainStore(before).execute({
      type: "project.create",
      actor: "operator",
      key: randomUUID(),
      projectId: ownId,
      name: "personal",
      leadProfileId: null,
    });
    before.close();
    await run(dirs.data);
    const after = new DatabaseSync(join(dirs.data, "standalone.sqlite"), {
      readOnly: true,
    });
    try {
      const name = (id: string) =>
        (
          after
            .prepare("SELECT name FROM domain_projects WHERE id = ?")
            .get(id) as {
            name: string;
          }
        ).name;
      assert.equal(name(ownId), "personal");
      assert.equal(name(builtInProject.id), "Personal 2");
    } finally {
      after.close();
    }
  } finally {
    dirs.cleanup();
  }
});

test("agent-created task migration snapshots level 42, adds the tables empty and keeps existing dependencies the operator's", async () => {
  const dirs = layout();
  const projectId = randomUUID(),
    profileId = randomUUID(),
    [dependent, blocker, other] = [randomUUID(), randomUUID(), randomUUID()];
  try {
    await run(dirs.data, 42);
    const before = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    const seed = new DomainStore(before);
    const operator = (body: Record<string, unknown>) =>
      seed.execute({ key: randomUUID(), actor: "operator", ...body } as never);
    operator({
      type: "profile.create",
      profileId,
      name: "Lead",
      instructions: "Work",
      capabilities: "work",
    });
    operator({
      type: "project.create",
      projectId,
      name: "Retained dependencies",
      leadProfileId: profileId,
    });
    for (const taskId of [dependent, blocker, other])
      operator({
        type: "task.create",
        projectId,
        taskId,
        title: taskId,
        outcome: "Do it",
      });
    operator({
      type: "dependency.add",
      projectId,
      taskId: dependent,
      blockerTaskId: blocker,
      expectedVersion: 1,
    });
    undoAgentCreatedTasks(before);
    before.close();
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[42]);
    await run(dirs.data);
    const snapshot = readStartupState(dirs.data)?.snapshot;
    assert.equal(snapshot?.from, 42);
    assert.ok(snapshot?.path);
    assert.equal(schemaDigest(snapshot.path), SCHEMA_PINS[42]);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
    const after = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    try {
      for (const table of [
        "agent_created_tasks",
        "dependency_resumes",
        "dependency_edit_versions",
        "creation_cap_refusals",
      ])
        assert.equal(
          after.prepare(`SELECT count(*) n FROM ${table}`).get()?.n,
          0,
        );
      assert.equal(
        after.prepare("SELECT agentAdded FROM local_dependencies").get()
          ?.agentAdded,
        0,
      );
      // A dependency from before the upgrade is the operator's, so no agent can remove it.
      assert.throws(
        () =>
          new DomainStore(after).execute({
            type: "dependency.remove",
            key: randomUUID(),
            actor: "agent",
            agentTaskId: other,
            projectId,
            taskId: dependent,
            blockerTaskId: blocker,
            expectedVersion: 2,
          }),
        /Only the operator can remove/,
      );
    } finally {
      after.close();
    }
  } finally {
    dirs.cleanup();
  }
});

test("agent avatar migration snapshots level 41 and leaves every agent without an avatar", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 41);
    const before = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    undoAgentAvatar(before);
    before.close();
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[41]);
    await run(dirs.data);
    const snapshot = readStartupState(dirs.data)?.snapshot;
    assert.equal(snapshot?.from, 41);
    assert.ok(snapshot?.path);
    assert.equal(schemaDigest(snapshot.path), SCHEMA_PINS[41]);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
  } finally {
    dirs.cleanup();
  }
});

test("agent change request migration snapshots level 40 and adds the table empty", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 40);
    const before = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    undoAgentChangeRequests(before);
    before.close();
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[40]);
    await run(dirs.data);
    const snapshot = readStartupState(dirs.data)?.snapshot;
    assert.equal(snapshot?.from, 40);
    assert.ok(snapshot?.path);
    assert.equal(schemaDigest(snapshot.path), SCHEMA_PINS[40]);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
    const after = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    try {
      assert.equal(
        after.prepare("SELECT count(*) n FROM delivery_change_requests").get()
          ?.n,
        0,
      );
    } finally {
      after.close();
    }
  } finally {
    dirs.cleanup();
  }
});

test("leftover settlement migration snapshots level 38 and adds the table empty", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 38);
    const before = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    undoLeftoverSettlements(before);
    before.close();
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[38]);
    await run(dirs.data);
    const snapshot = readStartupState(dirs.data)?.snapshot;
    assert.equal(snapshot?.from, 38);
    assert.ok(snapshot?.path);
    assert.equal(schemaDigest(snapshot.path), SCHEMA_PINS[38]);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
    const after = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    try {
      assert.equal(
        after
          .prepare("SELECT count(*) n FROM closed_task_leftover_settlements")
          .get()?.n,
        0,
      );
    } finally {
      after.close();
    }
  } finally {
    dirs.cleanup();
  }
});

test("workspace lifecycle migration snapshots exact level37 and retains unknown legacy ages", async () => {
  const dirs = layout();
  try {
    await run(dirs.data, 37);
    const before = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    // A level 37 archival hold kept for a Git-uncertain workspace: it has no owner to release it.
    const domain = new DomainStore(before);
    const projectId = randomUUID(),
      taskId = randomUUID(),
      workspaceId = randomUUID();
    domain.execute({
      type: "project.create",
      actor: "operator",
      key: randomUUID(),
      projectId,
      name: "Legacy hold",
      leadProfileId: null,
    });
    domain.execute({
      type: "task.create",
      actor: "operator",
      key: randomUUID(),
      projectId,
      taskId,
      title: "Task",
      outcome: "O",
    });
    undoWorkspaceLifecycle(before);
    before
      .prepare(
        "INSERT INTO task_workspace_bindings (taskId, workspaceId, path, repositories, state, reason, gitUncertain, createdAt, updatedAt) VALUES (?, ?, ?, '[]', 'held', 'uncertain', 1, ?, ?)",
      )
      .run(
        taskId,
        workspaceId,
        join(dirs.data, "workspaces", workspaceId),
        new Date().toISOString(),
        new Date().toISOString(),
      );
    before
      .prepare("INSERT INTO task_archival_holds (taskId, reason) VALUES (?, ?)")
      .run(taskId, "Task archival in progress");
    before.close();
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[37]);
    await run(dirs.data);
    const snapshot = readStartupState(dirs.data)?.snapshot;
    assert.equal(snapshot?.from, 37);
    assert.ok(snapshot?.path);
    assert.equal(schemaDigest(snapshot.path), SCHEMA_PINS[37]);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
    const after = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    try {
      assert.deepEqual(after.prepare("PRAGMA foreign_key_check").all(), []);
      assert.equal(
        after
          .prepare(
            "SELECT count(*) n FROM workspace_generations WHERE taskId<>?",
          )
          .get(taskId)?.n,
        0,
      );
      assert.deepEqual(
        after
          .prepare(
            "SELECT reason, ownerToken FROM task_archival_holds WHERE taskId=?",
          )
          .all(taskId)
          .map((row) => ({ ...row })),
        [{ reason: "Task archival in progress", ownerToken: null }],
      );
    } finally {
      after.close();
    }
    // A repeated start changes nothing and keeps the tokenless hold.
    await run(dirs.data);
    assert.equal(schemaDigest(dirs.data), SCHEMA_PINS[MIGRATION_LEVEL]);
    const again = new DatabaseSync(join(dirs.data, "standalone.sqlite"));
    try {
      assert.equal(
        again
          .prepare(
            "SELECT count(*) n FROM task_archival_holds WHERE taskId=? AND ownerToken IS NULL",
          )
          .get(taskId)?.n,
        1,
      );
    } finally {
      again.close();
    }
    await assert.rejects(run(dirs.data, 37), refusal("startup-schema-newer"));
  } finally {
    dirs.cleanup();
  }
});
