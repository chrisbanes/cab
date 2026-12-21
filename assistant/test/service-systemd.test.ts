import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  type CommandResult,
  serviceCommand,
  type ServiceCommandOptions,
  type Systemd,
} from "../server/service-install.js";
import {
  defaultUnitDir,
  parseSystemdUnit,
  systemdUnit,
} from "../server/service-systemd.js";
import {
  exists,
  freePort,
  hasIpv6Loopback,
  servicePackage,
  spawnIdle,
  writeBuild,
} from "./service-fixtures.js";

const uid = 1000;
const label = "cab-assistant-test";
const unit = `${label}.service`;

/**
 * A fake `systemctl --user` and `loginctl`: a unit loads from `unitDir` on demand or at
 * daemon-reload, `enable --now` runs its ExecStart as a child, and `stop` kills it.
 */
function fakeSystemd(t: TestContext, unitDir: string) {
  const units = new Map<
    string,
    {
      program?: string | undefined;
      child?: ChildProcess | undefined;
      enabled: boolean;
    }
  >();
  const load = async (name: string) => {
    const text = await readFile(join(unitDir, name), "utf8").catch(
      () => undefined,
    );
    if (text === undefined) return units.get(name);
    let program: string | undefined;
    try {
      program = parseSystemdUnit(text).node;
    } catch {}
    const loaded = {
      ...units.get(name),
      enabled: units.get(name)?.enabled ?? false,
      program,
    };
    units.set(name, loaded);
    return loaded;
  };
  const running = (child?: ChildProcess) =>
    child !== undefined && child.exitCode === null && child.signalCode === null;
  const fake = {
    calls: [] as string[][],
    /** Keeps units running through stop, so no stop is confirmed. */
    ignoreStop: false,
    /** Answers like systemctl with no user manager to reach. */
    noBus: false,
    linger: "no",
    /** Runs at each `enable --now`, before the unit starts. */
    onStart: undefined as undefined | (() => Promise<void>),
    units,
    systemd: (async (command, args): Promise<CommandResult> => {
      fake.calls.push([command, ...args]);
      if (fake.noBus)
        return {
          status: 1,
          stdout: "",
          stderr: "Failed to connect to bus: No medium found",
        };
      if (command === "loginctl") {
        assert.deepEqual(args, [
          "show-user",
          String(uid),
          "--property=Linger",
          "--value",
        ]);
        return { status: 0, stdout: `${fake.linger}\n`, stderr: "" };
      }
      assert.equal(args[0], "--user");
      const [verb, ...rest] = args.slice(1);
      const name = rest.at(-1)!;
      if (verb === "daemon-reload") {
        for (const [loaded, state] of units)
          if (!running(state.child) && !(await exists(join(unitDir, loaded))))
            units.delete(loaded);
        for (const file of await readdir(unitDir).catch(() => []))
          if (file.endsWith(".service") && !units.get(file)?.child)
            await load(file);
        return { status: 0, stdout: "", stderr: "" };
      }
      if (verb === "show") {
        assert.equal(
          rest[1],
          "--property=LoadState,ActiveState,MainPID,ExecStart",
        );
        const state = units.get(rest[0]!) ?? (await load(rest[0]!));
        if (!state)
          return {
            status: 0,
            stdout:
              "LoadState=not-found\nActiveState=inactive\nMainPID=0\nExecStart=\n",
            stderr: "",
          };
        const child = state.child;
        return {
          status: 0,
          stdout: `LoadState=loaded\nActiveState=${running(child) ? "active" : child?.exitCode ? "failed" : "inactive"}\nMainPID=${running(child) ? child!.pid : 0}\nExecStart=${state.program ? `{ path=${state.program} ; argv[]=${state.program} serve ; ignore_errors=no }` : ""}\n`,
          stderr: "",
        };
      }
      const state = units.get(name);
      if (!state)
        return { status: 5, stdout: "", stderr: `Unit ${name} not loaded.` };
      if (verb === "enable") {
        assert.deepEqual(rest, ["--now", name]);
        state.enabled = true;
        await fake.onStart?.();
        if (running(state.child)) return { status: 0, stdout: "", stderr: "" };
        const job = parseSystemdUnit(
          await readFile(join(unitDir, name), "utf8"),
        );
        const out = openSync(job.stdout, "a");
        const err = openSync(job.stderr, "a");
        const child = spawn(
          job.node,
          [
            job.cli,
            "serve",
            "--data-dir",
            job.dataDir,
            "--port",
            String(job.port),
            ...job.origins.flatMap((origin) => ["--origin", origin]),
          ],
          { stdio: ["ignore", out, err], env: { PATH: job.path } },
        );
        closeSync(out);
        closeSync(err);
        state.child = child;
        t.after(() => {
          child.kill("SIGKILL");
        });
        return { status: 0, stdout: "", stderr: "" };
      }
      if (verb === "stop") {
        const child = state.child;
        if (!fake.ignoreStop && child && running(child)) {
          const exited = new Promise((done) => child.once("exit", done));
          child.kill("SIGTERM");
          await exited;
        }
        return { status: 0, stdout: "", stderr: "" };
      }
      if (verb === "disable") {
        state.enabled = false;
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "unknown verb" };
    }) as Systemd,
  };
  return fake;
}

/** A fixture package, a data directory, and Linux service commands on them against a fake systemd. */
async function setup(t: TestContext) {
  const { temp, packageRoot, node, dataDir } = await servicePackage(t);
  const unitDir = join(temp, "systemd", "user");
  const fake = fakeSystemd(t, unitDir);
  const port = await freePort();
  const lines: string[] = [];
  const options: ServiceCommandOptions = {
    dataDir,
    unitDir,
    uid,
    platform: "linux",
    packageRoot,
    node,
    systemd: fake.systemd,
    readyTimeoutMs: 3000,
    stopTimeoutMs: 1000,
    print: (line) => lines.push(line),
  };
  const run = (action: string, extra: Partial<ServiceCommandOptions> = {}) =>
    serviceCommand(action, { ...options, ...extra });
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
    activation: join(unitDir, unit),
    unitFile: join(dataDir, "service", "cab-assistant.service"),
    versionsDir: join(dataDir, "service", "versions"),
    failureFile: join(dataDir, "service", "last-failure.txt"),
    fake,
    port,
    run,
    lines,
    install: () => run("install", { label, port }),
    status,
    serving,
  };
}

const job = {
  label,
  node: "/opt/cab/versions/1.0.0-x/node",
  cli: "/opt/cab/versions/1.0.0-x/package/dist/assistant/server/cli.js",
  dataDir: '/home/a b/50% "$HOME" \\data',
  port: 8788,
  origins: ["https://box.example.net"],
  path: '/usr/bin:/home/a b/$bin:/50%"x"',
  stdout: "/home/ab/logs/service.out.log",
  stderr: "/home/ab/logs/service.err.log",
};

test("the unit quotes every argument, escapes specifiers and variables, and reads back", () => {
  const text = systemdUnit(job);
  assert.equal(
    /^ExecStart=(.*)$/m.exec(text)![1],
    '"/opt/cab/versions/1.0.0-x/node" "/opt/cab/versions/1.0.0-x/package/dist/assistant/server/cli.js" "serve" "--data-dir" "/home/a b/50%% \\"$$HOME\\" \\\\data" "--port" "8788" "--origin" "https://box.example.net"',
  );
  // systemd expands no variables in Environment=, so `$` stays single there.
  assert.equal(
    /^Environment=(.*)$/m.exec(text)![1],
    '"PATH=/usr/bin:/home/a b/$bin:/50%%\\"x\\""',
  );
  assert.deepEqual(
    text.match(/^\w+=/gm),
    [
      "Description=",
      "Type=",
      "SyslogIdentifier=",
      "ExecStart=",
      "Environment=",
      "Restart=",
      "StandardOutput=",
      "StandardError=",
      "WantedBy=",
    ],
    "PATH is the only environment",
  );
  assert.deepEqual(parseSystemdUnit(text), job);

  assert.throws(
    () => systemdUnit({ ...job, origins: ["https://x\n[Service]"] }),
    /control character/,
  );
  assert.throws(
    () => systemdUnit({ ...job, stderr: "/home/a b/err.log" }),
    /path with whitespace/,
  );
});

/** Text as the one-origin version's unit writer escaped it. */
const plain = (value: string) => value.replaceAll("%", "%%");
const quoted = (value: string, dollar: boolean) => {
  const text = plain(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  return `"${dollar ? text.replaceAll("$", () => "$$") : text}"`;
};

/** A unit as the one-origin version wrote it: nine arguments, `--origin` last. */
function oneOriginUnit(job: {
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
  const args = [
    job.node,
    job.cli,
    "serve",
    "--data-dir",
    job.dataDir,
    "--port",
    String(job.port),
    "--origin",
    job.origin,
  ];
  return `[Unit]
Description=cab-assistant (${plain(job.dataDir)})

[Service]
Type=simple
SyslogIdentifier=${job.label}
ExecStart=${args.map((arg) => quoted(arg, true)).join(" ")}
Environment=${quoted(`PATH=${job.path}`, false)}
Restart=on-failure
StandardOutput=append:${plain(job.stdout)}
StandardError=append:${plain(job.stderr)}

[Install]
WantedBy=default.target
`;
}

const oldUnit = oneOriginUnit({
  label: "cab-assistant",
  node: "/home/a/data/service/versions/1.0.0-x/node",
  cli: "/home/a/data/service/versions/1.0.0-x/package/dist/assistant/server/cli.js",
  dataDir: "/home/a/data",
  port: 8788,
  origin: "https://box.example.net",
  path: '/usr/bin:/opt/50%/$x/"q"',
  stdout: "/home/a/data/logs/service.out.log",
  stderr: "/home/a/data/logs/service.err.log",
});

test("a one-origin unit reads back and renders unchanged, and several origins round-trip", () => {
  const read = parseSystemdUnit(oldUnit);
  assert.deepEqual(read.origins, ["https://box.example.net"]);
  assert.equal(systemdUnit(read), oldUnit);
  const two = {
    ...job,
    origins: ["https://a.example.net", "https://b.example.net"],
  };
  assert.deepEqual(parseSystemdUnit(systemdUnit(two)), two);
  assert.throws(
    () => parseSystemdUnit(oldUnit.replace('"--origin"', '"--port"')),
    /does not run/,
  );
});

test("a Linux service keeps every origin through upgrade, and a one-origin service upgrades unchanged", async (t) => {
  for (const origins of [
    undefined,
    ["https://a.example.net", "https://b.example.net"],
  ]) {
    const s = await setup(t);
    s.lines.length = 0;
    assert.equal(await s.run("install", { label, port: s.port, origins }), 0);
    const shown = (origins ?? [`http://127.0.0.1:${s.port}`]).join(", ");
    assert.match(s.lines.join("\n"), new RegExp(`serving ${shown}$`, "m"));
    const before = await readFile(s.unitFile, "utf8");
    assert.deepEqual(
      parseSystemdUnit(before).origins,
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
      await readFile(s.unitFile, "utf8"),
      before.replaceAll(oldVersion!, newVersion!),
    );
    assert.match(await s.status(), new RegExp(`^URL: ${shown}$`, "m"));
    assert.equal(await s.run("uninstall"), 0);
  }
});

test("a Linux upgrade keeps a one-origin unit an earlier version wrote", async (t) => {
  const s = await setup(t);
  assert.equal(await s.install(), 0);
  const installed = parseSystemdUnit(await readFile(s.unitFile, "utf8"));
  const earlier = { ...installed, origin: "https://box.example.net" };
  for (const file of [s.unitFile, s.activation])
    await writeFile(file, oneOriginUnit(earlier));
  const [oldVersion] = await readdir(s.versionsDir);
  await writeBuild(s.packageRoot, "2.0.0");
  assert.equal(await s.run("upgrade"), 0);
  const [newVersion] = await readdir(s.versionsDir);
  assert.equal(
    await readFile(s.unitFile, "utf8"),
    oneOriginUnit(earlier).replaceAll(oldVersion!, newVersion!),
  );
  assert.match(await s.status(), /^URL: https:\/\/box\.example\.net$/m);
  assert.equal(await s.run("uninstall"), 0);
});

test("a Linux upgrade refuses, before stopping anything, an earlier origin this version refuses", async (t) => {
  const s = await setup(t);
  assert.equal(await s.install(), 0);
  const installed = parseSystemdUnit(await readFile(s.unitFile, "utf8"));
  const earlier = oneOriginUnit({
    ...installed,
    origin: `https://localhost:${s.port}`,
  });
  for (const file of [s.unitFile, s.activation]) await writeFile(file, earlier);
  const versions = await readdir(s.versionsDir);
  await writeBuild(s.packageRoot, "2.0.0");
  const calls = s.fake.calls.length;
  await assert.rejects(
    s.run("upgrade"),
    /share the host localhost:\d+.*keeps running unchanged.*service uninstall/,
  );
  assert.deepEqual(
    s.fake.calls
      .slice(calls)
      .map((call) => call[2])
      .filter((verb) => verb !== "show"),
    [],
  );
  for (const file of [s.unitFile, s.activation])
    assert.equal(await readFile(file, "utf8"), earlier);
  assert.deepEqual(await readdir(s.versionsDir), versions);
  assert.equal(await s.serving(), "1.0.0");
  assert.match(
    await s.status(),
    new RegExp(`^URL: https://localhost:${s.port}$`, "m"),
  );
});

test("systemd-analyze accepts the generated unit", async (t) => {
  const analyze = await promisify(execFile)("systemd-analyze", ["--version"])
    .then(() => true)
    .catch(() => false);
  if (!analyze) return t.skip("systemd-analyze is not on PATH");
  const { temp, dataDir } = await servicePackage(t);
  const cli = join(temp, "cli.js");
  await writeFile(cli, "");
  const file = join(temp, "cab-assistant-verify.service");
  await writeFile(
    file,
    systemdUnit({
      ...job,
      node: process.execPath,
      cli,
      dataDir: join(dataDir, 'a b %h "$HOME" \\'),
      stdout: join(dataDir, "logs", "out.log"),
      stderr: join(dataDir, "logs", "err.log"),
    }),
  );
  await promisify(execFile)("systemd-analyze", ["verify", "--man=no", file]);
});

test("install, status, upgrade and uninstall run a systemd user unit and keep the data", async (t) => {
  const s = await setup(t);
  assert.match(await s.status(), /^Installed: no$/);
  assert.equal(await s.install(), 0);
  assert.match(s.lines.join("\n"), /run loginctl enable-linger/);
  assert.equal(await s.serving(), "1.0.0");
  const text = await readFile(s.unitFile, "utf8");
  assert.equal(await readFile(s.activation, "utf8"), text);
  const installed = parseSystemdUnit(text);
  const [version] = await readdir(s.versionsDir);
  assert.equal(installed.node, join(s.versionsDir, version!, "node"));
  assert.equal(installed.dataDir, s.dataDir);
  assert.equal(installed.path, process.env.PATH);
  assert.equal(installed.stderr, join(s.dataDir, "logs", "service.err.log"));
  assert.ok(s.fake.units.get(unit)!.enabled);

  const pid = s.fake.units.get(unit)!.child!.pid;
  let status = await s.status();
  assert.match(status, new RegExp(`Installed: yes, label ${label}`));
  assert.match(status, /Starts at login: yes/);
  assert.match(status, /Starts at boot without login: no/);
  assert.match(status, new RegExp(`Running: yes, pid ${pid}`));
  assert.match(status, new RegExp(`URL: http://127.0.0.1:${s.port}`));
  s.fake.linger = "yes";
  assert.match(await s.status(), /Starts at boot without login: yes/);

  await writeBuild(s.packageRoot, "2.0.0");
  const order: string[] = [];
  s.fake.onStart = async () => {
    let alive = true;
    try {
      process.kill(pid!, 0);
    } catch {
      alive = false;
    }
    order.push(`start: old running ${alive}`);
  };
  s.lines.length = 0;
  assert.equal(await s.run("upgrade"), 0);
  assert.doesNotMatch(s.lines.join("\n"), /enable-linger/);
  assert.deepEqual(order, ["start: old running false"]);
  assert.equal(await s.serving(), "2.0.0");
  assert.equal((await readdir(s.versionsDir)).length, 1);
  status = await s.status();
  assert.match(status, /Version: 2\.0\.0 /);

  for (const file of ["assistant.sqlite", "config.json"])
    await writeFile(join(s.dataDir, file), file);
  await mkdir(join(s.dataDir, "snapshots"));
  await writeFile(join(s.dataDir, "snapshots", "assistant-1-to-2.sqlite"), "");
  const calls = s.fake.calls.length;
  assert.equal(await s.run("uninstall"), 0);
  assert.deepEqual(
    s.fake.calls
      .slice(calls)
      .map((call) => call[2])
      .filter((verb) => verb !== "show"),
    ["stop", "disable", "daemon-reload"],
  );
  assert.ok(!s.fake.units.has(unit), "the unit stays loaded");
  for (const gone of [s.activation, s.unitFile, s.versionsDir])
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

test("a failed Linux upgrade leaves the unit stopped and disabled with a diagnostic, and upgrading again recovers", async (t) => {
  const s = await setup(t);
  assert.equal(await s.install(), 0);
  await writeBuild(s.packageRoot, "2.0.0", "fails");
  await assert.rejects(
    s.run("upgrade"),
    /Upgrade to 2\.0\.0-\S+ failed while starting it; the service is stopped and will not start at login/,
  );
  assert.ok(!(await exists(s.activation)));
  assert.ok(!s.fake.units.get(unit)?.enabled, "the unit stays enabled");
  assert.ok(await exists(s.unitFile));
  assert.match(
    await readFile(s.failureFile, "utf8"),
    /fixture 2\.0\.0 refuses to start/,
  );
  const status = await s.status();
  assert.match(status, /Starts at login: no/);
  assert.match(status, /Running: no/);
  assert.match(status, /Last failure: .*Upgrade to 2\.0\.0/);

  await writeBuild(s.packageRoot, "2.0.1");
  assert.equal(await s.run("upgrade"), 0);
  assert.equal(await s.serving(), "2.0.1");
  assert.ok(await exists(s.activation));
  assert.ok(!(await exists(s.failureFile)));
});

test("an unconfirmed systemd stop starts nothing on upgrade and deletes nothing on uninstall", async (t) => {
  const s = await setup(t);
  assert.equal(await s.install(), 0);
  s.fake.ignoreStop = true;
  const before = await readdir(s.versionsDir);
  await assert.rejects(
    s.run("uninstall"),
    /could not be confirmed stopped, so nothing was removed/,
  );
  for (const kept of [s.activation, s.unitFile])
    assert.ok(await exists(kept), `${kept} was removed`);
  assert.deepEqual(await readdir(s.versionsDir), before);

  await writeBuild(s.packageRoot, "2.0.0");
  await assert.rejects(s.run("upgrade"), /not confirmed stopped/);
  assert.equal(
    s.fake.calls.filter((call) => call[2] === "enable").length,
    1,
    "upgrade started a second version",
  );
  assert.equal(await s.serving(), "1.0.0");
});

test("Linux install and upgrade refuse, changing nothing, while another process holds [::1] on the port", async (t) => {
  if (!(await hasIpv6Loopback())) return t.skip("no IPv6 loopback");
  const s = await setup(t);
  const other = createServer().listen(s.port, "::1");
  await new Promise((done) => other.once("listening", done));
  t.after(() => other.close());
  await assert.rejects(s.install(), /Port \d+ is in use/);
  assert.ok(!(await exists(s.unitFile)));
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

  const pid = s.fake.units.get(unit)!.child!.pid;
  const versions = await readdir(s.versionsDir);
  const files = [s.activation, s.unitFile];
  const before = await Promise.all(files.map((file) => readFile(file, "utf8")));
  const calls = s.fake.calls.length;
  await writeBuild(s.packageRoot, "2.0.0");
  await assert.rejects(s.run("upgrade"), /Port \d+ is in use/);
  assert.deepEqual(await readdir(s.versionsDir), versions);
  assert.equal(s.fake.units.get(unit)!.child!.pid, pid);
  assert.deepEqual(
    s.fake.calls
      .slice(calls)
      .filter((call) => call.includes("stop") || call.includes("disable")),
    [],
  );
  assert.equal(await s.serving(), "1.0.0");
  assert.deepEqual(
    await Promise.all(files.map((file) => readFile(file, "utf8"))),
    before,
  );
});

test("a Linux upgrade proceeds while the running job itself holds [::1] on the port", async (t) => {
  if (!(await hasIpv6Loopback())) return t.skip("no IPv6 loopback");
  const s = await setup(t);
  await writeBuild(s.packageRoot, "1.0.0", "ipv6");
  assert.equal(await s.install(), 0);
  await writeBuild(s.packageRoot, "2.0.0", "ipv6");
  assert.equal(await s.run("upgrade"), 0);
  assert.equal(await s.serving(), "2.0.0");
});

test("Linux commands leave alone a unit file another job wrote and a unit run from elsewhere", async (t) => {
  const s = await setup(t);
  assert.equal(await s.install(), 0);
  await writeFile(s.activation, "another job's unit");
  for (const action of ["status", "upgrade", "uninstall"])
    await assert.rejects(
      s.run(action),
      /is not the unit file this data directory installed/,
    );
  assert.equal(await readFile(s.activation, "utf8"), "another job's unit");
  assert.equal(await s.serving(), "1.0.0");

  // Another data directory's job now holds the unit name in systemd.
  await writeFile(s.activation, await readFile(s.unitFile, "utf8"));
  const state = s.fake.units.get(unit)!;
  state.child!.kill("SIGKILL");
  state.child = spawnIdle(t);
  state.program = "/elsewhere/service/versions/1.0.0-x/node";
  const stops = () => s.fake.calls.filter((call) => call[2] === "stop");
  for (const action of ["upgrade", "uninstall"])
    await assert.rejects(
      s.run(action),
      /systemd runs cab-assistant-test from \/elsewhere\/.* it is another job, so it was left alone/,
    );
  assert.equal(stops().length, 0);
  assert.ok(await exists(s.activation));
  assert.ok(await exists(s.unitFile));
});

test("Linux install refuses a unit systemd already knows, an invalid name, root, and no user manager", async (t) => {
  const s = await setup(t);
  await mkdir(join(s.activation, ".."), { recursive: true });
  await writeFile(s.activation, "someone else's");
  await assert.rejects(s.install(), /already exists/);
  await rm(s.activation);

  s.fake.units.set(unit, { enabled: false, program: "/usr/bin/other" });
  await assert.rejects(
    s.install(),
    /systemd already has cab-assistant-test loaded/,
  );
  s.fake.units.delete(unit);

  for (const name of ["cab.service", "-cab", "a/b", "x".repeat(201)])
    await assert.rejects(
      s.run("install", { label: name, port: s.port }),
      /Invalid label/,
    );
  assert.equal(await s.run("status", { uid: 0 }), 2);

  s.fake.noBus = true;
  await assert.rejects(
    s.install(),
    /systemctl could not say whether cab-assistant-test is loaded: no systemd user manager for this login: see docs\/operations\/assistant-service-linux\.md/,
  );
  assert.ok(!(await exists(s.versionsDir)));
  s.fake.noBus = false;
  assert.equal(await s.install(), 0);
  s.fake.noBus = true;
  const status = await s.status();
  assert.match(status, /Starts at boot without login: unknown/);
  assert.match(
    status,
    /Running: unknown \(no systemd user manager for this login/,
  );
});

test("the default unit directory follows XDG_CONFIG_HOME", (t) => {
  const previous = process.env.XDG_CONFIG_HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
  });
  process.env.XDG_CONFIG_HOME = "/x/config";
  assert.equal(defaultUnitDir(), "/x/config/systemd/user");
  process.env.XDG_CONFIG_HOME = "relative";
  assert.match(defaultUnitDir(), /\/\.config\/systemd\/user$/);
});

// Runs against the real user manager, so only where CAB_SYSTEMD_SMOKE=1 says one is set up
// for it (the CI service lane); a developer's own user manager is never touched otherwise.
test("a real systemd user manager installs, upgrades and uninstalls the unit", async (t) => {
  if (process.env.CAB_SYSTEMD_SMOKE !== "1")
    return t.skip("set CAB_SYSTEMD_SMOKE=1 to run against systemd --user");
  const { packageRoot, node, dataDir } = await servicePackage(t);
  const name = `cab-assistant-smoke-${randomBytes(4).toString("hex")}`;
  const unitFile = join(defaultUnitDir(), `${name}.service`);
  const systemctl = (...args: string[]) =>
    promisify(execFile)("systemctl", ["--user", ...args]).catch(
      (error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }),
    );
  t.after(async () => {
    await systemctl("disable", "--now", `${name}.service`);
    await rm(unitFile, { force: true });
    await systemctl("daemon-reload");
  });
  const port = await freePort();
  const lines: string[] = [];
  const run = (action: string, extra: Partial<ServiceCommandOptions> = {}) =>
    serviceCommand(action, {
      dataDir,
      platform: "linux",
      packageRoot,
      node,
      print: (line) => lines.push(line),
      ...extra,
    });
  const serving = async () =>
    (
      (await (await fetch(`http://127.0.0.1:${port}/api/session`)).json()) as {
        version: string;
      }
    ).version;

  assert.equal(await run("install", { label: name, port }), 0);
  assert.equal(await serving(), "1.0.0");
  assert.equal(
    (await systemctl("is-enabled", `${name}.service`)).stdout.trim(),
    "enabled",
  );
  lines.length = 0;
  assert.equal(await run("status"), 0);
  assert.match(lines.join("\n"), /Running: yes, pid \d+/);
  assert.match(lines.join("\n"), /Starts at boot without login: yes/);

  await writeBuild(packageRoot, "2.0.0");
  assert.equal(await run("upgrade"), 0);
  assert.equal(await serving(), "2.0.0");

  assert.equal(await run("uninstall"), 0);
  assert.ok(!(await exists(unitFile)));
  assert.match(
    (await systemctl("show", `${name}.service`, "--property=LoadState")).stdout,
    /LoadState=not-found/,
  );
  assert.ok(await exists(join(dataDir, "auth.json")));
  assert.ok(await exists(join(dataDir, "logs", "service.err.log")));
  assert.ok(!(await exists(join(dataDir, "service", "versions"))));
});
