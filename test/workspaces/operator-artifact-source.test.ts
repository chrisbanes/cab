import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startCliService } from "../fixtures/operator-cli.js";
import {
  captureNativeResult,
  digest,
  linkRepositories,
  png,
  worktreeGit,
} from "../fixtures/native-result.js";
import { seedReviewTask } from "../fixtures/task-review.js";
import {
  finishTask,
  linkBindingRepositories,
  recordDeliveredHeads,
} from "../fixtures/workspace-removal.js";

const flipped = () => {
  const changed = Buffer.from(png);
  changed.writeUInt8(
    changed.readUInt8(changed.length - 1) ^ 1,
    changed.length - 1,
  );
  return changed;
};

test("artifact bytes name their evidence source and digest on both access paths", async (t) => {
  const s = await startCliService(t);
  const { token } = await s.issue("read");
  const both = async (path: string) => [
    await s.bearer(token, path),
    await s.sessionGet(path),
  ];

  // 1. A result without recorded workspace state is served from its matching workspace file.
  const seeded = await seedReviewTask(s.f, "Recorded", "Recorded artifact");
  const workspace = await s.f.service.taskWorkspace(seeded.taskId);
  assert.equal(workspace?.state, "ready");
  if (workspace?.state !== "ready") throw Error("workspace");
  const file = join(workspace.path, "recorded.png");
  await writeFile(file, png);
  const artifactId = randomUUID();
  seeded.result("Recorded result", {
    sourceId: seeded.source.sourceId,
    artifacts: [
      {
        artifactId,
        label: "Recorded file",
        role: "evidence",
        revision: 1,
        availability: "available",
        file: {
          relativePath: "recorded.png",
          sha256: digest(png),
          mime: "image/png",
          size: png.byteLength,
        },
      },
    ],
  });
  const recordedPath = `/api/operator/tasks/${seeded.taskId}/artifacts/${artifactId}`;
  for (const r of await both(recordedPath)) {
    assert.equal(r.status, 200);
    const body = Buffer.from(await r.arrayBuffer());
    assert.deepEqual(body, png);
    assert.equal(r.headers.get("x-cab-evidence-source"), "recorded-workspace");
    assert.equal(r.headers.get("x-cab-sha256"), digest(png));
  }
  // 2. Changed, with no recorded commit to fall back to: a conflict, no bytes.
  await writeFile(file, flipped());
  for (const r of await both(recordedPath)) {
    assert.equal(r.status, 409);
    assert.equal(r.headers.get("x-cab-sha256"), null);
  }

  // 3. Another task's artifact id is not found.
  for (const r of await both(
    `/api/operator/tasks/${randomUUID()}/artifacts/${artifactId}`,
  ))
    assert.equal(r.status, 404);
});

test("a result's text file downloads without rendering, and a symlink leaving the workspace is refused", async (t) => {
  const s = await startCliService(t);
  const { token } = await s.issue("read");
  const seeded = await seedReviewTask(s.f, "Files", "Produced files");
  const workspace = await s.f.service.taskWorkspace(seeded.taskId);
  if (workspace?.state !== "ready") throw Error("workspace");
  const outside = await mkdtemp(join(tmpdir(), "cab-artifact-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const notes = Buffer.from("# Notes\n<script>alert(1)</script>\n");
  await writeFile(join(workspace.path, "notes.md"), notes);
  await writeFile(join(outside, "escape.md"), notes);
  await symlink(join(outside, "escape.md"), join(workspace.path, "escape.md"));
  const file = (relativePath: string) => ({
    artifactId: randomUUID(),
    label: relativePath,
    role: "evidence" as const,
    revision: 1,
    availability: "available" as const,
    file: {
      relativePath,
      sha256: digest(notes),
      mime: "text/markdown" as const,
      size: notes.byteLength,
    },
  });
  const [inside, escaping] = [file("notes.md"), file("escape.md")];
  seeded.result("Produced files", {
    sourceId: seeded.source.sourceId,
    artifacts: [inside, escaping],
  });
  const url = (id: string) =>
    `/api/operator/tasks/${seeded.taskId}/artifacts/${id}`;
  for (const r of [
    await s.bearer(token, url(inside.artifactId)),
    await s.sessionGet(url(inside.artifactId)),
  ]) {
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "text/markdown");
    assert.equal(r.headers.get("content-disposition"), "attachment");
    assert.match(r.headers.get("content-security-policy") ?? "", /sandbox/);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), notes);
  }
  for (const r of [
    await s.bearer(token, url(escaping.artifactId)),
    await s.sessionGet(url(escaping.artifactId)),
  ]) {
    assert.equal(r.status, 404);
    assert.equal(r.headers.get("x-cab-sha256"), null);
  }
});

test("a downloaded file holding a withheld value is refused like text", async (t) => {
  const s = await startCliService(t);
  const { token } = await s.issue("read");
  const seeded = await seedReviewTask(s.f, "Withheld", "Withheld download");
  const workspace = await s.f.service.taskWorkspace(seeded.taskId);
  if (workspace?.state !== "ready") throw Error("workspace");
  const domain = s.f.service.domain();
  domain.execute({
    type: "profile.configure",
    actor: "operator",
    key: randomUUID(),
    profileId: seeded.profileId,
    expectedVersion: Number(domain.profile(seeded.profileId).version),
    instructions: "leakedvalue",
  });
  const bytes = Buffer.concat([
    Buffer.from([0, 1, 2]),
    Buffer.from("prefix leakedvalue suffix"),
  ]);
  await writeFile(join(workspace.path, "dump.bin"), bytes);
  const artifactId = randomUUID();
  seeded.result("Withheld download", {
    sourceId: seeded.source.sourceId,
    artifacts: [
      {
        artifactId,
        label: "Dump",
        role: "evidence",
        revision: 1,
        availability: "available",
        file: {
          relativePath: "dump.bin",
          sha256: digest(bytes),
          mime: "application/octet-stream",
          size: bytes.byteLength,
        },
      },
    ],
  });
  const path = `/api/operator/tasks/${seeded.taskId}/artifacts/${artifactId}`;
  for (const r of [await s.bearer(token, path), await s.sessionGet(path)]) {
    assert.equal(r.status, 503);
    assert.equal(r.headers.get("x-cab-sha256"), null);
  }
});

test("a committed artifact is served from the recorded commit once the workspace moves on or is cleaned", async (t) => {
  const s = await startCliService(t);
  const { token } = await s.issue("read");
  const native = await captureNativeResult(s.f, {
    withArtifact: true,
    repository: true,
    beforeReport: (worktree) => {
      worktreeGit(worktree, "add", "-A");
      worktreeGit(worktree, "commit", "--quiet", "-m", "artifact");
    },
  });
  const path = `/api/operator/tasks/${native.seeded.taskId}/artifacts/${native.artifactId}`;
  let r = await s.bearer(token, path);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-cab-evidence-source"), "recorded-workspace");

  // The agent overwrites the file afterwards: the recorded commit still has the original.
  await writeFile(native.artifactPath!, flipped());
  r = await s.bearer(token, path);
  assert.equal(r.status, 200);
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), png);
  assert.equal(r.headers.get("x-cab-evidence-source"), "recorded-commit");
  assert.equal(r.headers.get("x-cab-sha256"), digest(png));

  // Removed from the worktree, the file is still at the recorded commit.
  await rm(native.artifactPath!);
  r = await s.bearer(token, path);
  assert.equal(r.status, 200);
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), png);
  assert.equal(r.headers.get("x-cab-evidence-source"), "recorded-commit");

  const removed = async () =>
    (
      (await (
        await s.bearer(token, `/api/operator/tasks/${native.seeded.taskId}`)
      ).json()) as { data: { results: { workspaceRemoved?: boolean }[] } }
    ).data.results[0]?.workspaceRemoved;
  assert.equal(await removed(), false);
  // After removal the worktree is gone; the repository still holds the commit.
  worktreeGit(native.worktree, "checkout", "--quiet", "--", ".");
  await recordDeliveredHeads(s.f, native.seeded.taskId);
  finishTask(s.f.service, native.seeded.taskId);
  const cleaned = await s.f.service.removeTaskWorkspace(
    native.seeded.taskId,
    "manual",
  );
  assert.equal(cleaned.outcome, "cleaned");
  assert.equal(await removed(), true);
  r = await s.bearer(token, path);
  assert.equal(r.status, 200);
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), png);
  assert.equal(r.headers.get("x-cab-evidence-source"), "recorded-commit");
});

test("an artifact that was never committed is not served once it changes", async (t) => {
  const s = await startCliService(t);
  const { token } = await s.issue("read");
  const native = await captureNativeResult(s.f, {
    withArtifact: true,
    repository: true,
  });
  await writeFile(native.artifactPath!, flipped());
  const r = await s.bearer(
    token,
    `/api/operator/tasks/${native.seeded.taskId}/artifacts/${native.artifactId}`,
  );
  assert.equal(r.status, 409);
  assert.equal(r.headers.get("x-cab-evidence-source"), null);
  assert.equal(r.headers.get("x-cab-sha256"), null);
});

test("artifact reads apply current repository links and path exclusions on the workspace and recorded-commit reads", async (t) => {
  const s = await startCliService(t);
  const { token } = await s.issue("read");
  const statuses = async (path: string) => {
    const responses = [await s.bearer(token, path), await s.sessionGet(path)];
    for (const r of responses)
      if (r.status !== 200) assert.equal(r.headers.get("x-cab-sha256"), null);
    return responses.map((r) => [
      r.status,
      r.headers.get("x-cab-evidence-source"),
    ]);
  };
  const commit = (worktree: string) => {
    worktreeGit(worktree, "add", "-A");
    worktreeGit(worktree, "commit", "--quiet", "-m", "artifact");
  };

  // An unlinked repository withholds both reads; relinking restores them.
  const linked = await captureNativeResult(s.f, {
    withArtifact: true,
    repository: true,
    beforeReport: commit,
  });
  const path = `/api/operator/tasks/${linked.seeded.taskId}/artifacts/${linked.artifactId}`;
  const both = (status: number, source: string | null) => [
    [status, source],
    [status, source],
  ];
  assert.deepEqual(await statuses(path), both(200, "recorded-workspace"));
  linkRepositories(s.f, linked.seeded.projectId, []);
  assert.deepEqual(await statuses(path), both(503, null));
  await writeFile(linked.artifactPath!, flipped());
  assert.deepEqual(await statuses(path), both(503, null));
  linkRepositories(s.f, linked.seeded.projectId, ["R1"]);
  assert.deepEqual(await statuses(path), both(200, "recorded-commit"));

  // A path the current policy excludes is withheld from both reads.
  const excluded = await captureNativeResult(s.f, {
    withArtifact: true,
    repository: true,
    artifactName: ".env.shots/shot.png",
    beforeReport: commit,
  });
  const excludedPath = `/api/operator/tasks/${excluded.seeded.taskId}/artifacts/${excluded.artifactId}`;
  assert.deepEqual(await statuses(excludedPath), both(503, null));
  await writeFile(excluded.artifactPath!, flipped());
  assert.deepEqual(await statuses(excludedPath), both(503, null));
});

test("a removed workspace's artifact is read from its own generation after a new workspace is provisioned", async (t) => {
  const s = await startCliService(t);
  const { token } = await s.issue("read");
  const native = await captureNativeResult(s.f, {
    withArtifact: true,
    repository: true,
    beforeReport: (worktree) => {
      worktreeGit(worktree, "add", "-A");
      worktreeGit(worktree, "commit", "--quiet", "-m", "artifact");
    },
  });
  const { taskId, projectId } = native.seeded;
  const path = `/api/operator/tasks/${taskId}/artifacts/${native.artifactId}`;
  const read = async () => {
    const r = await s.bearer(token, path);
    return [
      r.status,
      r.headers.get("x-cab-evidence-source"),
      r.status === 200 ? Buffer.from(await r.arrayBuffer()) : null,
    ];
  };
  assert.deepEqual(await read(), [200, "recorded-workspace", png]);

  await recordDeliveredHeads(s.f, taskId);
  finishTask(s.f.service, taskId);
  const removed = await s.f.service.removeTaskWorkspace(taskId, "manual");
  assert.equal(removed.outcome, "cleaned");
  assert.deepEqual(await read(), [200, "recorded-commit", png]);

  const [old] = native.workspace.repositories;
  linkBindingRepositories(s.f, projectId, native.workspace);
  const again = await s.f.service.provisionTask(taskId, [
    { repositoryId: "R1", path: old!.sourcePath, ref: old!.ref },
  ]);
  assert.equal(again.state, "ready", again.reason ?? "");
  assert.notEqual(again.workspaceId, native.workspace.workspaceId);
  // The new generation's file at the result's relative path is never served for the old result.
  const replaced = join(
    again.repositories[0]!.workspacePath,
    "retained-proof.png",
  );
  await writeFile(replaced, flipped());
  worktreeGit(
    again.repositories[0]!.workspacePath,
    "commit",
    "--quiet",
    "-am",
    "new",
  );
  assert.deepEqual(await read(), [200, "recorded-commit", png]);
  await writeFile(replaced, png);
  assert.deepEqual(await read(), [200, "recorded-commit", png]);

  await s.restart();
  assert.deepEqual(await read(), [200, "recorded-commit", png]);
  // The current policy still applies to a retained generation's read.
  linkRepositories(s.f, projectId, []);
  assert.deepEqual(await read(), [503, null, null]);
});
