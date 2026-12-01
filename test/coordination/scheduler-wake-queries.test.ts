import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { CoordinationStore } from "../../src/core/coordination.js";
import { DomainStore } from "../../src/core/domain.js";
import { type Database, Store } from "../../src/core/store.js";
import { SchedulerStore } from "../../src/standalone/scheduler.js";
import { SchedulerWakeQueries } from "../../src/standalone/scheduler-wake-queries.js";
import { ExecutionState } from "../../src/standalone/state.js";
import { tmpdir } from "../fixtures/temp.js";

const uuid = (kind: number, n: number) =>
  `${String(kind).padStart(8, "0")}-0000-4000-8000-${String(n).padStart(12, "0")}`;
const assignmentA = uuid(1, 1);
const assignmentB = uuid(1, 2);
const task = uuid(3, 1);

type Sql = string | number | null;

/** Real SQLite database with every owning schema migrated, as at service start. */
function open(filename: string) {
  const db = new DatabaseSync(filename);
  db.exec("PRAGMA foreign_keys = ON");
  new Store(db).ensureHost("test");
  new DomainStore(db).migrate();
  new SchedulerStore(db);
  new ExecutionState(db);
  new CoordinationStore(db).migrate();
  // The queries read persisted rows only; seeding raw rows needs no parents.
  db.exec("PRAGMA foreign_keys = OFF");
  return db;
}

function insert(db: DatabaseSync, table: string, row: Record<string, Sql>) {
  const columns = Object.keys(row);
  db.prepare(
    `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
  ).run(...Object.values(row));
}

const request = (
  workId: string,
  assignmentId: string | null,
  state: string,
  prompt = "prompt",
) =>
  insert(db(), "turn_requests", {
    requestKey: workId,
    workId,
    kind: "assignment",
    assignmentId,
    prompt,
    state,
  });

const completion = (
  requestId: string,
  status: string,
  createdAt: number,
  reviewedResultIds = "[]",
) =>
  insert(db(), "coordination_completion_requests", {
    requestId,
    taskId: task,
    leadAssignmentId: assignmentA,
    leadWorkId: `lead-${requestId}`,
    leadWorkRevision: 1,
    taskVersion: 1,
    reviewedResultIds,
    status,
    revision: 1,
    createdAt,
  });

// Each test installs its own database; helpers above address the current one.
let current: DatabaseSync | undefined;
function db(): DatabaseSync {
  assert.ok(current);
  return current;
}

function withDatabase(
  name: string,
  body: (filename: string, queries: SchedulerWakeQueries) => void,
) {
  test(name, () => {
    const directory = mkdtempSync(join(tmpdir(), "cab-wake-queries-"));
    const filename = join(directory, "wake.sqlite");
    current = open(filename);
    try {
      const queries = new SchedulerWakeQueries(current);
      queries.ensureIndexes();
      body(filename, queries);
    } finally {
      current?.close();
      current = undefined;
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

withDatabase(
  "work identity and unsettled requests read current rows",
  (_filename, queries) => {
    assert.equal(queries.hasWork("w1"), false);
    assert.equal(queries.oldestAssignmentWorkId(assignmentA), undefined);
    assert.deepEqual(queries.unsettledAssignmentWorkIds(assignmentA), []);

    request("w1", assignmentA, "completed");
    request("other", assignmentB, "queued");
    request("w2", assignmentA, "held");
    request("w3", assignmentA, "queued");
    request("w4", assignmentA, "active");
    request("w5", assignmentA, "completed");
    request("direct", null, "queued");

    assert.equal(queries.hasWork("w3"), true);
    assert.equal(queries.hasWork("w3 "), false);
    // Oldest is by sequence and includes work that has since completed.
    assert.equal(queries.oldestAssignmentWorkId(assignmentA), "w1");
    assert.equal(queries.oldestAssignmentWorkId(assignmentB), "other");
    assert.deepEqual(queries.unsettledAssignmentWorkIds(assignmentA), [
      "w2",
      "w3",
      "w4",
    ]);

    // Freshness: every read observes changes made since the previous read.
    db()
      .prepare("UPDATE turn_requests SET state = 'completed' WHERE workId = ?")
      .run("w2");
    request("w6", assignmentA, "queued");
    db().prepare("DELETE FROM turn_requests WHERE workId = ?").run("w1");
    assert.deepEqual(queries.unsettledAssignmentWorkIds(assignmentA), [
      "w3",
      "w4",
      "w6",
    ]);
    assert.equal(queries.oldestAssignmentWorkId(assignmentA), "w2");
    assert.equal(queries.hasWork("w1"), false);
    assert.equal(queries.hasWork("w6"), true);
  },
);

withDatabase(
  "pending completions keep status filter and existing order",
  (_filename, queries) => {
    assert.deepEqual(queries.pendingCompletionIdentities(), []);
    completion("c-late", "pending", 30);
    completion("c-done", "finalized", 5, "not json");
    completion("c-b", "pending", 20);
    completion("c-reject", "rejected", 1);
    // Malformed excluded-column JSON on a qualifying row is never read.
    completion("c-a", "pending", 20, "{broken");

    assert.deepEqual(
      queries.pendingCompletionIdentities().map((item) => item.requestId),
      ["c-a", "c-b", "c-late"],
    );
    assert.deepEqual(queries.pendingCompletionIdentities()[0], {
      requestId: "c-a",
      taskId: task,
      leadAssignmentId: assignmentA,
      leadWorkId: "lead-c-a",
    });

    db()
      .prepare(
        "UPDATE coordination_completion_requests SET status = 'finalized' WHERE requestId = ?",
      )
      .run("c-b");
    completion("c-new", "pending", 1);
    assert.deepEqual(
      queries.pendingCompletionIdentities().map((item) => item.requestId),
      ["c-new", "c-a", "c-late"],
    );
  },
);

function snapshot(db: DatabaseSync) {
  const rows = (sql: string) => JSON.stringify(db.prepare(sql).all());
  return [
    rows("SELECT * FROM turn_requests ORDER BY sequence"),
    rows("SELECT * FROM coordination_completion_requests ORDER BY requestId"),
  ];
}

withDatabase(
  "index initialization is additive, idempotent and survives reopen",
  (filename, queries) => {
    request("w1", assignmentA, "queued");
    completion("c1", "pending", 1);
    const rows = snapshot(db());
    const schema = () =>
      JSON.stringify(
        db()
          .prepare(
            "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name",
          )
          .all(),
      );
    const before = schema();
    const userVersion = db().prepare("PRAGMA user_version").get();

    queries.ensureIndexes();
    queries.ensureIndexes();
    assert.equal(schema(), before);
    assert.deepEqual(snapshot(db()), rows);
    assert.deepEqual(db().prepare("PRAGMA user_version").get(), userVersion);

    // A database that holds history before the indexes exist gains only indexes.
    db().exec(`
    DROP INDEX scheduler_wake_pending_completions;`);
    db().close();
    current = open(filename);
    const reopened = new SchedulerWakeQueries(current);
    reopened.ensureIndexes();
    reopened.ensureIndexes();
    assert.equal(schema(), before);
    assert.deepEqual(snapshot(db()), rows);
    assert.deepEqual(reopened.unsettledAssignmentWorkIds(assignmentA), ["w1"]);
    assert.deepEqual(
      reopened.pendingCompletionIdentities().map((item) => item.requestId),
      ["c1"],
    );
  },
);

test("index initialization requires the owning tables", () => {
  const empty = new DatabaseSync(":memory:");
  try {
    assert.throws(() => new SchedulerWakeQueries(empty).ensureIndexes());
  } finally {
    empty.close();
  }
});

/** Database wrapper that records each statement and what it returned. */
function recording(inner: DatabaseSync) {
  const calls: Array<{
    sql: string;
    parameters: unknown[];
    rows: number;
    bytes: number;
  }> = [];
  const database: Database = {
    exec: (sql) => inner.exec(sql),
    prepare: (sql) => {
      const statement = inner.prepare(sql);
      const record = (parameters: unknown[], result: unknown[]) =>
        calls.push({
          sql,
          parameters,
          rows: result.length,
          bytes: JSON.stringify(result).length,
        });
      return {
        run: (...parameters) => statement.run(...parameters),
        get: (...parameters) => {
          const row = statement.get(...parameters);
          record(parameters, row === undefined ? [] : [row]);
          return row;
        },
        all: (...parameters) => {
          const rows = statement.all(...parameters);
          record(parameters, rows);
          return rows;
        },
      };
    },
  };
  return { database, calls };
}

function exerciseAll(queries: SchedulerWakeQueries) {
  return {
    has: queries.hasWork("live-1"),
    oldest: queries.oldestAssignmentWorkId(assignmentA),
    unsettled: queries.unsettledAssignmentWorkIds(assignmentA),
    completions: queries.pendingCompletionIdentities(),
  };
}

function seedLive() {
  request("live-0", assignmentA, "completed");
  request("live-1", assignmentA, "queued");
  completion("live-c", "pending", 500_000);
}

const forbidden = [
  "*",
  "prompt",
  "reviewedResultIds",
  "rejectionReasons",
  "payload",
];

withDatabase(
  "large unrelated history is neither materialized nor parsed",
  (_filename, queries) => {
    seedLive();
    const small = recording(db());
    const expected = exerciseAll(new SchedulerWakeQueries(small.database));

    const bulk = "x".repeat(2048);
    db().exec("BEGIN");
    const requests = db().prepare(
      "INSERT INTO turn_requests (requestKey, workId, kind, assignmentId, prompt, state) VALUES (?, ?, 'assignment', ?, ?, ?)",
    );
    const completions = db().prepare(
      "INSERT INTO coordination_completion_requests (requestId, taskId, leadAssignmentId, leadWorkId, leadWorkRevision, taskVersion, reviewedResultIds, status, revision, createdAt) VALUES (?, ?, ?, ?, 1, 1, ?, ?, 1, ?)",
    );
    for (let n = 1; n <= 10_000; n++) {
      requests.run(`old-${n}`, `old-${n}`, assignmentA, bulk, "completed");
      requests.run(`oth-${n}`, `oth-${n}`, assignmentB, bulk, "queued");
      completions.run(
        `old-c-${n}`,
        task,
        assignmentA,
        `old-lead-${n}`,
        `not json ${bulk}`,
        n % 2 ? "finalized" : "rejected",
        n,
      );
    }
    db().exec("COMMIT");

    const large = recording(db());
    const actual = exerciseAll(new SchedulerWakeQueries(large.database));
    // Historical sequences differ, so compare against what the small database
    // would answer for the live rows plus the bulk rows that legitimately qualify.
    assert.equal(actual.has, true);
    assert.equal(actual.oldest, "live-0");
    assert.deepEqual(actual.unsettled, ["live-1"]);
    assert.deepEqual(actual.completions, expected.completions);
    assert.deepEqual(actual, { ...expected, unsettled: ["live-1"] });

    for (const [index, call] of large.calls.entries()) {
      const sql = call.sql.replace(/'[^']*'/g, "''");
      for (const column of forbidden)
        assert.ok(!sql.includes(column), `${column} selected by ${call.sql}`);
      assert.deepEqual(
        call.rows,
        small.calls[index]?.rows,
        `materialized row count changed for ${call.sql}`,
      );
      assert.ok(call.bytes < 1024, `projection too large for ${call.sql}`);
    }
    assert.equal(large.calls.length, small.calls.length);
    // Nothing was rewritten by reads alone.
    queries.ensureIndexes();
  },
);

withDatabase(
  "hot queries use identity and status indexes, not history scans",
  () => {
    seedLive();
    const { database, calls } = recording(db());
    exerciseAll(new SchedulerWakeQueries(database));
    assert.equal(calls.length, 4);
    const plans = calls.map((call) => ({
      sql: call.sql,
      details: (
        db()
          .prepare(`EXPLAIN QUERY PLAN ${call.sql}`)
          .all(...(call.parameters as Sql[])) as Array<{ detail: string }>
      ).map((row) => row.detail),
    }));
    for (const plan of plans)
      for (const detail of plan.details)
        assert.ok(
          !/^SCAN \w+$/.test(detail) && !/^SCAN \w+ AS \w+$/.test(detail),
          `unindexed scan in ${plan.sql}: ${detail}`,
        );
    const text = (n: number) => (plans[n]?.details ?? []).join("\n");
    assert.match(text(0), /SEARCH turn_requests USING .*\(workId=\?\)/);
    assert.match(
      text(1),
      /SEARCH turn_requests USING .*INDEX turn_requests_assignmentId_sequence/,
    );
    assert.match(
      text(2),
      /SEARCH turn_requests USING INDEX turn_requests_assignmentId_sequence/,
    );
    assert.match(text(3), /INDEX scheduler_wake_pending_completions/);
  },
);
