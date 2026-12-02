import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { materialDigest } from "../../src/core/delivery.js";
import { WorkspaceLifecycleStore } from "../../src/core/workspace-lifecycle.js";
import { GitHubHttpDeliveryProvider } from "../../src/standalone/github-delivery.js";
import type { StandaloneServiceOptions } from "../../src/standalone/service.js";
import type { TaskWorkspaceBinding } from "../../src/standalone/workspaces.js";
import { localBranchFetch } from "./branch-fetch.js";
import { createOperatorFixture } from "./operator-web.js";
import { tmpdir } from "./temp.js";
import { linkBindingRepositories } from "./workspace-removal.js";

export const git = (cwd: string, ...args: string[]) =>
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

export const commitFile = (
  worktree: string,
  name: string,
  text = `${name}\n`,
) => {
  writeFileSync(join(worktree, name), text);
  git(worktree, "add", name);
  git(worktree, "commit", "--quiet", "-m", name);
  return git(worktree, "rev-parse", "HEAD");
};

/**
 * A service with local tasks over real managed repositories, each with a disposable bare remote
 * standing in for the code host: the real GitHub provider reads refs from it through a fake API
 * that the task's agent pushes to.
 */
export async function world(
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
    taskBranchFetches,
    register,
    finish,
    task,
    lifecycle,
    operations,
    archivalHeld,
    /** Links the project to exactly `binding`'s repositories (or none). */
    link: (binding: Pick<TaskWorkspaceBinding, "repositories">) =>
      linkBindingRepositories(f, projectId, binding),
    remove: (taskId: string) => f.service.removeTaskWorkspace(taskId, "manual"),
  };
}

export const gone = (binding: TaskWorkspaceBinding) => {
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
