import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { materialDigest } from "../../src/core/delivery.js";
import { WorkspaceLifecycleStore } from "../../src/core/workspace-lifecycle.js";
import { claudeTemporaryBase } from "../../src/standalone/claude.js";
import {
  GitHubHttpDeliveryProvider,
  type PushFunction,
} from "../../src/standalone/github-delivery.js";
import type { TaskWorkspaceBinding } from "../../src/standalone/workspaces.js";
import { localBranchFetch } from "../fixtures/branch-fetch.js";
import { seedDeliveryAction } from "../fixtures/closure-delivery.js";
import { linkBindingRepositories } from "../fixtures/workspace-removal.js";
import { captureNativeResult } from "../fixtures/native-result.js";
import { createOperatorFixture } from "../fixtures/operator-web.js";
import { startedOf } from "../fixtures/service-internals.js";
import { OperatorApi } from "../../src/standalone/operator-api.js";
import type { StandaloneServiceOptions } from "../../src/standalone/service.js";
import { tmpdir } from "../fixtures/temp.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    [
      "-C",
      cwd,
      "-c",
      "user.name=Removal",
      "-c",
      "user.email=removal@example.invalid",
      ...args,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
    },
  ).trim();

/** The commit at `ref` in a bare remote, or null when the branch does not exist. */
const remoteRef = (remote: string, branch: string): string | null => {
  const read = spawnSync(
    "git",
    [
      "--git-dir",
      remote,
      "rev-parse",
      "--verify",
      "-q",
      `refs/heads/${branch}`,
    ],
    { encoding: "utf8" },
  );
  return read.status === 0 ? read.stdout.trim() : null;
};

const commitFile = (worktree: string, name: string, text = `${name}\n`) => {
  writeFileSync(join(worktree, name), text);
  git(worktree, "add", name);
  git(worktree, "commit", "--quiet", "-m", name);
  return git(worktree, "rev-parse", "HEAD");
};

/**
 * A service with local tasks over real managed repositories, each with a disposable bare remote
 * standing in for the code host: the real GitHub provider reads refs from it through a fake API
 * and pushes to it with real Git.
 */
async function world(
  t: TestContext,
  repositoryCount = 1,
  service: StandaloneServiceOptions = {},
) {
  const root = mkdtempSync(join(tmpdir(), "cab-workspace-removal-"));
  const repositories = Array.from({ length: repositoryCount }, (_, index) => {
    const id = `R${index + 1}`;
    const source = join(root, `source-${index + 1}`);
    mkdirSync(source);
    git(source, "init", "--quiet", "--initial-branch=main");
    writeFileSync(join(source, ".gitignore"), "node_modules/\ndist\n");
    writeFileSync(join(source, "README.md"), `${id}\n`);
    git(source, "add", ".");
    git(source, "commit", "--quiet", "-m", "base");
    const remote = join(root, `remote-${index + 1}.git`);
    execFileSync("git", ["init", "--quiet", "--bare", remote]);
    return { id, name: `org/${id.toLowerCase()}`, source, remote };
  });
  const byName = new Map(repositories.map((r) => [r.name, r]));
  const byId = new Map(repositories.map((r) => [r.id, r]));
  const pushes: Array<{ repositoryId: string; commitSha: string }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/graphql") {
      const { variables } = JSON.parse(String(init?.body)) as {
        variables: { id: string };
      };
      const repository = byId.get(variables.id);
      return Response.json({
        data: {
          node: repository && {
            id: repository.id,
            nameWithOwner: repository.name,
          },
        },
      });
    }
    const match = /^\/repos\/(org\/[^/]+)(?:\/git\/ref\/heads\/(.+))?$/.exec(
      url.pathname,
    );
    const repository = match && byName.get(match[1]!);
    if (!repository) throw new Error(`unexpected route ${url.pathname}`);
    if (match[2] === undefined)
      return Response.json({
        node_id: repository.id,
        full_name: repository.name,
        allow_merge_commit: true,
        allow_squash_merge: true,
        allow_rebase_merge: false,
      });
    const branch = decodeURIComponent(match[2]);
    const head = remoteRef(repository.remote, branch);
    return head
      ? Response.json({ ref: `refs/heads/${branch}`, object: { sha: head } })
      : Response.json({ message: "Not Found" }, { status: 404 });
  };
  const push: PushFunction = async (request) => {
    const repository = byName.get(request.nameWithOwner);
    if (!repository) return "not-attempted";
    pushes.push({ repositoryId: repository.id, commitSha: request.commitSha });
    const head = remoteRef(repository.remote, request.branch);
    if (head === request.commitSha) return "up-to-date";
    if (head !== request.lease) return "rejected-lease";
    git(
      request.workspacePath,
      "push",
      "--quiet",
      repository.remote,
      `${request.commitSha}:refs/heads/${request.branch}`,
    );
    return "pushed";
  };
  // Each repository's target branch is its source checkout's `main`; a task branch is read
  // from the bare remote it was pushed to.
  const targets = new Map(
    repositories.map((r) => [
      r.name,
      {
        source: localBranchFetch(r.source).fetchBranch,
        remote: localBranchFetch(r.remote).fetchBranch,
      },
    ]),
  );
  const taskBranchFetches: Array<{ repository: string; branch: string }> = [];
  const provider = new GitHubHttpDeliveryProvider(
    "token",
    fetcher,
    push,
    undefined,
    "github.com",
    undefined,
    (request) => {
      const target = targets.get(request.nameWithOwner)!;
      if (!request.branch?.startsWith("cab/")) return target.source(request);
      taskBranchFetches.push({
        repository: request.nameWithOwner,
        branch: request.branch,
      });
      return target.remote(request);
    },
  );
  const f = await createOperatorFixture(
    undefined,
    { providerFactories: { github: () => provider } },
    {},
    undefined,
    service,
  );
  t.after(async () => {
    await f.close();
    rmSync(root, { recursive: true, force: true });
  });
  const domain = f.service.domain();
  const projectId = randomUUID();
  domain.execute({
    type: "project.create",
    actor: "operator",
    key: randomUUID(),
    projectId,
    name: "Removal",
    leadProfileId: null,
  });
  const grant = (
    grants: Array<{ repositoryId: string; mode: "allow" | "approval" }>,
  ) =>
    domain.execute({
      type: "delivery.configure",
      actor: "operator",
      key: randomUUID(),
      projectId,
      expectedVersion: f.service.delivery().configuration(projectId).version,
      credentialRef: null,
      grants: grants.map((g) => ({ action: "branch.push", ...g })),
    } as never);
  grant(repositories.map((r) => ({ repositoryId: r.id, mode: "allow" })));
  const finish = (taskId: string, state: "done" | "cancelled" = "done") =>
    domain.execute({
      type: "task.configure",
      actor: "operator",
      key: randomUUID(),
      projectId,
      taskId,
      expectedVersion: Number(domain.task(taskId).version),
      state,
    });
  /** A local task with a ready workspace over every repository (or none). */
  const task = async (
    options: { title?: string; repositories?: boolean } = {},
  ) => {
    const taskId = randomUUID();
    domain.execute({
      type: "task.create",
      actor: "operator",
      key: randomUUID(),
      projectId,
      taskId,
      title: options.title ?? "Remove workspace",
      outcome: "O",
    });
    const binding: TaskWorkspaceBinding = await f.service.provisionTask(
      taskId,
      options.repositories === false
        ? []
        : repositories.map((r) => ({
            repositoryId: r.id,
            path: r.source,
            ref: "main",
          })),
    );
    assert.equal(binding.state, "ready", binding.reason ?? "");
    const worktree = (index = 0) => binding.repositories[index]!.workspacePath;
    return { taskId, binding, worktree };
  };
  const branchOf = (taskId: string, repositoryId = "R1") =>
    f.service.delivery().taskBranch(taskId, repositoryId);
  const lifecycle = () =>
    new WorkspaceLifecycleStore(
      // biome-ignore lint/complexity/useLiteralKeys: the service's own database
      f.service["cache"]!,
    );
  const operations = (binding: TaskWorkspaceBinding) =>
    lifecycle().operations(binding);
  let changeRequestNumber = 0;
  /**
   * As the task's agent does: pushes HEAD of `worktree` to its own branch on the code host and
   * registers the change request over it, open unless `state` says otherwise.
   */
  const register = (
    taskId: string,
    worktree: string,
    repositoryId = "R1",
    state: "OPEN" | "CLOSED" | "MERGED" = "OPEN",
  ) => {
    const repository = byId.get(repositoryId)!;
    const commit = git(worktree, "rev-parse", "HEAD");
    const branch = `cab/agent-${taskId.slice(0, 8)}-${repositoryId}`;
    git(
      worktree,
      "push",
      "--quiet",
      "--force",
      repository.remote,
      `${commit}:refs/heads/${branch}`,
    );
    const number = ++changeRequestNumber;
    const observation = {
      repositoryId,
      nodeId: `PR_${number}`,
      number,
      baseRef: "main",
      headRef: branch,
      headSha: commit,
      baseSha: git(repository.source, "rev-parse", "main"),
      state,
      draft: false,
      merged: state === "MERGED",
      reviewDecision: null,
      checks: [],
    };
    f.seedPersistedState((db) =>
      db.prepare("INSERT INTO delivery_change_requests VALUES (?,?,?,?)").run(
        taskId,
        repositoryId,
        number,
        JSON.stringify({
          taskId,
          projectId,
          revision: 1,
          observation,
          observationDigest: materialDigest(observation),
          registeredAt: 1,
          observedAt: 1,
          readError: null,
        }),
      ),
    );
    return { branch, commit };
  };
  const archivalHeld = (taskId: string) =>
    f.service[
      // biome-ignore lint/complexity/useLiteralKeys: the service's own database
      "cache"
    ]!.prepare("SELECT 1 FROM task_archival_holds WHERE taskId=?").get(
      taskId,
    ) !== undefined;
  return {
    f,
    root,
    domain,
    projectId,
    repositories,
    pushes,
    taskBranchFetches,
    grant,
    register,
    finish,
    task,
    branchOf,
    lifecycle,
    operations,
    archivalHeld,
    /** Links the project to exactly `binding`'s repositories (or none). */
    link: (binding: Pick<TaskWorkspaceBinding, "repositories">) =>
      linkBindingRepositories(f, projectId, binding),
    remove: (taskId: string) => f.service.removeTaskWorkspace(taskId, "manual"),
  };
}

const gone = (binding: TaskWorkspaceBinding) => {
  assert.equal(existsSync(binding.path), false);
  for (const repository of binding.repositories) {
    assert.equal(existsSync(repository.workspacePath), false);
    assert.equal(
      git(repository.gitCommonDir!, "worktree", "list", "--porcelain").includes(
        repository.workspacePath,
      ),
      false,
    );
  }
};

test("a done or cancelled task's clean workspace is removed with its Claude base, once", async (t) => {
  const w = await world(t);
  for (const state of ["done", "cancelled"] as const) {
    const { taskId, binding } = await w.task();
    const base = claudeTemporaryBase(binding.path);
    mkdirSync(base, { mode: 0o700 });
    writeFileSync(join(binding.path, "evidence.txt"), "root file\n");
    w.finish(taskId, state);
    const removed = await w.remove(taskId);
    assert.equal(removed.outcome, "cleaned", JSON.stringify(removed));
    if (removed.outcome !== "cleaned") return;
    assert.equal(removed.binding.state, "archived");
    gone(binding);
    assert.equal(existsSync(base), false);
    assert.equal(removed.operation.trigger, "manual");
    assert.deepEqual(removed.operation.repositories, [
      {
        kind: "base",
        repositoryId: "R1",
        branch: "main",
        commit: binding.repositories[0]!.commit,
        noTaskCommits: true,
      },
    ]);
    assert.deepEqual(
      removed.operation.effects.map((e) => [e.target.kind, e.outcome]),
      [
        ["repository", "succeeded"],
        ["root", "succeeded"],
        ["claude-base", "succeeded"],
      ],
    );
    assert.equal(w.archivalHeld(taskId), false);
    assert.equal(w.pushes.length, 0);
    // A response lost after completion: the replay returns the original record and touches nothing.
    const replay = await w.remove(taskId);
    assert.deepEqual(replay, removed);
  }
});

test("a repository-free workspace is removed with its root files", async (t) => {
  const w = await world(t);
  const { taskId, binding } = await w.task({ repositories: false });
  writeFileSync(join(binding.path, "summary.md"), "result\n");
  w.finish(taskId, "cancelled");
  const removed = await w.remove(taskId);
  assert.equal(removed.outcome, "cleaned", JSON.stringify(removed));
  assert.equal(existsSync(binding.path), false);
  assert.deepEqual(
    removed.outcome === "cleaned" && removed.operation.repositories,
    [],
  );
});

test("ignored build output alone does not block removal", async (t) => {
  const w = await world(t);
  const { taskId, binding, worktree } = await w.task();
  mkdirSync(join(worktree(), "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(worktree(), "node_modules", "pkg", "index.js"), "x\n");
  writeFileSync(join(worktree(), "dist"), "build\n");
  writeFileSync(join(binding.path, "scratch", "cache.bin"), "cache\n");
  w.finish(taskId);
  const removed = await w.remove(taskId);
  assert.equal(removed.outcome, "cleaned", JSON.stringify(removed));
  gone(binding);
});

test("each unsafe state refuses removal by name and deletes nothing", async (t) => {
  const w = await world(t);
  const refused = async (
    prepare: (task: Awaited<ReturnType<typeof w.task>>) => void | Promise<void>,
    reason: RegExp,
    terminal = true,
  ) => {
    const task = await w.task();
    if (terminal) w.finish(task.taskId);
    await prepare(task);
    const result = await w.remove(task.taskId);
    assert.equal(result.outcome, "retained");
    assert.match(result.outcome === "retained" ? result.reason : "", reason);
    assert.equal(existsSync(task.worktree()), true);
    assert.equal(result.binding.state, "ready");
    assert.equal(w.archivalHeld(task.taskId), false);
    return task;
  };
  await refused(() => {}, /Only a done or cancelled task/, false);
  await refused(
    ({ taskId }) =>
      w.f.seedPersistedState((db) =>
        db
          .prepare(
            "INSERT INTO task_writer_holds (taskId, reason) VALUES (?, ?)",
          )
          .run(taskId, "writer"),
      ),
    /Task execution is not settled/,
  );
  await refused(
    ({ worktree }) => writeFileSync(join(worktree(), "README.md"), "edited\n"),
    /Uncommitted work remains in R1/,
  );
  await refused(({ worktree }) => {
    writeFileSync(join(worktree(), "README.md"), "staged\n");
    git(worktree(), "add", "README.md");
  }, /Uncommitted work remains in R1/);
  await refused(
    ({ worktree }) => rmSync(join(worktree(), "README.md")),
    /Uncommitted work remains in R1/,
  );
  await refused(
    ({ worktree }) => writeFileSync(join(worktree(), "notes.txt"), "new\n"),
    /Uncommitted work remains in R1/,
  );
  // Committed work no registered change request holds stays, and cab pushes nothing.
  const unpushed = await refused(
    ({ worktree }) => void commitFile(worktree(), "work.txt"),
    /^Committed work no change request its agent registered holds: R1 at [0-9a-f]{12}\. Push it and register the change request, or discard it$/,
  );
  // Nor does a closed change request's head: its branch may be gone.
  await refused(({ taskId, worktree }) => {
    commitFile(worktree(), "closed.txt");
    w.register(taskId, worktree(), "R1", "CLOSED");
  }, /Committed work no change request its agent registered holds: R1 at/);
  assert.equal(w.pushes.length, 0);
  // Refused before any removal began: nothing is recorded against the workspace.
  assert.deepEqual(w.operations(unpushed.binding), []);
});

test("a recorded dirty result refuses removal until its work is committed", async (t) => {
  const f = await createOperatorFixture();
  t.after(() => f.close());
  const native = await captureNativeResult(f, { repository: true });
  rmSync(native.textPath);
  const domain = f.service.domain();
  domain.execute({
    type: "task.configure",
    actor: "operator",
    key: randomUUID(),
    projectId: native.seeded.projectId,
    taskId: native.seeded.taskId,
    expectedVersion: Number(domain.task(native.seeded.taskId).version),
    state: "done",
  });
  const result = await f.service.removeTaskWorkspace(
    native.seeded.taskId,
    "manual",
  );
  assert.equal(
    result.outcome === "retained" && result.reason,
    `Result ${native.resultId} recorded uncommitted changes in R1 that are neither committed nor delivered; commit or deliver them, or reset the task to discard them`,
  );
  assert.equal(existsSync(native.worktree), true);
});

test("committed work a registered change request holds is removed without cab pushing", async (t) => {
  const w = await world(t);
  const { taskId, binding, worktree } = await w.task();
  commitFile(worktree(), "work.txt");
  const pushed = w.register(taskId, worktree());
  // A merged change request's head proves the work kept, as an open one does.
  w.register(taskId, worktree(), "R1", "MERGED");
  w.finish(taskId);
  const removed = await w.remove(taskId);
  assert.equal(removed.outcome, "cleaned", JSON.stringify(removed));
  assert.deepEqual(w.pushes, []);
  assert.deepEqual(
    removed.outcome === "cleaned" && removed.operation.repositories,
    [{ kind: "pushed", repositoryId: "R1", ...pushed }],
  );
  gone(binding);
  assert.deepEqual(w.f.service.delivery().actions(taskId), []);
});

test("work the agent kept pushing past its registered head is still held by it", async (t) => {
  const w = await world(t);
  const { taskId, worktree } = await w.task();
  commitFile(worktree(), "first.txt");
  const pushed = w.register(taskId, worktree());
  commitFile(worktree(), "second.txt");
  w.finish(taskId);
  // Its change request was read before the agent's last push: HEAD is beyond it, so kept.
  const kept = await w.remove(taskId);
  assert.match(
    kept.outcome === "retained" ? kept.reason : "",
    /Committed work no change request its agent registered holds: R1 at/,
  );
  assert.equal(existsSync(worktree()), true);
  // Reset back to the registered head (a rewound HEAD the head contains) proves it kept.
  git(worktree(), "reset", "--quiet", "--hard", pushed.commit);
  const removed = await w.remove(taskId);
  assert.equal(removed.outcome, "cleaned", JSON.stringify(removed));
});

/** A service whose maintenance runs only when woken, on a test clock, with every root at `bytes`. */
const maintained = (
  clock: { offset: number },
  workspaceMaintenance: StandaloneServiceOptions["workspaceMaintenance"],
  bytes = 0,
): StandaloneServiceOptions => ({
  workspaceMaintenance: { idleHours: "off", ...workspaceMaintenance },
  maintenancePass: {
    now: () => Date.now() + clock.offset,
    every: () => () => {},
    measure: async (roots) => new Map(roots.map((r) => [r.key, bytes])),
  },
});

test("an automatic removal past delivered retention proves committed work pushed, then removes the workspace", async (t) => {
  const clock = { offset: 0 };
  const w = await world(t, 1, maintained(clock, {}));
  const { taskId, binding, worktree } = await w.task();
  commitFile(worktree(), "work.txt");
  const { branch, commit: head } = w.register(taskId, worktree());
  w.finish(taskId);
  clock.offset = 25 * 3_600_000;
  const report = await w.f.service.runWorkspaceMaintenance();
  assert.deepEqual(report?.removed, [
    { workspaceId: binding.workspaceId, trigger: "delivered" },
  ]);
  assert.deepEqual(w.pushes, []);
  gone(binding);
  const removal = w.f.service.taskWorkspaceRecords(taskId).removal;
  assert.equal(removal?.trigger, "delivered");
  assert.deepEqual(removal?.repositories, [
    { kind: "pushed", repositoryId: "R1", branch, commit: head },
  ]);
});

test("an automatic removal keeps work no registered change request holds, and says why", async (t) => {
  const clock = { offset: 0 };
  const w = await world(t, 1, maintained(clock, {}));
  const { taskId, binding, worktree } = await w.task();
  commitFile(worktree(), "work.txt");
  w.finish(taskId);
  clock.offset = 25 * 3_600_000;
  const report = await w.f.service.runWorkspaceMaintenance();
  assert.deepEqual(report?.removed, []);
  assert.equal(existsSync(worktree()), true);
  assert.deepEqual(w.pushes, []);
  // The workspace-maintenance Inbox item names it.
  assert.deepEqual(
    report?.attention?.blockers.map((b) => [
      b.condition,
      b.workspaceId,
      b.reason,
    ]),
    [["retention", binding.workspaceId, "unpushed"]],
  );
});

test("an automatic removal over the disk cap proves committed work pushed, then removes the workspace", async (t) => {
  const clock = { offset: 0 };
  const w = await world(t, 1, maintained(clock, { diskCapGb: 1 }, 2e9));
  const { taskId, binding, worktree } = await w.task();
  commitFile(worktree(), "work.txt");
  const { branch, commit: head } = w.register(taskId, worktree());
  w.finish(taskId);
  w.lifecycle().observe(binding, {
    kind: "turn-ended",
    eventId: `turn-ended:${randomUUID()}`,
    at: Date.now(),
    workId: randomUUID(),
    turnId: randomUUID(),
  });
  const report = await w.f.service.runWorkspaceMaintenance();
  assert.deepEqual(report?.removed, [
    { workspaceId: binding.workspaceId, trigger: "disk" },
  ]);
  assert.deepEqual(w.pushes, []);
  gone(binding);
  const removal = w.f.service.taskWorkspaceRecords(taskId).removal;
  assert.equal(removal?.trigger, "disk");
  assert.deepEqual(removal?.repositories, [
    { kind: "pushed", repositoryId: "R1", branch, commit: head },
  ]);
});

test("the operator command's receipt and task read name the branch the agent pushed", async (t) => {
  const w = await world(t);
  const { taskId, binding, worktree } = await w.task();
  commitFile(worktree(), "work.txt");
  const { branch, commit: head } = w.register(taskId, worktree());
  w.finish(taskId);
  const api = new OperatorApi(w.f.service, [w.f.directory]);
  const key = randomUUID();
  const receipt = await api.execute({
    type: "task.workspace.remove",
    key,
    taskId,
    workspaceId: binding.workspaceId,
  });
  assert.equal(receipt.kind, "workspace-remove");
  assert.deepEqual(
    receipt.kind === "workspace-remove" && receipt.repositories,
    [{ repositoryId: "R1", kind: "pushed", commit: head }],
  );
  gone(binding);
  const read = await api.readTask(taskId);
  assert.deepEqual(read.data.workspace?.removal?.repositories, [
    { repositoryId: "R1", kind: "pushed", branch, commit: head },
  ]);
  // A branch name the exclusions would change is withheld whole, never partly redacted.
  const withheld = new OperatorApi(w.f.service, [w.f.directory]);
  const exclusions = (
    withheld as unknown as {
      exclusions(
        projectId: string,
        taskId: string,
      ): Promise<string[] | undefined>;
    }
  ).exclusions.bind(withheld);
  Object.assign(withheld, {
    exclusions: async (projectId: string, id: string) => [
      ...((await exclusions(projectId, id)) ?? []),
      branch.slice(-12),
    ],
  });
  assert.deepEqual(
    (await withheld.readTask(taskId)).data.workspace?.removal?.repositories,
    [{ repositoryId: "R1", kind: "pushed", branch: null, commit: head }],
  );
});

test("the operator discards only the unpushed work a refusal listed, and its receipt says so", async (t) => {
  const w = await world(t, 2);
  const { taskId, binding, worktree } = await w.task();
  const bases = binding.repositories.map((r) => r.commit!);
  commitFile(worktree(0), "one.txt");
  let second = commitFile(worktree(1), "two.txt");
  w.finish(taskId);
  const api = new OperatorApi(w.f.service, [w.f.directory]);
  const remove = (discardUnpushed?: { repositoryId: string; head: string }[]) =>
    api.execute({
      type: "task.workspace.remove",
      key: randomUUID(),
      taskId,
      workspaceId: binding.workspaceId,
      ...(discardUnpushed ? { discardUnpushed } : {}),
    });
  const refusal = async (
    run: Promise<unknown>,
  ): Promise<{
    publicMessage?: string;
    unpushed?: { repositoryId: string; head: string }[];
  }> => {
    const error = await run.then(
      () => assert.fail("removal was not refused"),
      (e: { status?: number }) => e,
    );
    assert.equal(error.status, 409);
    return error as never;
  };
  const head = (index: number) => git(worktree(index), "rev-parse", "HEAD");
  // Without asking, the workspace is kept, and every unpushed repository is listed at once.
  const listed = await refusal(remove());
  assert.deepEqual(listed.unpushed, [
    { repositoryId: "R1", head: head(0) },
    { repositoryId: "R2", head: head(1) },
  ]);
  assert.match(
    listed.publicMessage ?? "",
    /holds: R1 at [0-9a-f]{12}, R2 at [0-9a-f]{12}\. Push it and register the change request, or discard it/,
  );
  // A removal that does not name the work never discards it.
  assert.equal(
    (
      await w.f.service.removeTaskWorkspace(taskId, "manual", {
        workspaceId: binding.workspaceId,
        operationId: randomUUID(),
      })
    ).outcome,
    "retained",
  );
  // HEAD moved after the refusal was shown: the discard is refused with the new list, and nothing goes.
  second = commitFile(worktree(1), "three.txt");
  const moved = await refusal(remove(listed.unpushed));
  assert.match(
    moved.publicMessage ?? "",
    /^Workspace not removed: The unpushed work changed since it was shown; nothing was discarded\./,
  );
  // Every unpushed repository is listed again, the unchanged one too.
  assert.deepEqual(moved.unpushed, [
    { repositoryId: "R1", head: head(0) },
    { repositoryId: "R2", head: second },
  ]);
  assert.equal(existsSync(worktree(0)), true);
  // Naming only some of the unpushed repositories, or one more, discards nothing either.
  await refusal(remove(moved.unpushed!.slice(0, 1)));
  await refusal(
    remove([...moved.unpushed!, { repositoryId: "R9", head: second }]),
  );
  assert.equal(existsSync(worktree(0)), true);
  const receipt = await remove(moved.unpushed);
  assert.deepEqual(
    receipt.kind === "workspace-remove" && receipt.repositories,
    [
      { repositoryId: "R1", kind: "discarded", commit: bases[0] },
      { repositoryId: "R2", kind: "discarded", commit: bases[1] },
    ],
  );
  assert.deepEqual(w.pushes, []);
  gone(binding);
  const read = await api.readTask(taskId);
  assert.deepEqual(read.data.workspace?.removal?.repositories?.[1], {
    repositoryId: "R2",
    kind: "discarded",
    branch: "main",
    commit: bases[1],
    discardedHead: second,
  });
  // Provisioned again, it starts from the base: the discarded work is not restored.
  w.link(binding);
  const again = await w.f.service.provisionTask(taskId, inputs(w));
  assert.equal(again.state, "ready", again.reason ?? "");
  assert.equal(
    git(again.repositories[1]!.workspacePath, "rev-parse", "HEAD"),
    bases[1],
  );
});

test("a HEAD that moves after the plan is refused under the lock, with the new list to discard", async (t) => {
  const w = await world(t);
  const { taskId, binding, worktree } = await w.task();
  const first = commitFile(worktree(), "work.txt");
  w.finish(taskId);
  // Moves HEAD once, after the plan is proved and before the removal's own check.
  const manager = startedOf(w.f.service).workspaces;
  const plan = manager.removalPlan.bind(manager);
  let moved = "";
  manager.removalPlan = async (...args) => {
    const proved = await plan(...args);
    manager.removalPlan = plan;
    moved = commitFile(worktree(), "late.txt");
    return proved;
  };
  const api = new OperatorApi(w.f.service, [w.f.directory]);
  const error = await api
    .execute({
      type: "task.workspace.remove",
      key: randomUUID(),
      taskId,
      workspaceId: binding.workspaceId,
      discardUnpushed: [{ repositoryId: "R1", head: first }],
    })
    .then(
      () => assert.fail("removal was not refused"),
      (e: { unpushed?: unknown; publicMessage?: string }) => e,
    );
  assert.match(error.publicMessage ?? "", /changed since it was shown/);
  assert.deepEqual(error.unpushed, [{ repositoryId: "R1", head: moved }]);
  assert.equal(existsSync(worktree()), true);
  assert.equal(w.operations(binding).at(-1)?.state, "refused");
});

test("a repository with no recorded base commit is never offered a discard", async (t) => {
  const w = await world(t);
  const { taskId, binding, worktree } = await w.task();
  const work = commitFile(worktree(), "work.txt");
  w.finish(taskId);
  // As an earlier build recorded the binding: no base commit for the repository.
  w.f.seedPersistedState((db) => {
    const row = db
      .prepare(
        "SELECT repositories FROM task_workspace_bindings WHERE taskId=?",
      )
      .get(taskId) as { repositories: string };
    const stored = JSON.parse(row.repositories);
    stored[0].commit = null;
    db.prepare(
      "UPDATE task_workspace_bindings SET repositories=? WHERE taskId=?",
    ).run(JSON.stringify(stored), taskId);
  });
  const api = new OperatorApi(w.f.service, [w.f.directory]);
  for (const discardUnpushed of [
    undefined,
    [{ repositoryId: "R1", head: work }],
  ]) {
    const error = await api
      .execute({
        type: "task.workspace.remove",
        key: randomUUID(),
        taskId,
        workspaceId: binding.workspaceId,
        ...(discardUnpushed ? { discardUnpushed } : {}),
      })
      .then(
        () => assert.fail("removal was not refused"),
        (e: { publicMessage?: string; unpushed?: unknown }) => e,
      );
    assert.match(
      error.publicMessage ?? "",
      /R1 recorded no base commit, so it cannot be discarded: push it and register the change request/,
    );
    assert.equal(error.unpushed, undefined);
    assert.equal(existsSync(worktree()), true);
  }
});

test("a multi-repository workspace is kept whole until every repository's work is held", async (t) => {
  const w = await world(t, 2);
  const { taskId, binding, worktree } = await w.task();
  commitFile(worktree(0), "one.txt");
  w.register(taskId, worktree(0), "R1");
  commitFile(worktree(1), "two.txt");
  w.finish(taskId);
  const partial = await w.remove(taskId);
  assert.match(
    partial.outcome === "retained" ? partial.reason : "",
    /Committed work no change request its agent registered holds: R2 at/,
  );
  assert.equal(existsSync(worktree(0)), true);
  assert.equal(existsSync(worktree(1)), true);
  w.register(taskId, worktree(1), "R2");
  const replay = await w.remove(taskId);
  assert.equal(replay.outcome, "cleaned", JSON.stringify(replay));
  assert.deepEqual(w.pushes, []);
  gone(binding);
});

test("removal proves ancestry from commit objects, not from refs or a forged graph", async (t) => {
  const w = await world(t);
  const unpushed =
    /Committed work no change request its agent registered holds: R1 at/;

  // HEAD moved back to an ancestor of the registered head: everything is already pushed.
  const behind = await w.task();
  const older = commitFile(behind.worktree(), "a.txt");
  commitFile(behind.worktree(), "b.txt");
  const registered = w.register(behind.taskId, behind.worktree());
  git(behind.worktree(), "reset", "--quiet", "--hard", older);
  w.finish(behind.taskId);
  const removed = await w.remove(behind.taskId);
  assert.deepEqual(
    removed.outcome === "cleaned" && removed.operation.repositories,
    [{ kind: "pushed", repositoryId: "R1", ...registered }],
  );

  // A rewritten commit has diverged from the registered head.
  const diverged = await w.task();
  commitFile(diverged.worktree(), "a.txt");
  w.register(diverged.taskId, diverged.worktree());
  git(diverged.worktree(), "commit", "--quiet", "--amend", "-m", "rewritten");
  w.finish(diverged.taskId);
  const divergent = await w.remove(diverged.taskId);
  assert.match(
    divergent.outcome === "retained" ? divergent.reason : "",
    unpushed,
  );

  // A graft that makes HEAD look like an ancestor of the registered head proves nothing.
  const forged = await w.task();
  const claimed = commitFile(forged.worktree(), "a.txt");
  w.register(forged.taskId, forged.worktree());
  git(forged.worktree(), "reset", "--quiet", "--hard", "HEAD~1");
  const real = commitFile(forged.worktree(), "other.txt");
  git(forged.worktree(), "replace", "--graft", claimed, real);
  git(forged.worktree(), "merge-base", "--is-ancestor", real, claimed);
  w.finish(forged.taskId);
  const refused = await w.remove(forged.taskId);
  assert.match(refused.outcome === "retained" ? refused.reason : "", unpushed);
  assert.equal(existsSync(forged.worktree()), true);
  assert.equal(w.pushes.length, 0);
});

test("a writer or a replaced root found at the final check keeps the workspace", async (t) => {
  const w = await world(t);
  // Runs `change` once, after the plan is proved and before the removal's final check.
  const afterPlan = (change: () => void) => {
    const manager = startedOf(w.f.service).workspaces;
    const plan = manager.removalPlan.bind(manager);
    manager.removalPlan = async (...args) => {
      const proved = await plan(...args);
      manager.removalPlan = plan;
      change();
      return proved;
    };
  };
  const writer = await w.task();
  commitFile(writer.worktree(), "work.txt");
  w.register(writer.taskId, writer.worktree());
  w.finish(writer.taskId);
  afterPlan(() =>
    w.f.seedPersistedState((db) =>
      db
        .prepare("INSERT INTO task_writer_holds (taskId, reason) VALUES (?, ?)")
        .run(writer.taskId, "late writer"),
    ),
  );
  const late = await w.remove(writer.taskId);
  assert.match(
    late.outcome === "retained" ? late.reason : "",
    /Task execution is not settled/,
  );
  assert.equal(existsSync(writer.worktree()), true);
  assert.equal(w.operations(writer.binding).at(-1)?.state, "refused");

  const replaced = await w.task();
  commitFile(replaced.worktree(), "work.txt");
  w.register(replaced.taskId, replaced.worktree());
  w.finish(replaced.taskId);
  const moved = join(w.root, "moved-root");
  afterPlan(() => {
    renameSync(replaced.binding.path, moved);
    symlinkSync(moved, replaced.binding.path);
  });
  const swapped = await w.remove(replaced.taskId);
  assert.equal(swapped.outcome, "retained");
  assert.equal(existsSync(join(moved, "repo-1", "work.txt")), true);
  assert.equal(existsSync(join(moved, "scratch")), true);
});

test("a partly removed workspace stays held with its journal across a restart", async (t) => {
  const w = await world(t, 2);
  const { taskId, binding, worktree } = await w.task();
  // Git refuses to remove a locked worktree without --force, which removal never passes.
  git(binding.repositories[1]!.gitCommonDir!, "worktree", "lock", worktree(1));
  w.finish(taskId);
  const held = await w.remove(taskId);
  assert.equal(held.outcome, "retained");
  assert.equal(held.binding.state, "held");
  assert.equal(existsSync(worktree(0)), false);
  assert.equal(existsSync(worktree(1)), true);
  const [operation] = w.operations(binding);
  assert.equal(operation?.state, "held");
  assert.deepEqual(
    operation?.effects.map((e) => e.outcome),
    ["succeeded", "failed"],
  );
  assert.equal(w.archivalHeld(taskId), true);

  await w.f.reopen();
  assert.equal(w.archivalHeld(taskId), true);
  const again = await w.remove(taskId);
  assert.equal(again.outcome, "retained");
  assert.equal(existsSync(worktree(1)), true);
  assert.equal(w.operations(binding).length, 1);
});

test("a Claude base that cannot be released holds the removal after the root is gone", async (t) => {
  const w = await world(t);
  const { taskId, binding } = await w.task();
  const base = claudeTemporaryBase(binding.path);
  mkdirSync(base);
  chmodSync(base, 0o755);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  w.finish(taskId);
  const held = await w.remove(taskId);
  assert.equal(held.outcome, "retained");
  assert.match(
    held.outcome === "retained" ? held.reason : "",
    /claude-base is still present/,
  );
  assert.equal(existsSync(binding.path), false);
  assert.equal(existsSync(base), true);
  assert.equal(held.binding.state, "held");
  const [operation] = w.operations(binding);
  assert.equal(operation?.state, "held");
  assert.equal(operation?.completedAt, null);
  assert.equal(w.archivalHeld(taskId), true);
});

test("an interrupted removal journal is held after restart and nothing more is deleted", async (t) => {
  const w = await world(t);
  const { taskId, binding, worktree } = await w.task();
  w.finish(taskId);
  const operationId = randomUUID();
  // A crash after the first destructive effect was journaled but before it settled.
  w.f.seedPersistedState((db) => {
    const lifecycle = new WorkspaceLifecycleStore(db as never);
    const owner = { taskId, workspaceId: binding.workspaceId };
    lifecycle.beginOperation(owner, {
      operationId,
      kind: "remove",
      trigger: "manual",
      startedAt: Date.now(),
    });
    lifecycle.startEffect(owner, operationId, {
      effectId: randomUUID(),
      target: { kind: "repository", repositoryId: "R1" },
      startedAt: Date.now(),
    });
    db.prepare(
      "UPDATE task_workspace_bindings SET state='archiving' WHERE taskId=?",
    ).run(taskId);
    db.prepare(
      "INSERT INTO task_archival_holds (taskId, reason, ownerToken) VALUES (?, 'Task archival in progress', ?)",
    ).run(taskId, operationId);
  });
  await w.f.reopen();
  const [operation] = w.operations(binding);
  assert.equal(operation?.state, "held");
  assert.equal(operation?.effects[0]?.settledAt, null);
  assert.equal(w.archivalHeld(taskId), true);
  const again = await w.remove(taskId);
  assert.equal(again.outcome, "retained");
  assert.equal(again.binding.state, "held");
  assert.equal(existsSync(worktree()), true);
  assert.equal(w.operations(binding).length, 1);
});

test("a tokenless archival hold from an earlier build stays held and refuses removal", async (t) => {
  const w = await world(t);
  const { taskId, worktree } = await w.task();
  w.finish(taskId);
  w.f.seedPersistedState((db) =>
    db
      .prepare("INSERT INTO task_archival_holds (taskId, reason) VALUES (?, ?)")
      .run(taskId, "Task archival in progress"),
  );
  const refused = await w.remove(taskId);
  assert.match(
    refused.outcome === "retained" ? refused.reason : "",
    /Task execution is not settled or its workspace is held/,
  );
  assert.equal(w.archivalHeld(taskId), true);
  // A restart cannot prove who owns it either, so it stays.
  await w.f.reopen();
  assert.equal(w.archivalHeld(taskId), true);
  const again = await w.remove(taskId);
  assert.equal(again.outcome, "retained");
  assert.equal(existsSync(worktree()), true);
});

test("a removal interrupted before any deletion is refused at restart and releases its hold", async (t) => {
  const w = await world(t);
  const { taskId, binding } = await w.task();
  w.finish(taskId);
  const operationId = randomUUID();
  // A crash during the push window: the operation began, nothing was deleted.
  w.f.seedPersistedState((db) => {
    new WorkspaceLifecycleStore(db as never).beginOperation(
      { taskId, workspaceId: binding.workspaceId },
      {
        operationId,
        kind: "remove",
        trigger: "manual",
        startedAt: Date.now(),
      },
    );
    db.prepare(
      "INSERT INTO task_archival_holds (taskId, reason, ownerToken) VALUES (?, 'Task archival in progress', ?)",
    ).run(taskId, operationId);
  });
  await w.f.reopen();
  const [operation] = w.operations(binding);
  assert.equal(operation?.state, "refused");
  assert.match(operation?.reason ?? "", /interrupted before any deletion/);
  assert.equal(w.archivalHeld(taskId), false);
  assert.equal(w.f.service.taskHold(taskId), undefined);
  const removed = await w.remove(taskId);
  assert.equal(removed.outcome, "cleaned", JSON.stringify(removed));
});

test("a delivery action with an unknown outcome refuses removal until it settles", async (t) => {
  const w = await world(t);
  const { taskId, worktree } = await w.task();
  w.finish(taskId);
  w.f.seedPersistedState((db) =>
    seedDeliveryAction(db, {
      taskId,
      projectId: w.projectId,
      state: "uncertain",
    }),
  );
  const refused = await w.remove(taskId);
  assert.match(
    refused.outcome === "retained" ? refused.reason : "",
    /delivery actions whose outcome is not settled/,
  );
  assert.equal(existsSync(worktree()), true);
});

test("a repository whose status Git cannot read refuses removal and deletes nothing", async (t) => {
  const w = await world(t);
  const { taskId, binding, worktree } = await w.task();
  w.finish(taskId);
  writeFileSync(
    join(binding.repositories[0]!.gitDirectory!, "index"),
    "not an index",
  );
  const refused = await w.remove(taskId);
  assert.equal(refused.outcome, "retained", JSON.stringify(refused));
  assert.equal(
    refused.outcome === "retained" && refused.reason,
    "Git could not read the status or HEAD of R1",
  );
  assert.equal(existsSync(worktree()), true);
  assert.equal(existsSync(join(worktree(), "README.md")), true);
  assert.equal(w.operations(binding).length, 0);
});

/** The task's repositories as `world` provisioned them, optionally in reverse order. */
const inputs = (w: Awaited<ReturnType<typeof world>>, reversed = false) => {
  const all = w.repositories.map((r) => ({
    repositoryId: r.id,
    path: r.source,
    ref: "main",
  }));
  return reversed ? all.reverse() : all;
};

/** Deletes a loose object, as if it had been lost from the managed repository. */
const loseObject = (repository: string, commit: string) =>
  rmSync(join(repository, "objects", commit.slice(0, 2), commit.slice(2)));

test("a removed workspace is provisioned again at each repository's last push or base", async (t) => {
  const w = await world(t, 2);
  const { taskId, binding, worktree } = await w.task();
  const pushed = commitFile(worktree(0), "work.txt");
  w.register(taskId, worktree(0));
  const base = binding.repositories[1]!.commit!;
  w.finish(taskId);
  const removed = await w.remove(taskId);
  assert.equal(removed.outcome, "cleaned", JSON.stringify(removed));
  gone(binding);
  // Automatic GC is off, so the managed repository still holds the removed worktree's commit.
  const managed = binding.repositories[0]!.gitCommonDir!;
  assert.equal(git(managed, "config", "gc.auto"), "0");
  assert.equal(git(managed, "cat-file", "-t", pushed), "commit");

  w.link(binding);
  // Inputs in another order bind the same repositories to the same repo-N paths.
  const again = await w.f.service.provisionTask(taskId, inputs(w, true));
  assert.equal(again.state, "ready", again.reason ?? "");
  assert.notEqual(again.workspaceId, binding.workspaceId);
  assert.notEqual(again.path, binding.path);
  assert.deepEqual(
    again.repositories.map((r) => [
      r.repositoryId,
      r.workspacePath,
      git(r.workspacePath, "rev-parse", "HEAD"),
    ]),
    [
      ["R1", join(again.path, "repo-1"), pushed],
      ["R2", join(again.path, "repo-2"), base],
    ],
  );
  assert.equal(existsSync(join(again.path, "scratch")), true);
  assert.equal(w.taskBranchFetches.length, 0);
  // The old generation and its removal record are kept beside the new one.
  assert.deepEqual(
    w.lifecycle().removal(binding)?.repositories,
    removed.outcome === "cleaned" ? removed.operation.repositories : null,
  );
  assert.deepEqual(
    w
      .lifecycle()
      .forTask(taskId)
      .map((g) => g.workspaceId)
      .sort(),
    [binding.workspaceId, again.workspaceId].sort(),
  );
  assert.equal(w.lifecycle().current(taskId)?.workspaceId, again.workspaceId);
  assert.equal(existsSync(binding.path), false);
});

test("concurrent provisioning after removal creates exactly one new workspace", async (t) => {
  const w = await world(t);
  const { taskId, binding } = await w.task();
  w.finish(taskId);
  assert.equal((await w.remove(taskId)).outcome, "cleaned");
  w.link(binding);
  const results = await Promise.all([
    w.f.service.provisionTask(taskId, inputs(w)),
    w.f.service.provisionTask(taskId, inputs(w)),
    w.f.service.provisionTask(taskId, inputs(w)),
  ]);
  assert.equal(new Set(results.map((r) => r.workspaceId)).size, 1);
  assert.notEqual(results[0]!.workspaceId, binding.workspaceId);
  assert.equal(w.lifecycle().forTask(taskId).length, 2);
  assert.deepEqual(readdirSync(join(binding.path, "..")).sort(), [
    results[0]!.workspaceId,
  ]);
});

test("a missing, held or unrecorded archived workspace is never provisioned again", async (t) => {
  const w = await world(t);
  const missing = await w.task();
  rmSync(missing.binding.path, { recursive: true, force: true });
  const kept = await w.f.service.provisionTask(missing.taskId, inputs(w));
  assert.equal(kept.workspaceId, missing.binding.workspaceId);
  assert.equal(kept.state, "held");

  for (const state of ["held", "archived"] as const) {
    const { taskId, binding } = await w.task();
    w.f.seedPersistedState((db) =>
      db
        .prepare(
          "UPDATE task_workspace_bindings SET state=?, reason='kept' WHERE taskId=?",
        )
        .run(state, taskId),
    );
    const same = await w.f.service.provisionTask(taskId, inputs(w));
    assert.equal(same.workspaceId, binding.workspaceId);
    assert.equal(same.state, state);
    assert.equal(w.lifecycle().forTask(taskId).length, 1);
  }
});

test("a commit lost from the managed repository is fetched from its task branch only at the recorded commit", async (t) => {
  const w = await world(t);
  const fetched = await w.task();
  const head = commitFile(fetched.worktree(), "work.txt");
  const { branch } = w.register(fetched.taskId, fetched.worktree());
  w.finish(fetched.taskId);
  assert.equal((await w.remove(fetched.taskId)).outcome, "cleaned");
  loseObject(fetched.binding.repositories[0]!.gitCommonDir!, head);
  w.link(fetched.binding);
  const again = await w.f.service.provisionTask(fetched.taskId, inputs(w));
  assert.equal(again.state, "ready", again.reason ?? "");
  assert.equal(
    git(again.repositories[0]!.workspacePath, "rev-parse", "HEAD"),
    head,
  );
  assert.deepEqual(w.taskBranchFetches, [{ repository: "org/r1", branch }]);

  // The task branch moved after removal: the fetch does not return the recorded commit.
  const moved = await w.task();
  // Distinct content: an identical file, parent and second-resolution timestamp would make this
  // the first task's commit, whose loss would break the refs that still name it.
  const recorded = commitFile(moved.worktree(), "moved.txt");
  assert.notEqual(recorded, head);
  const { branch: movedBranch } = w.register(moved.taskId, moved.worktree());
  w.finish(moved.taskId);
  assert.equal((await w.remove(moved.taskId)).outcome, "cleaned");
  const remote = w.repositories[0]!.remote;
  const outside = git(w.repositories[0]!.source, "rev-parse", "HEAD");
  git(
    w.repositories[0]!.source,
    "push",
    "--quiet",
    "--force",
    remote,
    `${outside}:refs/heads/${movedBranch}`,
  );
  loseObject(moved.binding.repositories[0]!.gitCommonDir!, recorded);
  w.link(moved.binding);
  await assert.rejects(
    w.f.service.provisionTask(moved.taskId, inputs(w)),
    /is no longer at its recorded commit/,
  );
  const waiting = (await w.f.service.taskWorkspace(moved.taskId))!;
  assert.equal(waiting.state, "archived");
  assert.equal(waiting.workspaceId, moved.binding.workspaceId);
  assert.equal(w.lifecycle().forTask(moved.taskId).length, 1);
});

test("a removed workspace is provisioned again only from repositories the project still links", async (t) => {
  const w = await world(t);
  const reprovision = (taskId: string) =>
    // biome-ignore lint/complexity/useLiteralKeys: the admission route's own entry point
    w.f.service["reprovisionTaskWorkspace"](taskId);
  for (const imported of [false, true]) {
    const { taskId, binding } = await w.task();
    if (imported) w.domain.markImportedTask(taskId, `I_${randomUUID()}`, "R1");
    w.finish(taskId);
    assert.equal((await w.remove(taskId)).outcome, "cleaned");
    // The project unlinked the repository after removal.
    w.link({ repositories: [] });
    if (!imported)
      await assert.rejects(
        w.f.service.provisionTask(taskId, inputs(w)),
        /The project no longer links R1/,
      );
    await assert.rejects(reprovision(taskId), /The project no longer links R1/);
    const kept = (await w.f.service.taskWorkspace(taskId))!;
    assert.equal(kept.state, "archived");
    assert.equal(kept.workspaceId, binding.workspaceId);
    assert.equal(w.lifecycle().forTask(taskId).length, 1);
    // Linked again exactly, the same removed workspace is provisioned.
    w.link(binding);
    const again = (await reprovision(taskId))!;
    assert.equal(again.state, "ready", again.reason ?? "");
    assert.notEqual(again.workspaceId, binding.workspaceId);
  }
});

test("an unattributed result never resolves to a replacement that is still provisioning", async (t) => {
  const w = await world(t);
  const { taskId, binding } = await w.task();
  w.finish(taskId);
  assert.equal((await w.remove(taskId)).outcome, "cleaned");
  assert.equal(
    w.f.service.resultWorkspace(taskId, null)?.workspaceId,
    binding.workspaceId,
  );
  // The window between replacing the binding and the new generation being ready.
  const next = randomUUID();
  const path = join(binding.path, "..", next);
  startedOf(w.f.service).workspaceBindings.replaceRemoved(
    taskId,
    binding.workspaceId,
    { workspaceId: next, path },
    binding.repositories.map(({ gitDirectory: _, ...r }) => ({
      ...r,
      workspacePath: join(path, "repo-1"),
    })),
  );
  assert.equal(
    (await w.f.service.taskWorkspace(taskId))?.state,
    "provisioning",
  );
  assert.equal(w.f.service.resultWorkspace(taskId, null), undefined);
  assert.equal(w.f.service.resultWorkspace(taskId, randomUUID()), undefined);
});
