import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Database = DatabaseSync;

/**
 * The assistant's own schema (ADR-1042). Each entry is one migration; `PRAGMA user_version`
 * records how many have run. Append new migrations; never edit a released one. All pending
 * migrations run in one transaction, so none may need `PRAGMA foreign_keys`, `VACUUM` or
 * anything else SQLite ignores or rejects inside a transaction.
 */
export const migrations: readonly string[] = [
  `CREATE TABLE threads (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    createdAt INTEGER NOT NULL
  );
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    threadId TEXT NOT NULL REFERENCES threads(id),
    title TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('open','done','cancelled')),
    -- The runtime that holds the task's agent session, and that session's id once started.
    runtime TEXT,
    sessionId TEXT,
    createdAt INTEGER NOT NULL
  );
  CREATE INDEX tasks_thread ON tasks(threadId);
  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    threadId TEXT NOT NULL REFERENCES threads(id),
    sequence INTEGER NOT NULL,
    author TEXT NOT NULL CHECK(author IN ('operator','agent')),
    text TEXT NOT NULL,
    taskId TEXT NOT NULL REFERENCES tasks(id),
    runId TEXT UNIQUE,
    commandId TEXT UNIQUE,
    payloadHash TEXT,
    createdAt INTEGER NOT NULL,
    UNIQUE(threadId, sequence),
    CHECK ((author = 'operator') = (commandId IS NOT NULL AND payloadHash IS NOT NULL)),
    CHECK ((author = 'agent') = (runId IS NOT NULL))
  );
  CREATE INDEX messages_task ON messages(taskId);
  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    taskId TEXT NOT NULL REFERENCES tasks(id),
    state TEXT NOT NULL CHECK(state IN ('queued','running','done','failed')),
    prompt TEXT NOT NULL,
    turnId TEXT,
    -- When the prompt was handed to the runtime; null while the run failed before that.
    dispatchedAt INTEGER,
    createdAt INTEGER NOT NULL,
    finishedAt INTEGER
  );
  CREATE INDEX runs_task ON runs(taskId);
  CREATE TABLE run_items (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    runId TEXT NOT NULL REFERENCES runs(id),
    itemId TEXT NOT NULL,
    lifecycle TEXT NOT NULL CHECK(lifecycle IN ('completed','omitted')),
    text TEXT,
    omissionReason TEXT,
    createdAt INTEGER NOT NULL,
    CHECK ((lifecycle = 'completed') = (text IS NOT NULL AND omissionReason IS NULL)),
    UNIQUE(runId, itemId)
  );
  CREATE TABLE questions (
    id TEXT PRIMARY KEY,
    taskId TEXT NOT NULL REFERENCES tasks(id),
    runId TEXT NOT NULL REFERENCES runs(id),
    kind TEXT NOT NULL CHECK(kind IN ('plain','form','native')),
    -- plain: the question text; form: the cab form; native: the runtime's question set.
    prompt TEXT,
    form TEXT,
    request TEXT,
    -- native: the runtime's item for the request, so a retransmission is the same question.
    requestItemId TEXT,
    -- 1 when the question held a secret as it was captured: it is never shown, only dismissed.
    withheld INTEGER NOT NULL DEFAULT 0 CHECK(withheld IN (0, 1)),
    status TEXT NOT NULL CHECK(status IN ('open','answered','cancelled')),
    answers TEXT,
    revision INTEGER NOT NULL CHECK(revision > 0),
    -- The run carrying a plain or form answer to the agent. The answer is owed again only
    -- while that run failed before its prompt was dispatched (its dispatchedAt is null).
    deliveredRunId TEXT,
    createdAt INTEGER NOT NULL,
    answeredAt INTEGER,
    dismissedAt INTEGER,
    cancelledAt INTEGER,
    CHECK ((status = 'answered') = (answers IS NOT NULL AND answeredAt IS NOT NULL)),
    UNIQUE (runId, requestItemId)
  );
  CREATE INDEX questions_task ON questions(taskId);
  CREATE TABLE receipts (
    commandId TEXT PRIMARY KEY,
    payloadHash TEXT NOT NULL,
    result TEXT NOT NULL,
    createdAt INTEGER NOT NULL
  );
  CREATE TABLE credentials (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    scope TEXT NOT NULL CHECK(scope IN ('read','read-write')),
    verifier TEXT NOT NULL,
    createdAt INTEGER NOT NULL,
    expiresAt INTEGER NOT NULL,
    lastUsedAt INTEGER,
    revokedAt INTEGER
  );`,
  // Context links: the operator's permission for a thread's runs to read another thread.
  `CREATE TABLE context_links (
    id TEXT PRIMARY KEY,
    threadId TEXT NOT NULL REFERENCES threads(id),
    targetThreadId TEXT NOT NULL REFERENCES threads(id),
    lifetime TEXT NOT NULL CHECK(lifetime IN ('request','thread')),
    -- request: the task the link is bound to; thread: null, kept until revoked.
    taskId TEXT REFERENCES tasks(id),
    createdAt INTEGER NOT NULL,
    -- Revoked links are kept for audit and never used again.
    revokedAt INTEGER,
    CHECK (threadId != targetThreadId),
    CHECK ((lifetime = 'request') = (taskId IS NOT NULL))
  );
  CREATE INDEX context_links_thread ON context_links(threadId);`,
  // Attention: archive and snooze, decision deadlines, push subscriptions and the alert ledger.
  `ALTER TABLE threads ADD COLUMN archivedAt INTEGER;
  ALTER TABLE threads ADD COLUMN snoozedUntil INTEGER;
  ALTER TABLE questions ADD COLUMN snoozedUntil INTEGER;
  ALTER TABLE questions ADD COLUMN deadline INTEGER;
  ALTER TABLE questions ADD COLUMN preparationMs INTEGER NOT NULL DEFAULT 0 CHECK(preparationMs >= 0);
  CREATE TABLE push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    createdAt INTEGER NOT NULL,
    revokedAt INTEGER
  );
  -- One row per risk alerted: written before sending, so an unchanged risk alerts at most once.
  CREATE TABLE alerts (
    decisionId TEXT NOT NULL REFERENCES questions(id),
    deadline INTEGER NOT NULL,
    preparationMs INTEGER NOT NULL,
    createdAt INTEGER NOT NULL,
    PRIMARY KEY (decisionId, deadline, preparationMs)
  );`,
  // Watches: a recurring instruction run in its home thread, its occurrences and its own links.
  `CREATE TABLE watches (
    id TEXT PRIMARY KEY,
    homeThreadId TEXT NOT NULL REFERENCES threads(id),
    instruction TEXT NOT NULL,
    intervalMinutes INTEGER NOT NULL CHECK(intervalMinutes BETWEEN 5 AND 10080),
    state TEXT NOT NULL CHECK(state IN ('active','paused','removed')),
    createdBy TEXT NOT NULL CHECK(createdBy IN ('operator','agent')),
    revision INTEGER NOT NULL CHECK(revision > 0),
    -- The next slot the scheduler runs; read only while active.
    nextDueAt INTEGER NOT NULL,
    createdAt INTEGER NOT NULL,
    removedAt INTEGER,
    -- When its persistent gap was found; null while it has none. Kept while paused.
    gapSince INTEGER,
    CHECK ((state = 'removed') = (removedAt IS NOT NULL)),
    CHECK (state != 'removed' OR gapSince IS NULL)
  );
  CREATE INDEX watches_home ON watches(homeThreadId);
  -- One per slot run: its task is the occurrence's task in the home thread.
  CREATE TABLE watch_occurrences (
    id TEXT PRIMARY KEY,
    watchId TEXT NOT NULL REFERENCES watches(id),
    occurrenceAt INTEGER NOT NULL,
    taskId TEXT NOT NULL UNIQUE REFERENCES tasks(id),
    -- Slots skipped since the previous occurrence, as after sleep or downtime.
    missedSlots INTEGER NOT NULL CHECK(missedSlots >= 0),
    -- The watch's interval when it started: how long it may run before it counts as overrun.
    intervalMinutes INTEGER NOT NULL,
    createdAt INTEGER NOT NULL,
    -- When it was cancelled; null unless it was.
    cancelledAt INTEGER,
    -- Whether it ended a run of unsuccessful ones, fixed when it settled quiet.
    recovered INTEGER NOT NULL DEFAULT 0 CHECK(recovered IN (0,1)),
    UNIQUE(watchId, occurrenceAt)
  );
  -- Threads retained for one watch's runs only; revoked links are kept for audit.
  CREATE TABLE watch_context_links (
    id TEXT PRIMARY KEY,
    watchId TEXT NOT NULL REFERENCES watches(id),
    targetThreadId TEXT NOT NULL REFERENCES threads(id),
    createdAt INTEGER NOT NULL,
    revokedAt INTEGER
  );
  CREATE INDEX watch_context_links_watch ON watch_context_links(watchId);
  -- A home thread's kept link revoked for one watch's runs only; a restored one is kept for audit.
  CREATE TABLE watch_link_exclusions (
    id TEXT PRIMARY KEY,
    watchId TEXT NOT NULL REFERENCES watches(id),
    linkId TEXT NOT NULL REFERENCES context_links(id),
    createdAt INTEGER NOT NULL,
    restoredAt INTEGER
  );
  CREATE INDEX watch_link_exclusions_watch ON watch_link_exclusions(watchId);`,
  `-- The agent (runtime, model, instructions) the task's session started on, as JSON; null until it starts.
  ALTER TABLE tasks ADD COLUMN agent TEXT;`,
  `-- When the operator pinned the thread; null while it is not pinned.
  ALTER TABLE threads ADD COLUMN pinnedAt INTEGER;`,
  // Created tasks: where a task an agent started came from. Grants no access either way.
  `CREATE TABLE task_origins (
    taskId TEXT PRIMARY KEY REFERENCES tasks(id),
    runId TEXT NOT NULL REFERENCES runs(id),
    sourceTaskId TEXT NOT NULL REFERENCES tasks(id),
    sourceThreadId TEXT NOT NULL REFERENCES threads(id),
    -- The watch whose occurrence the run was; null otherwise.
    watchId TEXT REFERENCES watches(id),
    -- The first task of the chain, which the cap on created tasks counts under.
    rootTaskId TEXT NOT NULL REFERENCES tasks(id),
    createdAt INTEGER NOT NULL
  );
  CREATE INDEX task_origins_root ON task_origins(rootTaskId);
  CREATE INDEX task_origins_source ON task_origins(sourceTaskId);
  CREATE INDEX task_origins_watch ON task_origins(watchId);`,
  // Task moves: each move of a task to another thread, kept as history in both threads.
  `CREATE TABLE task_moves (
    id TEXT PRIMARY KEY,
    taskId TEXT NOT NULL REFERENCES tasks(id),
    fromThreadId TEXT NOT NULL REFERENCES threads(id),
    toThreadId TEXT NOT NULL REFERENCES threads(id),
    -- The task's first message sequence in the source: where its moved-to entry stays.
    fromSequence INTEGER NOT NULL,
    -- How many of the task's request links moved with it, so the source's revision never falls.
    movedLinks INTEGER NOT NULL CHECK(movedLinks >= 0),
    createdAt INTEGER NOT NULL,
    CHECK (fromThreadId != toThreadId)
  );
  CREATE INDEX task_moves_from ON task_moves(fromThreadId);
  CREATE INDEX task_moves_to ON task_moves(toThreadId);`,
  // Findings: a watch run's task filed by event and change, and the subjects it is about.
  `CREATE TABLE task_findings (
    taskId TEXT PRIMARY KEY REFERENCES tasks(id),
    watchId TEXT NOT NULL REFERENCES watches(id),
    eventKey TEXT NOT NULL,
    changeKey TEXT NOT NULL,
    -- The event's latest finding when this one was filed; null for an event's first.
    previousTaskId TEXT REFERENCES tasks(id),
    -- The decision this one's decisions replace, fixed when it was filed: the latest one the
    -- nearest earlier version had asked by then; null when none had asked.
    followsDecisionId TEXT REFERENCES questions(id),
    createdAt INTEGER NOT NULL,
    UNIQUE(watchId, eventKey, changeKey)
  );
  CREATE INDEX task_findings_event ON task_findings(watchId, eventKey);
  CREATE TABLE finding_subjects (
    taskId TEXT NOT NULL REFERENCES task_findings(taskId),
    -- Copied from the finding, so a subject is matched within its watch alone.
    watchId TEXT NOT NULL REFERENCES watches(id),
    subjectKey TEXT NOT NULL,
    PRIMARY KEY (taskId, subjectKey)
  );
  CREATE INDEX finding_subjects_watch ON finding_subjects(watchId, subjectKey);`,
  // What a finished run's runtime reported using, as JSON; null when it reported nothing.
  `ALTER TABLE runs ADD COLUMN usage TEXT;`,
  // Task stops: the operator stopped a task, once; the run it ended reads stopped, not failed.
  `CREATE TABLE task_stops (
    taskId TEXT PRIMARY KEY REFERENCES tasks(id),
    -- The thread the task was in when stopped; never changes, so its revision never falls.
    threadId TEXT NOT NULL REFERENCES threads(id),
    commandId TEXT NOT NULL UNIQUE,
    stoppedAt INTEGER NOT NULL,
    -- The run queued or running at the stop, the one it ended; NULL when none was in flight.
    runId TEXT REFERENCES runs(id)
  );
  CREATE INDEX task_stops_thread ON task_stops(threadId);`,
  // A daily watch runs once a day at dailyTime (HH:MM) in timeZone; both null on an interval watch.
  `ALTER TABLE watches ADD COLUMN dailyTime TEXT;
  ALTER TABLE watches ADD COLUMN timeZone TEXT CHECK ((dailyTime IS NULL) = (timeZone IS NULL));`,
  // A look at Today: firstAt..lastAt spans the looks merged into it; alert when any came from an alert tap.
  `CREATE TABLE looks (
    id TEXT PRIMARY KEY,
    firstAt INTEGER NOT NULL,
    lastAt INTEGER NOT NULL,
    page TEXT NOT NULL CHECK (page IN ('today', 'thread')),
    alert INTEGER NOT NULL CHECK (alert IN (0, 1))
  );
  CREATE INDEX looks_lastAt ON looks(lastAt);`,
  // Outside tasks: each holds one decision an agent outside cab asked with a bearer credential.
  // Its one run is a placeholder, never dispatched, so the decision has a run to belong to.
  `CREATE TABLE outside_tasks (
    taskId TEXT PRIMARY KEY REFERENCES tasks(id),
    credentialId TEXT NOT NULL REFERENCES credentials(id),
    -- What the asking agent groups its decisions under; null when it named none. Never shown.
    subject TEXT,
    createdAt INTEGER NOT NULL
  );
  CREATE INDEX outside_tasks_subject ON outside_tasks(credentialId, subject);`,
  // Why a watch run reported its check could not be made (cab_report_check_failed); null unless it did.
  `ALTER TABLE watch_occurrences ADD COLUMN checkFailure TEXT;`,
  // What the agent checked before asking (JSON array, validated on read); null when it gave none.
  `ALTER TABLE questions ADD COLUMN evidence TEXT;`,
  // Next steps an agent offered with a reply (up to three per run); the operator chooses one.
  `CREATE TABLE next_steps (
    id TEXT PRIMARY KEY,
    -- The offering run; its reply (messages.runId) is the message the steps show under.
    runId TEXT NOT NULL REFERENCES runs(id),
    position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 2),
    label TEXT NOT NULL,
    prompt TEXT NOT NULL,
    -- The operator message that recorded the choice; null until chosen.
    messageId TEXT UNIQUE REFERENCES messages(id),
    -- The run that carried the chosen step to its agent, as questions.deliveredRunId.
    deliveredRunId TEXT,
    createdAt INTEGER NOT NULL,
    UNIQUE (runId, position)
  );`,
  // Standing instructions: a question with standingInstruction set is an agent's request for one;
  // the operator answering it "give" records the instruction. cab never enforces them.
  `ALTER TABLE questions ADD COLUMN standingInstruction TEXT;
  CREATE TABLE standing_instructions (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL DEFAULT 'assistant' CHECK (scope = 'assistant'),
    text TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'withdrawn')),
    questionId TEXT NOT NULL UNIQUE REFERENCES questions(id),
    -- 'operator' (browser session) or 'credential:<id>' (bearer credential).
    grantedBy TEXT NOT NULL,
    grantedAt INTEGER NOT NULL,
    withdrawnBy TEXT,
    withdrawnAt INTEGER,
    revision INTEGER NOT NULL CHECK (revision > 0),
    CHECK ((status = 'withdrawn') = (withdrawnAt IS NOT NULL))
  );`,
  // Decision expiry: an open, undismissed question reads withdrawn from expiresAt on, with nothing
  // written. withdrawReason: why an outside asker withdrew it (status 'cancelled'); null otherwise.
  `ALTER TABLE questions ADD COLUMN expiresAt INTEGER;
  ALTER TABLE questions ADD COLUMN withdrawReason TEXT;
  CREATE INDEX questions_expiry ON questions(expiresAt) WHERE status = 'open';`,
  // Typed sources: the apps (JSON array) a credential's asks may name, none for one issued before;
  // and the source (JSON, validated on read) an outside task was asked from, null when none.
  `ALTER TABLE credentials ADD COLUMN apps TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE outside_tasks ADD COLUMN source TEXT;`,
  // Delivery policy: whether a credential's at-risk asks may push-alert; Time-Sensitive by default.
  `ALTER TABLE credentials ADD COLUMN delivery TEXT NOT NULL DEFAULT 'time-sensitive'
    CHECK (delivery IN ('scheduled-summary','time-sensitive','muted'));`,
  // Replies owed to outside askers: one per settled decision with a replyable source, kept as
  // history once delivered or failed. failure: cab's own short reason, never provider text.
  `CREATE TABLE replies (
    decisionId TEXT PRIMARY KEY REFERENCES questions(id),
    outcome TEXT NOT NULL CHECK(outcome IN ('answered','dismissed','expired')),
    status TEXT NOT NULL CHECK(status IN ('pending','delivered','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    nextAttemptAt INTEGER NOT NULL,
    createdAt INTEGER NOT NULL,
    deliveredAt INTEGER,
    failedAt INTEGER,
    failure TEXT,
    acknowledgedAt INTEGER,
    CHECK ((status = 'delivered') = (deliveredAt IS NOT NULL)),
    CHECK ((status = 'failed') = (failedAt IS NOT NULL AND failure IS NOT NULL))
  );
  CREATE INDEX replies_due ON replies(nextAttemptAt) WHERE status = 'pending';`,
  // When its outside asker last replaced the question in place; null until it does.
  `ALTER TABLE questions ADD COLUMN updatedAt INTEGER;`,
  // Notices: 1 when the outside task's card asks nothing; every one before was asked a decision.
  `ALTER TABLE outside_tasks ADD COLUMN notice INTEGER NOT NULL DEFAULT 0 CHECK (notice IN (0, 1));`,
  // What an outside question says it blocks: why its asker is stopped, and what waits on the answer
  // (JSON array); both validated on read, null when not given.
  `ALTER TABLE questions ADD COLUMN stopped TEXT;
  ALTER TABLE questions ADD COLUMN holdsUp TEXT;`,
  // Moves on every applied snooze or End snooze of the decision, so a stale one can be refused.
  `ALTER TABLE questions ADD COLUMN snoozeRevision INTEGER NOT NULL DEFAULT 0;`,
  // Repository tasks: the record agents outside cab keep of their work, apart from `tasks`, which
  // cab's own runtime works. A removed repository keeps its row, so adding it again brings it back.
  `CREATE TABLE repositories (
    id TEXT PRIMARY KEY,
    -- GitHub's owner/repo.
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    leadThread TEXT NOT NULL,
    slots INTEGER NOT NULL DEFAULT 3 CHECK (slots > 0),
    mergeWithoutAsking INTEGER NOT NULL DEFAULT 0 CHECK (mergeWithoutAsking IN (0, 1)),
    removedAt INTEGER,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  CREATE TABLE repository_tasks (
    id TEXT PRIMARY KEY,
    repositoryId TEXT NOT NULL REFERENCES repositories(id),
    title TEXT NOT NULL,
    stage TEXT NOT NULL CHECK (stage IN
      ('queued','planning','working','reviewing','merging','stopped','held','done','cancelled')),
    note TEXT,
    issue INTEGER,
    pr INTEGER,
    -- JSON arrays: task ids and paths.
    waitsFor TEXT NOT NULL,
    files TEXT NOT NULL,
    thread TEXT,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL,
    finishedAt INTEGER,
    CHECK ((stage IN ('done','cancelled')) = (finishedAt IS NOT NULL))
  );
  CREATE INDEX repository_tasks_repository ON repository_tasks(repositoryId);
  CREATE TABLE repository_task_events (
    id INTEGER PRIMARY KEY,
    taskId TEXT NOT NULL REFERENCES repository_tasks(id),
    credentialId TEXT NOT NULL REFERENCES credentials(id),
    -- The T3 thread the change came from, as the agent said; null when it gave none.
    thread TEXT,
    -- The fields that changed with their new values, as JSON.
    changes TEXT NOT NULL,
    createdAt INTEGER NOT NULL
  );
  CREATE INDEX repository_task_events_task ON repository_task_events(taskId);
  -- The repository task an outside question is about; null for one asked without.
  ALTER TABLE outside_tasks ADD COLUMN repositoryTaskId TEXT REFERENCES repository_tasks(id);
  CREATE INDEX outside_tasks_repository_task ON outside_tasks(repositoryTaskId);`,
  // The folder on the cab machine whose T3 project Settings lists a repository's lead threads from.
  `ALTER TABLE repositories ADD COLUMN t3Project TEXT;`,
  // The operator's name for a repository, shown instead of its GitHub name.
  `ALTER TABLE repositories ADD COLUMN displayName TEXT;`,
  // The operator's Start, Stop, Hold, Release and Resume, and the wakes they owe T3 threads. Their
  // history events have no credential, so the events table is rebuilt to allow that.
  `ALTER TABLE repository_tasks ADD COLUMN control TEXT CHECK (control IN ('stopped','held'));
  ALTER TABLE repository_tasks ADD COLUMN resumeStage TEXT;
  -- Set while a stopped task's thread has not been seen idle.
  ALTER TABLE repository_tasks ADD COLUMN stoppingSince INTEGER;
  ALTER TABLE repository_tasks ADD COLUMN startApprovedAt INTEGER;
  -- 1 once the operator chose "Start anyway": full slots no longer refuse this task's start.
  ALTER TABLE repository_tasks ADD COLUMN slotsOverride INTEGER NOT NULL DEFAULT 0;
  -- The last "may I merge?" answered no, as JSON; null once one is answered yes or the task moves.
  -- A refused start needs no record: why a queued task may not start is worked out as it is read.
  ALTER TABLE repository_tasks ADD COLUMN mergeRefusal TEXT;
  CREATE TABLE repository_task_events_new (
    id INTEGER PRIMARY KEY,
    taskId TEXT NOT NULL REFERENCES repository_tasks(id),
    -- Null for the operator's own.
    credentialId TEXT REFERENCES credentials(id),
    thread TEXT,
    changes TEXT NOT NULL,
    createdAt INTEGER NOT NULL
  );
  INSERT INTO repository_task_events_new SELECT * FROM repository_task_events;
  DROP TABLE repository_task_events;
  ALTER TABLE repository_task_events_new RENAME TO repository_task_events;
  CREATE INDEX repository_task_events_task ON repository_task_events(taskId);
  CREATE TABLE task_wakes (
    -- Never reused: a send in flight marks its own row delivered by id.
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repositoryId TEXT NOT NULL REFERENCES repositories(id),
    -- Null for a lead taking over the repository.
    taskId TEXT REFERENCES repository_tasks(id),
    -- Null for the repository's lead, whoever that is when it is sent.
    thread TEXT,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    nextAttemptAt INTEGER NOT NULL,
    createdAt INTEGER NOT NULL,
    deliveredAt INTEGER,
    failure TEXT
  );
  CREATE INDEX task_wakes_due ON task_wakes(status, nextAttemptAt);
  CREATE INDEX task_wakes_task ON task_wakes(taskId);`,
  // The pushes an alert still owes: one row per recorded risk and browser, deleted once its push
  // service accepts or refuses it.
  `CREATE TABLE alert_sends (
    decisionId TEXT NOT NULL,
    deadline INTEGER NOT NULL,
    preparationMs INTEGER NOT NULL,
    endpoint TEXT NOT NULL REFERENCES push_subscriptions(endpoint),
    PRIMARY KEY (decisionId, deadline, preparationMs, endpoint),
    FOREIGN KEY (decisionId, deadline, preparationMs)
      REFERENCES alerts(decisionId, deadline, preparationMs)
  );`,
  // The id of the option that approves the merge of the question's repository task.
  "ALTER TABLE questions ADD COLUMN approvesMerge TEXT;",
  // Signed-in sessions, kept across restarts. The cookie's value is kept only as its hash, and
  // `passwordSalt` names the password record the sign-in was made under.
  `CREATE TABLE sessions (
    idHash TEXT PRIMARY KEY,
    origin TEXT NOT NULL,
    passwordSalt TEXT NOT NULL,
    createdAt INTEGER NOT NULL,
    lastUsedAt INTEGER NOT NULL
  );`,
];

/** The newest schema this build writes. */
export const schemaVersion = migrations.length;

/** Opens `file`, refusing a schema newer than this build, and applies pending migrations. */
export function openDatabase(file: string): Database {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA busy_timeout = 5000");
    const version = Number(
      (db.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version,
    );
    if (version > schemaVersion)
      throw new Error(
        `assistant.sqlite is at schema ${version}; this build knows ${schemaVersion}`,
      );
    if (version === schemaVersion) return db;
    // A fresh database holds nothing to lose.
    if (version > 0) snapshot(db, join(dirname(file), "snapshots"), version);
    // One transaction for every pending migration: a failure or crash leaves the old version.
    transaction(db, () => {
      for (let next = version; next < schemaVersion; next++) {
        db.exec(migrations[next]!);
        db.exec(`PRAGMA user_version = ${next + 1}`);
      }
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Writes a verified copy of `db`, at schema `from`, to `dir` before it is migrated. The copy
 * is written as `.partial` and renamed only once it checks out, so a file without that
 * suffix is always complete. Throws, having migrated nothing, when the copy cannot be made.
 */
function snapshot(db: Database, dir: string, from: number): void {
  const stamp = new Date().toISOString().replaceAll(":", "");
  const final = join(
    dir,
    `assistant-${from}-to-${schemaVersion}-${stamp}.sqlite`,
  );
  const partial = `${final}.partial`;
  // A failure the operator fixes some other way than freeing a writable directory says how.
  const refuse = (reason: string, remedy: string) =>
    Object.assign(new Error(reason), { remedy });
  try {
    let stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) {
      mkdirSync(dir, { mode: 0o700 });
      stat = lstatSync(dir);
    }
    if (stat.isSymbolicLink())
      throw refuse(
        `${dir} is a symbolic link`,
        `Replace it with a directory of its own, then start again.`,
      );
    if (!stat.isDirectory())
      throw refuse(
        `${dir} is not a directory`,
        `Move it aside, then start again.`,
      );
    rmSync(partial, { force: true });
    db.prepare("VACUUM INTO ?").run(partial);
    chmodSync(partial, 0o600);
    const copy = new DatabaseSync(partial, { readOnly: true });
    try {
      const checks = copy.prepare("PRAGMA integrity_check").all();
      if (checks.length !== 1 || checks[0]!.integrity_check !== "ok")
        throw refuse(
          `the copy failed its integrity check, so assistant.sqlite is likely damaged`,
          `Check it with sqlite3's PRAGMA integrity_check, and repair it, or restore an earlier snapshot by following the restore procedure under Storage in docs/design/assistant-api.md, then start again.`,
        );
      const copied = copy.prepare("PRAGMA user_version").get()!.user_version;
      if (copied !== from)
        throw refuse(
          `the copy is at schema ${String(copied)}, not ${from}`,
          `assistant.sqlite was not changed; start again.`,
        );
    } finally {
      copy.close();
    }
    fsyncPath(partial);
    renameSync(partial, final);
    fsyncPath(dir);
    // The directory's own entry too, every time: a first flush may have failed or been cut short.
    fsyncPath(dirname(dir));
  } catch (cause) {
    const remedy =
      (cause as { remedy?: string }).remedy ??
      `Make ${dir} a writable directory with room for a copy of the database, then start again.`;
    throw new Error(
      `Could not snapshot assistant.sqlite into ${dir} before migrating it from schema ${from} to ${schemaVersion}, so it was not migrated: ${(cause as Error).message}. ${remedy}`,
      { cause },
    );
  }
}

function fsyncPath(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * The last message sequence the thread `thread` (an SQL expression, used twice) has used: its
 * last message, or where a task moved out of it was, whichever is later. Every allocator numbers
 * after it, so no message takes a moved task's place and each moved-to entry stays where its
 * task was.
 */
export function lastSequence(thread: string): string {
  return `MAX(
    (SELECT COALESCE(MAX(sequence), 0) FROM messages WHERE threadId = ${thread}),
    (SELECT COALESCE(MAX(fromSequence), 0) FROM task_moves WHERE fromThreadId = ${thread}))`;
}

/** Runs `action` in one immediate transaction; nested calls join the outer one. */
export function transaction<T>(db: Database, action: () => T): T {
  if (db.isTransaction) return action();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Preserve the error that triggered the rollback.
    }
    throw error;
  }
}
