import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { acquire } from "../server/service.js";
import {
  type Launchctl,
  launchAgentPlist,
  parseLaunchAgentPlist,
  serviceCommand,
  type ServiceCommandOptions,
} from "../server/service-install.js";
import {
  exists,
  freePort,
  hasIpv6Loopback,
  servicePackage,
  spawnIdle,
  writeBuild,
} from "./service-fixtures.js";

const uid = 501;
const label = "local.cab.assistant.test";

/** A fake launchctl: bootstrap runs the plist's ProgramArguments as a child, bootout kills it. */
function fakeLaunchctl(t: TestContext) {
  const jobs = new Map<string, ChildProcess>();
  const fake = {
    calls: [] as string[][],
    /** Keeps jobs loaded and running through bootout, so no stop is confirmed. */
    ignoreBootout: false,
    /** Never answers, like a launchctl that hangs. */
    hang: false,
    /** Runs at each bootstrap, before the job starts. */
    onBootstrap: undefined as undefined | (() => Promise<void>),
    /** Runs after each bootout. */
    onBootout: undefined as undefined | (() => Promise<void>),
    jobs,
    /** The program launchd reports for each label. */
    programs: new Map<string, string>(),
    launchctl: (async (args) => {
      fake.calls.push(args);
      if (fake.hang) return new Promise(() => {});
      const [verb, target, file] = args;
      const job = target?.split("/")[2] ?? "";
      if (verb === "print") {
        const child = jobs.get(job);
        if (!child)
          return { status: 113, stdout: "", stderr: "Could not find service" };
        const running = child.exitCode === null && child.signalCode === null;
        return {
          status: 0,
          stdout: running
            ? `${target} = {\n\tstate = running\n\tprogram = ${fake.programs.get(job)}\n\tpid = ${child.pid}\n}\n`
            : `${target} = {\n\tstate = not running\n\tprogram = ${fake.programs.get(job)}\n}\n`,
          stderr: "",
        };
      }
      if (verb === "bootout") {
        const child = jobs.get(job);
        if (!child) return { status: 3, stdout: "", stderr: "No such process" };
        if (!fake.ignoreBootout) {
          jobs.delete(job);
          child.kill("SIGTERM");
        }
        await fake.onBootout?.();
        return { status: 0, stdout: "", stderr: "" };
      }
      if (verb === "bootstrap") {
        assert.equal(target, `gui/${uid}`);
        await fake.onBootstrap?.();
        const plist = parseLaunchAgentPlist(await readFile(file!, "utf8"));
        if (jobs.has(plist.label))
          return { status: 5, stdout: "", stderr: "Bootstrap failed: 5" };
        const out = openSync(plist.stdout, "a");
        const err = openSync(plist.stderr, "a");
        const child = spawn(
          plist.node,
          [
            plist.cli,
            "serve",
            "--data-dir",
            plist.dataDir,
            "--port",
            String(plist.port),
            ...plist.origins.flatMap((origin) => ["--origin", origin]),
          ],
          { stdio: ["ignore", out, err], env: { PATH: plist.path } },
        );
        closeSync(out);
        closeSync(err);
        jobs.set(plist.label, child);
        fake.programs.set(plist.label, plist.node);
        t.after(() => {
          child.kill("SIGKILL");
        });
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: 64, stdout: "", stderr: "unknown verb" };
    }) as Launchctl,
  };
  return fake;
}

/** An installed fixture package, a data directory, and options for service commands on them. */
async function setup(t: TestContext) {
  const { temp, packageRoot, node, dataDir } = await servicePackage(t);
  const agentsDir = join(temp, "LaunchAgents");
  const fake = fakeLaunchctl(t);
  const port = await freePort();
  const lines: string[] = [];
  const options: ServiceCommandOptions = {
    dataDir,
    agentsDir,
    uid,
    platform: "darwin",
    packageRoot,
    node,
    launchctl: fake.launchctl,
    readyTimeoutMs: 3000,
    stopTimeoutMs: 1000,
    print: (line) => lines.push(line),
  };
  const run = (action: string, extra: Partial<ServiceCommandOptions> = {}) =>
    serviceCommand(action, { ...options, ...extra });
  const install = () => run("install", { label, port });
  const status = async () => {
    lines.length = 0;
    assert.equal(await run("status"), 0);
    return lines.join("\n");
  };
  const serving = async () =>
    (
      (await (await fetch(`http://127.0.0.1:${port}/api/session`)).json()) as {
        version: string;
      }
    ).version;
  return {
    temp,
    packageRoot,
    dataDir,
    activation: join(agentsDir, `${label}.plist`),
    plistFile: join(dataDir, "service", "launchagent.plist"),
    versionsDir: join(dataDir, "service", "versions"),
    failureFile: join(dataDir, "service", "last-failure.txt"),
    fake,
    port,
    run,
    lines,
    install,
    status,
    serving,
  };
}

test("the plist runs serve with explicit absolute paths and PATH as its only environment", async (t) => {
  const s = await setup(t);
  await mkdir(s.dataDir, { recursive: true });
  await writeFile(
    join(s.dataDir, "config.json"),
    JSON.stringify({
      agent: { runtime: "claude" },
      secrets: { TOKEN: "config-secret-value" },
    }),
  );
  await writeFile(
    join(s.dataDir, "auth.json"),
    '{"verifier":"auth-file-content"}',
  );
  const extra = {
    CAB_EVIDENCE_TOKEN: "env-secret-value",
    ANTHROPIC_API_KEY: "sk-ant-env-secret",
  };
  Object.assign(process.env, extra);
  t.after(() => {
    for (const key of Object.keys(extra)) delete process.env[key];
  });
  assert.equal(await s.install(), 0);

  const text = await readFile(s.plistFile, "utf8");
  assert.equal(await readFile(s.activation, "utf8"), text);
  const job = parseLaunchAgentPlist(text);
  const [version] = await readdir(s.versionsDir);
  assert.match(version!, /^1\.0\.0-\d{4}-\d{2}-\d{2}T\d{9}Z$/);
  assert.equal(job.label, label);
  assert.equal(job.node, join(s.versionsDir, version!, "node"));
  assert.equal(
    job.cli,
    join(
      s.versionsDir,
      version!,
      "package",
      "dist",
      "assistant",
      "server",
      "cli.js",
    ),
  );
  assert.equal(job.dataDir, s.dataDir);
  assert.equal(job.port, s.port);
  assert.deepEqual(job.origins, [`http://127.0.0.1:${s.port}`]);
  assert.equal(job.path, process.env.PATH);
  const environment =
    /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(
      text,
    )![1]!;
  assert.deepEqual(
    [...environment.matchAll(/<key>([^<]*)<\/key>/g)].map((match) => match[1]),
    ["PATH"],
  );
  for (const secret of [
    "config-secret-value",
    "auth-file-content",
    ...Object.values(extra),
    ...Object.keys(extra),
  ])
    assert.ok(!text.includes(secret), `the plist holds ${secret}`);
  for (const call of s.fake.calls)
    for (const secret of ["config-secret-value", ...Object.values(extra)])
      assert.ok(!call.join(" ").includes(secret));
  if (process.platform === "darwin")
    await promisify(execFile)("/usr/bin/plutil", ["-lint", s.plistFile]);
});

/** XML text as the one-origin version's writer escaped it. */
const xml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

/** A plist as the one-origin version wrote it: nine arguments, `--origin` last. */
function oneOriginPlist(job: {
  label: string;
  node: string;
  cli: string;
  dataDir: string;
  port: number;
  origin: string;
  path: string;
  stdout: string;
  stderr: string;
}) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(job.label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(job.node)}</string>
    <string>${xml(job.cli)}</string>
    <string>serve</string>
    <string>--data-dir</string>
    <string>${xml(job.dataDir)}</string>
    <string>--port</string>
    <string>${job.port}</string>
    <string>--origin</string>
    <string>${xml(job.origin)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(job.path)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${xml(job.stdout)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(job.stderr)}</string>
</dict>
</plist>
`;
}

const oldPlist = oneOriginPlist({
  label: "local.cab.assistant",
  node: "/Users/a/data/service/versions/1.0.0-x/node",
  cli: "/Users/a/data/service/versions/1.0.0-x/package/dist/assistant/server/cli.js",
  dataDir: "/Users/a/data",
  port: 8788,
  origin: "https://box.example.net",
  path: "/usr/bin:/opt/a&b/<c>",
  stdout: "/Users/a/data/logs/service.out.log",
  stderr: "/Users/a/data/logs/service.err.log",
});

test("a one-origin plist reads back and renders unchanged, and only --origin pairs may follow the port", () => {
  const job = parseLaunchAgentPlist(oldPlist);
  assert.deepEqual(job.origins, ["https://box.example.net"]);
  assert.equal(launchAgentPlist(job), oldPlist);
  const two = launchAgentPlist({
    ...job,
    origins: ["https://a.example.net", "https://b.example.net"],
  });
  assert.deepEqual(parseLaunchAgentPlist(two).origins, [
    "https://a.example.net",
    "https://b.example.net",
  ]);
  for (const odd of [
    two.replace("<string>--origin</string>", "<string>--port</string>"),
    two.replace("<string>https://b.example.net</string>\n", ""),
    two.replace("https://b.example.net", "http://b.example.net"),
  ])
    assert.throws(() => parseLaunchAgentPlist(odd), /does not run/);
});

test("a service keeps every origin through upgrade, and a one-origin service upgrades unchanged", async (t) => {
  for (const origins of [
    undefined,
    ["https://a.example.net", "https://b.example.net"],
  ]) {
    const s = await setup(t);
    s.lines.length = 0;
    assert.equal(await s.run("install", { label, port: s.port, origins }), 0);
    const shown = (origins ?? [`http://127.0.0.1:${s.port}`]).join(", ");
    assert.match(s.lines.join("\n"), new RegExp(`serving ${shown}$`, "m"));
    const before = await readFile(s.plistFile, "utf8");
    assert.deepEqual(
      parseLaunchAgentPlist(before).origins,
      origins ?? [`http://127.0.0.1:${s.port}`],
    );
    assert.match(await s.status(), new RegExp(`^URL: ${shown}$`, "m"));
    const [oldVersion] = await readdir(s.versionsDir);
    await writeBuild(s.packageRoot, "2.0.0");
    s.lines.length = 0;
    assert.equal(await s.run("upgrade"), 0);
    assert.match(s.lines.join("\n"), new RegExp(`serving ${shown}$`, "m"));
    const [newVersion] = await readdir(s.versionsDir);
    assert.equal(
      await readFile(s.plistFile, "utf8"),
      before.replaceAll(oldVersion!, newVersion!),
    );
    assert.match(await s.status(), new RegExp(`^URL: ${shown}$`, "m"));
    assert.equal(await s.run("uninstall"), 0);
  }
});

test("upgrade keeps a one-origin plist an earlier version wrote, and install refuses origins sharing a host", async (t) => {
  const s = await setup(t);
  assert.equal(await s.install(), 0);
  const installed = parseLaunchAgentPlist(await readFile(s.plistFile, "utf8"));
  const earlier = { ...installed, origin: "https://box.example.net" };
  for (const file of [s.plistFile, s.activation])
    await writeFile(file, oneOriginPlist(earlier));
  const [oldVersion] = await readdir(s.versionsDir);
  await writeBuild(s.packageRoot, "2.0.0");
  assert.equal(await s.run("upgrade"), 0);
  const [newVersion] = await readdir(s.versionsDir);
  assert.equal(
    await readFile(s.plistFile, "utf8"),
    oneOriginPlist(earlier).replaceAll(oldVersion!, newVersion!),
  );
  assert.match(await s.status(), /^URL: https:\/\/box\.example\.net$/m);
  assert.equal(await s.run("uninstall"), 0);

  for (const origins of [
    [`https://localhost:${s.port}`],
    ["http://localhost:9000", "https://localhost:9000"],
  ])
    await assert.rejects(
      s.run("install", { label, port: s.port, origins }),
      /share the host/,
    );
  await assert.rejects(
    s.run("install", {
      label,
      port: s.port,
      origins: ["http://a.example.net"],
    }),
    /Invalid origin http:\/\/a\.example\.net/,
  );
  assert.ok(!(await exists(s.plistFile)));
});

test("upgrade refuses, before stopping anything, an earlier origin this version refuses", async (t) => {
  const s = await setup(t);
  assert.equal(await s.install(), 0);
  const installed = parseLaunchAgentPlist(await readFile(s.plistFile, "utf8"));
  const earlier = oneOriginPlist({
    ...installed,
    origin: `https://localhost:${s.port}`,
  });
  for (const file of [s.plistFile, s.activation])
    await writeFile(file, earlier);
  const versions = await readdir(s.versionsDir);
  await writeBuild(s.packageRoot, "2.0.0");
  const calls = s.fake.calls.length;
  await assert.rejects(
    s.run("upgrade"),
    /share the host localhost:\d+.*keeps running unchanged.*service uninstall/,
  );
  assert.deepEqual(
    s.fake.calls.slice(calls).filter((call) => call[0] !== "print"),
    [],
  );
  for (const file of [s.plistFile, s.activation])
    assert.equal(await readFile(file, "utf8"), earlier);
  assert.deepEqual(await readdir(s.versionsDir), versions);
  assert.equal(await s.serving(), "1.0.0");
  assert.match(
    await s.status(),
    new RegExp(`^URL: https://localhost:${s.port}$`, "m"),
  );
});

test("staging refuses a checkout or a missing dependency, and the staged copy outlives its source", async (t) => {
  const s = await setup(t);
  const checkout = join(s.temp, "checkout");
  await mkdir(checkout);
  await writeBuild(checkout, "1.0.0");
  await assert.rejects(
    s.run("install", { label, port: s.port, packageRoot: checkout }),
    /is not an installed @chrisbanes\/cab package/,
  );
  await rm(join(s.packageRoot, "node_modules", "dep"), { recursive: true });
  await assert.rejects(s.install(), /dep is not installed/);
  assert.ok(!(await exists(s.versionsDir)));
  assert.ok(!(await exists(s.plistFile)));

  await mkdir(join(s.packageRoot, "node_modules", "dep"));
  await writeFile(
    join(s.packageRoot, "node_modules", "dep", "package.json"),
    "{}",
  );
  assert.equal(await s.install(), 0);
  await rm(s.packageRoot, { recursive: true });
  assert.equal(await s.serving(), "1.0.0");
  assert.match(await s.status(), /Version: 1\.0\.0 /);
});

test("install, status and uninstall keep the data, password, snapshots and logs", async (t) => {
  const s = await setup(t);
  assert.match(await s.status(), /^Installed: no$/);
  assert.equal(await s.install(), 0);
  assert.equal(await s.serving(), "1.0.0");
  const status = await s.status();
  const pid = s.fake.jobs.get(label)!.pid;
  assert.match(status, new RegExp(`Installed: yes, label ${label}`));
  assert.match(status, /Starts at login: yes/);
  assert.match(status, new RegExp(`Running: yes, pid ${pid}`));
  assert.match(status, new RegExp(`URL: http://127.0.0.1:${s.port}`));

  for (const file of ["assistant.sqlite", "auth.json", "config.json"])
    await writeFile(join(s.dataDir, file), file);
  await mkdir(join(s.dataDir, "snapshots"));
  await writeFile(join(s.dataDir, "snapshots", "assistant-1-to-2.sqlite"), "");
  assert.equal(await s.run("uninstall"), 0);
  assert.ok(!s.fake.jobs.has(label));
  for (const gone of [s.activation, s.plistFile, s.versionsDir])
    assert.ok(!(await exists(gone)), `${gone} remains`);
  for (const kept of [
    "assistant.sqlite",
    "auth.json",
    "config.json",
    join("snapshots", "assistant-1-to-2.sqlite"),
    join("logs", "service.err.log"),
  ])
    assert.ok(await exists(join(s.dataDir, kept)), `${kept} was removed`);
  assert.match(await s.status(), /^Installed: no$/);
});

test("upgrade stages first, starts the new version only once the old one is gone, then prunes", async (t) => {
  const s = await setup(t);
  assert.equal(await s.install(), 0);
  const [oldVersion] = await readdir(s.versionsDir);
  const oldPid = s.fake.jobs.get(label)!.pid!;
  await writeBuild(s.packageRoot, "2.0.0");
  const seen: string[] = [];
  const launchctl = s.fake.launchctl;
  s.fake.launchctl = async (args) => {
    if (args[0] === "bootout")
      seen.push(
        `bootout with ${(await readdir(s.versionsDir)).length} versions`,
      );
    return launchctl(args);
  };
  s.fake.onBootstrap = async () => {
    let alive = true;
    try {
      process.kill(oldPid, 0);
    } catch {
      alive = false;
    }
    let lockFree = true;
    try {
      acquire(join(s.dataDir, "service.lock")).close();
    } catch {
      lockFree = false;
    }
    seen.push(`bootstrap: old alive ${alive}, lock free ${lockFree}`);
  };
  assert.equal(await s.run("upgrade", { launchctl: s.fake.launchctl }), 0);
  assert.deepEqual(seen, [
    "bootout with 2 versions",
    "bootstrap: old alive false, lock free true",
  ]);
  assert.equal(await s.serving(), "2.0.0");
  const versions = await readdir(s.versionsDir);
  assert.equal(versions.length, 1);
  assert.notEqual(versions[0], oldVersion);
  assert.match(versions[0]!, /^2\.0\.0-/);
  assert.match(await s.status(), /Version: 2\.0\.0 /);
  assert.equal(
    await readFile(s.activation, "utf8"),
    await readFile(s.plistFile, "utf8"),
  );
});

test("a failed upgrade leaves the job stopped with a diagnostic, and upgrading again recovers", async (t) => {
  const s = await setup(t);
  assert.equal(await s.install(), 0);
  await writeBuild(s.packageRoot, "2.0.0", "fails");
  await assert.rejects(
    s.run("upgrade"),
    /Upgrade to 2\.0\.0-\S+ failed while starting it/,
  );
  assert.equal(s.fake.jobs.has(label), false);
  assert.ok(!(await exists(s.activation)));
  assert.ok(await exists(s.plistFile));
  assert.equal((await readdir(s.versionsDir)).length, 2);
  const failure = await readFile(s.failureFile, "utf8");
  assert.match(failure, /fixture 2\.0\.0 refuses to start/);
  const status = await s.status();
  assert.match(status, /Starts at login: no/);
  assert.match(status, /Running: no/);
  assert.match(status, /Last failure: .*Upgrade to 2\.0\.0/);

  await writeBuild(s.packageRoot, "2.0.1");
  assert.equal(await s.run("upgrade"), 0);
  assert.equal(await s.serving(), "2.0.1");
  assert.equal((await readdir(s.versionsDir)).length, 1);
  assert.ok(await exists(s.activation));
  assert.ok(!(await exists(s.failureFile)));
  assert.doesNotMatch(await s.status(), /Last failure/);
});

test("an unconfirmed stop starts nothing on upgrade and deletes nothing on uninstall", async (t) => {
  const s = await setup(t);
  assert.equal(await s.install(), 0);
  const child = s.fake.jobs.get(label)!;
  s.fake.ignoreBootout = true;
  const before = (await readdir(s.versionsDir)).sort();
  await assert.rejects(
    s.run("uninstall"),
    /could not be confirmed stopped, so nothing was removed/,
  );
  for (const kept of [s.activation, s.plistFile])
    assert.ok(await exists(kept), `${kept} was removed`);
  assert.deepEqual((await readdir(s.versionsDir)).sort(), before);
  assert.equal(await s.serving(), "1.0.0");

  await writeBuild(s.packageRoot, "2.0.0");
  const calls = s.fake.calls.length;
  await assert.rejects(s.run("upgrade"), /not confirmed stopped/);
  // One stop attempt, not a second wait after it failed.
  assert.deepEqual(
    s.fake.calls.slice(calls).filter((call) => call[0] === "bootout").length,
    1,
  );
  assert.equal(
    s.fake.calls.filter((call) => call[0] === "bootstrap").length,
    1,
  );
  assert.equal(s.fake.jobs.get(label), child);
  assert.equal(await s.serving(), "1.0.0");
  assert.ok(!(await exists(s.activation)));
  assert.equal(
    parseLaunchAgentPlist(await readFile(s.plistFile, "utf8")).cli.includes(
      "1.0.0-",
    ),
    true,
  );
});

test("install refuses while another service holds the data directory or the port, and readiness is the job's own", async (t) => {
  const s = await setup(t);
  await mkdir(s.dataDir, { recursive: true });
  const held = acquire(join(s.dataDir, "service.lock"));
  await assert.rejects(s.install(), /Another cab-assistant is serving/);
  held.close();
  const other = createServer().listen(s.port, "127.0.0.1");
  await new Promise((done) => other.once("listening", done));
  await assert.rejects(s.install(), /Port \d+ is in use/);
  await new Promise((done) => other.close(done));
  assert.ok(!(await exists(s.plistFile)));

  // A job that answers without holding the data directory's lock is not the service.
  await writeBuild(s.packageRoot, "1.0.0", "lockless");
  await assert.rejects(s.install(), /Install failed and was undone/);
  assert.ok(!s.fake.jobs.has(label));
});

test("install and upgrade refuse, changing nothing, while another process holds [::1] on the port", async (t) => {
  if (!(await hasIpv6Loopback())) return t.skip("no IPv6 loopback");
  const s = await setup(t);
  const other = createServer().listen(s.port, "::1");
  await new Promise((done) => other.once("listening", done));
  t.after(() => other.close());
  await assert.rejects(s.install(), /Port \d+ is in use/);
  assert.ok(!(await exists(s.plistFile)));
  assert.ok(!(await exists(s.versionsDir)));
  // A host without IPv6 loopback has no [::1] to hold, so the port counts as free.
  assert.equal(
    await s.run("install", {
      label,
      port: s.port,
      ipv6Loopback: "2001:db8::1",
    }),
    0,
  );

  const pid = s.fake.jobs.get(label)!.pid;
  const versions = await readdir(s.versionsDir);
  const files = [s.activation, s.plistFile];
  const before = await Promise.all(files.map((file) => readFile(file, "utf8")));
  const calls = s.fake.calls.length;
  await writeBuild(s.packageRoot, "2.0.0");
  await assert.rejects(s.run("upgrade"), /Port \d+ is in use/);
  assert.deepEqual(await readdir(s.versionsDir), versions);
  assert.deepEqual(
    s.fake.calls.slice(calls).filter((call) => call[0] !== "print"),
    [],
  );
  assert.equal(s.fake.jobs.get(label)!.pid, pid);
  assert.equal(await s.serving(), "1.0.0");
  assert.deepEqual(
    await Promise.all(files.map((file) => readFile(file, "utf8"))),
    before,
  );
});

test("upgrade proceeds while the running job itself holds [::1] on the port", async (t) => {
  if (!(await hasIpv6Loopback())) return t.skip("no IPv6 loopback");
  const s = await setup(t);
  await writeBuild(s.packageRoot, "1.0.0", "ipv6");
  assert.equal(await s.install(), 0);
  await writeBuild(s.packageRoot, "2.0.0", "ipv6");
  assert.equal(await s.run("upgrade"), 0);
  assert.equal(await s.serving(), "2.0.0");
});

test("an upgrade that cannot change the activation plist leaves the job stopped and the install consistent", async (t) => {
  if (process.getuid?.() === 0)
    return t.skip("root ignores directory permissions");
  const s = await setup(t);
  assert.equal(await s.install(), 0);
  const installed = await readFile(s.plistFile, "utf8");
  await writeBuild(s.packageRoot, "2.0.0");
  const agentsDir = join(s.activation, "..");
  await chmod(agentsDir, 0o500);
  t.after(() => chmod(agentsDir, 0o700).catch(() => {}));
  await assert.rejects(
    s.run("upgrade"),
    /failed while starting it; the service is stopped and .* was not removed/,
  );
  assert.ok(!s.fake.jobs.has(label));
  assert.ok(await exists(s.failureFile));
  assert.equal(await readFile(s.plistFile, "utf8"), installed);
  assert.equal(await readFile(s.activation, "utf8"), installed);
  assert.match(await s.status(), /Running: no/);

  await chmod(agentsDir, 0o700);
  assert.equal(await s.run("upgrade"), 0);
  assert.equal(await s.serving(), "2.0.0");
  assert.ok(!(await exists(s.failureFile)));
});

test("a command refuses an activation plist that another job wrote", async (t) => {
  const s = await setup(t);
  assert.equal(await s.install(), 0);
  await writeFile(s.activation, "another job's plist");
  for (const action of ["status", "upgrade", "uninstall"])
    await assert.rejects(
      s.run(action),
      /is not the plist this data directory installed/,
    );
  assert.equal(await s.serving(), "1.0.0");
});

test("install refuses an existing install or a loaded label, and a failed install leaves nothing", async (t) => {
  const s = await setup(t);
  assert.equal(await s.install(), 0);
  await assert.rejects(s.install(), /already installed/);
  assert.equal(await s.run("uninstall"), 0);

  s.fake.jobs.set(label, spawnIdle(t));
  s.fake.programs.set(label, "/usr/local/bin/other");
  await assert.rejects(
    s.install(),
    /already has local\.cab\.assistant\.test loaded/,
  );
  s.fake.jobs.get(label)!.kill();
  s.fake.jobs.delete(label);

  await writeFile(s.activation, "someone else's");
  await assert.rejects(s.install(), /already exists/);
  await rm(s.activation);

  await writeBuild(s.packageRoot, "1.0.0", "fails");
  await assert.rejects(
    s.install(),
    /Install failed and was undone: .*refuses to start/s,
  );
  assert.ok(!s.fake.jobs.has(label));
  for (const gone of [s.activation, s.plistFile])
    assert.ok(!(await exists(gone)), `${gone} remains`);
  assert.deepEqual(await readdir(s.versionsDir), []);

  // Uninstall sweeps staged copies an interrupted install left without a plist.
  await mkdir(join(s.versionsDir, "1.0.0-interrupted"));
  assert.equal(await s.run("uninstall"), 0);
  assert.ok(!(await exists(s.versionsDir)));
});

test("service commands refuse other platforms and root", async (t) => {
  const s = await setup(t);
  assert.equal(await s.run("install", { platform: "win32" }), 2);
  assert.equal(await s.run("status", { uid: 0 }), 2);
  assert.ok(!(await exists(join(s.dataDir, "service"))));
});

test("two service commands never run at once on one data directory", async (t) => {
  const s = await setup(t);
  await mkdir(join(s.dataDir, "service"), { recursive: true });
  const held = acquire(join(s.dataDir, "service", "command.lock"));
  t.after(() => held.close());
  await assert.rejects(
    s.run("status"),
    /Another cab-assistant service command is running/,
  );
});

test("install refuses before staging anything when no password is set", async (t) => {
  const s = await setup(t);
  await rm(join(s.dataDir, "auth.json"));
  await assert.rejects(s.install(), /run cab-assistant password first/);
  assert.ok(!(await exists(s.versionsDir)));
  assert.ok(!(await exists(s.plistFile)));
  assert.ok(!(await exists(s.activation)));
});

test("commands leave alone a label launchd runs from outside this data directory", async (t) => {
  const s = await setup(t);
  assert.equal(await s.install(), 0);
  // Another data directory's job now holds the label in launchd.
  s.fake.jobs.get(label)!.kill("SIGKILL");
  const other = spawnIdle(t);
  s.fake.jobs.set(label, other);
  s.fake.programs.set(label, "/elsewhere/service/versions/1.0.0-x/node");
  const bootouts = () => s.fake.calls.filter((call) => call[0] === "bootout");
  const before = bootouts().length;
  for (const action of ["upgrade", "uninstall"])
    await assert.rejects(
      s.run(action),
      /it is another job, so it was left alone/,
    );
  assert.equal(bootouts().length, before);
  assert.equal(s.fake.jobs.get(label), other);
  assert.ok(await exists(s.activation));
  assert.ok(await exists(s.plistFile));
});

test("an upgrade never replaces an activation plist another job wrote meanwhile", async (t) => {
  const s = await setup(t);
  assert.equal(await s.install(), 0);
  await writeBuild(s.packageRoot, "2.0.0");
  s.fake.onBootout = async () => {
    s.fake.onBootout = undefined;
    await writeFile(s.activation, "another job's plist");
  };
  await assert.rejects(
    s.run("upgrade"),
    /failed while starting it; the service is stopped .*now belongs to another job/s,
  );
  assert.equal(await readFile(s.activation, "utf8"), "another job's plist");
  assert.ok(!s.fake.jobs.has(label));
  assert.ok(await exists(s.failureFile));
});

test("a launchctl that never answers leaves the stop unconfirmed within its deadline", async (t) => {
  const s = await setup(t);
  assert.equal(await s.install(), 0);
  s.fake.hang = true;
  const started = Date.now();
  await assert.rejects(
    s.run("uninstall", { launchctlTimeoutMs: 300 }),
    /could not be confirmed stopped, so nothing was removed/,
  );
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started}ms`);
  assert.ok(await exists(s.plistFile));
  assert.ok(await exists(s.activation));
  s.fake.hang = false;
});

test("an upgrade that cannot remove an old staged copy still succeeds and says so", async (t) => {
  if (process.getuid?.() === 0)
    return t.skip("root ignores directory permissions");
  const s = await setup(t);
  assert.equal(await s.install(), 0);
  const [old] = await readdir(s.versionsDir);
  const locked = join(s.versionsDir, old!, "package");
  await chmod(locked, 0o500);
  await writeBuild(s.packageRoot, "2.0.0");
  s.lines.length = 0;
  try {
    assert.equal(await s.run("upgrade"), 0);
  } finally {
    await chmod(locked, 0o700);
  }
  assert.match(s.lines.join("\n"), /Could not remove the old staged 1\.0\.0-/);
  assert.equal(await s.serving(), "2.0.0");
  assert.doesNotMatch(await s.status(), /Last failure/);
  await writeBuild(s.packageRoot, "2.0.1");
  assert.equal(await s.run("upgrade"), 0);
  assert.equal((await readdir(s.versionsDir)).length, 1);
});

test("an unreadable service lock is reported as such, not as another service", async (t) => {
  const s = await setup(t);
  await mkdir(join(s.dataDir, "service.lock"));
  await assert.rejects(s.install(), /Could not check .*service\.lock/);
  assert.ok(!(await exists(s.versionsDir)));
});
