import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { materialDigest } from "../../src/core/delivery.js";
import type { StandaloneService } from "../../src/standalone/service.js";
import type { TaskWorkspaceBinding } from "../../src/standalone/workspaces.js";

/** Ends (or reopens) the task as the operator would, so its workspace may be removed. */
export function finishTask(
  service: StandaloneService,
  taskId: string,
  state: "done" | "cancelled" | "open" = "done",
): void {
  const domain = service.domain();
  const task = domain.task(taskId);
  domain.execute({
    type: "task.configure",
    actor: "operator",
    key: randomUUID(),
    projectId: String(task.projectId),
    taskId,
    expectedVersion: Number(task.version),
    state,
  });
}

/** Seeds an open change request the task's agent pushed at `head` and registered. */
export function seedRegisteredHead(
  f: {
    service: StandaloneService;
    seedPersistedState(seed: (db: DatabaseSync) => void): void;
  },
  taskId: string,
  repositoryId: string,
  head: string,
  number = 900,
): void {
  const projectId = String(f.service.domain().task(taskId).projectId);
  const observation = {
    repositoryId,
    nodeId: `PR_${number}`,
    number,
    baseRef: "main",
    headRef: `agent/${taskId}`,
    headSha: head,
    baseSha: head,
    state: "OPEN",
    draft: false,
    merged: false,
    reviewDecision: null,
    checks: [],
  };
  f.seedPersistedState((db) =>
    db
      .prepare(
        "INSERT INTO delivery_change_requests VALUES (?,?,?,?) ON CONFLICT(taskId,repositoryId,number) DO UPDATE SET recordJson=excluded.recordJson",
      )
      .run(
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
}

/**
 * Records each repository's current HEAD as the head of an open change request the task's agent
 * pushed and registered: the delivery fact removal proves work kept from, for tests whose subject
 * is not delivery itself.
 */
export async function recordDeliveredHeads(
  f: {
    service: StandaloneService;
    seedPersistedState(seed: (db: DatabaseSync) => void): void;
  },
  taskId: string,
): Promise<void> {
  const binding = await f.service.taskWorkspace(taskId);
  for (const [index, repository] of (binding?.repositories ?? []).entries())
    seedRegisteredHead(
      f,
      taskId,
      repository.repositoryId,
      execFileSync(
        "git",
        ["-C", repository.workspacePath, "rev-parse", "HEAD"],
        {
          encoding: "utf8",
        },
      ).trim(),
      900 + index,
    );
}

/** Links the project to exactly `binding`'s repositories, as they were provisioned. */
export function linkBindingRepositories(
  f: { seedPersistedState(seed: (db: DatabaseSync) => void): void },
  projectId: string,
  binding: Pick<TaskWorkspaceBinding, "repositories">,
): void {
  f.seedPersistedState((db) =>
    db
      .prepare(
        "UPDATE project_repository_links SET version=version+1, links=? WHERE projectId=?",
      )
      .run(
        JSON.stringify(
          binding.repositories.map((r) => ({
            codeHost: "github",
            host: "github.com",
            repositoryId: r.repositoryId,
            path: r.sourcePath,
            ref: r.ref,
            gitCommonDirectory: r.sourceGitCommonDir ?? r.gitCommonDir,
          })),
        ),
        projectId,
      ),
  );
}
