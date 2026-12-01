import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  controlledGit,
  type ControlledGitEvent,
} from "../fixtures/controlled-git.js";
import {
  spawn,
  spawnSync,
  execFileSync,
  type ChildProcess,
} from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Store } from "../../src/core/store.js";
import { WorkspaceLifecycleStore } from "../../src/core/workspace-lifecycle.js";
import { coordinationFixture } from "../fixtures/coordination.js";
import {
  gitEnvironmentProbe,
  hardenedGitEnvironment,
  withHostileGitEnvironment,
} from "../fixtures/git-environment.js";
import {
  processIsAlive,
  waitForProcessGone,
} from "../fixtures/process-gone.js";
import {
  SqliteWorkspaceBindingStore,
  WorkspaceManager,
  type TaskWorkspaceBinding,
  taskRepositoryBase,
  type TaskWorkspaceRepositoryInput,
  type WorkspaceBindingStore,
  type WorkspaceManagerOptions,
  taskGitWritableRoots,
  withoutCredentials,
} from "../../src/standalone/workspaces.js";
import { processIdentityDenied } from "../fixtures/host-access.js";

function fixture(options: WorkspaceManagerOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), "cab-workspaces-"));
  const databasePath = join(root, "standalone.sqlite");
  const workspaceRoot = join(root, "task-workspaces");
  let db = new DatabaseSync(databasePath);
  new Store(db).ensureHost("workspace-test");
  let manager = new WorkspaceManager(
    new SqliteWorkspaceBindingStore(db),
    workspaceRoot,
    options,
  );
  return {
    root,
    workspaceRoot,
    get manager() {
      return manager;
    },
    get db() {
      return db;
    },
    reopen(managerOptions: WorkspaceManagerOptions = options) {
      db.close();
      db = new DatabaseSync(databasePath);
      new Store(db).ensureHost("workspace-test");
      manager = new WorkspaceManager(
        new SqliteWorkspaceBindingStore(db),
        workspaceRoot,
        managerOptions,
      );
      return manager;
    },
    close() {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
  }).trim();
}

function repository(root: string, name: string): string {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  execFileSync("git", ["init", "--quiet", path]);
  git(path, "config", "user.name", "Workspace Test");
  git(path, "config", "user.email", "workspace-test@example.invalid");
  writeFileSync(join(path, "README.md"), `${name}\n`);
  git(path, "add", "README.md");
  git(path, "commit", "--quiet", "-m", "initial");
  return path;
}

async function waitForGitEvent(
  controlled: ReturnType<typeof controlledGit>,
  predicate: (event: ControlledGitEvent) => boolean,
  timeoutMs = 1500,
): Promise<ControlledGitEvent> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const event = controlled.events().find(predicate);
    if (event) return event;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(
    `Controlled Git fixture did not report the expected event: ${JSON.stringify(controlled.events())}`,
  );
}

async function waitForChildExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return new Promise((resolve) => {
    const finish = (exited: boolean) => {
      clearTimeout(timer);
      child.removeListener("exit", onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once("exit", onExit);
    if (child.exitCode !== null || child.signalCode !== null) finish(true);
  });
}

async function stopOwnedTestChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  if (await waitForChildExit(child, 250)) return;
  child.kill("SIGKILL");
  if (!(await waitForChildExit(child, 1000)))
    throw new Error(
      "Workspace test child did not exit within its cleanup bound",
    );
}

test("controlled Git cleanup does not signal an unrelated process from a stale identity", {
  skip: processIdentityDenied(),
}, async () => {
  const controlled = controlledGit();
  const unrelated = spawn(
    process.execPath,
    [
      "-e",
      "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)",
    ],
    { stdio: "ignore" },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      unrelated.once("spawn", resolve);
      unrelated.once("error", reject);
    });
    const pid = unrelated.pid;
    assert.ok(pid);
    controlled.recordStaleIdentityForTest(pid);
    await controlled.cleanup();
    assert.equal(unrelated.exitCode, null);
    assert.equal(unrelated.signalCode, null);
    assert.equal(processIsAlive(pid), true);
  } finally {
    try {
      await stopOwnedTestChild(unrelated);
    } finally {
      await controlled.cleanup();
    }
  }
});

// Time the controlled Git gets to record SIGTERM before SIGKILL; a loaded runner can take
// longer than 20 ms to run its handler, which lost the "term" evidence.
const termGraceMs = 250;
const taskA = "20000000-0000-4000-8000-000000000001";

/**
 * Real domain tasks whose bound work has finished, so removal's journal and archival lease work
 * as the service uses them; `remove` supplies no delivery facts, so only base proofs pass.
 */
function removalFixture(options: WorkspaceManagerOptions = {}) {
  const coordination = coordinationFixture();
  coordination.db.exec("UPDATE execution_intents SET state = 'completed'");
  const root = mkdtempSync(join(tmpdir(), "cab-workspace-removal-"));
  const workspaceRoot = join(root, "task-workspaces");
  const open = (managerOptions: WorkspaceManagerOptions) =>
    new WorkspaceManager(
      new SqliteWorkspaceBindingStore(coordination.db),
      workspaceRoot,
      managerOptions,
    );
  let manager = open(options);
  return {
    root,
    get manager() {
      return manager;
    },
    reopen(managerOptions: WorkspaceManagerOptions = options) {
      manager.cancelGitWork();
      coordination.reopen();
      coordination.db.exec("UPDATE execution_intents SET state = 'completed'");
      manager = open(managerOptions);
      return manager;
    },
    /** Removal as the service runs it, under a fresh operation's archival lease. */
    remove(target: WorkspaceManager = manager, taskId = taskA) {
      const operationId = randomUUID();
      assert.equal(coordination.state.beginArchive(taskId, operationId), true);
      const binding = new SqliteWorkspaceBindingStore(coordination.db).get(
        taskId,
      )!;
      const lifecycle = new WorkspaceLifecycleStore(coordination.db);
      lifecycle.beginOperation(
        { taskId, workspaceId: binding.workspaceId },
        {
          operationId,
          kind: "remove",
          trigger: "manual",
          startedAt: Date.now(),
        },
      );
      const owner = { taskId, workspaceId: binding.workspaceId };
      return target
        .remove(taskId, {
          workspaceId: binding.workspaceId,
          branches: {},
          pendingResultWork: [],
          ownership: () =>
            coordination.state.confirmArchive(taskId, operationId),
          lifecycle,
          operationId,
          releaseClaudeBase: async () => true,
        })
        .finally(() => {
          // As the service does: a refusal before any effect releases its lease.
          if (lifecycle.operation(owner, operationId).state === "refused")
            coordination.state.endArchive(taskId, operationId);
        });
    },
    close() {
      manager.cancelGitWork();
      coordination.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("concurrent requests persist one task binding and reuse its Git worktree after reopen", async () => {
  const f = fixture();
  try {
    const source = repository(f.root, "source");
    const request: TaskWorkspaceRepositoryInput[] = [
      { repositoryId: "main-repo", path: source },
    ];
    const [first, concurrent] = await Promise.all([
      f.manager.provision("task-1", request),
      f.manager.provision("task-1", request),
    ]);

    assert.equal(first.state, "ready");
    assert.equal(concurrent.workspaceId, first.workspaceId);
    assert.equal(concurrent.path, first.path);
    const firstRepository = first.repositories[0];
    assert.ok(firstRepository);
    assert.equal(
      git(firstRepository.workspacePath, "rev-parse", "--show-toplevel"),
      firstRepository.workspacePath,
    );

    const reopened = f.reopen();
    const recovered = await reopened.forExecution("task-1");
    assert.equal(recovered.workspaceId, first.workspaceId);
    assert.equal(recovered.path, first.path);
    const recoveredRepository = recovered.repositories[0];
    assert.ok(recoveredRepository);
    assert.equal(
      recoveredRepository.workspacePath,
      firstRepository.workspacePath,
    );
    await assert.rejects(
      reopened.provision("task-1", []),
      /different repository set/,
    );
  } finally {
    f.close();
  }
});

test("repository-free and multiple-repository tasks get durable independent roots", async () => {
  const f = fixture();
  try {
    const repositoryA = repository(f.root, "repo-a");
    const repositoryB = repository(f.root, "repo-b");
    const noRepository = await f.manager.provision("local-task");
    assert.equal(noRepository.state, "ready");
    assert.deepEqual(noRepository.repositories, []);
    assert.equal(
      await f.manager.forExecution("local-task").then((item) => item.path),
      noRepository.path,
    );

    const multiRepository = await f.manager.provision("multi-task", [
      { repositoryId: "alpha", path: repositoryA },
      { repositoryId: "beta", path: repositoryB },
    ]);
    assert.equal(multiRepository.state, "ready");
    assert.equal(multiRepository.repositories.length, 2);
    for (const item of multiRepository.repositories) {
      assert.equal(
        git(item.workspacePath, "rev-parse", "--show-toplevel"),
        item.workspacePath,
      );
    }
    assert.notEqual(noRepository.path, multiRepository.path);

    const reopened = f.reopen();
    assert.equal(
      (await reopened.forExecution("local-task")).path,
      noRepository.path,
    );
    assert.equal(
      (await reopened.forExecution("multi-task")).repositories.length,
      2,
    );
  } finally {
    f.close();
  }
});

test("repository identity batching handles nested paths, linked worktrees, and ambiguous newline paths", {
  skip: processIdentityDenied(),
}, async () => {
  const controlled = controlledGit();
  const f = fixture({ gitExecutable: controlled.executable });
  try {
    const source = repository(f.root, "identity-source");
    const nestedSource = join(source, "nested", "deep");
    mkdirSync(nestedSource, { recursive: true });
    const nested = await f.manager.provision("nested-identity", [
      { repositoryId: "repo", path: nestedSource },
    ]);
    assert.equal(nested.state, "ready");
    assert.equal(
      nested.repositories[0]?.gitCommonDir,
      realpathSync(join(source, ".git")),
    );
    const nestedIdentityStarts = controlled
      .events()
      .filter(
        ({ event, operation, cwd }) =>
          event === "start" &&
          operation === "repository-identity" &&
          cwd === nestedSource,
      );
    assert.ok(nestedIdentityStarts.length > 0);
    assert.ok(
      nestedIdentityStarts.every(
        ({ command }) =>
          command === "rev-parse --show-toplevel --git-common-dir",
      ),
      JSON.stringify(nestedIdentityStarts),
    );

    const linkedSource = join(f.root, "identity-linked-source");
    execFileSync(
      "git",
      [
        "-C",
        source,
        "worktree",
        "add",
        "--quiet",
        "-b",
        "identity-linked",
        linkedSource,
      ],
      { stdio: "ignore" },
    );
    const nestedLinkedSource = join(linkedSource, "nested", "deep");
    mkdirSync(nestedLinkedSource, { recursive: true });
    const linked = await f.manager.provision("linked-identity", [
      { repositoryId: "repo", path: nestedLinkedSource },
    ]);
    assert.equal(linked.state, "ready");
    assert.equal(
      linked.repositories[0]?.gitCommonDir,
      realpathSync(join(source, ".git")),
    );
    const linkedIdentityStarts = controlled
      .events()
      .filter(
        ({ event, operation, cwd }) =>
          event === "start" &&
          operation === "repository-identity" &&
          cwd === nestedLinkedSource,
      );
    assert.ok(linkedIdentityStarts.length > 0);
    assert.ok(
      linkedIdentityStarts.every(
        ({ command }) =>
          command === "rev-parse --show-toplevel --git-common-dir",
      ),
      JSON.stringify(linkedIdentityStarts),
    );

    const newlineSource = repository(f.root, "identity-\n-source");
    const newline = await f.manager.provision("newline-identity", [
      { repositoryId: "repo", path: newlineSource },
    ]);
    assert.equal(newline.state, "ready");
    assert.equal(
      newline.repositories[0]?.gitCommonDir,
      realpathSync(join(newlineSource, ".git")),
    );
    const canonicalNewlineSource = realpathSync(newlineSource);
    const newlineIdentityStarts = controlled
      .events()
      .filter(
        ({ event, operation, cwd }) =>
          event === "start" &&
          operation === "repository-identity" &&
          (cwd === newlineSource || cwd === canonicalNewlineSource),
      );
    assert.deepEqual(
      newlineIdentityStarts.slice(0, 3).map(({ command }) => command),
      [
        "rev-parse --show-toplevel --git-common-dir",
        "rev-parse --show-toplevel",
        "rev-parse --git-common-dir",
      ],
      JSON.stringify(newlineIdentityStarts),
    );
  } finally {
    try {
      await controlled.cleanup();
    } finally {
      f.close();
    }
  }
});

test("interrupted multi-repository creation retries with the same identity and keeps existing files", async () => {
  const f = fixture();
  try {
    const firstSource = repository(f.root, "first-source");
    const laterSource = join(f.root, "later-source");
    const inputs = [
      { repositoryId: "a-first", path: firstSource },
      { repositoryId: "b-later", path: laterSource },
    ];
    const interrupted = await f.manager.provision("task-recovery", inputs);
    assert.equal(interrupted.state, "provisioning");
    assert.match(interrupted.reason ?? "", /creation incomplete/);
    const firstRepository = interrupted.repositories[0];
    assert.ok(firstRepository);
    const preservedFile = join(firstRepository.workspacePath, "notes.txt");
    writeFileSync(preservedFile, "keep this file\n");

    repository(f.root, "later-source");
    const reopened = f.reopen();
    await reopened.recover();
    const recovered = await reopened.forExecution("task-recovery");
    assert.equal(recovered.workspaceId, interrupted.workspaceId);
    assert.equal(recovered.path, interrupted.path);
    assert.equal(readFileSync(preservedFile, "utf8"), "keep this file\n");
    assert.equal(recovered.repositories.length, 2);
    const laterRepository = recovered.repositories[1];
    assert.ok(laterRepository);
    assert.equal(
      git(laterRepository.workspacePath, "rev-parse", "--show-toplevel"),
      laterRepository.workspacePath,
    );
  } finally {
    f.close();
  }
});

test("interrupted checkout remains provisioning when tracked files are incomplete", async () => {
  const f = fixture();
  try {
    const firstSource = repository(f.root, "partial-first-source");
    const laterSource = join(f.root, "partial-later-source");
    const inputs = [
      { repositoryId: "a-first", path: firstSource },
      { repositoryId: "b-later", path: laterSource },
    ];
    const interrupted = await f.manager.provision("partial-checkout", inputs);
    assert.equal(interrupted.state, "provisioning");
    const firstRepository = interrupted.repositories[0];
    assert.ok(firstRepository);
    rmSync(join(firstRepository.workspacePath, "README.md"));

    repository(f.root, "partial-later-source");
    const reopened = f.reopen();
    await reopened.recover();
    const recovered = await reopened.get("partial-checkout");
    assert.equal(recovered?.state, "provisioning");
    assert.match(recovered?.reason ?? "", /checkout is incomplete/);
    await assert.rejects(
      reopened.forExecution("partial-checkout"),
      /checkout is incomplete/,
    );
  } finally {
    f.close();
  }
});

test("removal refuses tracked changes and removes a clean worktree from its source's list", async () => {
  const f = removalFixture();
  try {
    const source = repository(f.root, "cleanup-source");
    const binding = await f.manager.provision(taskA, [
      { repositoryId: "repo", path: source },
    ]);
    const repoWorkspace = binding.repositories[0]!.workspacePath;

    writeFileSync(join(repoWorkspace, "README.md"), "uncommitted\n");
    const uncommitted = await f.remove();
    assert.equal(uncommitted.outcome, "retained");
    assert.match(
      uncommitted.outcome === "retained" ? uncommitted.reason : "",
      /Uncommitted work remains in repo/,
    );
    assert.equal(
      readFileSync(join(repoWorkspace, "README.md"), "utf8"),
      "uncommitted\n",
    );
    assert.equal((await f.manager.forExecution(taskA)).state, "ready");

    git(repoWorkspace, "checkout", "--", "README.md");
    const clean = await f.remove();
    assert.equal(clean.outcome, "cleaned");
    assert.equal(clean.binding.state, "archived");
    assert.equal(exists(binding.path), false);
    assert.equal(
      git(source, "worktree", "list", "--porcelain").includes(repoWorkspace),
      false,
    );
  } finally {
    f.close();
  }
});

test("workspace Git runs with the hardened environment", async (t) => {
  const probe = gitEnvironmentProbe();
  t.after(() => probe.close());
  const f = removalFixture({ gitExecutable: probe.executable });
  t.after(() => f.close());
  const repositoryA = repository(f.root, "hardened-a");
  const repositoryB = repository(f.root, "hardened-b");

  const result = await withHostileGitEnvironment(async () => {
    const binding = await f.manager.provision(taskA, [
      { repositoryId: "alpha", path: repositoryA },
      { repositoryId: "beta", path: repositoryB },
    ]);
    const revalidated = await f
      .reopen({ gitExecutable: probe.executable })
      .forExecution(taskA);
    const cleanup = await f.remove();
    return { binding, revalidated, cleanup };
  });

  assert.equal(result.binding.state, "ready");
  assert.equal(result.binding.repositories.length, 2);
  assert.equal(result.revalidated.state, "ready");
  assert.equal(result.cleanup.outcome, "cleaned");
  assert.equal(result.cleanup.binding.state, "archived");
  const invocations = probe.invocations();
  const seen = (command: string) =>
    invocations.some((item) => item.args.split(" ").includes(command));
  for (const command of ["rev-parse", "status", "add", "remove"])
    assert.ok(seen(command), `${command} was recorded`);
  for (const invocation of invocations)
    assert.deepEqual(invocation.env, hardenedGitEnvironment, invocation.args);
});

test("a completed worktree add followed by a bounded stall is retained without retry after reopen", {
  skip: processIdentityDenied(),
}, async (t) => {
  const controlled = controlledGit();
  const failureObservations: Parameters<
    NonNullable<WorkspaceManagerOptions["gitFailureObserver"]>
  >[0][] = [];
  const failureObservedAt: number[] = [];
  const f = fixture({
    gitExecutable: controlled.executable,
    gitTimeoutMs: { "worktree-add": 1000 },
    gitTerminationGraceMs: termGraceMs,
    gitTerminationObservationMs: 40,
    gitFailureObserver: (failure) => {
      failureObservations.push(failure);
      failureObservedAt.push(Date.now());
    },
  });
  try {
    const source = repository(f.root, "uncertain-add-source");
    controlled.setRule({
      commandPrefix: "worktree add",
      behavior: "complete-then-stall",
      holdPipe: true,
    });
    const interrupted = await f.manager.provision("private-task-id", [
      { repositoryId: "private-repository-id", path: source },
    ]);
    const settledAt = Date.now();
    const worktreeAddReady = await waitForGitEvent(
      controlled,
      ({ event, operation }) =>
        event === "ready" && operation === "worktree-add",
    );
    assert.ok(worktreeAddReady.atMs !== undefined);
    const readyAt = worktreeAddReady.atMs;
    const observedAt = failureObservedAt.at(-1);
    const elapsedMs = settledAt - readyAt;
    // Emitted before the bounds, so a failing run names the segment that overran: the Git
    // timeout and cancellation (ready to failure observed) or the settle work after it.
    t.diagnostic(
      `bounded-git-stall-evidence ${JSON.stringify({
        operation: "worktree-add",
        readyToSettleMs: elapsedMs,
        readyToFailureObservedMs:
          observedAt === undefined ? null : observedAt - readyAt,
        failureObservedToSettledMs:
          observedAt === undefined ? null : settledAt - observedAt,
        configuredTimeoutMs: 1000,
        termGraceMs,
        observationMs: 40,
        childExitObserved: failureObservations.at(-1)?.childExitObserved,
        childExitSignal: failureObservations.at(-1)?.childExitSignal,
        inheritedPipeDescendantAliveAtSettlement: true,
      })}`,
    );
    // The strict bound protects the timeout and cancellation; the settle work after it only
    // has to finish well before a hang would.
    assert.ok(
      observedAt !== undefined &&
        observedAt - readyAt < 1000 + termGraceMs + 40 + 500,
      `Git timeout observed ${observedAt === undefined ? "never" : observedAt - readyAt}ms after ready`,
    );
    assert.ok(elapsedMs < 5_000, `provision settled in ${elapsedMs}ms`);

    assert.equal(interrupted.state, "held");
    assert.equal(interrupted.gitUncertain, true);
    assert.match(interrupted.reason ?? "", /timed-out during worktree-add/);
    assert.doesNotMatch(
      interrupted.reason ?? "",
      /private-task-id|private-repository-id|uncertain-add-source|stderr-secret-shaped-output/,
    );
    const repositoryBinding = interrupted.repositories[0];
    assert.ok(repositoryBinding);
    assert.equal(exists(repositoryBinding.workspacePath), true);
    assert.ok(
      controlled
        .events()
        .some(
          ({ event, effectComplete }) => event === "finish" && effectComplete,
        ),
    );
    const descendant = controlled
      .events()
      .find(({ event }) => event === "descendant");
    assert.ok(descendant);
    assert.equal(processIsAlive(descendant.pid), true);

    // The child's exit is reported only when the OS delivers it inside the 40 ms window,
    // which a loaded machine can miss. The escalation itself is asserted on the child: it
    // dies, whatever the window saw (the controlled Git ignores SIGTERM, so only SIGKILL
    // can end it).
    const failure = failureObservations.at(-1);
    assert.deepEqual(
      { operation: failure?.operation, kind: failure?.kind },
      { operation: "worktree-add", kind: "timed-out" },
    );
    assert.equal(
      failure?.childExitSignal,
      failure?.childExitObserved ? "SIGKILL" : null,
    );
    await waitForProcessGone(worktreeAddReady.pid);
    assert.ok(
      controlled.events().some(({ event }) => event === "term"),
      `controlled Git signal events: ${JSON.stringify(controlled.events())}`,
    );

    const launchesBeforeReopen = controlled
      .events()
      .filter(({ event }) => event === "start").length;
    const reopened = f.reopen();
    await reopened.recover();
    assert.equal(
      controlled.events().filter(({ event }) => event === "start").length,
      launchesBeforeReopen,
    );
    const retained = await reopened.get("private-task-id");
    assert.equal(retained?.workspaceId, interrupted.workspaceId);
    assert.equal(retained?.state, "held");
    assert.equal(retained?.gitUncertain, true);
    assert.equal(exists(repositoryBinding.workspacePath), true);
    await controlled.cleanup();
    // A killed orphan answers kill(pid, 0) as a zombie until its new parent reaps it.
    for (
      let waited = 0;
      processIsAlive(descendant.pid) && waited < 2000;
      waited += 10
    )
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    assert.equal(
      processIsAlive(descendant.pid),
      false,
      `fixture cleanup stopped its exact inherited-pipe descendant (ps stat: ${spawnSync("ps", ["-o", "stat=", "-p", String(descendant.pid)], { encoding: "utf8" }).stdout.trim()})`,
    );
  } finally {
    try {
      await controlled.cleanup();
    } finally {
      f.close();
    }
  }
});

test("validation, archive status, and removal uncertainty preserve the binding", {
  skip: processIdentityDenied(),
}, async (t) => {
  const scenarios = [
    {
      name: "ready validation",
      commandPrefix: "rev-parse --show-toplevel",
      operation: "repository-identity",
      run: async (manager: WorkspaceManager) => manager.recover(),
    },
    {
      name: "archive status",
      commandPrefix: "--no-optional-locks status",
      operation: "archive-status",
      run: async (
        manager: WorkspaceManager,
        f: ReturnType<typeof removalFixture>,
      ) => f.remove(manager),
    },
    {
      name: "worktree removal",
      commandPrefix: "worktree remove",
      operation: "worktree-remove",
      run: async (
        manager: WorkspaceManager,
        f: ReturnType<typeof removalFixture>,
      ) => f.remove(manager),
    },
  ] as const;

  for (const scenario of scenarios) {
    await t.test(scenario.name, async (t) => {
      const controlled = controlledGit();
      const failureObservations: Parameters<
        NonNullable<WorkspaceManagerOptions["gitFailureObserver"]>
      >[0][] = [];
      const failureObservedAt: number[] = [];
      const f = removalFixture();
      try {
        const source = repository(f.root, `source-${scenario.operation}`);
        const ready = await f.manager.provision(taskA, [
          { repositoryId: "repo", path: source },
        ]);
        assert.equal(ready.state, "ready");
        const repo = ready.repositories[0];
        assert.ok(repo);
        controlled.setRule({
          commandPrefix: scenario.commandPrefix,
          behavior: "stall",
        });
        const manager = f.reopen({
          gitExecutable: controlled.executable,
          gitTerminationGraceMs: termGraceMs,
          gitTerminationObservationMs: 40,
          gitFailureObserver: (failure) => {
            failureObservations.push(failure);
            failureObservedAt.push(Date.now());
          },
        });

        const pending = scenario.run(manager, f);
        const operationReady = await waitForGitEvent(
          controlled,
          ({ event, operation }) =>
            event === "ready" && operation === scenario.operation,
        );
        const cancelRequestedAt = Date.now();
        manager.cancelGitWork();
        const result = await pending;
        const settledAt = Date.now();
        assert.ok(operationReady.atMs !== undefined);
        const readyAt = operationReady.atMs;
        const observedAt = failureObservedAt.at(-1);
        const elapsedMs = settledAt - readyAt;
        // Emitted before the bounds, so a failing run names the segment that overran: the Git
        // cancellation (ready to failure observed) or the settle work after it.
        t.diagnostic(
          `workspace-git-cancel-evidence ${JSON.stringify({
            operation: scenario.operation,
            readyToSettleMs: elapsedMs,
            readyToCancelRequestMs: cancelRequestedAt - readyAt,
            readyToFailureObservedMs:
              observedAt === undefined ? null : observedAt - readyAt,
            failureObservedToSettledMs:
              observedAt === undefined ? null : settledAt - observedAt,
            termGraceMs,
            observationMs: 40,
            childExitObserved: failureObservations.at(-1)?.childExitObserved,
            childExitSignal: failureObservations.at(-1)?.childExitSignal,
          })}`,
        );
        // The strict bound protects cancellation; the settle work after it only has to
        // finish well before a hang would.
        assert.ok(
          observedAt !== undefined &&
            observedAt - readyAt < termGraceMs + 40 + 500,
          `Git cancellation observed ${observedAt === undefined ? "never" : observedAt - readyAt}ms after ready`,
        );
        assert.ok(
          elapsedMs < 5_000,
          `cancelled work settled in ${elapsedMs}ms`,
        );
        if (scenario.operation === "repository-identity") {
          assert.equal(result, undefined);
        } else {
          assert.equal(result?.outcome, "retained");
          if (result?.outcome === "retained") {
            assert.equal(result.binding.state, "held");
            assert.equal(result.binding.gitUncertain, true);
            assert.match(
              result.reason,
              new RegExp(`cancelled during ${scenario.operation}`),
            );
          }
        }

        const held = await f.reopen().get(taskA);
        assert.equal(held?.state, "held");
        assert.equal(held?.gitUncertain, true);
        assert.equal(held?.workspaceId, ready.workspaceId);
        assert.equal(exists(repo.workspacePath), true);
        // Exit is reported only if the OS delivers it inside the 40 ms window; the child is
        // asserted gone instead (the controlled Git ignores SIGTERM, so only SIGKILL ends it).
        const failure = failureObservations.at(-1);
        assert.deepEqual(
          { operation: failure?.operation, kind: failure?.kind },
          { operation: scenario.operation, kind: "cancelled" },
        );
        assert.equal(
          failure?.childExitSignal,
          failure?.childExitObserved ? "SIGKILL" : null,
        );
        await waitForProcessGone(operationReady.pid);
        assert.ok(controlled.events().some(({ event }) => event === "term"));
        if (scenario.operation === "archive-status")
          assert.equal(
            controlled
              .events()
              .some(
                ({ event, operation }) =>
                  event === "start" && operation === "worktree-remove",
              ),
            false,
          );
      } finally {
        try {
          await controlled.cleanup();
        } finally {
          f.close();
        }
      }
    });
  }
});

test("output overflow and sticky cancellation settle safely and retain uncertainty", {
  skip: processIdentityDenied(),
}, async (t) => {
  await t.test("output overflow", async () => {
    const controlled = controlledGit();
    const failureObservations: Parameters<
      NonNullable<WorkspaceManagerOptions["gitFailureObserver"]>
    >[0][] = [];
    const f = fixture({
      gitExecutable: controlled.executable,
      gitTerminationGraceMs: termGraceMs,
      gitTerminationObservationMs: 40,
      gitFailureObserver: (failure) => failureObservations.push(failure),
    });
    try {
      const source = repository(f.root, "secret-output-source");
      controlled.setRule({
        commandPrefix: "rev-parse --show-toplevel",
        behavior: "overflow",
      });
      const binding = await f.manager.provision("secret-task-id", [
        { repositoryId: "secret-repository-id", path: source },
      ]);
      assert.equal(binding.state, "held");
      assert.equal(binding.gitUncertain, true);
      assert.match(
        binding.reason ?? "",
        /output-limit during repository-identity/,
      );
      assert.doesNotMatch(
        binding.reason ?? "",
        /secret-task-id|secret-repository-id|secret-output-source|stderr-secret-shaped-output/,
      );
      assert.deepEqual(
        failureObservations.at(-1),
        {
          operation: "repository-identity",
          kind: "output-limit",
          childExitObserved: true,
          childExitSignal: "SIGTERM",
        },
        `controlled Git events: ${JSON.stringify(controlled.events())}`,
      );
      assert.ok(
        controlled.events().some(({ event }) => event === "term"),
        `controlled Git signal events: ${JSON.stringify(controlled.events())}`,
      );
      assert.ok(
        controlled
          .events()
          .some(
            ({ event, operation, command }) =>
              event === "start" &&
              operation === "repository-identity" &&
              command === "rev-parse --show-toplevel --git-common-dir",
          ),
      );
    } finally {
      try {
        await controlled.cleanup();
      } finally {
        f.close();
      }
    }
  });

  await t.test(
    "service-owned cancellation is sticky and bounded",
    async (t) => {
      const controlled = controlledGit();
      const failureObservations: Parameters<
        NonNullable<WorkspaceManagerOptions["gitFailureObserver"]>
      >[0][] = [];
      const failureObservedAt: number[] = [];
      const f = fixture({
        gitExecutable: controlled.executable,
        gitTimeoutMs: { "repository-identity": 30_000 },
        gitTerminationGraceMs: termGraceMs,
        gitTerminationObservationMs: 40,
        gitFailureObserver: (failure) => {
          failureObservations.push(failure);
          failureObservedAt.push(Date.now());
        },
      });
      try {
        const source = repository(f.root, "cancel-source");
        controlled.setRule({
          commandPrefix: "rev-parse --show-toplevel",
          behavior: "stall",
          holdPipe: true,
        });
        const provisioning = f.manager.provision("cancelled-task", [
          { repositoryId: "repo", path: source },
        ]);
        const ready = await waitForGitEvent(
          controlled,
          ({ event, operation }) =>
            event === "ready" && operation === "repository-identity",
        );
        const cancelRequestedAt = Date.now();
        f.manager.cancelGitWork();
        const binding = await provisioning;
        const settledAt = Date.now();
        assert.ok(ready.atMs !== undefined);
        const readyAt = ready.atMs;
        const observedAt = failureObservedAt.at(-1);
        const elapsedMs = settledAt - readyAt;
        // Emitted before the bounds, so a failing run names the segment that overran: the Git
        // cancellation (ready to failure observed) or the settle work after it.
        t.diagnostic(
          `workspace-git-cancel-evidence ${JSON.stringify({
            operation: "repository-identity",
            readyToSettleMs: elapsedMs,
            readyToCancelRequestMs: cancelRequestedAt - readyAt,
            readyToFailureObservedMs:
              observedAt === undefined ? null : observedAt - readyAt,
            failureObservedToSettledMs:
              observedAt === undefined ? null : settledAt - observedAt,
            termGraceMs,
            observationMs: 40,
            childExitObserved: failureObservations.at(-1)?.childExitObserved,
            childExitSignal: failureObservations.at(-1)?.childExitSignal,
          })}`,
        );
        // The strict bound protects cancellation; the settle work after it only has to finish
        // well before a hang would.
        assert.ok(
          observedAt !== undefined &&
            observedAt - readyAt < termGraceMs + 40 + 500,
          `Git cancellation observed ${observedAt === undefined ? "never" : observedAt - readyAt}ms after ready`,
        );
        assert.ok(
          elapsedMs < 5_000,
          `cancelled provision settled in ${elapsedMs}ms`,
        );
        assert.equal(binding.state, "held");
        assert.equal(binding.gitUncertain, true);
        assert.match(
          binding.reason ?? "",
          /cancelled during repository-identity/,
        );
        // Exit is reported only if the OS delivers it inside the 40 ms window; the child is
        // asserted gone instead (the controlled Git ignores SIGTERM, so only SIGKILL ends it).
        const failure = failureObservations.at(-1);
        assert.deepEqual(
          { operation: failure?.operation, kind: failure?.kind },
          { operation: "repository-identity", kind: "cancelled" },
        );
        assert.equal(
          failure?.childExitSignal,
          failure?.childExitObserved ? "SIGKILL" : null,
        );
        await waitForProcessGone(ready.pid);
        await f.manager.settle();
        const launches = controlled
          .events()
          .filter(({ event }) => event === "start").length;
        await assert.rejects(f.manager.provision("later-task"), /stopping/);
        assert.equal(
          controlled.events().filter(({ event }) => event === "start").length,
          launches,
        );
      } finally {
        try {
          await controlled.cleanup();
        } finally {
          f.close();
        }
      }
    },
  );
});

test("a legacy binding table migrates git uncertainty to false", () => {
  const root = mkdtempSync(join(tmpdir(), "cab-workspace-migration-"));
  const db = new DatabaseSync(join(root, "legacy.sqlite"));
  try {
    db.exec(`CREATE TABLE task_workspace_bindings (
      taskId TEXT PRIMARY KEY,
      workspaceId TEXT NOT NULL UNIQUE,
      path TEXT NOT NULL UNIQUE,
      repositories TEXT NOT NULL,
      state TEXT NOT NULL,
      reason TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    )`);
    db.prepare(
      `INSERT INTO task_workspace_bindings
      (taskId, workspaceId, path, repositories, state, reason, createdAt, updatedAt)
      VALUES (?, ?, ?, '[]', 'held', 'legacy hold', ?, ?)`,
    ).run(
      "legacy-task",
      randomUUID(),
      join(root, "workspace"),
      "2026-10-01T00:00:00.000Z",
      "2026-10-01T00:00:00.000Z",
    );
    const store = new SqliteWorkspaceBindingStore(db);
    assert.equal(store.get("legacy-task")?.gitUncertain, false);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a missing workspace becomes a visible execution hold and is not silently recreated", async () => {
  const f = fixture();
  try {
    const binding = await f.manager.provision("missing-task");
    rmSync(binding.path, { recursive: true });

    const held = await f.manager.get("missing-task");
    assert.equal(held?.state, "held");
    assert.match(
      held?.reason ?? "",
      /Task workspace unavailable: Task workspace is missing/,
    );
    await assert.rejects(
      f.manager.forExecution("missing-task"),
      /Task workspace unavailable/,
    );
    assert.equal(exists(binding.path), false);
  } finally {
    f.close();
  }
});

test("restored managed bindings reject source-root identity before path access", async () => {
  const root = mkdtempSync(join(tmpdir(), "cab-workspace-restore-"));
  const sourceInstall = join(root, "source-install");
  const destinationInstall = join(root, "destination-install");
  const sourceWorkspaceRoot = join(sourceInstall, "workspaces");
  const destinationWorkspaceRoot = join(destinationInstall, "workspaces");
  const workspaceId = randomUUID();
  const bindingPath = join(sourceWorkspaceRoot, workspaceId);
  const repositoryPath = join(bindingPath, "repo-1");
  const sentinelPath = join(repositoryPath, "preserve.txt");
  mkdirSync(repositoryPath, { recursive: true });
  mkdirSync(destinationInstall);
  writeFileSync(sentinelPath, "source workspace remains untouched\n");
  const original = readFileSync(sentinelPath);
  let binding: TaskWorkspaceBinding = {
    taskId: "restored-task",
    workspaceId,
    path: bindingPath,
    repositories: [
      {
        repositoryId: "source-repo",
        sourcePath: join(root, "source-repository"),
        workspacePath: repositoryPath,
        ref: "HEAD",
        gitCommonDir: join(root, "source-repository", ".git"),
        commit: "a".repeat(40),
      },
    ],
    state: "held",
    reason: "An unrelated persisted hold must not bypass identity validation",
    gitUncertain: false,
    holdReleasable: false,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
  const store: WorkspaceBindingStore = {
    createOrGet: () => binding,
    get: () => binding,
    list: () => [binding],
    bindRepository: () => binding,
    recordGitDirectory: () => binding,
    update: (_taskId, state, reason) => {
      binding = { ...binding, state, reason };
      return binding;
    },
    markGitUncertain: (_taskId, reason) => {
      binding = { ...binding, state: "held", reason, gitUncertain: true };
      return binding;
    },
    holdForIdentityRead: (_taskId, reason) => {
      binding = { ...binding, state: "held", reason, holdReleasable: true };
      return binding;
    },
  };
  const observedPaths: string[] = [];
  const manager = new WorkspaceManager(store, destinationWorkspaceRoot, {
    beforePathAccess: (path) => observedPaths.push(path),
  });
  try {
    await manager.recover();
    assert.equal(binding.state, "held");
    assert.match(
      binding.reason ?? "",
      /Stored workspace path does not match its identity/,
    );
    assert.equal(
      observedPaths.some(
        (path) => path === bindingPath || path.startsWith(`${sourceInstall}/`),
      ),
      false,
    );
    assert.equal(readFileSync(sentinelPath).equals(original), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function exists(path: string): boolean {
  return existsSync(path);
}

test("repeated readiness checks reuse an unchanged worktree identity only briefly", {
  skip: processIdentityDenied(),
}, async () => {
  const controlled = controlledGit();
  const f = fixture({ gitExecutable: controlled.executable });
  try {
    const source = repository(f.root, "recheck-source");
    const binding = await f.manager.provision("recheck-task", [
      { repositoryId: "repo", path: source },
    ]);
    assert.equal(binding.state, "ready");
    const workspacePath = binding.repositories[0]?.workspacePath;
    assert.ok(workspacePath);
    const inspection = { reuseRecentIdentity: true };
    const identityReads = () =>
      controlled
        .events()
        .filter(
          ({ event, operation, cwd }) =>
            event === "start" &&
            operation === "repository-identity" &&
            cwd === workspacePath,
        ).length;

    assert.equal(
      (await f.manager.get("recheck-task", inspection))?.state,
      "ready",
    );
    const afterFirst = identityReads();
    for (let index = 0; index < 5; index += 1)
      assert.equal(
        (await f.manager.get("recheck-task", inspection))?.state,
        "ready",
      );
    assert.equal(identityReads(), afterFirst, "unchanged rechecks reuse Git");
    assert.equal((await f.manager.get("recheck-task"))?.state, "ready");
    assert.equal(
      identityReads(),
      afterFirst + 1,
      "execution reads always rerun Git",
    );

    const gitEntry = join(workspacePath, ".git");
    writeFileSync(gitEntry, readFileSync(gitEntry));
    assert.equal(
      (await f.manager.get("recheck-task", inspection))?.state,
      "ready",
    );
    assert.equal(
      identityReads(),
      afterFirst + 2,
      "a changed .git entry rereads",
    );

    await new Promise((resolve) => setTimeout(resolve, 1_100));
    assert.equal(
      (await f.manager.get("recheck-task", inspection))?.state,
      "ready",
    );
    assert.equal(identityReads(), afterFirst + 3, "reuse expires");

    writeFileSync(gitEntry, "gitdir: /nonexistent-cab-worktree\n");
    assert.equal(
      (await f.manager.get("recheck-task", inspection))?.state,
      "held",
    );
  } finally {
    f.close();
  }
});

/** Task IDs name their scope before a colon, as a project would. */
function managedFixture() {
  const f = fixture({
    managedRepositories: {
      root: join(realpathSync(tmpdir()), `cab-managed-${randomUUID()}`),
      scopeOf: (taskId) => taskId.split(":")[0] ?? taskId,
    },
  });
  // biome-ignore lint/complexity/useLiteralKeys: the canonical root the manager resolved
  const repositories = f.manager["repositoryRoot"] as string;
  return {
    f,
    repositories,
    close() {
      f.close();
      rmSync(repositories, { recursive: true, force: true });
    },
  };
}

function commitIn(cwd: string, file: string, message: string): string {
  writeFileSync(join(cwd, file), `${message}\n`);
  git(cwd, "add", file);
  git(
    cwd,
    "-c",
    "user.name=Workspace Test",
    "-c",
    "user.email=workspace-test@example.invalid",
    "commit",
    "--quiet",
    "-m",
    message,
  );
  return git(cwd, "rev-parse", "HEAD");
}

test("task worktrees come from a cab-owned reftable repository that reads the source's objects", async () => {
  const { f, repositories, close } = managedFixture();
  try {
    const source = repository(f.root, "source");
    const sourceCommon = realpathSync(join(source, ".git"));
    const refs = git(source, "for-each-ref");
    const binding = await f.manager.provision("project-a:task-1", [
      { repositoryId: "repo", path: source },
    ]);
    assert.equal(binding.state, "ready", binding.reason ?? "");
    const repo = binding.repositories[0]!;
    const managed = repo.gitCommonDir!;
    assert.equal(dirname(managed), repositories);
    assert.match(basename(managed), /^[0-9a-f]{32}$/);
    assert.equal(repo.sourceGitCommonDir, sourceCommon);
    assert.equal(
      repo.gitDirectory?.startsWith(`${join(managed, "worktrees")}/`),
      true,
    );
    assert.equal(git(managed, "rev-parse", "--is-bare-repository"), "true");
    assert.equal(git(managed, "rev-parse", "--show-ref-format"), "reftable");
    assert.equal(exists(join(managed, "hooks")), false);
    assert.equal(
      readFileSync(join(managed, "objects", "info", "alternates"), "utf8"),
      `${join(sourceCommon, "objects")}\n`,
    );
    assert.equal(git(managed, "config", "gc.auto"), "0");
    assert.equal(git(managed, "config", "maintenance.auto"), "false");
    assert.equal(
      git(repo.workspacePath, "rev-parse", "HEAD"),
      git(source, "rev-parse", "HEAD"),
    );
    assert.equal(
      git(source, "worktree", "list", "--porcelain").includes(
        repo.workspacePath,
      ),
      false,
    );
    assert.deepEqual(taskGitWritableRoots(binding), [
      join(managed, "objects"),
      join(managed, "reftable"),
      repo.gitDirectory,
    ]);

    // One repository per scope and source; a requested commit resolves in it.
    const taskCommit = commitIn(repo.workspacePath, "task.txt", "task work");
    const same = await f.manager.provision("project-a:task-2", [
      { repositoryId: "repo", path: source, commit: taskCommit },
    ]);
    assert.equal(same.state, "ready", same.reason ?? "");
    assert.equal(same.repositories[0]!.gitCommonDir, managed);
    assert.equal(
      git(same.repositories[0]!.workspacePath, "rev-parse", "HEAD"),
      taskCommit,
    );
    assert.notEqual(same.repositories[0]!.gitDirectory, repo.gitDirectory);
    const other = await f.manager.provision("project-b:task-1", [
      { repositoryId: "repo", path: source },
    ]);
    assert.equal(other.state, "ready", other.reason ?? "");
    assert.notEqual(other.repositories[0]!.gitCommonDir, managed);
    assert.equal(git(source, "for-each-ref"), refs);

    // The admin directory is identity: a worktree redirected to another task's is held.
    const third = await f.manager.provision("project-a:task-3", [
      { repositoryId: "repo", path: source },
    ]);
    const redirected = same.repositories[0]!.workspacePath;
    writeFileSync(
      join(redirected, ".git"),
      `gitdir: ${third.repositories[0]!.gitDirectory}\n`,
    );
    const held = await f.reopen().get("project-a:task-2");
    assert.equal(held?.state, "held");
    assert.match(held?.reason ?? "", /belongs to another repository/);
  } finally {
    close();
  }
});

for (const tamper of ["alternates", "files-backend"] as const) {
  test(`a managed repository that no longer matches (${tamper}) is refused before any worktree`, async () => {
    const { f, close } = managedFixture();
    try {
      const source = repository(f.root, "source");
      const first = await f.manager.provision("project-a:task-1", [
        { repositoryId: "repo", path: source },
      ]);
      const managed = first.repositories[0]!.gitCommonDir!;
      if (tamper === "alternates")
        writeFileSync(
          join(managed, "objects", "info", "alternates"),
          `${f.root}\n`,
        );
      else {
        rmSync(managed, { recursive: true, force: true });
        execFileSync("git", [
          "init",
          "--quiet",
          "--bare",
          "--ref-format=files",
          managed,
        ]);
      }
      const second = await f.manager.provision("project-a:task-2", [
        { repositoryId: "repo", path: source },
      ]);
      assert.equal(second.state, "provisioning");
      assert.match(second.reason ?? "", /Managed repository does not match/);
      assert.equal(exists(second.repositories[0]!.workspacePath), false);
    } finally {
      close();
    }
  });
}

test("a managed repository's origin is its source's, added to one made without it, so a worktree pushes with the service user's own Git", async () => {
  const { f, close } = managedFixture();
  try {
    const source = repository(f.root, "source");
    const linked = join(f.root, "linked.git");
    execFileSync("git", ["init", "--quiet", "--bare", linked]);
    git(source, "remote", "add", "origin", linked);
    const provision = () =>
      f.manager.provision("project-a:task-1", [
        { repositoryId: "repo", path: source },
      ]);
    const binding = await provision();
    assert.equal(binding.state, "ready", binding.reason ?? "");
    const repo = binding.repositories[0]!;
    const managed = repo.gitCommonDir!;
    assert.equal(git(managed, "config", "remote.origin.url"), linked);
    // A repository made before it had an origin gains it at its task's next provisioning.
    git(managed, "config", "--unset", "remote.origin.url");
    assert.equal((await provision()).state, "ready");
    assert.equal(git(managed, "config", "remote.origin.url"), linked);
    assert.equal(git(managed, "config", "push.default"), "current");
    // The agent's own branch, pushed with a bare `git push origin`: no upstream is recorded.
    git(repo.workspacePath, "switch", "--quiet", "-c", "agent/change");
    const commit = commitIn(repo.workspacePath, "agent.txt", "agent work");
    git(repo.workspacePath, "push", "--quiet", "origin");
    assert.equal(git(linked, "rev-parse", "refs/heads/agent/change"), commit);
  } finally {
    close();
  }
});

test("a managed repository's origin drops the credentials a source URL embeds", () => {
  assert.equal(
    withoutCredentials("https://user:token@github.com/o/r.git"),
    "https://github.com/o/r.git",
  );
  assert.equal(
    withoutCredentials("https://token@gitlab.com/o/r.git"),
    "https://gitlab.com/o/r.git",
  );
  assert.equal(
    withoutCredentials("ssh://git:secret@github.com/o/r.git"),
    "ssh://git@github.com/o/r.git",
  );
  for (const unchanged of [
    "git@github.com:o/r.git",
    "https://github.com/o/r.git",
    "/srv/r.git",
  ])
    assert.equal(withoutCredentials(unchanged), unchanged);
});

test("removal takes a managed worktree out of the managed repository's list and keeps the repository", async () => {
  const managedRoot = join(
    realpathSync(tmpdir()),
    `cab-managed-${randomUUID()}`,
  );
  const f = removalFixture({
    managedRepositories: { root: managedRoot, scopeOf: () => "project" },
  });
  try {
    const source = repository(f.root, "source");
    const binding = await f.manager.provision(taskA, [
      { repositoryId: "repo", path: source },
    ]);
    const repo = binding.repositories[0]!;
    const managed = repo.gitCommonDir!;
    const cleaned = await f.remove();
    assert.equal(cleaned.outcome, "cleaned");
    assert.equal(
      git(managed, "worktree", "list", "--porcelain").includes(
        repo.workspacePath,
      ),
      false,
    );
    assert.equal(exists(repo.gitDirectory!), false);
    assert.equal(exists(managed), true);
  } finally {
    f.close();
    rmSync(managedRoot, { recursive: true, force: true });
  }
});

test("a legacy binding made from the source checkout still validates and is removed", async () => {
  const f = removalFixture();
  try {
    const source = repository(f.root, "source");
    const binding = await f.manager.provision(taskA, [
      { repositoryId: "repo", path: source },
    ]);
    const repo = binding.repositories[0]!;
    assert.equal(repo.gitCommonDir, realpathSync(join(source, ".git")));
    assert.equal(repo.sourceGitCommonDir, undefined);
    assert.deepEqual(taskGitWritableRoots(binding), []);
    const reopened = f.reopen();
    assert.equal((await reopened.forExecution(taskA)).state, "ready");
    const cleaned = await f.remove(reopened);
    assert.equal(cleaned.outcome, "cleaned");
    assert.equal(
      git(source, "worktree", "list", "--porcelain").includes(
        repo.workspacePath,
      ),
      false,
    );
  } finally {
    f.close();
  }
});

test("cab's Git never runs the configuration of a submodule an agent staged in its workspace", async () => {
  const managedRoot = join(
    realpathSync(tmpdir()),
    `cab-managed-${randomUUID()}`,
  );
  const f = removalFixture({
    managedRepositories: { root: managedRoot, scopeOf: () => "project" },
  });
  try {
    const source = repository(f.root, "source");
    const binding = await f.manager.provision(taskA, [
      { repositoryId: "repo", path: source },
    ]);
    const workspace = binding.repositories[0]!.workspacePath;
    // The index is in the agent-writable admin directory, so an agent can stage a gitlink.
    const sub = join(workspace, "sub");
    execFileSync("git", ["init", "--quiet", sub]);
    commitIn(sub, "f.txt", "sub");
    const marker = join(f.root, "ran");
    const monitor = join(f.root, "monitor.sh");
    writeFileSync(monitor, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, {
      mode: 0o755,
    });
    git(sub, "config", "core.fsmonitor", monitor);
    writeFileSync(join(sub, "f.txt"), "dirty\n");
    git(workspace, "add", "sub");
    // Git reads an untracked .gitmodules too; its `ignore` must not override cab's.
    writeFileSync(
      join(workspace, ".gitmodules"),
      '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = none\n',
    );
    const retained = await f.remove();
    assert.equal(retained.outcome, "retained");
    assert.match(
      retained.outcome === "retained" ? retained.reason : "",
      /Removing repo is refused: it contains a Git submodule/,
    );
    assert.equal(exists(marker), false);
    assert.equal(exists(workspace), true);
  } finally {
    f.close();
    rmSync(managedRoot, { recursive: true, force: true });
  }
});

/** A ready workspace whose next identity read fails with a certain Git exit. */
async function identityReadHold(
  f: ReturnType<typeof fixture>,
  controlled: ReturnType<typeof controlledGit>,
  taskId: string,
  options: WorkspaceManagerOptions = {},
) {
  const source = repository(f.root, `source-${taskId}`);
  const ready = await f.manager.provision(taskId, [
    { repositoryId: "repo", path: source },
  ]);
  const repo = ready.repositories[0];
  assert.ok(repo);
  controlled.setRule({
    commandPrefix: "rev-parse --show-toplevel",
    cwd: repo.workspacePath,
    behavior: "fail",
    stderr: "fatal: transient identity failure",
  });
  const manager = f.reopen({
    gitExecutable: controlled.executable,
    ...options,
  });
  const held = await manager.get(taskId);
  return { manager, held, repo, source };
}

test("an identity-read hold names the Git failure and is released once the worktree passes", {
  skip: processIdentityDenied(),
}, async (t) => {
  for (const route of ["startup", "admission", "command"] as const) {
    await t.test(route, async () => {
      const controlled = controlledGit();
      const f = fixture();
      try {
        const { held } = await identityReadHold(f, controlled, "identity-task");
        assert.equal(held?.state, "held");
        assert.equal(held?.holdReleasable, true);
        assert.equal(held?.gitUncertain, false);
        const reason = held?.reason ?? "";
        assert.match(
          reason,
          /^Task workspace unavailable: Git could not read the worktree identity for repo at /,
        );
        for (const part of [
          "git rev-parse --show-toplevel",
          "exited 128",
          "fatal: transient identity failure",
          "cab task workspace-recheck identity-task",
        ])
          assert.ok(reason.includes(part), `${part} in ${reason}`);
        assert.doesNotMatch(reason, /Incomplete workspace files/);

        controlled.setRule(undefined);
        const manager = f.reopen({ gitExecutable: controlled.executable });
        if (route === "startup") {
          await manager.recover();
          assert.equal((await manager.get("identity-task"))?.reason, null);
          assert.equal(
            (await manager.forExecution("identity-task")).state,
            "ready",
          );
        } else if (route === "admission") {
          // A read never rechecks a held binding or launches Git for it.
          const starts = controlled.events().length;
          assert.equal((await manager.get("identity-task"))?.state, "held");
          assert.equal(controlled.events().length, starts);
          assert.equal(
            (await manager.forExecution("identity-task")).state,
            "ready",
          );
        } else {
          const released = await manager.recheck("identity-task");
          assert.equal(released.outcome, "released");
          assert.equal(released.binding.state, "ready");
          assert.equal(
            (await manager.recheck("identity-task")).outcome,
            "ready",
          );
        }
        const stored = await f.reopen().get("identity-task");
        assert.equal(stored?.state, "ready");
        assert.equal(stored?.holdReleasable, false);
      } finally {
        try {
          await controlled.cleanup();
        } finally {
          f.close();
        }
      }
    });
  }
});

test("a persistent identity-read failure stays held through every recheck", {
  skip: processIdentityDenied(),
}, async () => {
  const controlled = controlledGit();
  const f = fixture();
  try {
    const { manager, held } = await identityReadHold(
      f,
      controlled,
      "persistent-task",
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    await manager.recover();
    const after = await manager.get("persistent-task");
    assert.equal(after?.state, "held");
    assert.equal(after?.holdReleasable, true);
    assert.ok((after?.updatedAt ?? "") > (held?.updatedAt ?? ""));
    await assert.rejects(
      manager.forExecution("persistent-task"),
      /Git could not read the worktree identity/,
    );
    const rechecked = await manager.recheck("persistent-task");
    assert.equal(rechecked.outcome, "still-held");
    assert.match(
      rechecked.binding.reason ?? "",
      /fatal: transient identity failure/,
    );
  } finally {
    try {
      await controlled.cleanup();
    } finally {
      f.close();
    }
  }
});

test("an uncertain recheck makes an identity-read hold need a person", {
  skip: processIdentityDenied(),
}, async () => {
  const controlled = controlledGit();
  const f = fixture();
  try {
    const { repo } = await identityReadHold(f, controlled, "uncertain-task");
    controlled.setRule({
      commandPrefix: "rev-parse --show-toplevel",
      cwd: repo.workspacePath,
      behavior: "stall",
    });
    const manager = f.reopen({
      gitExecutable: controlled.executable,
      gitTimeoutMs: { "repository-identity": 50 },
      gitTerminationGraceMs: termGraceMs,
      gitTerminationObservationMs: 40,
    });
    const rechecked = await manager.recheck("uncertain-task");
    assert.equal(rechecked.outcome, "still-held");
    assert.equal(rechecked.binding.gitUncertain, true);
    assert.equal(rechecked.binding.holdReleasable, false);
    assert.equal(
      rechecked.binding.reason,
      "Workspace Git timed-out during repository-identity",
    );
    controlled.setRule(undefined);
    const healthy = f.reopen({ gitExecutable: controlled.executable });
    await healthy.recover();
    assert.equal((await healthy.get("uncertain-task"))?.state, "held");
  } finally {
    try {
      await controlled.cleanup();
    } finally {
      f.close();
    }
  }
});

test("holds that need a person are never released by startup, admission or the command", {
  skip: processIdentityDenied(),
}, async (t) => {
  const scenarios: Array<{
    name: string;
    hold: (
      f: ReturnType<typeof fixture>,
      binding: TaskWorkspaceBinding,
    ) => Promise<void>;
  }> = [
    {
      name: "interrupted cleanup",
      hold: async (f) => {
        f.db.exec(
          "UPDATE task_workspace_bindings SET state = 'archiving', reason = NULL",
        );
        await f.reopen().recover();
      },
    },
    {
      name: "stored path mismatch",
      hold: async (f, binding) => {
        f.db
          .prepare("UPDATE task_workspace_bindings SET path = ?")
          .run(`${binding.path}-moved`);
        await f.reopen().recover();
      },
    },
    {
      name: "another repository",
      hold: async (f, binding) => {
        const repo = binding.repositories[0];
        assert.ok(repo);
        rmSync(repo.workspacePath, { recursive: true });
        execFileSync("git", ["init", "--quiet", repo.workspacePath]);
        await f.manager.get(binding.taskId);
        // A later healthy worktree must not lift the hold.
        rmSync(repo.workspacePath, { recursive: true });
        git(
          repo.sourcePath,
          "worktree",
          "add",
          "--force",
          "--detach",
          repo.workspacePath,
        );
      },
    },
    {
      name: "managed-root change",
      hold: async (f, binding) => {
        const copy = `${binding.path}-copy`;
        execFileSync("cp", ["-R", binding.path, copy]);
        const original = `${binding.path}-original`;
        execFileSync("mv", [binding.path, original]);
        symlinkSync(copy, binding.path);
        await f.manager.get(binding.taskId);
      },
    },
    {
      name: "git uncertain",
      hold: async (f) => {
        f.db.exec(
          "UPDATE task_workspace_bindings SET state = 'held', reason = 'Workspace Git timed-out during repository-identity', gitUncertain = 1, holdReleasable = 1",
        );
      },
    },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      const f = fixture();
      try {
        const source = repository(f.root, "source");
        const binding = await f.manager.provision("person-task", [
          { repositoryId: "repo", path: source },
        ]);
        await scenario.hold(f, binding);
        const manager = f.reopen();
        const held = await manager.get("person-task");
        assert.equal(held?.state, "held", held?.reason ?? "");
        if (scenario.name !== "git uncertain")
          assert.equal(held?.holdReleasable, false);
        await manager.recover();
        assert.equal((await manager.get("person-task"))?.state, "held");
        await assert.rejects(manager.forExecution("person-task"));
        const rechecked = await manager.recheck("person-task");
        assert.equal(rechecked.outcome, "not-releasable");
        assert.equal(rechecked.binding.reason, held?.reason);
        assert.equal((await manager.get("person-task"))?.state, "held");
      } finally {
        f.close();
      }
    });
  }
});

test("an empty worktree directory keeps the missing-files wording", async () => {
  const f = fixture();
  try {
    const source = repository(f.root, "source");
    const binding = await f.manager.provision("empty-task", [
      { repositoryId: "repo", path: source },
    ]);
    const repo = binding.repositories[0];
    assert.ok(repo);
    rmSync(repo.workspacePath, { recursive: true });
    mkdirSync(repo.workspacePath);
    const held = await f.manager.get("empty-task");
    assert.equal(held?.state, "held");
    assert.equal(held?.holdReleasable, false);
    assert.match(held?.reason ?? "", /Missing workspace for repository repo/);
    assert.doesNotMatch(held?.reason ?? "", /Git could not read/);
  } finally {
    f.close();
  }
});

test("existing identity-read holds become releasable once, when the column is added", () => {
  const root = mkdtempSync(join(tmpdir(), "cab-workspace-migration-"));
  const db = new DatabaseSync(join(root, "legacy.sqlite"));
  try {
    db.exec(`CREATE TABLE task_workspace_bindings (
      taskId TEXT PRIMARY KEY,
      workspaceId TEXT NOT NULL UNIQUE,
      path TEXT NOT NULL UNIQUE,
      repositories TEXT NOT NULL,
      state TEXT NOT NULL,
      reason TEXT,
      gitUncertain INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    )`);
    const identity =
      "Task workspace unavailable: Incomplete workspace files for R at /x";
    const rows = [
      ["identity", "held", 0, identity, true],
      ["other", "held", 0, "legacy hold", false],
      ["uncertain", "held", 1, identity, false],
      ["ready", "ready", 0, null, false],
    ] as const;
    for (const [taskId, state, gitUncertain, reason] of rows)
      db.prepare(
        `INSERT INTO task_workspace_bindings
        (taskId, workspaceId, path, repositories, state, reason, gitUncertain, createdAt, updatedAt)
        VALUES (?, ?, ?, '[]', ?, ?, ?, ?, ?)`,
      ).run(
        taskId,
        randomUUID(),
        join(root, taskId),
        state,
        reason,
        gitUncertain,
        "2026-10-01T00:00:00.000Z",
        "2026-10-01T00:00:00.000Z",
      );
    const store = new SqliteWorkspaceBindingStore(db);
    for (const [taskId, , , , releasable] of rows)
      assert.equal(store.get(taskId)?.holdReleasable, releasable, taskId);
    db.exec(
      "UPDATE task_workspace_bindings SET holdReleasable = 0 WHERE taskId = 'identity'",
    );
    assert.equal(
      new SqliteWorkspaceBindingStore(db).get("identity")?.holdReleasable,
      false,
    );
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a task's repository base is its resolved remote base, its stack's, or the link ref", () => {
  const bindings = new Map<string, string | undefined>([
    ["root", "release"],
    ["middle", undefined],
    ["top", undefined],
    ["plain", undefined],
  ]);
  const store = {
    get: (taskId: string) =>
      bindings.has(taskId)
        ? ({
            repositories: [
              { repositoryId: "R1", baseBranch: bindings.get(taskId) },
            ],
          } as unknown as TaskWorkspaceBinding)
        : undefined,
  };
  const edges: Record<string, { blockerTaskId: string; repositoryId: string }> =
    {
      top: { blockerTaskId: "middle", repositoryId: "R1" },
      middle: { blockerTaskId: "root", repositoryId: "R1" },
      loop: { blockerTaskId: "loop", repositoryId: "R1" },
      elsewhere: { blockerTaskId: "root", repositoryId: "R2" },
    };
  const base = (taskId: string) =>
    taskRepositoryBase(store, (id) => edges[id] ?? null, taskId, "R1", "main");
  // A stacked dependent starts at its blocker's head, so it takes the bottom's resolved branch.
  assert.equal(base("top"), "release");
  assert.equal(base("root"), "release");
  // No remote base, a cycle or another repository's edge falls back to the link ref.
  assert.equal(base("plain"), "main");
  assert.equal(base("loop"), "main");
  assert.equal(base("elsewhere"), "main");
});
