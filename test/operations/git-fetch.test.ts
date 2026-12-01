import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fetchBranchHead } from "../../src/standalone/git-fetch.js";

const token = "ghp_fetch_credential_0123456789abcdef";
const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args],
    {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
    },
  ).trim();
}

/**
 * A source with a base commit, a task worktree on a local commit, and a bare `remote` that outside
 * writers push to. `outside` commits to a clone of the remote and publishes the result there.
 */
function repository(t: TestContext, prefix = "cab-git-fetch-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source");
  mkdirSync(source);
  git(source, "init", "-q", "-b", "main");
  writeFileSync(join(source, "a.txt"), "a\n");
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "base");
  const base = git(source, "rev-parse", "HEAD");
  const workspace = join(root, "workspace");
  git(source, "worktree", "add", "-q", "--detach", workspace, base);
  writeFileSync(join(workspace, "mine.txt"), "mine\n");
  git(workspace, "add", ".");
  git(workspace, "commit", "-q", "-m", "mine");
  const mine = git(workspace, "rev-parse", "HEAD");
  const remote = join(root, "remote.git");
  git(root, "clone", "-q", "--bare", source, remote);
  git(remote, "config", "uploadpack.allowAnySHA1InWant", "true");
  const outsideClone = join(root, "outside");
  git(root, "clone", "-q", remote, outsideClone);
  let counter = 0;
  const commitOutside = (from = base, bytes = 0) => {
    git(outsideClone, "checkout", "-q", "--detach", from);
    writeFileSync(
      join(outsideClone, `outside-${++counter}.txt`),
      `${counter}\n`,
    );
    // Incompressible, so the pack is about this size.
    if (bytes > 0)
      writeFileSync(
        join(outsideClone, `outside-${counter}.bin`),
        randomBytes(bytes),
      );
    git(outsideClone, "add", ".");
    git(outsideClone, "commit", "-q", "-m", `outside ${counter}`);
    const sha = git(outsideClone, "rev-parse", "HEAD");
    git(outsideClone, "push", "-q", remote, `${sha}:refs/heads/o${counter}`);
    return sha;
  };
  return { root, source, workspace, base, mine, remote, commitOutside };
}

/**
 * A `git` shim: everything but `fetch` runs the real Git. A fetch records its argv, selected
 * environment and the effective configuration, then runs the real fetch against a local bare
 * repository in place of github.com (with the transport restrictions replaced by a file allowance).
 */
function shim(
  t: TestContext,
  remote: string,
  behaviour: { sleep?: boolean; exit?: number; grow?: number } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "cab-git-fetch-shim-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const executable = join(directory, "git");
  const record = join(directory, "record.json");
  const started = join(directory, "started");
  const pidFile = join(directory, "pid");
  writeFileSync(
    executable,
    `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("ls-remote")) {
  // A listing reads the local bare repository in place of github.com, as a fetch does.
  const at = args.indexOf("ls-remote");
  const kept = [];
  for (let i = 0; i < at; i += 2)
    if (!/^(protocol|credential)\\./.test(args[i + 1])) kept.push(args[i], args[i + 1]);
  const rest = args.slice(at).map((a) => a.startsWith("https://") && a.endsWith(".git") ? ${JSON.stringify(remote)} : a);
  const r = spawnSync(${JSON.stringify(realGit)}, [...kept, "-c", "protocol.file.allow=always", ...rest], { stdio: "inherit", env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" } });
  process.exit(r.status ?? 1);
}
if (!args.includes("fetch")) {
  const r = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" });
  process.exit(r.status ?? 1);
}
const real = (a, env) => spawnSync(${JSON.stringify(realGit)}, a, { encoding: "utf8", env: env ?? process.env });
const at = args.indexOf("fetch");
writeFileSync(${JSON.stringify(record)}, JSON.stringify({
  args,
  cwd: process.cwd(),
  env: Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(GIT_|CAB_|HOME$)/.test(k))),
  config: real([...args.slice(0, at), "config", "--list", "--show-origin"]).stdout,
}));
writeFileSync(${JSON.stringify(started)}, "1");
${
  behaviour.sleep || behaviour.grow
    ? `${
        behaviour.grow
          ? `const { mkdirSync } = require("node:fs");
mkdirSync(process.env.GIT_DIR + "/objects/pack", { recursive: true });
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
writeFileSync(process.env.GIT_DIR + "/objects/pack/tmp_pack_fake", Buffer.alloc(${behaviour.grow}));
`
          : ""
      }setTimeout(() => {}, 60000);`
    : behaviour.exit
      ? `process.exit(${behaviour.exit});`
      : `
const kept = [];
for (let i = 0; i < at; i += 2) {
  // Only \`-c key=value\` pairs precede fetch; the transport restrictions give way to a local path.
  if (!/^(protocol|credential)\\./.test(args[i + 1])) kept.push(args[i], args[i + 1]);
}
const rest = args.slice(at).map((a) => a.startsWith("https://") && a.endsWith(".git") ? ${JSON.stringify(remote)} : a);
const r = spawnSync(${JSON.stringify(realGit)}, [...kept, "-c", "protocol.file.allow=always", ...rest], { stdio: "inherit", env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" } });
process.exit(r.status ?? 1);
`
}
`,
  );
  chmodSync(executable, 0o755);
  return {
    executable,
    started,
    pid: () => Number(readFileSync(pidFile, "utf8")),
    recorded: () =>
      JSON.parse(readFileSync(record, "utf8")) as {
        args: string[];
        cwd: string;
        env: Record<string, string>;
        config: string;
      },
  };
}

function filesContaining(directory: string, needle: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (readFileSync(path).includes(needle)) found.push(path);
    }
  };
  walk(directory);
  return found;
}
/** A bare destination reading the source's objects through an alternate, as cab's managed repository does. */
function destination(repo: ReturnType<typeof repository>) {
  const dir = join(repo.root, "managed.git");
  git(repo.root, "init", "-q", "--bare", dir);
  writeFileSync(
    join(dir, "objects", "info", "alternates"),
    `${join(repo.source, ".git", "objects")}\n`,
  );
  return dir;
}
const sourceState = (repo: ReturnType<typeof repository>) => ({
  refs: git(repo.source, "for-each-ref"),
  head: git(repo.source, "rev-parse", "HEAD"),
  status: git(repo.source, "status", "--porcelain"),
  objects: readdirSync(join(repo.source, ".git", "objects"), {
    recursive: true,
  }).sort(),
});
const branchRequest = (
  repo: ReturnType<typeof repository>,
  executable: string,
  commonDirectory: string,
  branchName: string | null,
) => ({
  commonDirectory,
  branch: branchName,
  retainPrefix: "refs/cab/remote" as const,
  have: repo.base,
  host: "github.com",
  nameWithOwner: "octo/fixture",
  token,
  executable,
});

test("a branch fetch keeps the remote tip under a cab ref and leaves the source checkout as it was", async (t) => {
  const repo = repository(t);
  const tip = repo.commitOutside();
  git(repo.remote, "update-ref", "refs/heads/release", tip);
  const fake = shim(t, repo.remote);
  const managed = destination(repo);
  const before = sourceState(repo);
  assert.deepEqual(
    await fetchBranchHead(
      branchRequest(repo, fake.executable, managed, "release"),
    ),
    { kind: "fetched", branch: "release", commit: tip },
  );
  assert.equal(git(managed, "rev-parse", "refs/cab/remote/release"), tip);
  assert.equal(git(managed, "cat-file", "-t", tip), "commit");
  assert.deepEqual(sourceState(repo), before);
  // The token reaches only the fetch child's environment.
  const seen = fake.recorded();
  assert.equal(seen.env.CAB_PUSH_TOKEN, token);
  assert.equal(
    seen.args.some((a) => a.includes(token)),
    false,
  );
  assert.deepEqual(filesContaining(repo.root, token), []);
  assert.deepEqual(seen.args.slice(-2), [
    "https://github.com/octo/fixture.git",
    "+refs/heads/release:refs/cab/fetch",
  ]);
});

test("a default-branch fetch names the remote's HEAD branch, and a missing branch imports nothing", async (t) => {
  const repo = repository(t);
  const fake = shim(t, repo.remote);
  const managed = destination(repo);
  assert.deepEqual(
    await fetchBranchHead(branchRequest(repo, fake.executable, managed, null)),
    { kind: "fetched", branch: "main", commit: repo.base },
  );
  assert.deepEqual(
    await fetchBranchHead(
      branchRequest(repo, fake.executable, managed, "absent"),
    ),
    { kind: "unavailable" },
  );
  assert.equal(
    spawnSync(
      "git",
      ["rev-parse", "--verify", "--quiet", "refs/cab/remote/absent"],
      {
        cwd: managed,
      },
    ).status,
    1,
  );
});

test("a failed, oversized or unauthenticated branch fetch imports nothing, and GitLab fetches as oauth2", async (t) => {
  const repo = repository(t);
  const tip = repo.commitOutside(repo.base, 64 * 1024);
  git(repo.remote, "update-ref", "refs/heads/release", tip);
  const managed = destination(repo);
  const retained = () =>
    spawnSync(
      "git",
      ["rev-parse", "--verify", "--quiet", "refs/cab/remote/release"],
      {
        cwd: managed,
      },
    ).status === 0;
  const failing = shim(t, repo.remote, { exit: 128 });
  assert.deepEqual(
    await fetchBranchHead(
      branchRequest(repo, failing.executable, managed, "release"),
    ),
    { kind: "fetch-failed" },
  );
  const fake = shim(t, repo.remote);
  assert.deepEqual(
    await fetchBranchHead({
      ...branchRequest(repo, fake.executable, managed, "release"),
      maxFetchBytes: 1024,
    }),
    { kind: "too-large" },
  );
  assert.deepEqual(
    await fetchBranchHead({
      ...branchRequest(repo, fake.executable, managed, "release"),
      token: "",
    }),
    { kind: "not-attempted" },
  );
  assert.equal(retained(), false);
  const gitlab = await fetchBranchHead({
    ...branchRequest(repo, fake.executable, managed, "release"),
    host: "gitlab.example.com",
    codeHost: "gitlab",
    nameWithOwner: "group/sub/app",
  });
  assert.deepEqual(gitlab, { kind: "fetched", branch: "release", commit: tip });
  assert.equal(fake.recorded().env.CAB_PUSH_USERNAME, "oauth2");
});

test("a branch fetch that grows past the size bound is stopped", async (t) => {
  const repo = repository(t);
  const tip = repo.commitOutside();
  git(repo.remote, "update-ref", "refs/heads/release", tip);
  const fake = shim(t, repo.remote, { grow: 5_000 });
  const managed = destination(repo);
  const started = Date.now();
  assert.deepEqual(
    await fetchBranchHead({
      ...branchRequest(repo, fake.executable, managed, "release"),
      maxFetchBytes: 1_000,
    }),
    { kind: "too-large" },
  );
  assert.ok(
    Date.now() - started < 30_000,
    "stopped well before the sleeper ends",
  );
  assert.throws(() => process.kill(fake.pid(), 0), { code: "ESRCH" });
  assert.equal(
    existsSync(fake.recorded().env.GIT_DIR ?? ""),
    false,
    "scratch removed",
  );
});
