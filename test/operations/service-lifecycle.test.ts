import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { basename, dirname, join, relative, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { z } from "zod";
import { CliError } from "../../src/cli/connections.js";
import {
  compareReleaseVersions,
  defaultServiceHost,
  type FirstRun,
  type InstallCli,
  installService,
  localHelpArea,
  serviceHelp,
  type OperatorConnection,
  type SavedSelection,
  SERVICE_USAGE,
  type ServiceHost,
  type ServiceOptions,
  serviceCommand,
  uninstallService,
  upgradeService,
} from "../../src/cli/service.js";
import type { CliDeps } from "../../src/cli/types.js";
import { createSnapshot } from "../../src/standalone/operations.js";
import { OperatorAuth } from "../../src/standalone/operator-auth.js";
import { markedDataDirectory } from "../fixtures/marked-data.js";
import { tmpdir } from "../fixtures/temp.js";
import { processIdentityDenied } from "../fixtures/host-access.js";

/** The owner of what these tests create, whoever runs them: the fake host's uid is never the process's. */
const UID = (() => {
  const probe = mkdtempSync(join(tmpdir(), "cab-uid-"));
  try {
    return statSync(probe).uid;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();
const sha256 = (path: string) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

/** launchd as a label map; `print` renders the fields that ownership reads. */
class FakeLaunchd {
  calls: string[][] = [];
  events: string[] = [];
  jobs = new Map<string, { path: string; pid: number }>();
  /** A LaunchDaemon's jobs in the `system` domain, keyed by label; the gui `jobs` map is untouched by them. */
  systemJobs = new Map<string, { path: string; pid: number }>();
  alive = new Set<number>();
  /** Start time of a pid that is not the default, to model pid reuse. */
  pidStarts = new Map<number, string>();
  /** The boot session; a reboot changes it. */
  bootId = "boot-1";
  linted: string[] = [];
  fetched: string[] = [];
  clock = Date.UTC(2026, 9, 14, 12);
  nextPid = 4000;
  failBootstrap = false;
  stuck = false;
  identityUnavailable = false;
  printPath: string | undefined;
  health = 200;
  /** Operator API requests the install's sign-in made. */
  requests: {
    method: string;
    path: string;
    headers: Record<string, string>;
    body: unknown;
  }[] = [];
  password = "test-password";
  loginStatus: number | undefined;
  revokeStatus = 200;
  logoutStatus = 200;
  onApi: (path: string) => void = () => {};
  opened: string[] = [];
  onBootstrap: () => void | Promise<void> = () => {};
  /** What a bound Node.js reports, by real path; any other path reports the current LTS. */
  nodeVersions = new Map<string, string>();
  overrides: Partial<ServiceHost> = {};

  constructor(
    readonly snapshots: string,
    readonly daemonsDir = "",
  ) {}

  host(): ServiceHost {
    return {
      uid: UID,
      // Never the runner's own identity; the root refusal test overrides it.
      isRoot: () => false,
      daemonsDir: () => this.daemonsDir,
      launchctl: async (args) => {
        this.calls.push(args);
        const [command, target = ""] = args;
        const label = target.split("/").at(-1) ?? "";
        const system = target.startsWith("system/") || args[1] === "system";
        // cab never mutates the system domain: a LaunchDaemon is removed by the operator's sudo steps.
        if (system && command !== "print")
          throw new Error(`unexpected system launchctl ${command}`);
        if (command === "print") {
          const job = (system ? this.systemJobs : this.jobs).get(label);
          return job
            ? {
                status: 0,
                stdout: `${target} = {\n\tpath = ${this.printPath ?? job.path}\n\tstate = running\n\tpid = ${job.pid}\n\tendpoints = {\n\t\tpath = /elsewhere\n\t}\n}\n`,
              }
            : { status: 113, stdout: "" };
        }
        if (command === "bootstrap") {
          this.events.push(
            `bootstrap snapshots=${readdirSync(this.snapshots).length}`,
          );
          await this.onBootstrap();
          if (this.failBootstrap) return { status: 5, stdout: "" };
          const path = args[2] ?? "";
          const pid = this.nextPid++;
          this.alive.add(pid);
          this.jobs.set(basename(path, ".plist"), { path, pid });
          return { status: 0, stdout: "" };
        }
        if (command === "bootout") {
          this.events.push("bootout");
          const job = this.jobs.get(label);
          this.jobs.delete(label);
          if (job && !this.stuck) this.alive.delete(job.pid);
          return { status: job ? 0 : 3, stdout: "" };
        }
        return { status: 1, stdout: "" };
      },
      lint: async (path) => {
        this.linted.push(path);
        assert.ok(existsSync(path), "lint sees the staged plist");
        return true;
      },
      captureIdentity: async (pid) =>
        this.identityUnavailable
          ? null
          : {
              processId: String(pid),
              processStartedAt: this.pidStarts.get(pid) ?? "start-0",
              bootId: this.bootId,
            },
      // As the real verifier: absent, reused (another start time) or a new boot is gone.
      exited: async (identity) => {
        const { processId, processStartedAt, bootId } = identity as {
          processId: string;
          processStartedAt: string;
          bootId: string;
        };
        const pid = Number(processId);
        const exited =
          !this.alive.has(pid) ||
          (this.pidStarts.get(pid) ?? "start-0") !== processStartedAt ||
          bootId !== this.bootId;
        if (exited) this.events.push("exited");
        return exited;
      },
      fetch: async (url, init) => {
        const { pathname } = new URL(String(url));
        if (pathname.startsWith("/api/operator/"))
          return this.api(pathname, init);
        this.fetched.push(String(url));
        return new Response(null, { status: this.health });
      },
      now: () => this.clock,
      sleep: async (ms) => {
        this.clock += ms;
      },
      // Probe timeouts run 1000 times faster; the polling sleep advances the fake clock.
      timeout: (ms) => AbortSignal.timeout(Math.max(1, ms / 1000)),
      // Directories are separate volumes here: only a rename within one directory works.
      rename: (from, to) => {
        if (dirname(dirname(from)) !== dirname(to))
          throw Object.assign(new Error("cross-device link"), {
            code: "EXDEV",
          });
        renameSync(from, to);
      },
      nodeVersion: async (path) => this.nodeVersions.get(path) ?? "v24.22.1",
      extract: async (tarball, dir) => {
        execFileSync("tar", [
          "-xzf",
          tarball,
          "--strip-components",
          "1",
          "-C",
          dir,
        ]);
        return true;
      },
      open: async (url) => {
        this.opened.push(url);
      },
      hostname: () => "test-host",
      ...this.overrides,
    };
  }

  mutations() {
    return this.calls.filter(([command]) => command !== "print");
  }

  /** The operator session, login, credential, revoke and logout routes, as the contract states them. */
  api(path: string, init: RequestInit | undefined): Response {
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>),
    );
    const body =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    this.requests.push({
      method: init?.method ?? "GET",
      path,
      headers,
      body,
    });
    this.onApi(path);
    init?.signal?.throwIfAborted();
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { "set-cookie": "session=abc; HttpOnly" },
      });
    const csrfToken = "c".repeat(43);
    if (path === "/api/operator/session")
      return json({ authenticated: false, csrfToken });
    if (path === "/api/operator/login")
      return body.password === this.password
        ? json({ authenticated: true, csrfToken })
        : new Response(null, { status: this.loginStatus ?? 401 });
    if (path === "/api/operator/credentials")
      return json({
        credential: {
          id: "11111111-1111-4111-8111-111111111111",
          name: body.name,
          scope: body.scope,
          createdAt: 1,
          expiresAt: 2,
          lastUsedAt: null,
          revokedAt: null,
          replacesId: null,
          state: "active",
        },
        token: `ens_11111111-1111-4111-8111-111111111111_${"s".repeat(43)}`,
      });
    if (path.endsWith("/revoke"))
      return new Response("{}", { status: this.revokeStatus });
    if (path === "/api/operator/logout")
      return new Response("{}", { status: this.logoutStatus });
    return json({});
  }
}

function release(stateDir: string, version: string, manifestVersion = version) {
  const root = join(stateDir, "versions", version);
  mkdirSync(join(root, "node", "bin"), { recursive: true });
  mkdirSync(join(root, "dist", "src", "standalone"), { recursive: true });
  writeFileSync(join(root, "node", "bin", "node"), "#!/bin/sh\n", {
    mode: 0o755,
  });
  writeFileSync(join(root, "dist", "src", "standalone", "cli.js"), "\n");
  writeFileSync(
    join(root, "manifest.json"),
    JSON.stringify({
      schema: "cab.release/v1",
      platform: "darwin-arm64",
      version: manifestVersion,
    }),
  );
  return root;
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  const { port } = server.address() as { port: number };
  await new Promise((done) => server.close(done));
  return port;
}

/** Relative path, mode and content hash of every entry under `root`. */
function tree(root: string): string[] {
  if (!existsSync(root)) return [];
  const entries: string[] = [];
  const visit = (path: string) => {
    const state = lstatSync(path);
    entries.push(
      `${relative(root, path)} ${state.mode & 0o777} ${state.isFile() ? sha256(path) : "dir"}`,
    );
    if (state.isDirectory())
      for (const name of readdirSync(path).sort()) visit(join(path, name));
  };
  visit(root);
  return entries;
}

function capture() {
  const out = { stdout: "", stderr: "" };
  const io = {
    stdout: {
      write: (text: string) => {
        out.stdout += text;
        return true;
      },
    } as unknown as NodeJS.WritableStream,
    stderr: {
      write: (text: string) => {
        out.stderr += text;
        return true;
      },
    } as unknown as NodeJS.WritableStream,
  };
  return { out, io };
}

async function setup(
  t: { after(fn: () => void): void },
  data = false,
  { unpacked = true, auth = true, bare = false } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "cab-service-"));
  chmodSync(root, 0o700);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const stateDir = join(home, "Library", "Application Support", "cab");
  // `bare` leaves only what a user has before a first install: their home, the release
  // they unpacked and the auth file they made, and nothing the install itself creates.
  mkdirSync(home, { recursive: true });
  if (!bare || auth) {
    mkdirSync(join(stateDir, "auth"), { recursive: true, mode: 0o755 });
    chmodSync(join(stateDir, "auth"), 0o700);
  }
  if (!bare) writeFileSync(join(stateDir, "config.yaml"), "legacy: pipeline\n");
  const authFile = join(stateDir, "auth", "operator-auth.json");
  if (auth) writeFileSync(authFile, "{}\n", { mode: 0o600 });
  const releaseA = unpacked
    ? release(stateDir, "0.1.0")
    : join(stateDir, "versions", "0.1.0");
  if (data) markedDataDirectory(join(stateDir, "data"));
  const options: ServiceOptions = {
    stateDir,
    logDir: join(home, "Library", "Logs", "cab"),
    agentsDir: join(home, "Library", "LaunchAgents"),
    daemonsDir: join(root, "daemons"),
    label: "local.cab.test",
    port: await freePort(),
  };
  const snapshots = join(stateDir, "snapshots");
  if (!bare) mkdirSync(snapshots, { mode: 0o700 });
  const launchd = new FakeLaunchd(snapshots, options.daemonsDir);
  mkdirSync(options.daemonsDir, { mode: 0o755 });
  const activation = join(options.agentsDir, `${options.label}.plist`);
  const recordPath = join(stateDir, "launchd", `${options.label}.json`);
  const record = () => JSON.parse(readFileSync(recordPath, "utf8"));
  const install = async (diagnostic?: ServiceOptions["diagnostic"]) => {
    const { out, io } = capture();
    const code = await installService(
      diagnostic ? { ...options, diagnostic } : options,
      releaseA,
      launchd.host(),
      io,
    );
    return { code, ...out };
  };
  const uninstall = async () => {
    const { out, io } = capture();
    const code = await uninstallService(options, launchd.host(), io);
    return { code, ...out };
  };
  const staged = join(stateDir, "launchd", `${options.label}.plist`);
  const installed = join(options.daemonsDir, `${options.label}.plist`);
  return {
    home,
    stateDir,
    authFile,
    releaseA,
    options,
    launchd,
    activation,
    recordPath,
    record,
    snapshots,
    install,
    uninstall,
    staged,
    installed,
  };
}

function programArguments(plist: string): string[] {
  const array =
    /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(
      readFileSync(plist, "utf8"),
    )?.[1];
  return [...(array ?? "").matchAll(/<string>([^<]*)<\/string>/g)].map(
    (match) => match[1] as string,
  );
}

test("install renders, lints, records and bootstraps the versioned LaunchAgent", async (t) => {
  const f = await setup(t);
  const legacy = readFileSync(join(f.stateDir, "config.yaml"));
  const result = await f.install();
  assert.equal(result.code, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.ok, true);
  assert.equal(output.version, "0.1.0");

  assert.equal(statSync(f.activation).mode & 0o777, 0o600);
  assert.deepEqual(programArguments(f.activation), [
    join(f.releaseA, "node", "bin", "node"),
    join(f.releaseA, "dist", "src", "standalone", "cli.js"),
    "operator",
    join(f.stateDir, "data"),
    String(f.options.port),
  ]);
  const record = f.record();
  assert.equal(record.plistSha256, sha256(f.activation));
  assert.equal(record.version, "0.1.0");
  assert.equal(statSync(f.recordPath).mode & 0o777, 0o600);
  assert.deepEqual(f.launchd.mutations(), [
    ["bootstrap", `gui/${UID}`, f.activation],
  ]);
  assert.equal(f.launchd.linted.length, 1);
  assert.match(
    f.launchd.linted[0] ?? "",
    /\/LaunchAgents\/\.local\.cab\.test\.staging-[^/]+\/local\.cab\.test\.plist$/,
  );
  assert.deepEqual(readdirSync(join(f.stateDir, "launchd")), [
    "local.cab.test.json",
  ]);
  assert.deepEqual(readdirSync(f.options.agentsDir), ["local.cab.test.plist"]);
  assert.equal(existsSync(join(f.stateDir, ".local.cab.test.lock")), false);
  for (const name of ["data", "snapshots", "launchd"])
    assert.equal(statSync(join(f.stateDir, name)).mode & 0o777, 0o700, name);
  assert.deepEqual(readFileSync(join(f.stateDir, "config.yaml")), legacy);
  for (const log of output.logs)
    assert.ok(log.startsWith(join(f.options.logDir, "local.cab.test.0.1.0.")));
});

test("lifecycle options default under HOME", async (t) => {
  const f = await setup(t);
  const fake = new FakeLaunchd(f.snapshots, f.options.daemonsDir);
  const { out, io } = capture();
  const deps = { env: { HOME: f.home }, ...io } as unknown as CliDeps;
  const unused = (): OperatorConnection => {
    throw new Error("unused");
  };
  assert.equal(
    await serviceCommand(["uninstall"], deps, unused, () => fake.host()),
    0,
  );
  assert.deepEqual(fake.calls, [
    ["print", `gui/${UID}/local.cab.service`],
    ["print", "system/local.cab.service"],
  ]);
  assert.equal(JSON.parse(out.stdout).installed, false);
  // The checkout is not a release under the default state directory.
  assert.equal(
    await serviceCommand(["install"], deps, unused, () => fake.host()),
    1,
  );
  assert.ok(
    out.stderr.includes(
      join(f.home, "Library", "Application Support", "cab", "versions"),
    ),
  );
  assert.equal(
    await serviceCommand(["install", "--port", "0"], deps, unused, () =>
      fake.host(),
    ),
    2,
  );
  assert.equal(
    await serviceCommand(["uninstall", "--port", "9"], deps, unused, () =>
      fake.host(),
    ),
    2,
  );
  assert.equal(
    await serviceCommand(["uninstall", "--connection", "x"], deps, unused, () =>
      fake.host(),
    ),
    2,
  );
});

test("install refusals change nothing and never bootstrap", async (t) => {
  const cases: [
    string,
    (f: Awaited<ReturnType<typeof setup>>) => unknown,
    RegExp,
  ][] = [
    [
      "label already loaded",
      (f) => f.launchd.jobs.set(f.options.label, { path: "/x", pid: 1 }),
      /already loaded/,
    ],
    [
      "existing record",
      (f) => {
        mkdirSync(join(f.stateDir, "launchd"), { mode: 0o700 });
        writeFileSync(f.recordPath, "{}");
      },
      /already installed/,
    ],
    [
      "existing activation",
      (f) => {
        mkdirSync(f.options.agentsDir, { recursive: true });
        writeFileSync(f.activation, "");
      },
      /already installed/,
    ],
    ["missing auth", (f) => rmSync(f.authFile), /service init-auth/],
    [
      "release outside versions",
      (f) => {
        f.releaseA = join(f.home, "elsewhere");
      },
      /unpacked directory in/,
    ],
    [
      "manifest version mismatch",
      (f) => {
        f.releaseA = release(f.stateDir, "0.3.0", "0.4.0");
      },
      /manifest\.json/,
    ],
  ];
  for (const [name, arrange, reason] of cases) {
    const f = await setup(t);
    arrange(f);
    const before = tree(f.home);
    const { out, io } = capture();
    const code = await installService(
      f.options,
      f.releaseA,
      f.launchd.host(),
      io,
    );
    assert.equal(code, 1, name);
    const report = JSON.parse(out.stderr);
    assert.equal(report.stage, "preflight", name);
    assert.match(report.error, reason, name);
    assert.deepEqual(f.launchd.mutations(), [], name);
    assert.deepEqual(tree(f.home), before, name);
  }

  const f = await setup(t);
  const busy = createServer().listen(f.options.port, "127.0.0.1");
  await new Promise((done) => busy.once("listening", done));
  try {
    const before = tree(f.home);
    const result = await f.install();
    assert.equal(result.code, 1);
    assert.match(JSON.parse(result.stderr).error, /in use/);
    assert.deepEqual(f.launchd.mutations(), []);
    assert.deepEqual(tree(f.home), before);
  } finally {
    await new Promise((done) => busy.close(done));
  }
});

test("a failed bootstrap or health check undoes the install and keeps data and auth", async (t) => {
  const f = await setup(t, true);
  const data = tree(join(f.stateDir, "data"));
  const auth = readFileSync(f.authFile);
  f.launchd.failBootstrap = true;
  let result = await f.install();
  assert.equal(result.code, 1);
  let report = JSON.parse(result.stderr);
  assert.equal(report.stage, "start");
  assert.equal(report.jobStopped, true);
  assert.equal(report.logs.length, 2);
  assert.equal(existsSync(f.activation), false);
  assert.equal(existsSync(f.recordPath), false);
  assert.deepEqual(tree(join(f.stateDir, "data")), data);
  assert.deepEqual(readFileSync(f.authFile), auth);

  f.launchd.failBootstrap = false;
  f.launchd.health = 503;
  f.launchd.calls = [];
  result = await f.install();
  assert.equal(result.code, 1);
  report = JSON.parse(result.stderr);
  assert.equal(report.stage, "health");
  assert.equal(report.jobStopped, true);
  assert.deepEqual(
    f.launchd.mutations().map(([command]) => command),
    ["bootstrap", "bootout"],
  );
  assert.deepEqual(f.launchd.mutations()[1], [
    "bootout",
    `gui/${UID}/${f.options.label}`,
  ]);
  assert.equal(f.launchd.jobs.size, 0);
  assert.equal(f.launchd.alive.size, 0);
  assert.equal(existsSync(f.activation), false);
  assert.equal(existsSync(f.recordPath), false);
  assert.deepEqual(readFileSync(f.authFile), auth);
});

test("uninstall boots out the owned job and keeps every state directory", async (t) => {
  const f = await setup(t, true);
  assert.equal((await f.install()).code, 0);
  const kept = ["data", "auth", "snapshots", "versions"].map((name) =>
    tree(join(f.stateDir, name)),
  );
  const logs = tree(f.options.logDir);
  f.launchd.calls = [];
  const result = await f.uninstall();
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).installed, true);
  assert.deepEqual(f.launchd.mutations(), [
    ["bootout", `gui/${UID}/${f.options.label}`],
  ]);
  assert.equal(f.launchd.alive.size, 0);
  assert.equal(existsSync(f.activation), false);
  assert.equal(existsSync(f.recordPath), false);
  assert.deepEqual(
    ["data", "auth", "snapshots", "versions"].map((name) =>
      tree(join(f.stateDir, name)),
    ),
    kept,
  );
  assert.deepEqual(tree(f.options.logDir), logs);

  f.launchd.calls = [];
  const again = await f.uninstall();
  assert.equal(again.code, 0);
  assert.equal(JSON.parse(again.stdout).installed, false);
  assert.deepEqual(f.launchd.mutations(), []);

  // Install after uninstall reuses the same data and auth.
  const auth = readFileSync(f.authFile);
  assert.equal((await f.install()).code, 0);
  assert.deepEqual(tree(join(f.stateDir, "data")), kept[0]);
  assert.deepEqual(readFileSync(f.authFile), auth);
});

test("uninstall refuses a job or activation file it does not own", async (t) => {
  const f = await setup(t);
  assert.equal((await f.install()).code, 0);
  writeFileSync(f.activation, `${readFileSync(f.activation, "utf8")}\n`);
  let before = tree(f.home);
  f.launchd.calls = [];
  let result = await f.uninstall();
  assert.equal(result.code, 1);
  assert.match(
    JSON.parse(result.stderr).error,
    /not created by this installation/,
  );
  assert.deepEqual(f.launchd.mutations(), []);
  assert.deepEqual(tree(f.home), before);

  const g = await setup(t);
  assert.equal((await g.install()).code, 0);
  g.launchd.printPath = "/Library/LaunchAgents/other.plist";
  before = tree(g.home);
  g.launchd.calls = [];
  result = await g.uninstall();
  assert.equal(result.code, 1);
  assert.deepEqual(g.launchd.mutations(), []);
  assert.deepEqual(tree(g.home), before);
});

test("uninstall without a confirmed exit removes the activation and keeps the record", async (t) => {
  const f = await setup(t);
  assert.equal((await f.install()).code, 0);
  f.launchd.stuck = true;
  const result = await f.uninstall();
  assert.equal(result.code, 1);
  assert.match(JSON.parse(result.stderr).error, /run service uninstall again/);
  assert.equal(existsSync(f.activation), false);
  assert.equal(existsSync(f.recordPath), true);
});

test("plutil accepts the installed plist", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const f = await setup(t);
  assert.equal((await f.install()).code, 0);
  execFileSync("/usr/bin/plutil", ["-lint", f.activation]);
});

/** The EnvironmentVariables dictionary of a rendered plist. */
function environment(plist: string): Record<string, string> {
  const dict =
    /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(
      readFileSync(plist, "utf8"),
    )?.[1];
  return Object.fromEntries(
    [
      ...(dict ?? "").matchAll(
        /<key>([^<]*)<\/key>\s*<string>([^<]*)<\/string>/g,
      ),
    ].map((m) => [m[1], m[2]]),
  );
}

const RETENTION = "CAB_DIAGNOSTIC_RETENTION_DAYS";
const STORAGE = "CAB_DIAGNOSTIC_STORAGE_MIB";

/** A global npm installation of the package, as `npm install -g` leaves it; `publish` replaces it in place. */
function npmPackage(t: { after(fn: () => void): void }, version = "0.1.0") {
  const prefix = mkdtempSync(join(tmpdir(), "cab-npm-"));
  t.after(() => rmSync(prefix, { recursive: true, force: true }));
  const root = join(prefix, "lib", "node_modules", "@chrisbanes", "cab");
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const publish = (next: string) => {
    rmSync(root, { recursive: true, force: true });
    write(
      "package.json",
      JSON.stringify({
        name: "@chrisbanes/cab",
        version: next,
        engines: { node: ">=24" },
        dependencies: { zod: "*" },
      }),
    );
    write("dist/src/standalone/cli.js", `// ${next}\n`);
    write("dist/src/cli/main.js", "\n");
    write("dist/operator/index.html", "<html></html>\n");
    write("LICENSE", "license\n");
    write("node_modules/zod/index.js", "\n");
    write("node_modules/zod/package.json", '{"name":"zod"}');
    symlinkSync("../zod/index.js", join(root, "node_modules", ".bin-zod"));
    write("node_modules/@anthropic-ai/claude-agent-sdk/index.js", "\n");
    // The platform binary the stage leaves out.
    write(
      "node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude",
      "\n",
    );
  };
  publish(version);
  return { root, publish };
}

/** `service install` from the package at `root`. */
async function installNpm(
  f: Awaited<ReturnType<typeof setup>>,
  root: string,
  first: Partial<FirstRun> = {},
) {
  const { out, io } = capture();
  const code = await installService(f.options, root, f.launchd.host(), io, {
    connection: "local",
    open: false,
    ...first,
  });
  return { code, ...out };
}

/** Installs 0.1.0 over marked data and adds release 0.2.0. */
async function installed(
  t: { after(fn: () => void): void },
  diagnostic?: ServiceOptions["diagnostic"],
  /** Installs from this global npm package instead of an unpacked release; 0.2.0 is published over it. */
  npm?: ReturnType<typeof npmPackage>,
) {
  const f = await setup(t, true, { unpacked: !npm });
  if (npm) {
    assert.equal((await installNpm(f, npm.root)).code, 0);
    npm.publish("0.2.0");
  } else assert.equal((await f.install(diagnostic)).code, 0);
  const releaseB = npm ? npm.root : release(f.stateDir, "0.2.0");
  let checks = [
    { id: "codex-login", status: "pass" },
    { id: "claude-token", status: "not-configured" },
  ];
  let origin: string | Error = `http://127.0.0.1:${f.options.port}`;
  let readFailure: Error | undefined;
  const connection: OperatorConnection = {
    origin: async () => {
      if (origin instanceof Error) throw origin;
      return origin;
    },
    readiness: async () => {
      f.launchd.events.push("readiness");
      if (readFailure) throw readFailure;
      return checks;
    },
  };
  const upgrade = async (
    target = releaseB,
    signal?: AbortSignal,
    diagnostic?: ServiceOptions["diagnostic"],
    change?: Parameters<typeof upgradeService>[5],
  ) => {
    const { out, io } = capture();
    const code = await upgradeService(
      // Upgrade keeps the installed port whatever --port defaults to.
      { ...f.options, port: 1, ...(diagnostic ? { diagnostic } : {}) },
      target,
      connection,
      f.launchd.host(),
      { ...io, signal },
      change,
    );
    return {
      code,
      ...out,
      report: JSON.parse(out.stdout || out.stderr),
    };
  };
  f.launchd.calls = [];
  f.launchd.events = [];
  f.launchd.clock += 60_000;
  return {
    ...f,
    releaseB,
    upgrade,
    setChecks: (value: typeof checks) => {
      checks = value;
    },
    setReadFailure: (value: Error | undefined) => {
      readFailure = value;
    },
    setOrigin: (value: string | Error) => {
      origin = value;
    },
  };
}

function verifySnapshot(path: string) {
  return spawnSync(
    process.execPath,
    [resolve("dist/src/cli/main.js"), "snapshot", "verify", path],
    { encoding: "utf8" },
  ).status;
}

/** The state file a service writes into its data directory (src/standalone/startup-snapshot.ts). */
function writeStartupState(
  f: { stateDir: string },
  state: { snapshot?: object },
) {
  writeFileSync(
    join(f.stateDir, "data", "startup-state.json"),
    JSON.stringify({ format: "cab-startup-state-v2", ...state }),
    { mode: 0o600 },
  );
}

/** Stands in for the service: its first start takes, verifies and records the pre-migration snapshot. */
function serviceSnapshotsOnStart(
  f: { stateDir: string; snapshots: string; launchd: FakeLaunchd },
  from: number,
  to: number,
) {
  f.launchd.onBootstrap = async () => {
    if (existsSync(join(f.stateDir, "data", "startup-state.json"))) return;
    const path = join(
      f.snapshots,
      `startup.${from}-to-${to}.20260101T000000000Z-0000`,
    );
    await createSnapshot(join(f.stateDir, "data"), path);
    writeStartupState(f, {
      snapshot: { from, to, path, verifiedAt: new Date().toISOString() },
    });
  };
}

test("upgrade stops, re-renders, starts and checks readiness in order, reporting the service's snapshot", async (t) => {
  const f = await installed(t);
  serviceSnapshotsOnStart(f, 1, 2);
  const oldLogs = f.record().configuration.stdoutPath;
  const result = await f.upgrade();
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(f.launchd.events, [
    "readiness", // Preflight read while the old job still runs.
    "bootout",
    "exited",
    "bootstrap snapshots=0", // The CLI took none: the service does when it starts.
    "readiness",
  ]);
  const { report } = result;
  assert.equal(report.version, "0.2.0");
  assert.deepEqual(
    new Set(f.launchd.fetched),
    new Set([`http://127.0.0.1:${f.options.port}/`]),
  );
  assert.deepEqual(report.readiness, [
    { id: "codex-login", status: "pass" },
    { id: "claude-token", status: "not-configured" },
  ]);
  assert.match(basename(report.snapshot), /^startup\.1-to-2\./);
  assert.equal(verifySnapshot(report.snapshot), 0);
  assert.equal(f.record().version, "0.2.0");
  assert.equal(f.record().plistSha256, sha256(f.activation));
  assert.equal(
    programArguments(f.activation)[0],
    join(f.releaseB, "node", "bin", "node"),
  );
  assert.notEqual(f.record().configuration.stdoutPath, oldLogs);
  assert.deepEqual(report.logs, [
    f.record().configuration.stdoutPath,
    f.record().configuration.stderrPath,
  ]);
});

test("an upgrade failing at start leaves the job stopped and reports the service's snapshot", async (t) => {
  const f = await installed(t);
  serviceSnapshotsOnStart(f, 1, 2);
  f.launchd.failBootstrap = true;
  const result = await f.upgrade();
  assert.equal(result.code, 1);
  const { report } = result;
  assert.equal(report.stage, "start");
  assert.equal(report.jobStopped, true);
  assert.equal(verifySnapshot(report.snapshot), 0);
  assert.equal(report.logs.length, 2);
  assert.equal(f.launchd.jobs.size, 0);
  assert.equal(existsSync(f.activation), false);
  assert.equal(f.record().version, "0.2.0");

  // Recovery: another upgrade from the stopped state with a working release.
  f.launchd.failBootstrap = false;
  f.launchd.clock += 60_000;
  const retry = await f.upgrade();
  assert.equal(retry.code, 0, retry.stderr);
  // The retried start reuses the verified snapshot, which the failed attempt already reported.
  assert.equal(retry.report.snapshot, null);
  assert.equal(readdirSync(f.snapshots).length, 1);
  assert.equal(f.launchd.jobs.size, 1);
  assert.equal(existsSync(f.activation), true);
});

test("an upgrade failing readiness boots out the new job and removes the activation", async (t) => {
  const f = await installed(t);
  serviceSnapshotsOnStart(f, 1, 2);
  f.setChecks([{ id: "codex-login", status: "fail" }]);
  const result = await f.upgrade();
  assert.equal(result.code, 1);
  const { report } = result;
  assert.equal(report.stage, "readiness");
  assert.equal(report.jobStopped, true);
  assert.equal(verifySnapshot(report.snapshot), 0);
  assert.deepEqual(
    f.launchd.mutations().map(([command]) => command),
    ["bootout", "bootstrap", "bootout"],
  );
  assert.equal(f.launchd.alive.size, 0);
  assert.equal(existsSync(f.activation), false);
  assert.equal(existsSync(f.recordPath), true);
});

test("an upgrade that cannot confirm the old process exited takes no snapshot", async (t) => {
  for (const arrange of [
    (l: FakeLaunchd) => {
      l.identityUnavailable = true;
    },
    (l: FakeLaunchd) => {
      l.stuck = true;
    },
  ]) {
    const f = await installed(t);
    arrange(f.launchd);
    const result = await f.upgrade();
    assert.equal(result.code, 1);
    assert.equal(result.report.stage, "stop");
    assert.equal(result.report.jobStopped, false);
    assert.equal(result.report.snapshot, null);
    assert.deepEqual(readdirSync(f.snapshots), []);
    assert.ok(!f.launchd.events.includes("bootstrap snapshots=0"));
  }
});

test("upgrade preflight refusals make no launchd change", async (t) => {
  const f = await installed(t);
  const before = tree(f.home);
  const refusals: [() => void, string, RegExp][] = [
    [
      () =>
        f.setOrigin(
          new CliError(
            "credential-not-found",
            "This connection is logged out.",
          ),
        ),
      f.releaseB,
      /No usable CLI connection: This connection is logged out\. Nothing was stopped/,
    ],
    [
      () => f.setOrigin("http://127.0.0.1:1"),
      f.releaseB,
      /not for http:\/\/127\.0\.0\.1/,
    ],
    [
      () => f.setOrigin(`http://127.0.0.1:${f.options.port}`),
      join(f.home, "x"),
      /unpacked/,
    ],
  ];
  for (const [arrange, target, reason] of refusals) {
    arrange();
    const result = await f.upgrade(target);
    assert.equal(result.code, 1);
    assert.equal(result.report.stage, "preflight");
    assert.equal(result.report.jobStopped, null);
    assert.match(result.report.error, reason);
  }
  const mismatched = release(f.stateDir, "0.5.0", "0.6.0");
  const after = tree(f.home);
  const result = await f.upgrade(mismatched);
  assert.equal(result.report.stage, "preflight");
  assert.match(result.report.error, /manifest\.json/);
  assert.deepEqual(f.launchd.mutations(), []);
  assert.deepEqual(tree(f.home), after);
  assert.ok(before.length < after.length);
});

test("upgrade preflight refuses a credential that cannot read readiness before stopping the old job", async (t) => {
  const f = await installed(t);
  f.setReadFailure(new Error("401 unauthenticated"));
  const result = await f.upgrade();
  assert.equal(result.code, 1);
  assert.equal(result.report.stage, "preflight");
  assert.equal(result.report.jobStopped, null);
  assert.match(result.report.error, /cannot read readiness/);
  assert.deepEqual(f.launchd.mutations(), []);
  assert.equal(f.launchd.jobs.size, 1);
  assert.equal(existsSync(f.activation), true);
});

test("an upgrade whose service refuses to start without a snapshot reports none and stays stopped", async (t) => {
  const f = await installed(t);
  f.launchd.failBootstrap = true;
  const result = await f.upgrade();
  assert.equal(result.code, 1);
  assert.equal(result.report.stage, "start");
  assert.equal(result.report.jobStopped, true);
  assert.equal(result.report.snapshot, null);
  assert.equal(f.launchd.jobs.size, 0);
  assert.deepEqual(readdirSync(f.snapshots), []);
});

test("an upgrade whose start had no pending migrations reports no snapshot", async (t) => {
  const f = await installed(t);
  const stale = join(f.snapshots, "startup.1-to-2.20260101T000000000Z-0000");
  writeStartupState(f, {
    snapshot: {
      from: 1,
      to: 2,
      path: stale,
      verifiedAt: new Date().toISOString(),
    },
  });
  const result = await f.upgrade();
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.report.snapshot, null);
});

test("release versions compare by semantic-version precedence", () => {
  const ordered = [
    "0.1.0",
    "0.1.1-live.980",
    "0.1.1",
    "0.2.0",
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-alpha.beta",
    "1.0.0-beta",
    "1.0.0-beta.2",
    "1.0.0-beta.11",
    "1.0.0-rc.1",
    "1.0.0",
  ];
  for (const [index, left] of ordered.entries())
    for (const [other, right] of ordered.entries())
      assert.equal(
        Math.sign(compareReleaseVersions(left, right)),
        Math.sign(index - other),
        `${left} vs ${right}`,
      );
  assert.equal(compareReleaseVersions("1.0.0+a", "1.0.0+b"), 0);
  assert.throws(() => compareReleaseVersions("1.0", "1.0.0"), /semantic/);
});

test("upgrade refuses an older release before stopping anything", async (t) => {
  const f = await installed(t);
  const older = release(f.stateDir, "0.0.9");
  const result = await f.upgrade(older);
  assert.equal(result.code, 1);
  assert.equal(result.report.stage, "preflight");
  assert.equal(result.report.jobStopped, null);
  assert.match(result.report.error, /runs 0\.1\.0, newer than 0\.0\.9/);
  assert.deepEqual(f.launchd.mutations(), []);
  assert.equal(f.launchd.jobs.size, 1);
});

test("upgrade preflight refuses an unowned activation or an invalid record", async (t) => {
  const f = await installed(t);
  writeFileSync(f.activation, `${readFileSync(f.activation, "utf8")}\n`);
  let result = await f.upgrade();
  assert.equal(result.report.stage, "preflight");
  assert.match(result.report.error, /not created by this installation/);
  assert.deepEqual(f.launchd.mutations(), []);

  writeFileSync(f.recordPath, '{"schema":"cab.service/v1"');
  result = await f.upgrade();
  assert.equal(result.report.stage, "preflight");
  assert.match(result.report.error, /install record .* is invalid/);
  assert.equal((await f.uninstall()).code, 1);
  assert.deepEqual(f.launchd.mutations(), []);

  const g = await installed(t);
  rmSync(join(g.releaseB, "dist", "src", "standalone", "cli.js"));
  result = await g.upgrade();
  assert.equal(result.report.stage, "preflight");
  assert.match(result.report.error, /release is incomplete/);
  assert.deepEqual(g.launchd.mutations(), []);
});

test("an interrupted upgrade still leaves the job stopped", async (t) => {
  const f = await installed(t);
  const interrupt = new AbortController();
  f.setChecks([{ id: "codex-login", status: "fail" }]);
  f.launchd.onBootstrap = () => interrupt.abort();
  const result = await f.upgrade(f.releaseB, interrupt.signal);
  assert.equal(result.code, 1);
  // The interrupt arrives at bootstrap, so the next wait (health) fails.
  assert.equal(result.report.stage, "health");
  assert.equal(result.report.error, "interrupted");
  assert.equal(result.report.jobStopped, true);
  assert.equal(f.launchd.jobs.size, 0);
  assert.equal(existsSync(f.activation), false);
});

test("a stalled readiness read fails at readiness on the deadline and stops the job", {
  timeout: 20_000,
}, async (t) => {
  const f = await installed(t);
  const signals: AbortSignal[] = [];
  const stalled: OperatorConnection = {
    origin: async () => `http://127.0.0.1:${f.options.port}`,
    readiness: (signal) => {
      // The preflight read succeeds; only the post-start reads stall.
      if (!signals.length) {
        signals.push(signal);
        return Promise.resolve([]);
      }
      signals.push(signal);
      return new Promise(() => {});
    },
  };
  const { out, io } = capture();
  const code = await upgradeService(
    f.options,
    f.releaseB,
    stalled,
    f.launchd.host(),
    io,
  );
  assert.equal(code, 1);
  const report = JSON.parse(out.stderr);
  assert.equal(report.stage, "readiness");
  assert.equal(report.jobStopped, true);
  assert.equal(f.launchd.jobs.size, 0);
  assert.equal(existsSync(f.activation), false);
  assert.ok(signals.length > 2 && signals.slice(1).every((s) => s.aborted));
});

test("a stalled / response fails install at health on the deadline", {
  timeout: 20_000,
}, async (t) => {
  const f = await setup(t);
  const stalled = createHttpServer(() => {});
  t.after(() => {
    stalled.closeAllConnections();
    stalled.close();
  });
  f.launchd.onBootstrap = () => {
    stalled.listen(f.options.port, "127.0.0.1");
  };
  f.launchd.overrides = { fetch };
  const result = await f.install();
  assert.equal(result.code, 1);
  const report = JSON.parse(result.stderr);
  assert.equal(report.stage, "health");
  assert.equal(report.jobStopped, true);
  assert.equal(existsSync(f.activation), false);
  assert.equal(existsSync(f.recordPath), false);
});

test("an interrupt during a probe that then succeeds still fails and undoes the install", async (t) => {
  const f = await setup(t);
  const interrupt = new AbortController();
  f.launchd.overrides = {
    fetch: async () => {
      interrupt.abort();
      return new Response(null, { status: 200 });
    },
  };
  const { out, io } = capture();
  const code = await installService(f.options, f.releaseA, f.launchd.host(), {
    ...io,
    signal: interrupt.signal,
  });
  assert.equal(code, 1);
  const report = JSON.parse(out.stderr);
  assert.equal(report.stage, "health");
  assert.equal(report.error, "interrupted");
  assert.equal(report.jobStopped, true);
  assert.equal(f.launchd.jobs.size, 0);
  assert.equal(existsSync(f.activation), false);
  assert.equal(existsSync(f.recordPath), false);
});

test("each readiness read may run longer than the service's own 10 s check bound", async (t) => {
  const f = await installed(t);
  const fake = f.launchd.host();
  const limits: number[] = [];
  f.launchd.overrides = {
    timeout: (ms) => {
      limits.push(ms);
      return fake.timeout(ms);
    },
  };
  const result = await f.upgrade();
  assert.equal(result.code, 0, result.stderr);
  // The preflight read, one health probe capped at 5 s, then one readiness read allowed over 10 s.
  assert.deepEqual(limits, [20_000, 5_000, 20_000]);
});

test("an interrupt during the stop poll still confirms the exit before failing", async (t) => {
  const f = await installed(t);
  const interrupt = new AbortController();
  let polls = 0;
  f.launchd.stuck = true;
  f.launchd.overrides = {
    exited: async () => {
      interrupt.abort();
      return ++polls > 2;
    },
  };
  const result = await f.upgrade(f.releaseB, interrupt.signal);
  assert.equal(result.code, 1);
  assert.equal(result.report.stage, "render");
  assert.equal(result.report.error, "interrupted");
  assert.equal(result.report.jobStopped, true);
  assert.equal(polls, 3);
  assert.equal(result.report.snapshot, null);
  assert.deepEqual(
    f.launchd.mutations().map(([command]) => command),
    ["bootout"],
  );
});

test("an interrupt before the stop leaves the old job running", async (t) => {
  const f = await installed(t);
  const interrupt = new AbortController();
  interrupt.abort();
  const result = await f.upgrade(f.releaseB, interrupt.signal);
  assert.equal(result.code, 1);
  assert.equal(result.report.stage, "preflight");
  assert.equal(result.report.jobStopped, null);
  assert.deepEqual(f.launchd.mutations(), []);
  assert.equal(f.launchd.jobs.size, 1);
});

test("a launchctl failure while confirming the stop reports the exit unconfirmed", async (t) => {
  const f = await installed(t);
  const host = f.launchd.host();
  let bootedOut = false;
  let failed = false;
  f.launchd.overrides = {
    launchctl: async (args) => {
      if (args[0] === "bootout") bootedOut = true;
      else if (bootedOut && args[0] === "print" && !failed) {
        failed = true;
        return { status: 1, stdout: "" };
      }
      return host.launchctl(args);
    },
  };
  const result = await f.upgrade();
  assert.equal(result.code, 1);
  assert.equal(result.report.stage, "stop");
  assert.equal(result.report.jobStopped, false);
  assert.equal(result.report.snapshot, null);
});

test("overlapping installs: the loser fails fast on the lock and leaves the winner untouched", async (t) => {
  const f = await setup(t);
  const [first, second] = await Promise.all([f.install(), f.install()]);
  const loser = first.code === 0 ? second : first;
  assert.deepEqual([first.code, second.code].sort(), [0, 1]);
  const report = JSON.parse(loser.stderr);
  assert.equal(report.stage, "preflight");
  assert.match(
    report.error,
    /Another service command holds .*\.local\.cab\.test\.lock/,
  );
  assert.deepEqual(f.launchd.mutations(), [
    ["bootstrap", `gui/${UID}`, f.activation],
  ]);
  assert.equal(f.launchd.jobs.size, 1);
  assert.equal(f.record().plistSha256, sha256(f.activation));
  assert.equal(existsSync(join(f.stateDir, ".local.cab.test.lock")), false);

  // A stale lock is never taken over; removing it, as the error says, recovers.
  const lock = join(f.stateDir, ".local.cab.test.lock");
  writeFileSync(lock, '{"pid":999999}\n', { mode: 0o600 });
  const blocked = await f.uninstall();
  assert.equal(blocked.code, 1);
  assert.match(JSON.parse(blocked.stderr).error, /pid 999999.*remove/);
  assert.equal(f.launchd.jobs.size, 1);
  rmSync(lock);
  assert.equal((await f.uninstall()).code, 0);
});

test("an interrupt during the render never bootstraps the upgraded release", async (t) => {
  const f = await installed(t);
  const interrupt = new AbortController();
  f.launchd.overrides = {
    lint: async () => {
      interrupt.abort();
      return true;
    },
  };
  const result = await f.upgrade(f.releaseB, interrupt.signal);
  assert.equal(result.code, 1);
  assert.equal(result.report.stage, "render");
  assert.equal(result.report.error, "interrupted");
  assert.equal(result.report.jobStopped, true);
  assert.deepEqual(
    f.launchd.mutations().map(([command]) => command),
    ["bootout"],
  );
  assert.equal(existsSync(f.activation), false);
});

test("the plist is staged on the LaunchAgents volume, and a failed move leaves nothing staged", async (t) => {
  const f = await setup(t);
  // The fixture's state and LaunchAgents directories are separate volumes for rename.
  assert.equal((await f.install()).code, 0, "same-volume staging installs");
  assert.equal((await f.uninstall()).code, 0);

  f.launchd.calls = [];
  f.launchd.overrides = {
    rename: () => {
      throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
    },
  };
  const result = await f.install();
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.stderr).stage, "render");
  assert.deepEqual(readdirSync(f.options.agentsDir), []);
  assert.equal(existsSync(f.recordPath), false);
  assert.deepEqual(f.launchd.mutations(), []);
});

test("install writes and records the diagnostic retention values only when given", async (t) => {
  const plain = await setup(t);
  assert.equal((await plain.install()).code, 0);
  assert.equal(RETENTION in environment(plain.activation), false);
  assert.equal(STORAGE in environment(plain.activation), false);
  assert.equal(
    "diagnosticRetentionDays" in plain.record().configuration,
    false,
  );

  const f = await setup(t);
  const result = await f.install({ retentionDays: 7, storageMib: 256 });
  assert.equal(result.code, 0, result.stderr);
  const env = environment(f.activation);
  assert.equal(env[RETENTION], "7");
  assert.equal(env[STORAGE], "256");
  assert.equal(f.record().configuration.diagnosticRetentionDays, 7);
  assert.equal(f.record().configuration.diagnosticStorageMib, 256);
  assert.equal(f.record().plistSha256, sha256(f.activation));
});

test("upgrade keeps, changes and clears the recorded diagnostic values", async (t) => {
  const f = await installed(t, { retentionDays: 7, storageMib: 256 });
  let result = await f.upgrade();
  assert.equal(result.code, 0, result.stderr);
  assert.equal(environment(f.activation)[RETENTION], "7");
  assert.equal(environment(f.activation)[STORAGE], "256");
  assert.equal(f.record().configuration.diagnosticRetentionDays, 7);

  // The same release directory is the reload route; advance past the log stamp.
  f.launchd.clock += 60_000;
  result = await f.upgrade(f.releaseB, undefined, { retentionDays: null });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(RETENTION in environment(f.activation), false);
  assert.equal(environment(f.activation)[STORAGE], "256");
  assert.equal("diagnosticRetentionDays" in f.record().configuration, false);

  f.launchd.clock += 60_000;
  result = await f.upgrade(f.releaseB, undefined, { storageMib: 512 });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(environment(f.activation)[STORAGE], "512");
  assert.equal(f.record().plistSha256, sha256(f.activation));
});

test("upgrade to the installed release re-renders a changed value through every stage", async (t) => {
  const f = await installed(t);
  f.launchd.events = [];
  const result = await f.upgrade(f.releaseA, undefined, { retentionDays: 90 });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(f.launchd.events, [
    "readiness",
    "bootout",
    "exited",
    "bootstrap snapshots=0",
    "readiness",
  ]);
  assert.equal(environment(f.activation)[RETENTION], "90");
  assert.equal(f.record().version, "0.1.0");
  assert.equal(result.report.snapshot, null);
});

test("service install, upgrade and uninstall validate diagnostic options before acting", async (t) => {
  const f = await setup(t);
  const fake = new FakeLaunchd(f.snapshots, f.options.daemonsDir);
  const { io } = capture();
  const deps = { env: { HOME: f.home }, ...io } as unknown as CliDeps;
  const unused = (): OperatorConnection => ({
    origin: async () => {
      throw new Error("unused");
    },
    readiness: async () => {
      throw new Error("unused");
    },
  });
  const run = (args: string[]) =>
    serviceCommand(args, deps, unused, () => fake.host());
  for (const bad of [
    ["--diagnostic-retention-days", "0"],
    ["--diagnostic-retention-days", "366"],
    ["--diagnostic-retention-days", "abc"],
    ["--diagnostic-retention-days", "1.5"],
    ["--diagnostic-retention-days", "007x"],
    ["--diagnostic-storage-mib", "15"],
    ["--diagnostic-storage-mib", "1048577"],
  ]) {
    assert.equal(await run(["install", ...bad]), 2, bad.join(" "));
    assert.equal(await run(["upgrade", "/x", ...bad]), 2, bad.join(" "));
  }
  for (const flag of [
    "--diagnostic-retention-days",
    "--diagnostic-storage-mib",
  ])
    assert.equal(await run(["uninstall", flag, "default"]), 2);
  assert.deepEqual(fake.calls, []);

  // `default` parses; the failure is the unusable release, not a usage error.
  assert.notEqual(
    await run(["upgrade", "/x", "--diagnostic-retention-days", "default"]),
    2,
  );
});

test("an install record written before the diagnostic fields still upgrades", async (t) => {
  const f = await installed(t);
  const record = f.record();
  assert.equal("diagnosticRetentionDays" in record.configuration, false);
  const result = await f.upgrade();
  assert.equal(result.code, 0, result.stderr);
  assert.equal(RETENTION in environment(f.activation), false);
});

test("a record holding an out-of-range diagnostic value is refused before anything stops", async (t) => {
  const f = await installed(t, { retentionDays: 7 });
  const original = readFileSync(f.recordPath, "utf8");
  for (const [field, value] of [
    ["diagnosticRetentionDays", 366],
    ["diagnosticRetentionDays", 0],
    ["diagnosticStorageMib", 15],
    ["diagnosticStorageMib", 1.5],
  ] as const) {
    const record = JSON.parse(original);
    record.configuration[field] = value;
    writeFileSync(f.recordPath, JSON.stringify(record));
    const result = await f.upgrade();
    assert.equal(result.code, 1);
    assert.equal(result.report.stage, "preflight");
    assert.match(result.report.error, /install record .* is invalid/);
    assert.deepEqual(f.launchd.mutations(), [], `${field}=${value}`);
  }
  assert.equal(f.launchd.jobs.has(f.options.label), true);
  writeFileSync(f.recordPath, original);
  assert.equal((await f.upgrade()).code, 0);
});

const TOKEN = `ens_11111111-1111-4111-8111-111111111111_${"s".repeat(43)}`;

class FakeCli implements InstallCli {
  interactive = true;
  /** undefined cancels the prompt. */
  password: string | undefined = "test-password";
  failLogin = false;
  prompts: string[] = [];
  calls: string[] = [];
  logins: unknown[][] = [];
  signals: unknown[] = [];

  /** Set to make the prompt wait until its signal aborts, like an open terminal prompt. */
  hang = false;
  /** Runs once the hanging prompt is open. */
  onPrompt: () => void = () => {};

  async readPassword(prompt: string, signal?: AbortSignal) {
    this.prompts.push(prompt);
    if (this.hang) {
      const closed = new Promise<string>((_, reject) =>
        signal?.addEventListener("abort", () => reject(new Error("aborted"))),
      );
      this.onPrompt();
      return closed;
    }
    if (this.password === undefined) throw new Error("cancelled");
    return this.password;
  }
  /** What `selection` returns; an Error is thrown. */
  saved: SavedSelection | null | Error = null;
  selections: (string | undefined)[] = [];
  async selection(requested: string | undefined) {
    this.selections.push(requested);
    if (this.saved instanceof Error) throw this.saved;
    return this.saved;
  }
  async login(...args: unknown[]) {
    this.calls.push("login");
    this.logins.push(args.slice(0, 4));
    this.signals.push(args[4]);
    if (this.failLogin) throw new Error("keychain unavailable");
  }
  /** Doctor never answers until released. */
  doctorHangs = false;
  releaseDoctor: () => void = () => {};

  async doctor(
    connection: string | undefined,
    _signal?: AbortSignal,
    record?: string,
  ) {
    this.calls.push(
      connection === undefined
        ? `doctor local ${record}`
        : `doctor ${connection}`,
    );
    // A referenced timer, so a lone run keeps the event loop alive until the bound fires.
    if (this.doctorHangs)
      await new Promise<void>((resolve) => {
        this.releaseDoctor = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(resolve, 10_000);
      });
  }
}

/** A release tarball whose single top directory holds the release; `note` makes its manifest differ. */
function tarballOf(
  root: string,
  version: string,
  note?: string,
  omit?: string,
) {
  const build = mkdtempSync(join(root, "build-"));
  release(build, version);
  if (omit) rmSync(join(build, "versions", version, omit));
  if (note)
    writeFileSync(
      join(build, "versions", version, "manifest.json"),
      JSON.stringify({
        schema: "cab.release/v1",
        platform: "darwin-arm64",
        version,
        note,
      }),
    );
  const file = join(
    root,
    `cab-${version}${note ?? ""}${omit ? "-incomplete" : ""}.tar.gz`,
  );
  execFileSync("tar", ["-czf", file, "-C", join(build, "versions"), version]);
  rmSync(build, { recursive: true, force: true });
  return file;
}

async function tarballSetup(
  t: { after(fn: () => void): void },
  fixture: Parameters<typeof setup>[2] & { data?: boolean } = {},
) {
  const f = await setup(t, fixture.data, { unpacked: false, ...fixture });
  const tarball = tarballOf(dirname(f.home), "0.1.0");
  const origin = `http://127.0.0.1:${f.options.port}`;
  const run = async (
    overrides: Partial<FirstRun> = {},
    cli: FakeCli = new FakeCli(),
    signal?: AbortSignal,
  ) => {
    const { out, io } = capture();
    const code = await installService(
      f.options,
      f.releaseA,
      f.launchd.host(),
      { ...io, signal },
      // The sign-in cases below are explicit token installs; local cases override access.
      {
        tarball,
        cli,
        connection: "local",
        access: "token",
        open: true,
        ...overrides,
      },
    );
    return { code, ...out, cli };
  };
  return { ...f, tarball, origin, run };
}

test("install TARBALL unpacks, asks for the password, signs in, runs doctor and opens the app", async (t) => {
  const f = await tarballSetup(t);
  const result = await f.run();
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(readdirSync(join(f.stateDir, "versions")), ["0.1.0"]);
  assert.equal(
    programArguments(f.activation)[0],
    join(f.stateDir, "versions", "0.1.0", "node", "bin", "node"),
  );
  assert.deepEqual(result.cli.prompts, ["Operator password: "]);
  assert.deepEqual(
    f.launchd.requests.map(({ method, path }) => `${method} ${path}`),
    [
      "GET /api/operator/session",
      "POST /api/operator/login",
      "POST /api/operator/credentials",
      "POST /api/operator/logout",
    ],
  );
  const credential = f.launchd.requests[2];
  assert.deepEqual(credential?.body, {
    name: "install · test-host",
    scope: "read",
    expiresInDays: 90,
  });
  assert.equal(credential?.headers.origin, f.origin);
  assert.equal(credential?.headers["x-csrf-token"], "c".repeat(43));
  assert.equal(credential?.headers.cookie, "session=abc");
  assert.deepEqual(result.cli.logins, [["local", f.origin, TOKEN, undefined]]);
  assert.ok(result.cli.signals[0] instanceof AbortSignal);
  assert.deepEqual(result.cli.calls, ["login", "doctor local"]);
  assert.deepEqual(f.launchd.opened, [`${f.origin}/`]);
  const output = JSON.parse(result.stdout);
  assert.equal(output.ok, true);
  assert.equal(output.connection, "local");
  assert.match(result.stderr, new RegExp(`Open ${f.origin}/`));
  assert.doesNotMatch(result.stderr + result.stdout, /test-password|ens_/);
});

test("a default install uses local access: no sign-in, mint or Keychain, doctor through its own record, app opened", async (t) => {
  for (const authPresent of [true, false]) {
    const f = await tarballSetup(t, { auth: authPresent });
    const cli = new FakeCli();
    cli.password = "new-password";
    const result = await f.run(
      { access: undefined, connection: undefined, discoverable: false },
      cli,
    );
    assert.equal(result.code, 0, result.stderr);
    // A password is asked for only to create a missing auth file.
    assert.deepEqual(
      cli.prompts,
      authPresent ? [] : ["New operator password: "],
    );
    assert.equal(existsSync(f.authFile), true);
    assert.deepEqual(f.launchd.requests, [], "no session, login or mint");
    assert.deepEqual(cli.logins, []);
    assert.deepEqual(cli.calls, [`doctor local ${f.recordPath}`]);
    assert.deepEqual(cli.selections, [undefined]);
    assert.deepEqual(f.launchd.opened, [`${f.origin}/`]);
    const output = JSON.parse(result.stdout);
    assert.equal(output.accessMode, "local");
    assert.equal(output.connection, null);
    assert.equal(output.credentialActive, false);
    assert.equal(output.sessionOpen, false);
    assert.match(result.stderr, /local access through this OS account/);
    assert.match(result.stderr, /cab doctor --local --local-installation /);
    assert.ok(result.stderr.includes(f.recordPath));
    assert.doesNotMatch(result.stderr, /auth login/);
  }
  // The default label and state need no selector at all.
  const f = await tarballSetup(t);
  const result = await f.run(
    { access: undefined, connection: undefined, discoverable: true },
    new FakeCli(),
  );
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /Then run: cab doctor\n/);
});

test("a local install uses a saved selection unchanged and reports one it cannot use without replacing it", async (t) => {
  const local = { access: undefined, connection: undefined } as const;
  let f = await tarballSetup(t);
  let cli = new FakeCli();
  cli.saved = { name: "work", url: f.origin, accessMode: "token" };
  let result = await f.run(local, cli);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(cli.calls, ["doctor work"]);
  assert.equal(JSON.parse(result.stdout).connection, "work");
  assert.equal(JSON.parse(result.stdout).accessMode, "token");
  assert.match(result.stderr, /connection work \(token access\), unchanged/);
  assert.deepEqual(f.launchd.requests, []);

  // A token connection for another service, or a selection that cannot resolve: no doctor,
  // no substitution, and the remedy names local access to this installation.
  for (const saved of [
    { name: "remote", url: "https://cab.example", accessMode: "token" },
    // A saved local connection for another installation is not this service either.
    { name: "other", url: "http://127.0.0.1:1", accessMode: "local" },
    Object.assign(new Error("Choose a connection: a, b"), {
      code: "connection-ambiguous",
    }),
  ] as const) {
    f = await tarballSetup(t);
    cli = new FakeCli();
    cli.saved = saved as SavedSelection | Error;
    result = await f.run(local, cli);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(cli.calls, []);
    assert.match(result.stderr, /was not used or changed/);
    assert.match(result.stderr, /--local-installation /);
    assert.ok(result.stderr.includes(f.recordPath));
    assert.deepEqual(f.launchd.opened, [`${f.origin}/`]);
  }
});

test("install refuses an explicit local choice over a selected token, and a token into a saved name, before anything changes", async (t) => {
  for (const [first, saved, pattern] of [
    [
      { access: "local", connection: undefined },
      { name: "work", url: "http://127.0.0.1:1", accessMode: "token" },
      /does not convert it.*cab connection local work --local-installation/,
    ],
    [
      { access: "token", connection: "local" },
      { name: "local", url: "http://127.0.0.1:1", accessMode: "local" },
      /already saved; install never replaces/,
    ],
  ] as const) {
    const f = await tarballSetup(t);
    const cli = new FakeCli();
    cli.saved = saved as SavedSelection;
    const before = tree(f.home);
    const result = await f.run(first, cli);
    assert.equal(result.code, 1);
    const report = JSON.parse(result.stderr);
    assert.equal(report.stage, "preflight");
    assert.match(report.error, pattern);
    assert.deepEqual(cli.prompts, []);
    assert.deepEqual(f.launchd.requests, []);
    assert.deepEqual(f.launchd.mutations(), []);
    assert.deepEqual(tree(f.home), before);
  }
});

test("install creates the auth file from the password when it is missing", async (t) => {
  const f = await tarballSetup(t, { auth: false });
  f.launchd.password = "new-password";
  const cli = new FakeCli();
  cli.password = "new-password";
  const result = await f.run({}, cli);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(cli.prompts, ["New operator password: "]);
  assert.equal(statSync(f.authFile).mode & 0o777, 0o600);
  const auth = await OperatorAuth.open({
    authFile: f.authFile,
    origin: "http://127.0.0.1:8787",
  });
  try {
    assert.ok(
      await auth.authenticate(auth.createAnonymousSession().id, "new-password"),
    );
  } finally {
    auth.close();
  }
  assert.equal(JSON.parse(result.stdout).connection, "local");
});

test("a missing auth file without a usable password refuses before anything changes", async (t) => {
  for (const arrange of [
    (cli: FakeCli) => {
      cli.interactive = false;
    },
    (cli: FakeCli) => {
      cli.password = undefined;
    },
    (cli: FakeCli) => {
      cli.password = "";
    },
  ]) {
    const f = await tarballSetup(t, { auth: false });
    const cli = new FakeCli();
    arrange(cli);
    const before = tree(f.home);
    const result = await f.run({}, cli);
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.stderr).stage, "preflight");
    assert.deepEqual(f.launchd.mutations(), []);
    assert.deepEqual(tree(f.home), before);
    assert.equal(existsSync(f.authFile), false);
  }
});

test("tarball install keeps every refusal and creates nothing for the cheap ones", async (t) => {
  const cases: [
    string,
    (f: Awaited<ReturnType<typeof tarballSetup>>) => unknown,
    RegExp,
  ][] = [
    [
      "label already loaded",
      (f) => f.launchd.jobs.set(f.options.label, { path: "/x", pid: 1 }),
      /already loaded/,
    ],
    [
      "existing record",
      (f) => {
        mkdirSync(join(f.stateDir, "launchd"), { mode: 0o700 });
        writeFileSync(f.recordPath, "{}");
      },
      /already installed/,
    ],
    ["tarball is not a file", (f) => rmSync(f.tarball), /not a readable file/],
  ];
  for (const [name, arrange, reason] of cases) {
    const f = await tarballSetup(t);
    arrange(f);
    const before = tree(f.home);
    const result = await f.run();
    assert.equal(result.code, 1, name);
    const report = JSON.parse(result.stderr);
    assert.equal(report.stage, "preflight", name);
    assert.match(report.error, reason, name);
    assert.deepEqual(f.launchd.mutations(), [], name);
    assert.deepEqual(tree(f.home), before, name);
    assert.deepEqual(result.cli.prompts, [], name);
  }
  const f = await tarballSetup(t);
  const busy = createServer().listen(f.options.port, "127.0.0.1");
  await new Promise((done) => busy.once("listening", done));
  try {
    const before = tree(f.home);
    const result = await f.run();
    assert.equal(result.code, 1);
    assert.match(JSON.parse(result.stderr).error, /in use/);
    assert.deepEqual(tree(f.home), before);
  } finally {
    await new Promise((done) => busy.close(done));
  }
});

test("an existing version directory is reused when its manifest matches and refused otherwise", async (t) => {
  const same = await setup(t);
  writeFileSync(join(same.releaseA, "marker"), "kept");
  const reused = await installService(
    same.options,
    same.releaseA,
    same.launchd.host(),
    capture().io,
    {
      tarball: tarballOf(dirname(same.home), "0.1.0"),
      cli: new FakeCli(),
      connection: "local",
      open: false,
    },
  );
  assert.equal(reused, 0);
  assert.equal(readFileSync(join(same.releaseA, "marker"), "utf8"), "kept");
  assert.deepEqual(readdirSync(join(same.stateDir, "versions")), ["0.1.0"]);

  const other = await setup(t);
  const before = tree(join(other.stateDir, "versions"));
  const { out, io } = capture();
  const code = await installService(
    other.options,
    other.releaseA,
    other.launchd.host(),
    io,
    {
      tarball: tarballOf(dirname(other.home), "0.1.0", "different"),
      cli: new FakeCli(),
      connection: "local",
      open: false,
    },
  );
  assert.equal(code, 1);
  const report = JSON.parse(out.stderr);
  assert.equal(report.stage, "unpack");
  assert.equal(report.jobStopped, null);
  assert.match(report.error, /already holds a different release/);
  assert.deepEqual(tree(join(other.stateDir, "versions")), before);
  assert.deepEqual(other.launchd.mutations(), []);
});

test("a wrong password, cancelled prompt or failed store leaves the service installed with the manual login line", async (t) => {
  const login = (f: { origin: string }) =>
    `cab auth login --connection local --url ${f.origin}`;
  const settled = async (
    f: Awaited<ReturnType<typeof tarballSetup>>,
    result: Awaited<ReturnType<typeof f.run>>,
  ) => {
    assert.equal(result.code, 0, result.stderr);
    assert.equal(existsSync(f.recordPath), true);
    assert.equal(existsSync(f.activation), true);
    assert.deepEqual(f.launchd.mutations(), [
      ["bootstrap", `gui/${UID}`, f.activation],
    ]);
    assert.equal(JSON.parse(result.stdout).connection, null);
    assert.ok(result.stderr.includes(login(f)));
    assert.ok(result.stderr.includes("Then run: cab doctor"));
    assert.deepEqual(
      result.cli.calls.filter((c) => c.startsWith("doctor")),
      [],
    );
  };

  let f = await tarballSetup(t);
  f.launchd.password = "other-password";
  await settled(f, await f.run());
  assert.deepEqual(
    f.launchd.requests.map(({ path }) => path),
    ["/api/operator/session", "/api/operator/login"],
  );

  f = await tarballSetup(t);
  const cancelled = new FakeCli();
  cancelled.password = undefined;
  await settled(f, await f.run({}, cancelled));
  assert.deepEqual(f.launchd.requests, []);

  f = await tarballSetup(t);
  const failing = new FakeCli();
  failing.failLogin = true;
  await settled(f, await f.run({}, failing));
  const revokes = f.launchd.requests.filter(({ path }) =>
    path.endsWith("/revoke"),
  );
  assert.equal(revokes.length, 1);
  assert.equal(
    revokes[0]?.path,
    "/api/operator/credentials/11111111-1111-4111-8111-111111111111/revoke",
  );
  assert.equal(f.launchd.requests.at(-1)?.path, "/api/operator/logout");
});

test("an unconfirmed revoke or logout is reported in the result and on stderr, and the install still succeeds", async (t) => {
  const f = await tarballSetup(t);
  f.launchd.revokeStatus = 500;
  f.launchd.logoutStatus = 500;
  const failing = new FakeCli();
  failing.failLogin = true;
  const result = await f.run({}, failing);
  assert.equal(result.code, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.connection, null);
  assert.equal(output.credentialActive, true);
  assert.equal(output.sessionOpen, true);
  assert.match(
    result.stderr,
    /The credential "install · test-host" may still be active; revoke it in Settings → CLI credentials\./,
  );
  assert.match(result.stderr, /could not be closed/);
  assert.equal(existsSync(f.recordPath), true);
  // The revoke is tried twice.
  assert.equal(
    f.launchd.requests.filter(({ path }) => path.endsWith("/revoke")).length,
    2,
  );

  const clean = await tarballSetup(t);
  const ok = await clean.run();
  assert.equal(JSON.parse(ok.stdout).credentialActive, false);
  assert.equal(JSON.parse(ok.stdout).sessionOpen, false);
});

test("a doctor that never answers is abandoned on its bound and the URL is still printed and opened", async (t) => {
  const f = await tarballSetup(t);
  const cli = new FakeCli();
  cli.doctorHangs = true;
  t.after(() => cli.releaseDoctor());
  const result = await f.run({}, cli);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, new RegExp(`Open ${f.origin}/`));
  assert.deepEqual(f.launchd.opened, [`${f.origin}/`]);
});

test("an interrupt while signing in leaves the service installed", async (t) => {
  const f = await tarballSetup(t);
  const interrupt = new AbortController();
  f.launchd.onApi = (path) => {
    if (path === "/api/operator/login") interrupt.abort();
  };
  const result = await f.run({}, new FakeCli(), interrupt.signal);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(f.launchd.mutations(), [
    ["bootstrap", `gui/${UID}`, f.activation],
  ]);
  assert.equal(existsSync(f.recordPath), true);
  assert.equal(JSON.parse(result.stdout).connection, null);
  assert.deepEqual(result.cli.calls, []);
  assert.deepEqual(f.launchd.opened, []);
});

test("--no-open skips the browser and --token-file reaches the CLI login", async (t) => {
  const f = await tarballSetup(t);
  const tokenFile = join(dirname(f.home), "install.token");
  const result = await f.run({ open: false, tokenFile });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(f.launchd.opened, []);
  assert.deepEqual(result.cli.logins, [["local", f.origin, TOKEN, tokenFile]]);
});

test("upgrade never signs in or mints a credential", async (t) => {
  const f = await tarballSetup(t, { data: true });
  assert.equal((await f.run()).code, 0);
  f.launchd.requests = [];
  f.launchd.clock += 60_000;
  const releaseB = release(f.stateDir, "0.2.0");
  const code = await upgradeService(
    { ...f.options, port: 1 },
    releaseB,
    {
      origin: async () => f.origin,
      readiness: async () => [{ id: "codex-login", status: "pass" }],
    },
    f.launchd.host(),
    capture().io,
  );
  assert.equal(code, 0);
  assert.deepEqual(f.launchd.requests, []);
});

test("install accepts a tarball, a connection, a token file and --no-open; other commands do not", async (t) => {
  const f = await setup(t);
  const fake = new FakeLaunchd(f.snapshots, f.options.daemonsDir);
  const { io } = capture();
  const deps = { env: { HOME: f.home }, ...io } as unknown as CliDeps;
  const unused = (): OperatorConnection => {
    throw new Error("unused");
  };
  const run = (...argv: string[]) =>
    serviceCommand(argv, deps, unused, () => fake.host());
  for (const argv of [
    ["install", "a.tgz", "b.tgz"],
    ["install", "--connection", "bad name"],
    ["upgrade", f.releaseA, "--token-file", "x"],
    ["upgrade", f.releaseA, "--no-open"],
    ["uninstall", "--token-file", "x"],
    ["uninstall", "--no-open"],
    ["uninstall", "--connection", "x"],
  ])
    assert.equal(await run(...argv), 2, argv.join(" "));
  // Accepted: it then refuses the missing tarball before touching launchd.
  assert.equal(
    await run(
      "install",
      join(f.home, "missing.tar.gz"),
      "--connection",
      "live",
      "--token-file",
      join(f.home, "token"),
      "--no-open",
      "--label",
      f.options.label,
    ),
    1,
  );
  assert.deepEqual(fake.mutations(), []);
});

test("a first install with no state directory creates it and still holds the lock", async (t) => {
  const f = await tarballSetup(t, { auth: false });
  rmSync(f.stateDir, { recursive: true });
  const lock = join(f.stateDir, `.${f.options.label}.lock`);
  let lockedAtBootstrap = false;
  f.launchd.onBootstrap = () => {
    lockedAtBootstrap = existsSync(lock);
  };
  const cli = new FakeCli();
  f.launchd.password = "test-password";
  const result = await f.run({}, cli);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(lockedAtBootstrap, true);
  assert.equal(existsSync(lock), false);
  assert.equal(statSync(f.stateDir).mode & 0o777, 0o700);
  assert.equal(statSync(f.authFile).mode & 0o777, 0o600);
});

test("an interrupt during the tarball extraction stops before the auth file, the LaunchAgent or any launchd change", async (t) => {
  for (const extracted of [false, true]) {
    const f = await tarballSetup(t, { auth: false });
    const interrupt = new AbortController();
    const real = f.launchd.host().extract;
    // `false` is tar killed by the signal; `true` is tar finishing just as the interrupt lands.
    f.launchd.overrides.extract = async (tarball, dir, signal) => {
      assert.equal(signal, interrupt.signal);
      if (extracted) await real(tarball, dir);
      interrupt.abort();
      return extracted;
    };
    const result = await f.run({}, new FakeCli(), interrupt.signal);
    assert.equal(result.code, 1, String(extracted));
    const report = JSON.parse(result.stderr);
    assert.equal(report.stage, "unpack");
    assert.equal(report.error, "interrupted");
    assert.equal(existsSync(f.authFile), false);
    assert.equal(existsSync(f.activation), false);
    assert.equal(existsSync(f.recordPath), false);
    assert.deepEqual(f.launchd.mutations(), []);
    assert.deepEqual(readdirSync(join(f.stateDir, "versions")), []);
    assert.deepEqual(f.launchd.requests, []);
  }
});

test("the default tar extraction is killed when its signal aborts", {
  skip: processIdentityDenied(),
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "cab-extract-"));
  // tar blocks opening a FIFO that has no writer, standing in for a long extraction.
  const fifo = join(root, "release.tar.gz");
  execFileSync("mkfifo", [fifo]);
  const destination = join(root, "out");
  mkdirSync(destination);
  // Only this process's own child counts: GNU tar forks a helper that the abort cannot reach,
  // which is released below.
  const running = () =>
    execFileSync(
      "ps",
      ["-A", "-ww", "-o", "pid=", "-o", "ppid=", "-o", "args="],
      {
        encoding: "utf8",
      },
    )
      .split("\n")
      .some((line) => {
        const [, parent] = line.trim().split(/\s+/);
        return Number(parent) === process.pid && line.includes(fifo);
      });
  t.after(() => {
    // Release a blocked GNU helper first, then remove the directory.
    try {
      closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
    } catch {
      // No reader is waiting.
    }
    rmSync(root, { recursive: true, force: true });
  });
  const interrupt = new AbortController();
  const extraction = defaultServiceHost().extract(
    fifo,
    destination,
    interrupt.signal,
  );
  const deadline = Date.now() + 5000;
  while (!running() && Date.now() < deadline)
    await new Promise((done) => setTimeout(done, 25));
  assert.equal(running(), true, "tar started");
  const started = Date.now();
  interrupt.abort();
  assert.equal(await extraction, false);
  assert.ok(Date.now() - started < 5000, "returns promptly");
  while (running() && Date.now() < deadline + 5000)
    await new Promise((done) => setTimeout(done, 25));
  assert.equal(running(), false, "tar was terminated");
  assert.deepEqual(readdirSync(destination), []);
});

test("an interrupt before or during the password prompt stops the install before it changes anything", async (t) => {
  for (const when of ["before", "during"] as const) {
    const f = await tarballSetup(t, { auth: false });
    const interrupt = new AbortController();
    const cli = new FakeCli();
    if (when === "before") interrupt.abort();
    else {
      cli.hang = true;
      cli.onPrompt = () => interrupt.abort();
    }
    const before = tree(f.home);
    const result = await f.run({}, cli, interrupt.signal);
    assert.equal(result.code, 1, when);
    const report = JSON.parse(result.stderr);
    assert.equal(report.stage, "preflight", when);
    assert.equal(report.error, "interrupted", when);
    assert.deepEqual(
      cli.prompts,
      when === "before" ? [] : ["New operator password: "],
    );
    assert.equal(existsSync(f.authFile), false, when);
    assert.deepEqual(f.launchd.mutations(), [], when);
    assert.deepEqual(tree(f.home), before, when);
    assert.equal(
      existsSync(join(f.stateDir, `.${f.options.label}.lock`)),
      false,
      when,
    );
  }
});

test("a tarball with an incomplete release is refused before publishing, and a rerun with a good one succeeds", async (t) => {
  for (const omit of ["node/bin/node", "dist/src/standalone/cli.js"]) {
    const f = await tarballSetup(t);
    const bad = tarballOf(dirname(f.home), "0.1.0", undefined, omit);
    const refused = await f.run({ tarball: bad });
    assert.equal(refused.code, 1, omit);
    const report = JSON.parse(refused.stderr);
    assert.equal(report.stage, "unpack", omit);
    assert.match(report.error, /incomplete/, omit);
    assert.deepEqual(readdirSync(join(f.stateDir, "versions")), [], omit);
    assert.deepEqual(f.launchd.mutations(), [], omit);
    const retried = await f.run();
    assert.equal(retried.code, 0, retried.stderr);
    assert.deepEqual(readdirSync(join(f.stateDir, "versions")), ["0.1.0"]);
  }
});

test("an incomplete or empty version directory is replaced, a complete different one is not", async (t) => {
  for (const damage of ["missing node", "empty"]) {
    const f = await tarballSetup(t);
    const target = join(f.stateDir, "versions", "0.1.0");
    release(f.stateDir, "0.1.0");
    if (damage === "empty") {
      rmSync(target, { recursive: true });
      mkdirSync(target);
    } else rmSync(join(target, "node", "bin", "node"));
    const result = await f.run();
    assert.equal(result.code, 0, `${damage}: ${result.stderr}`);
    assert.ok(existsSync(join(target, "node", "bin", "node")), damage);
    assert.deepEqual(readdirSync(join(f.stateDir, "versions")), ["0.1.0"]);
  }
});

test("a symlinked versions directory is refused before anything is extracted", async (t) => {
  const f = await tarballSetup(t);
  const elsewhere = join(dirname(f.home), "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(f.stateDir, "versions"));
  const result = await f.run();
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.stderr).stage, "unpack");
  assert.deepEqual(readdirSync(elsewhere), []);
  assert.deepEqual(f.launchd.mutations(), []);
});

test("a staging directory left by a dead install is swept, a live one is kept", async (t) => {
  const f = await tarballSetup(t);
  const versions = join(f.stateDir, "versions");
  mkdirSync(versions, { recursive: true });
  const dead = spawnSync("true").pid;
  mkdirSync(join(versions, `.staging-${dead}-abc`));
  mkdirSync(join(versions, `.staging-${process.pid}-abc`));
  assert.equal((await f.run()).code, 0);
  assert.deepEqual(
    readdirSync(versions).sort(),
    ["0.1.0", `.staging-${process.pid}-abc`].sort(),
  );
});

test("a token file that already exists is refused before anything changes or any credential is minted", async (t) => {
  for (const tokenFile of [
    (f: { home: string }) => f.home,
    (f: { home: string }) => join(f.home, "missing", "token"),
  ]) {
    const f = await tarballSetup(t);
    const before = tree(f.home);
    const result = await f.run({ tokenFile: tokenFile(f) });
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.stderr).stage, "preflight");
    assert.deepEqual(f.launchd.requests, []);
    assert.deepEqual(f.launchd.mutations(), []);
    assert.deepEqual(tree(f.home), before);
  }
});

/** A path as the printed sudo steps quote it: bare when plain, else single-quoted. */
const quoted = (path: string) =>
  /^[\w@%+=:,./-]+$/.test(path) ? path : `'${path}'`;
const ROOT_MESSAGE =
  "cab does not run as root; run it as the account that owns the service";

type Fixture = Awaited<ReturnType<typeof setup>>;

/**
 * The install record a LaunchDaemon from an earlier release left, written as that release did;
 * `job` and `plist` add its loaded system job and its installed plist.
 */
function storedDaemon(f: Fixture, { job = false, plist = false } = {}) {
  const { label, port, logDir } = f.options;
  mkdirSync(dirname(f.staged), { recursive: true, mode: 0o700 });
  writeFileSync(f.staged, "<plist/>\n", { mode: 0o600 });
  const prefix = join(logDir, `${label}.0.1.0.20261014T120000Z`);
  writeFileSync(
    f.recordPath,
    JSON.stringify({
      schema: "cab.service/v1",
      mode: "daemon",
      label,
      version: "0.1.0",
      plistSha256: sha256(f.staged),
      configuration: {
        label,
        nodePath: join(f.releaseA, "node", "bin", "node"),
        cliPath: join(f.releaseA, "dist", "src", "standalone", "cli.js"),
        dataDirectory: join(f.stateDir, "data"),
        authFile: f.authFile,
        origin: `http://127.0.0.1:${port}`,
        port,
        stdoutPath: `${prefix}.out.log`,
        stderrPath: `${prefix}.err.log`,
        userName: "operator",
        home: f.home,
      },
      observed: {
        processes: [
          { processId: "5000", processStartedAt: "start-0", bootId: "boot-1" },
        ],
        unidentified: false,
        identified: true,
      },
    }),
    { mode: 0o600 },
  );
  if (plist) {
    copyFileSync(f.staged, f.installed);
    chmodSync(f.installed, 0o644);
  }
  if (job) f.launchd.systemJobs.set(label, { path: f.installed, pid: 5000 });
}

/** What the operator's `bootout` and `rm` leave: no job and no plist. */
function runSudoUninstallSteps(f: Fixture) {
  f.launchd.systemJobs.clear();
  rmSync(f.installed, { force: true });
}

const stateTrees = (f: Fixture) =>
  [f.stateDir, f.options.agentsDir, f.options.daemonsDir].map(tree);

/** The steps every LaunchDaemon refusal prints, for the fixture's paths and default options. */
const removalSteps = (f: Fixture) => [
  `sudo /bin/launchctl bootout system/${f.options.label}`,
  `sudo /bin/rm -f ${quoted(f.installed)}`,
  "cab service uninstall",
  "cab service install",
];

test("--mode is a usage error for every lifecycle command", async (t) => {
  const f = await setup(t);
  const { out, io } = capture();
  const deps = { env: { HOME: f.home }, ...io } as unknown as CliDeps;
  const unused = (): OperatorConnection => {
    throw new Error("unused");
  };
  for (const argv of [
    ["install", "--mode", "daemon"],
    ["install", "--mode", "agent"],
    ["upgrade", f.releaseA, "--mode", "agent"],
    ["uninstall", "--mode", "daemon"],
    ["init-auth", "--mode", "daemon"],
  ]) {
    out.stderr = "";
    assert.equal(
      await serviceCommand(argv, deps, unused, () => f.launchd.host()),
      2,
      argv.join(" "),
    );
    assert.match(out.stderr, /Usage:\n {2}service install/, argv.join(" "));
  }
  assert.deepEqual(f.launchd.calls, []);
  assert.equal(existsSync(f.recordPath), false);
  assert.doesNotMatch(SERVICE_USAGE, /--mode/);
});

test("install refuses a LaunchDaemon from an earlier release with the steps that remove it, before changing anything", async (t) => {
  // A record alone needs only the cab steps; a job and plist need their sudo steps first.
  for (const [present, skipped] of [
    [{}, 2],
    [{ job: true, plist: true }, 0],
  ] as const) {
    const f = await setup(t);
    storedDaemon(f, present);
    const bytes = readFileSync(f.recordPath);
    const result = await f.install();
    assert.equal(result.code, 1);
    const { error, stage } = JSON.parse(result.stderr);
    assert.equal(stage, "preflight");
    assert.match(error, /LaunchDaemon install from an earlier release/);
    assert.ok(
      error.endsWith(`: ${removalSteps(f).slice(skipped).join("; ")}`),
      error,
    );
    assert.deepEqual(readFileSync(f.recordPath), bytes);
    assert.equal(existsSync(f.activation), false);
    assert.deepEqual(f.launchd.mutations(), []);
  }
  // A job or plist alone, without its record, is refused the same way.
  for (const [arrange, step] of [
    [
      (f: Fixture) =>
        f.launchd.systemJobs.set(f.options.label, {
          path: f.installed,
          pid: 7,
        }),
      /: sudo \/bin\/launchctl bootout system\/[^;]*; cab service uninstall/,
    ],
    [
      (f: Fixture) => writeFileSync(f.installed, "<plist/>"),
      /: sudo \/bin\/rm -f [^;]*; cab service uninstall/,
    ],
  ] as const) {
    const f = await setup(t);
    arrange(f);
    const result = await f.install();
    assert.equal(result.code, 1);
    assert.match(JSON.parse(result.stderr).error, step);
    assert.equal(existsSync(f.recordPath), false);
    assert.deepEqual(f.launchd.mutations(), []);
  }
});

test("install and uninstall steps repeat the service options the command was given", async (t) => {
  const f = await setup(t);
  storedDaemon(f);
  const { out, io } = capture();
  const deps = { env: { HOME: f.home }, ...io } as unknown as CliDeps;
  // A tarball skips the release check, so the refusal is the LaunchDaemon's.
  const tarball = join(f.home, "release.tgz");
  writeFileSync(tarball, "");
  const code = await serviceCommand(
    ["install", tarball, "--state-dir", f.stateDir, "--label", f.options.label],
    deps,
    () => {
      throw new Error("unused");
    },
    () => f.launchd.host(),
  );
  assert.equal(code, 1);
  const options = `--state-dir ${quoted(f.stateDir)} --label ${f.options.label}`;
  const { error } = JSON.parse(out.stderr);
  assert.ok(error.includes(`cab service uninstall ${options}`), error);
  assert.ok(error.includes(`cab service install ${options}`), error);
});

test("upgrade refuses a LaunchDaemon from an earlier release before stopping anything", async (t) => {
  const f = await setup(t, true);
  storedDaemon(f, { job: true, plist: true });
  const releaseB = release(f.stateDir, "0.2.0");
  const reads: string[] = [];
  const connection: OperatorConnection = {
    origin: async () => {
      reads.push("origin");
      return "http://127.0.0.1:1";
    },
    readiness: async () => {
      reads.push("readiness");
      return [];
    },
  };
  const bytes = readFileSync(f.recordPath);
  const { out, io } = capture();
  const code = await upgradeService(
    f.options,
    releaseB,
    connection,
    f.launchd.host(),
    io,
  );
  assert.equal(code, 1);
  const report = JSON.parse(out.stderr);
  assert.equal(report.stage, "preflight");
  assert.equal(report.jobStopped, null);
  for (const step of removalSteps(f))
    assert.ok(report.error.includes(step), step);
  assert.deepEqual(f.launchd.mutations(), []);
  assert.deepEqual(reads, []);
  assert.deepEqual(readdirSync(f.snapshots), []);
  assert.deepEqual(readFileSync(f.recordPath), bytes);
  assert.equal(f.launchd.systemJobs.size, 1);
});

test("uninstall of a LaunchDaemon prints the steps until its job, plist and port are gone, then clears its record", async (t) => {
  const f = await setup(t);
  storedDaemon(f, { job: true, plist: true });
  const pending = await f.uninstall();
  assert.equal(pending.code, 0, pending.stderr);
  assert.deepEqual(JSON.parse(pending.stdout), {
    ok: true,
    operation: "uninstall",
    mode: "daemon",
    label: f.options.label,
    installed: true,
    complete: false,
    steps: removalSteps(f),
  });
  for (const step of removalSteps(f)) assert.ok(pending.stderr.includes(step));
  assert.equal(existsSync(f.recordPath), true);
  assert.deepEqual(f.launchd.mutations(), []);

  // Only the step for what remains is printed.
  f.launchd.systemJobs.clear();
  assert.deepEqual(
    JSON.parse((await f.uninstall()).stdout).steps,
    removalSteps(f).slice(1),
  );

  runSudoUninstallSteps(f);
  const server = createServer().listen(f.options.port, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  try {
    const busy = await f.uninstall();
    assert.equal(busy.code, 1);
    assert.match(
      JSON.parse(busy.stderr).error,
      new RegExp(`Port ${f.options.port} .* still in use`),
    );
    assert.equal(existsSync(f.recordPath), true);
  } finally {
    await new Promise((done) => server.close(done));
  }

  const done = await f.uninstall();
  assert.equal(done.code, 0, done.stderr);
  const report = JSON.parse(done.stdout);
  assert.equal(report.complete, true);
  assert.equal(report.steps, undefined);
  assert.ok(done.stderr.includes("cab service install"));
  assert.equal(existsSync(f.recordPath), false);
  assert.equal(existsSync(f.staged), false);
  assert.deepEqual(f.launchd.mutations(), []);

  const agent = await f.install();
  assert.equal(agent.code, 0, agent.stderr);
  assert.equal(f.record().mode, "agent");
  assert.deepEqual(f.launchd.mutations(), [
    ["bootstrap", `gui/${UID}`, f.activation],
  ]);
});

test("uninstall refuses a LaunchDaemon job or plist that has no record", async (t) => {
  const cases: [string, (f: Fixture) => unknown][] = [
    [
      "a system job without a record",
      (f) =>
        f.launchd.systemJobs.set(f.options.label, {
          path: f.installed,
          pid: 7,
        }),
    ],
    [
      "a daemons directory plist without a record",
      (f) => writeFileSync(f.installed, "<plist/>"),
    ],
  ];
  for (const [name, arrange] of cases) {
    const f = await setup(t);
    arrange(f);
    const before = stateTrees(f);
    const jobs = f.launchd.systemJobs.size;
    const result = await f.uninstall();
    assert.equal(result.code, 1, name);
    assert.match(
      JSON.parse(result.stderr).error,
      /not created by this installation/,
    );
    assert.deepEqual(stateTrees(f), before, name);
    assert.equal(f.launchd.systemJobs.size, jobs, name);
    assert.deepEqual(f.launchd.mutations(), [], name);
  }
});

test("root refusal changes nothing", async (t) => {
  const f = await setup(t);
  f.launchd.overrides = { isRoot: () => true };
  const before = stateTrees(f);
  const unused: OperatorConnection = {
    origin: async () => {
      throw new Error("unused");
    },
    readiness: async () => {
      throw new Error("unused");
    },
  };
  const fresh = { ...f.options, stateDir: join(f.home, "fresh state") };
  const tarball = join(f.home, "release.tgz");
  writeFileSync(tarball, "");
  const runs: [
    string,
    (io: ReturnType<typeof capture>["io"]) => Promise<number>,
  ][] = [
    [
      "install",
      (io) => installService(f.options, f.releaseA, f.launchd.host(), io),
    ],
    [
      "install of a tarball into a new state directory",
      (io) =>
        installService(fresh, f.releaseA, f.launchd.host(), io, {
          tarball,
          connection: "local",
          open: false,
        }),
    ],
    [
      "upgrade",
      (io) =>
        upgradeService(f.options, f.releaseA, unused, f.launchd.host(), io),
    ],
    ["uninstall", (io) => uninstallService(f.options, f.launchd.host(), io)],
  ];
  for (const [name, run] of runs) {
    const { out, io } = capture();
    assert.equal(await run(io), 1, name);
    const report = JSON.parse(out.stderr);
    assert.equal(report.ok, false, name);
    assert.equal(report.stage, "preflight", name);
    assert.equal(report.error, ROOT_MESSAGE, name);
    assert.equal(report.jobStopped, null, name);
    assert.equal(out.stderr.includes(f.home), false, name);
  }
  assert.deepEqual(f.launchd.calls, []);
  assert.deepEqual(stateTrees(f), before);
  assert.equal(existsSync(fresh.stateDir), false);
});

test("a stored LaunchDaemon record still parses, a record without mode is an agent, and mismatched daemon fields are invalid", async (t) => {
  const olderReader = z
    .object({
      schema: z.literal("cab.service/v1"),
      label: z.string(),
      version: z.string(),
      plistSha256: z.string(),
      configuration: z
        .object({
          label: z.string(),
          nodePath: z.string(),
          cliPath: z.string(),
          dataDirectory: z.string(),
          authFile: z.string(),
          origin: z.string(),
          port: z.number(),
          stdoutPath: z.string(),
          stderrPath: z.string(),
        })
        .strict(),
    })
    .strict();
  const f = await setup(t);
  assert.equal((await f.install()).code, 0);
  // An agent record is written with its mode, so an older CLI changes nothing.
  assert.equal(olderReader.safeParse(f.record()).success, false);
  const { mode: _mode, ...legacy } = f.record();
  writeFileSync(f.recordPath, JSON.stringify(legacy));
  assert.equal(olderReader.safeParse(legacy).success, true);
  const result = await f.uninstall();
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).mode, "agent");
  assert.equal(existsSync(f.activation), false);

  // A stored daemon record is recognised; without its account, or as an agent, it is invalid.
  storedDaemon(f);
  assert.equal(JSON.parse((await f.uninstall()).stdout).mode, "daemon");
  storedDaemon(f);
  const record = f.record();
  for (const broken of [
    {
      ...record,
      configuration: { ...record.configuration, userName: undefined },
    },
    { ...record, mode: "agent" },
  ]) {
    writeFileSync(f.recordPath, JSON.stringify(broken));
    const refused = await f.uninstall();
    assert.equal(refused.code, 1);
    assert.match(
      JSON.parse(refused.stderr).error,
      /install record .* is invalid/,
    );
  }
});

test("the service and init-auth refuse to run as root before starting or creating anything", async (t) => {
  const f = await setup(t);
  const root = new FakeLaunchd(f.snapshots, f.options.daemonsDir);
  root.overrides = { isRoot: () => true };
  const { out, io } = capture();
  // A terminal that has already ended, so a missing guard fails instead of waiting for a password.
  const tty = Object.assign(new PassThrough(), {
    isTTY: true,
  }) as unknown as NodeJS.ReadStream;
  tty.end();
  const deps = {
    env: { HOME: f.home },
    ...io,
    stdin: tty,
    stdout: { ...io.stdout, isTTY: true },
  } as unknown as CliDeps;
  const unused = (): OperatorConnection => {
    throw new Error("unused");
  };
  const authDir = join(f.home, "fresh-state", "auth");
  // No data directory: were a guard missing, the service would refuse its arguments and exit
  // at once rather than start.
  for (const argv of [
    ["serve"],
    ["operator"],
    ["init-auth", "--state-dir", join(f.home, "fresh-state")],
  ])
    assert.equal(
      await serviceCommand(argv, deps, unused, () => root.host()),
      1,
      argv.join(" "),
    );
  assert.equal(out.stderr.split(`${ROOT_MESSAGE}\n`).length - 1, 3);
  assert.equal(existsSync(authDir), false);
  assert.deepEqual(root.calls, []);
});

test("the default host treats an effective uid of 0 as root even when the real uid is not", () => {
  const original = process.geteuid;
  process.geteuid = () => 0;
  try {
    assert.equal(defaultServiceHost().isRoot(), true);
  } finally {
    process.geteuid = original as () => number;
  }
});

const NODE = realpathSync(process.execPath);

test("install from a global npm package stages it and binds the running Node.js", async (t) => {
  const npm = npmPackage(t);
  const f = await setup(t, false, { unpacked: false });
  const result = await installNpm(f, npm.root);
  assert.equal(result.code, 0, result.stderr);
  const stage = join(f.stateDir, "versions", "0.1.0");
  const manifest = JSON.parse(
    readFileSync(join(stage, "manifest.json"), "utf8"),
  );
  assert.equal(manifest.schema, "cab.npm-stage/v1");
  assert.equal(manifest.name, "@chrisbanes/cab");
  assert.equal(manifest.tree.algorithm, "cab-tree-sha256/v1");
  assert.deepEqual(programArguments(f.activation).slice(0, 2), [
    NODE,
    join(stage, "dist", "src", "standalone", "cli.js"),
  ]);
  assert.equal(f.record().configuration.nodePath, NODE);
  assert.deepEqual(f.launchd.mutations(), [
    ["bootstrap", `gui/${UID}`, f.activation],
  ]);
  // Production files only, symlinks kept as they are, and not the SDK's platform binary.
  assert.ok(existsSync(join(stage, "node_modules", "zod", "index.js")));
  assert.ok(existsSync(join(stage, "dist", "operator", "index.html")));
  assert.equal(
    readlinkSync(join(stage, "node_modules", ".bin-zod")),
    "../zod/index.js",
  );
  assert.ok(
    existsSync(join(stage, "node_modules/@anthropic-ai/claude-agent-sdk")),
  );
  assert.equal(
    existsSync(
      join(stage, "node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64"),
    ),
    false,
  );
  // The service runs from its copy: removing the package changes nothing it uses.
  rmSync(npm.root, { recursive: true });
  assert.ok(existsSync(join(stage, "dist", "src", "standalone", "cli.js")));
});

test("an npm install refuses an unusable --node before staging or touching launchd", async (t) => {
  const npm = npmPackage(t);
  const f = await setup(t, false, { unpacked: false });
  const plain = join(f.home, "not-executable");
  writeFileSync(plain, "#!/bin/sh\n", { mode: 0o644 });
  const odd = join(f.home, "odd-node");
  const old = join(f.home, "old-node");
  for (const path of [odd, old])
    writeFileSync(path, "#!/bin/sh\n", { mode: 0o755 });
  f.launchd.nodeVersions.set(realpathSync(odd), "v25.1.0");
  f.launchd.nodeVersions.set(realpathSync(old), "v22.9.0");
  for (const [node, message] of [
    [join(f.home, "missing"), /not an executable file/],
    ["relative/node", /must be an absolute path/],
    [plain, /not an executable file/],
    [
      odd,
      /even-numbered Node\.js release of at least 24; it reports v25\.1\.0/,
    ],
    [old, /at least 24; it reports v22\.9\.0/],
  ] as const) {
    const result = await installNpm(f, npm.root, { node });
    assert.equal(result.code, 1, node);
    assert.match(JSON.parse(result.stderr).error, message, node);
  }
  assert.equal(existsSync(join(f.stateDir, "versions")), false);
  assert.deepEqual(f.launchd.calls, []);
  assert.equal(existsSync(f.recordPath), false);

  // An explicit, valid runtime is bound as its real path.
  const link = join(f.home, "linked-node");
  symlinkSync(NODE, link);
  assert.equal((await installNpm(f, npm.root, { node: link })).code, 0);
  assert.equal(f.record().configuration.nodePath, NODE);
});

test("a root that is neither a release nor a global npm package is still refused", async (t) => {
  const f = await setup(t, false, { unpacked: false });
  const checkout = join(f.home, "checkout");
  mkdirSync(join(checkout, "dist", "src", "standalone"), { recursive: true });
  writeFileSync(
    join(checkout, "package.json"),
    JSON.stringify({ name: "@chrisbanes/cab", version: "0.1.0" }),
  );
  const result = await installNpm(f, checkout);
  assert.equal(result.code, 1);
  assert.match(
    JSON.parse(result.stderr).error,
    /must be an unpacked directory/,
  );
  assert.equal(
    existsSync(join(f.stateDir, "versions", "0.1.0", "manifest.json")),
    false,
  );
  assert.deepEqual(f.launchd.calls, []);
});

test("a staged npm version is reused when identical, refused when different and replaced when incomplete", async (t) => {
  const npm = npmPackage(t);
  const f = await setup(t, false, { unpacked: false });
  const manifestPath = join(f.stateDir, "versions", "0.1.0", "manifest.json");
  assert.equal((await installNpm(f, npm.root)).code, 0);
  const first = statSync(manifestPath).ino;
  assert.equal((await f.uninstall()).code, 0);
  assert.equal((await installNpm(f, npm.root)).code, 0);
  assert.equal(statSync(manifestPath).ino, first, "the same stage is reused");

  assert.equal((await f.uninstall()).code, 0);
  writeFileSync(join(npm.root, "dist", "src", "extra.js"), "// changed\n");
  const different = await installNpm(f, npm.root);
  assert.equal(different.code, 1);
  assert.match(
    JSON.parse(different.stderr).error,
    /already holds a different release/,
  );

  rmSync(
    join(
      f.stateDir,
      "versions",
      "0.1.0",
      "dist",
      "src",
      "standalone",
      "cli.js",
    ),
  );
  assert.equal((await installNpm(f, npm.root)).code, 0);
  assert.ok(
    existsSync(
      join(f.stateDir, "versions", "0.1.0", "dist", "src", "extra.js"),
    ),
  );
});

test("upgrade with no VERSION_DIR stages the running npm package, keeps the binding and runs the lifecycle in order", async (t) => {
  const f = await installed(t, undefined, npmPackage(t));
  const bound = f.record().configuration.nodePath;
  const result = await f.upgrade(f.releaseB, undefined, undefined, {
    implicit: true,
  });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(f.launchd.events, [
    "readiness",
    "bootout",
    "exited",
    "bootstrap snapshots=0",
    "readiness",
  ]);
  const stage = join(f.stateDir, "versions", "0.2.0");
  assert.equal(result.report.version, "0.2.0");
  assert.equal(f.record().configuration.nodePath, bound);
  assert.equal(
    f.record().configuration.cliPath,
    join(stage, "dist", "src", "standalone", "cli.js"),
  );
  assert.ok(
    existsSync(join(f.stateDir, "versions", "0.1.0")),
    "the old stage stays",
  );
});

test("upgrade --node re-binds an npm release at the same version", async (t) => {
  const npm = npmPackage(t);
  const f = await installed(t, undefined, npm);
  const other = join(f.home, "other-node");
  symlinkSync(NODE, other);
  const result = await f.upgrade(f.releaseB, undefined, undefined, {
    implicit: true,
    node: other,
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.record().configuration.nodePath, NODE);
  // The staged copy re-binds without staging again.
  const staged = join(f.stateDir, "versions", "0.2.0");
  const rebound = await f.upgrade(staged, undefined, undefined, { node: NODE });
  assert.equal(rebound.code, 0, rebound.stderr);
  // A recorded Node.js that has gone is reported, and --node is the way out.
  const gone = join(f.home, "gone-node");
  const second = await installed(t, undefined, npmPackage(t));
  const record = second.record();
  writeFileSync(
    second.recordPath,
    JSON.stringify({
      ...record,
      configuration: { ...record.configuration, nodePath: gone },
    }),
  );
  const stale = await second.upgrade(second.releaseB, undefined, undefined, {
    implicit: true,
  });
  assert.equal(stale.code, 1);
  assert.match(
    stale.report.error,
    /cab service upgrade STATE\/versions\/V --node PATH/,
  );
  assert.equal(stale.report.jobStopped, null);
  assert.deepEqual(second.launchd.events, []);
});

test("a package whose dependencies are not under it is not a global installation", async (t) => {
  const npm = npmPackage(t);
  const f = await setup(t, false, { unpacked: false });
  // A project-local or npx install: the dependencies sit beside the package.
  rmSync(join(npm.root, "node_modules", "zod"), { recursive: true });
  const result = await installNpm(f, npm.root);
  assert.equal(result.code, 1);
  assert.match(
    JSON.parse(result.stderr).error,
    /not a global npm installation/,
  );
  assert.deepEqual(f.launchd.calls, []);
  assert.equal(existsSync(join(f.stateDir, "versions")), false);
});

test("an npm upgrade that cannot stage leaves the old job running", async (t) => {
  const npm = npmPackage(t);
  const f = await installed(t, undefined, npm);
  rmSync(join(npm.root, "dist", "src", "standalone", "cli.js"));
  const result = await f.upgrade(f.releaseB, undefined, undefined, {
    implicit: true,
  });
  assert.equal(result.code, 1);
  assert.equal(result.report.stage, "preflight");
  assert.equal(result.report.jobStopped, null);
  assert.equal(f.launchd.jobs.size, 1);
  assert.deepEqual(f.launchd.mutations(), []);
  assert.equal(
    existsSync(join(f.stateDir, "versions", "0.2.0")),
    false,
    "no half-published stage",
  );
});

test("upgrade without VERSION_DIR refuses before stopping when it does not run from a global npm package", async (t) => {
  const f = await installed(t);
  const result = await f.upgrade(f.releaseA, undefined, undefined, {
    implicit: true,
  });
  assert.equal(result.code, 1);
  assert.match(result.report.error, /global npm installation/);
  assert.equal(result.report.jobStopped, null);
  assert.deepEqual(f.launchd.mutations(), []);
});

test("--node is refused for tarball releases", async (t) => {
  const f = await installed(t);
  const { io } = capture();
  const deps = { env: { HOME: f.home }, ...io } as unknown as CliDeps;
  const unused = (): OperatorConnection => {
    throw new Error("unused");
  };
  // A TARBALL always runs its bundled Node.js.
  assert.equal(
    await serviceCommand(
      ["install", join(f.home, "cab.tar.gz"), "--node", NODE],
      deps,
      unused,
      () => f.launchd.host(),
    ),
    2,
  );
  assert.equal(
    await serviceCommand(["uninstall", "--node", NODE], deps, unused, () =>
      f.launchd.host(),
    ),
    2,
  );
  const upgrade = await f.upgrade(f.releaseB, undefined, undefined, {
    node: NODE,
  });
  assert.equal(upgrade.code, 1);
  assert.match(upgrade.report.error, /--node applies only to an npm release/);
  assert.equal(upgrade.report.jobStopped, null);
  const other = await setup(t);
  const install = await installNpm(other, release(other.stateDir, "0.3.0"), {
    node: NODE,
  });
  assert.equal(install.code, 1);
  assert.match(
    JSON.parse(install.stderr).error,
    /applies only to an npm installation/,
  );
});

test("a staged npm package never replaces a complete tarball release of the same version", async (t) => {
  const npm = npmPackage(t);
  const f = await setup(t);
  const bundled = join(f.releaseA, "node", "bin", "node");
  const result = await installNpm(f, npm.root);
  assert.equal(result.code, 1);
  assert.match(
    JSON.parse(result.stderr).error,
    /already holds a different release/,
  );
  assert.ok(existsSync(bundled));
});

test("service configure persists a LAN address offline and reports restart required", async (t) => {
  const f = await setup(t);
  const installed = await f.install();
  assert.equal(installed.code, 0, installed.stderr);
  chmodSync(f.stateDir, 0o700);
  f.launchd.calls.length = 0;
  f.launchd.fetched.length = 0;
  const { out, io } = capture();
  const deps = { env: { HOME: f.home }, ...io } as unknown as CliDeps;
  const code = await serviceCommand(
    [
      "configure",
      "--state-dir",
      f.stateDir,
      "--label",
      f.options.label,
      "--lan-ip",
      "192.0.2.10",
    ],
    deps,
    () => {
      throw new Error("configure must not open a connection");
    },
    () => f.launchd.host(),
  );
  assert.equal(code, 0, out.stderr);
  const result = JSON.parse(out.stdout) as {
    restartRequired: boolean;
    settings: { lan: { address: string } };
  };
  assert.equal(result.restartRequired, true);
  assert.equal(result.settings.lan.address, "192.0.2.10");
  assert.deepEqual(f.launchd.calls, []);
  assert.deepEqual(f.launchd.fetched, []);
});

test("install applies explicit LAN settings before activation", async (t) => {
  const f = await setup(t);
  chmodSync(f.stateDir, 0o700);
  const { out, io } = capture();
  let settingsAtBootstrap: unknown;
  f.launchd.onBootstrap = () => {
    settingsAtBootstrap = JSON.parse(
      readFileSync(`${join(f.stateDir, "data")}.operator-network.json`, "utf8"),
    );
  };
  const first = {
    open: false,
    lan: {
      address: "192.0.2.10",
      origin: `http://lan.example.test:${f.options.port}`,
    },
  } as FirstRun;
  const code = await installService(
    f.options,
    f.releaseA,
    f.launchd.host(),
    io,
    first,
  );
  assert.equal(code, 0, out.stderr);
  assert.deepEqual(settingsAtBootstrap, {
    schema: "cab.operator-network/v1",
    lan: {
      address: "192.0.2.10",
      origin: `http://lan.example.test:${f.options.port}`,
    },
  });
});

test("offline configure shows, changes and disables saved settings without contacting the job", async (t) => {
  const f = await setup(t);
  assert.equal((await f.install()).code, 0);
  chmodSync(f.stateDir, 0o700);
  f.launchd.calls.length = 0;
  f.launchd.fetched.length = 0;
  const run = async (...args: string[]) => {
    const { out, io } = capture();
    const deps = { env: { HOME: f.home }, ...io } as unknown as CliDeps;
    const code = await serviceCommand(
      [
        "configure",
        "--state-dir",
        f.stateDir,
        "--label",
        f.options.label,
        ...args,
      ],
      deps,
      () => {
        throw new Error("unexpected credential access");
      },
      () => f.launchd.host(),
    );
    return { code, ...out };
  };
  const file = `${join(f.stateDir, "data")}.operator-network.json`;
  let r = await run();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).settings.lan, null);
  r = await run(
    "--lan-ip",
    "192.0.2.10",
    "--lan-origin",
    `http://cab.example.test:${f.options.port}`,
  );
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).lanOrigins, [
    `http://192.0.2.10:${f.options.port}`,
    `http://cab.example.test:${f.options.port}`,
  ]);
  r = await run("--lan-ip", "192.0.2.11");
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).settings.lan, {
    address: "192.0.2.11",
    origins: [`http://192.0.2.11:${f.options.port}`],
  });
  const before = readFileSync(file, "utf8");
  for (const args of [
    ["--lan-origin", `http://cab.example.test:${f.options.port}`],
    [
      "--lan-ip",
      "off",
      "--lan-origin",
      `http://cab.example.test:${f.options.port}`,
    ],
    ["--lan-ip", "127.0.0.1"],
    ["--port", "8787"],
    ["--state-dir", ""],
  ]) {
    assert.notEqual((await run(...args)).code, 0, args.join(" "));
    assert.equal(readFileSync(file, "utf8"), before);
  }
  const ip = `http://192.0.2.10:${f.options.port}`,
    a = `http://cab.test:${f.options.port}`,
    b = `http://other.test:${f.options.port}`;
  for (const [options, expected] of [
    [
      ["--lan-origin", a, "--lan-origin", b],
      [ip, a, b],
    ],
    [
      ["--lan-origin", ip, "--lan-origin", a],
      [ip, a],
    ],
    [
      ["--lan-origin", a, "--lan-origin", b, "--no-lan-ip-origin"],
      [a, b],
    ],
  ] as const) {
    r = await run("--lan-ip", "192.0.2.10", ...options);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).lanOrigins, expected);
    assert.deepEqual(JSON.parse(r.stdout).settings.lan.origins, expected);
  }
  const kept = readFileSync(file);
  for (const options of [
    ["--lan-ip", "192.0.2.11"],
    ["--lan-origin", a, "--lan-origin", a],
    ["--no-lan-ip-origin"],
    ["--lan-origin", ip, "--no-lan-ip-origin"],
    ["--lan-origin", ""],
    ["--lan-origin", a, "--no-lan-ip-origin", "--no-lan-ip-origin"],
  ]) {
    assert.notEqual((await run("--lan-ip", "192.0.2.10", ...options)).code, 0);
    assert.deepEqual(readFileSync(file), kept);
  }
  assert.equal((await run("--no-lan-ip-origin")).code, 2);
  assert.equal((await run("--lan-ip", "off", "--no-lan-ip-origin")).code, 2);
  assert.deepEqual(JSON.parse((await run()).stdout).lanOrigins, [a, b]);
  writeFileSync(file, "{broken");
  assert.equal((await run()).code, 1);
  writeFileSync(file, "{}");
  r = await run();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /malformed.*--lan-ip off/);
  r = await run("--lan-ip", "off");
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).settings.lan, null);
  assert.equal(JSON.parse(r.stdout).restartRequired, true);
  assert.deepEqual(f.launchd.calls, []);
  assert.deepEqual(f.launchd.fetched, []);
});

test("offline configure stores a wildcard only with hostname origins and warns of its exposure", async (t) => {
  const f = await setup(t);
  assert.equal((await f.install()).code, 0);
  chmodSync(f.stateDir, 0o700);
  const run = async (...args: string[]) => {
    const { out, io } = capture();
    const deps = { env: { HOME: f.home }, ...io } as unknown as CliDeps;
    const code = await serviceCommand(
      [
        "configure",
        "--state-dir",
        f.stateDir,
        "--label",
        f.options.label,
        ...args,
      ],
      deps,
      () => {
        throw new Error("unexpected credential access");
      },
      () => f.launchd.host(),
    );
    return { code, ...out };
  };
  const file = `${join(f.stateDir, "data")}.operator-network.json`;
  const host = `http://cab.local:${f.options.port}`;
  for (const extra of [[], ["--no-lan-ip-origin"]]) {
    const r = await run("--lan-ip", "any", "--lan-origin", host, ...extra);
    assert.equal(r.code, 0, r.stderr);
    const output = JSON.parse(r.stdout);
    assert.deepEqual(output.settings.lan, {
      address: "0.0.0.0",
      origins: [host],
    });
    assert.deepEqual(output.lanOrigins, [host]);
    assert.match(
      output.lanWarning,
      /every IPv4 interface, including VPN, Tailscale, container bridges and public Wi-Fi; its plain-HTTP login/,
    );
  }
  const saved = readFileSync(file, "utf8");
  assert.match(JSON.parse((await run()).stdout).lanWarning, /every IPv4/);
  for (const [args, code, error] of [
    [["--lan-ip", "any"], 1, /requires at least one hostname origin/],
    [
      ["--lan-ip", "0.0.0.0", "--lan-origin", host, "--no-lan-ip-origin"],
      2,
      /Usage/,
    ],
    [
      [
        "--lan-ip",
        "any",
        "--lan-origin",
        `http://192.0.2.10:${f.options.port}`,
      ],
      1,
      /accepts only hostname origins/,
    ],
    [
      ["--lan-ip", "any", "--lan-origin", host, "--lan-origin", host],
      2,
      /Usage/,
    ],
    [
      [
        "--lan-ip",
        "any",
        "--lan-origin",
        host,
        "--no-lan-ip-origin",
        "--no-lan-ip-origin",
      ],
      2,
      /Usage/,
    ],
  ] as const) {
    const r = await run(...args);
    assert.equal(r.code, code, args.join(" "));
    assert.match(r.stderr, error, args.join(" "));
    assert.equal(readFileSync(file, "utf8"), saved);
  }
  const r = await run("--lan-ip", "192.0.2.10");
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).lanWarning, undefined);
});

test("offline configure refuses an existing lifecycle lock without changing settings", async (t) => {
  const f = await setup(t);
  assert.equal((await f.install()).code, 0);
  chmodSync(f.stateDir, 0o700);
  const lock = join(f.stateDir, `.${f.options.label}.lock`);
  writeFileSync(lock, JSON.stringify({ pid: 99 }), { mode: 0o600 });
  const { out, io } = capture();
  const deps = { env: { HOME: f.home }, ...io } as unknown as CliDeps;
  const code = await serviceCommand(
    [
      "configure",
      "--state-dir",
      f.stateDir,
      "--label",
      f.options.label,
      "--lan-ip",
      "192.0.2.10",
    ],
    deps,
    () => {
      throw new Error("unexpected connection");
    },
    () => f.launchd.host(),
  );
  assert.equal(code, 1);
  assert.match(out.stderr, /Another service command holds/);
  assert.equal(
    existsSync(`${join(f.stateDir, "data")}.operator-network.json`),
    false,
  );
  assert.equal(existsSync(lock), true);
});

test("failed pre-activation install restores only its own network update", async (t) => {
  for (const scenario of ["absent", "malformed", "replaced"] as const) {
    const f = await setup(t);
    chmodSync(f.stateDir, 0o700);
    const path = `${join(f.stateDir, "data")}.operator-network.json`;
    const prior = Buffer.from([0x7b, 0xff, 0x7d]);
    if (scenario === "malformed") writeFileSync(path, prior, { mode: 0o600 });
    f.launchd.overrides.lint = async () => {
      if (scenario === "replaced") {
        const replacement = join(f.stateDir, "replacement");
        writeFileSync(replacement, "concurrent replacement", { mode: 0o600 });
        renameSync(replacement, path);
      }
      return false;
    };
    const { out, io } = capture();
    const code = await installService(
      f.options,
      f.releaseA,
      f.launchd.host(),
      io,
      { open: false, lan: null },
    );
    assert.equal(code, 1);
    if (scenario === "absent") assert.equal(existsSync(path), false);
    if (scenario === "malformed") assert.deepEqual(readFileSync(path), prior);
    if (scenario === "replaced") {
      assert.equal(readFileSync(path, "utf8"), "concurrent replacement");
      assert.match(out.stderr, /Network settings rollback failed/);
    }
  }
});

test("failed install after activation retains its network setting", async (t) => {
  const f = await setup(t);
  chmodSync(f.stateDir, 0o700);
  f.launchd.failBootstrap = true;
  const { io } = capture();
  assert.equal(
    await installService(f.options, f.releaseA, f.launchd.host(), io, {
      open: false,
      lan: { address: "192.0.2.10" },
    }),
    1,
  );
  assert.equal(
    JSON.parse(
      readFileSync(`${join(f.stateDir, "data")}.operator-network.json`, "utf8"),
    ).lan.address,
    "192.0.2.10",
  );
});

test("configure reports uncertain persistence after post-rename sync fails", async (t) => {
  const { open } = await import("node:fs/promises");
  const f = await setup(t);
  assert.equal((await f.install()).code, 0);
  chmodSync(f.stateDir, 0o700);
  const probe = await open(join(f.stateDir, "probe"), "w", 0o600);
  const prototype = Object.getPrototypeOf(probe) as typeof probe;
  const sync = prototype.sync;
  await probe.close();
  let calls = 0;
  const mocked = t.mock.method(
    prototype,
    "sync",
    async function (this: typeof probe) {
      if (++calls === 2) throw new Error("fixture directory sync");
      await sync.call(this);
    },
  );
  const { out, io } = capture();
  const deps = { env: { HOME: f.home }, ...io } as unknown as CliDeps;
  const code = await serviceCommand(
    [
      "configure",
      "--state-dir",
      f.stateDir,
      "--label",
      f.options.label,
      "--lan-ip",
      "192.0.2.10",
    ],
    deps,
    () => {
      throw new Error("unexpected connection");
    },
    () => f.launchd.host(),
  );
  mocked.mock.restore();
  assert.equal(code, 1);
  assert.match(
    out.stderr,
    /persistence is uncertain; inspect saved settings before retrying/,
  );
  assert.equal(
    JSON.parse(
      readFileSync(`${join(f.stateDir, "data")}.operator-network.json`, "utf8"),
    ).lan.address,
    "192.0.2.10",
  );
});

test("install CLI accepts LAN options and retains settings when reinstall omits them", async (t) => {
  const f = await tarballSetup(t);
  chmodSync(f.stateDir, 0o700);
  const { out, io } = capture();
  const deps = { env: { HOME: f.home }, ...io } as unknown as CliDeps;
  const args = [
    "install",
    f.tarball,
    "--state-dir",
    f.stateDir,
    "--log-dir",
    f.options.logDir,
    "--launch-agents-dir",
    f.options.agentsDir,
    "--label",
    f.options.label,
    "--port",
    String(f.options.port),
    "--no-open",
  ];
  const run = (...extra: string[]) =>
    serviceCommand(
      [...args, ...extra],
      deps,
      () => {
        throw new Error("unexpected connection");
      },
      () => f.launchd.host(),
    );
  assert.equal(
    await run(
      "--lan-ip",
      "192.0.2.10",
      "--lan-origin",
      `http://cab.example.test:${f.options.port}`,
      "--lan-origin",
      `http://other.test:${f.options.port}`,
    ),
    0,
    out.stderr,
  );
  const path = `${join(f.stateDir, "data")}.operator-network.json`;
  const saved = readFileSync(path);
  assert.equal(JSON.parse(saved.toString()).lan.address, "192.0.2.10");
  assert.equal(
    JSON.parse(saved.toString()).lan.origins[1],
    `http://cab.example.test:${f.options.port}`,
  );
  assert.equal((await f.uninstall()).code, 0);
  assert.deepEqual(readFileSync(path), saved);
  assert.deepEqual(JSON.parse(out.stdout).lanOrigins, [
    `http://192.0.2.10:${f.options.port}`,
    `http://cab.example.test:${f.options.port}`,
    `http://other.test:${f.options.port}`,
  ]);
  out.stdout = "";
  assert.equal(await run(), 0, out.stderr);
  assert.deepEqual(readFileSync(path), saved);
  assert.deepEqual(JSON.parse(out.stdout).lanOrigins, [
    `http://192.0.2.10:${f.options.port}`,
    `http://cab.example.test:${f.options.port}`,
    `http://other.test:${f.options.port}`,
  ]);
  assert.equal((await f.uninstall()).code, 0);
  out.stdout = "";
  assert.equal(
    await run(
      "--lan-ip",
      "192.0.2.10",
      "--lan-origin",
      `http://cab.example.test:${f.options.port}`,
      "--lan-origin",
      `http://other.test:${f.options.port}`,
      "--no-lan-ip-origin",
    ),
    0,
    out.stderr,
  );
  assert.deepEqual(JSON.parse(out.stdout).lanOrigins, [
    `http://cab.example.test:${f.options.port}`,
    `http://other.test:${f.options.port}`,
  ]);
  assert.equal(JSON.parse(out.stdout).lanWarning, undefined);
  assert.equal((await f.uninstall()).code, 0);
  out.stdout = "";
  assert.equal(
    await run(
      "--lan-ip",
      "any",
      "--lan-origin",
      `http://cab.example.test:${f.options.port}`,
    ),
    0,
    out.stderr,
  );
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).lan, {
    address: "0.0.0.0",
    origins: [`http://cab.example.test:${f.options.port}`],
  });
  assert.deepEqual(JSON.parse(out.stdout).lanOrigins, [
    `http://cab.example.test:${f.options.port}`,
  ]);
  assert.match(JSON.parse(out.stdout).lanWarning, /every IPv4 interface/);
  assert.equal((await f.uninstall()).code, 0);
  out.stdout = "";
  assert.equal(await run(), 0, out.stderr);
  assert.match(JSON.parse(out.stdout).lanWarning, /plain-HTTP login/);
  assert.equal((await f.uninstall()).code, 0);
  out.stderr = "";
  assert.equal(await run("--lan-ip", "any"), 1);
  assert.match(out.stderr, /requires at least one hostname origin/);
  assert.equal(
    await run(
      "--lan-ip",
      "0.0.0.0",
      "--lan-origin",
      `http://cab.example.test:${f.options.port}`,
      "--no-lan-ip-origin",
    ),
    2,
  );
});

test("bundled and npm upgrades retain network settings outside the version and snapshot trees", async (t) => {
  const { writeNetworkSettings } = await import(
    "../../src/operator/network-access.js"
  );
  for (const kind of ["bundled", "npm"] as const) {
    const pkg = kind === "npm" ? npmPackage(t) : undefined;
    const f = await installed(t, undefined, pkg);
    chmodSync(f.stateDir, 0o700);
    const path = `${join(f.stateDir, "data")}.operator-network.json`;
    await writeNetworkSettings(join(f.stateDir, "data"), f.options.port, {
      schema: "cab.operator-network/v1",
      lan: { address: "192.0.2.10" },
    });
    const saved = readFileSync(path);
    const result = await f.upgrade();
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(readFileSync(path), saved);
    assert.equal((await f.uninstall()).code, 0);
    assert.deepEqual(readFileSync(path), saved);
  }
});

test("configure refuses missing or unsafe records before creating a lock or settings", async (t) => {
  const f = await setup(t);
  chmodSync(f.stateDir, 0o700);
  const { out, io } = capture();
  const deps = { env: { HOME: f.home }, ...io } as unknown as CliDeps;
  const run = () =>
    serviceCommand(
      [
        "configure",
        "--state-dir",
        f.stateDir,
        "--label",
        f.options.label,
        "--lan-ip",
        "192.0.2.10",
      ],
      deps,
      () => {
        throw new Error("unexpected connection");
      },
      () => f.launchd.host(),
    );
  assert.equal(await run(), 1);
  assert.equal(existsSync(join(f.stateDir, `.${f.options.label}.lock`)), false);
  assert.equal(
    existsSync(`${join(f.stateDir, "data")}.operator-network.json`),
    false,
  );
  assert.equal((await f.install()).code, 0);
  chmodSync(f.recordPath, 0o644);
  assert.equal(await run(), 1);
  assert.match(out.stderr, /installation record/i);
  assert.equal(existsSync(join(f.stateDir, `.${f.options.label}.lock`)), false);
  assert.equal(
    existsSync(`${join(f.stateDir, "data")}.operator-network.json`),
    false,
  );
});

test("service configure help describes offline settings and restart", () => {
  assert.equal(localHelpArea(["service", "configure", "--help"]), "service");
  assert.match(serviceHelp("service"), /service configure/);
  assert.match(serviceHelp("service"), /--lan-ip IPV4\|any\|off/);
  assert.match(serviceHelp("service"), /--lan-ip any listens on every IPv4/);
  assert.match(serviceHelp("service"), /restart/);
});

test("install reports uncertain network persistence without activating a job", async (t) => {
  const { open } = await import("node:fs/promises");
  const f = await setup(t);
  chmodSync(f.stateDir, 0o700);
  const probe = await open(join(f.stateDir, "probe"), "w", 0o600);
  const prototype = Object.getPrototypeOf(probe) as typeof probe;
  const sync = prototype.sync;
  await probe.close();
  let calls = 0;
  const mocked = t.mock.method(
    prototype,
    "sync",
    async function (this: typeof probe) {
      if (++calls === 2) throw new Error("fixture sync failure");
      await sync.call(this);
    },
  );
  const { out, io } = capture();
  const code = await installService(
    f.options,
    f.releaseA,
    f.launchd.host(),
    io,
    { open: false, lan: { address: "192.0.2.10" } },
  );
  mocked.mock.restore();
  assert.equal(code, 1);
  assert.match(
    out.stderr,
    /persistence is uncertain; inspect saved settings before retrying/,
  );
  assert.equal(existsSync(f.recordPath), false);
  assert.equal(f.launchd.mutations().length, 0);
  assert.equal(
    JSON.parse(
      readFileSync(`${join(f.stateDir, "data")}.operator-network.json`, "utf8"),
    ).lan.address,
    "192.0.2.10",
  );
});

test("first npm install creates private state and applies LAN settings under the lifecycle lock", async (t) => {
  const f = await setup(t, false, { bare: true, auth: false, unpacked: false });
  const pkg = npmPackage(t);
  const cli = new FakeCli();
  let locked = false;
  f.launchd.onBootstrap = () => {
    locked = existsSync(join(f.stateDir, `.${f.options.label}.lock`));
  };
  const { out, io } = capture();
  const code = await installService(f.options, pkg.root, f.launchd.host(), io, {
    open: false,
    cli,
    lan: { address: "192.0.2.10" },
  });
  assert.equal(code, 0, out.stderr);
  assert.equal(locked, true);
  assert.equal(statSync(f.stateDir).mode & 0o777, 0o700);
  assert.equal(
    JSON.parse(
      readFileSync(`${join(f.stateDir, "data")}.operator-network.json`, "utf8"),
    ).lan.address,
    "192.0.2.10",
  );
});

test("LAN install options are rejected by init-auth", async () => {
  const { out, io } = capture();
  const deps = {
    env: { HOME: "/tmp" },
    ...io,
    stdin: { isTTY: false },
  } as unknown as CliDeps;
  for (const args of [
    ["init-auth", "--lan-ip", "192.0.2.10"],
    ...[
      "init-auth",
      "serve",
      "operator",
      "run",
      "list",
      "upgrade",
      "uninstall",
    ].map((command) => [command, "--no-lan-ip-origin"]),
  ]) {
    const code = await serviceCommand(
      args,
      deps,
      () => {
        throw new Error("unexpected connection");
      },
      () => ({ daemonsDir: () => "/tmp", isRoot: () => false }) as ServiceHost,
    );
    assert.equal(code, 2, out.stderr);
  }
});

test("invalid install LAN settings do not create a state directory", async (t) => {
  const f = await tarballSetup(t, { bare: true, auth: false });
  assert.equal(existsSync(f.stateDir), false);
  const { out, io } = capture();
  const code = await installService(
    f.options,
    f.releaseA,
    f.launchd.host(),
    io,
    { open: false, tarball: f.tarball, lan: { address: "127.0.0.1" } },
  );
  assert.equal(code, 1);
  assert.match(out.stderr, /Invalid operator network address/);
  assert.equal(existsSync(f.stateDir), false);
  assert.deepEqual(f.launchd.calls, []);
});

test("install reports every desired origin for local and token access", async (t) => {
  for (const access of ["local", "token"] as const) {
    const f = await tarballSetup(t);
    chmodSync(f.stateDir, 0o700);
    const origins = [
      `http://cab.test:${f.options.port}`,
      `http://other.test:${f.options.port}`,
    ];
    const result = await f.run(
      { access, lan: { address: "192.0.2.10", origins } },
      new FakeCli(),
    );
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).lanOrigins, origins);
  }
});

test("install CLI rejects duplicate and contradictory LAN options before mutation", async (t) => {
  const f = await tarballSetup(t);
  chmodSync(f.stateDir, 0o700);
  const a = `http://cab.test:${f.options.port}`;
  const { io, out } = capture();
  const deps = { env: { HOME: f.home }, ...io } as unknown as CliDeps;
  for (const options of [
    ["--lan-ip", "192.0.2.11"],
    ["--lan-origin", a, "--lan-origin", a],
    ["--no-lan-ip-origin"],
    [
      "--lan-origin",
      `http://192.0.2.10:${f.options.port}`,
      "--no-lan-ip-origin",
    ],
    ["--lan-origin", ""],
    ["--lan-origin", a, "--no-lan-ip-origin", "--no-lan-ip-origin"],
  ]) {
    const result = await serviceCommand(
      [
        "install",
        f.tarball,
        "--state-dir",
        f.stateDir,
        "--lan-ip",
        "192.0.2.10",
        ...options,
      ],
      deps,
      () => {
        throw Error("unexpected connection");
      },
      () => f.launchd.host(),
    );
    assert.equal(result, 2, out.stderr);
    assert.equal(
      existsSync(`${join(f.stateDir, "data")}.operator-network.json`),
      false,
    );
    assert.deepEqual(f.launchd.mutations(), []);
  }
});

test("omitted install LAN options refuse a malformed saved sidecar before activation", async (t) => {
  const f = await setup(t);
  chmodSync(f.stateDir, 0o700);
  const path = `${join(f.stateDir, "data")}.operator-network.json`;
  writeFileSync(path, "{malformed", { mode: 0o600 });
  const result = await f.install();
  assert.equal(result.code, 1);
  assert.match(result.stderr, /malformed.*--lan-ip off/);
  assert.deepEqual(f.launchd.mutations(), []);
  assert.equal(readFileSync(path, "utf8"), "{malformed");
});

test("workspace limits round-trip through agent installation, omitted upgrade, explicit off and failed activation", async (t) => {
  const f = await installed(t);
  f.options.workspaceMaintenance = {
    idleHours: 7,
    deliveredRetentionHours: "off",
    mergedRetentionHours: 2,
    diskCapGb: 3,
  };
  let result = await f.upgrade(f.releaseA);
  assert.equal(result.code, 0, result.stderr);
  const kept = f.record().configuration.workspaceMaintenance;
  assert.deepEqual(kept, f.options.workspaceMaintenance);
  assert.equal(environment(f.activation).CAB_WORKSPACE_IDLE_HOURS, "7");
  assert.equal(
    environment(f.activation).CAB_WORKSPACE_DELIVERED_RETENTION_HOURS,
    "off",
  );
  assert.equal(result.report.workspaceMaintenance.diskCapGb, 3);
  delete f.options.workspaceMaintenance;
  f.launchd.clock += 60_000;
  result = await f.upgrade();
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(f.record().configuration.workspaceMaintenance, kept);
  f.options.workspaceMaintenance = { idleHours: "off" };
  f.launchd.clock += 60_000;
  result = await f.upgrade(f.releaseB);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(environment(f.activation).CAB_WORKSPACE_IDLE_HOURS, "off");
  assert.equal(
    f.record().configuration.workspaceMaintenance.deliveredRetentionHours,
    "off",
  );
  const oldBytes = readFileSync(f.recordPath);
  const host = f.launchd.host();
  host.rename = () => {
    throw Error("injected activation rename");
  };
  const { out, io } = capture();
  f.launchd.clock += 60_000;
  const connection: OperatorConnection = {
    origin: async () => f.record().configuration.origin,
    readiness: async () => [],
  };
  const code = await upgradeService(
    { ...f.options, workspaceMaintenance: { diskCapGb: "off" } },
    f.releaseB,
    connection,
    host,
    io,
  );
  assert.equal(code, 1, out.stderr);
  assert.deepEqual(readFileSync(f.recordPath), oldBytes);
  assert.equal(JSON.parse(out.stderr).jobStopped, true);
});
