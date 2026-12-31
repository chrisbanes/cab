import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { PasswordAuth } from "../server/auth.js";
import { assistantTodayResponseSchema } from "../server/contracts.js";
import { CredentialStore } from "../server/credentials.js";
import { openDatabase } from "../server/db.js";
import {
  type InitOptions,
  Prompter,
  runInit,
  type TtyInput,
} from "../server/init.js";
import { mcpSetup, shellWord } from "../server/mcp-setup.js";
import { configSchema } from "../server/service.js";
import { launchAgentPlist } from "../server/service-install.js";
import { systemdUnit } from "../server/service-systemd.js";
import {
  createFixture,
  fakeMcpClientDispatch,
  fakeMcpClients,
  sessionClient,
} from "./fixtures.js";

const cli = fileURLToPath(new URL("../server/cli.js", import.meta.url));
const password = "correct horse battery staple";
const accountSecret = "ACCOUNT-DETAIL-NOT-FOR-OUTPUT";

async function temp(t: TestContext, prefix = "cab-init-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

type Login = "in" | "out" | "none";

/** A directory of fake `claude`, `codex` and `tailscale` executables; the first two also answer `mcp` calls. */
async function fakes(
  t: TestContext,
  {
    claude = "none",
    codex = "none",
    tailscale = "none",
  }: {
    claude?: Login;
    codex?: Login;
    tailscale?: Login;
  },
) {
  const dir = await temp(t, "cab-init-bin-");
  const mcp = await fakeMcpClientDispatch(dir);
  const script = async (name: string, body: string) => {
    await writeFile(join(dir, name), `#!/bin/sh\n${mcp(name)}\n${body}\n`);
    await chmod(join(dir, name), 0o755);
  };
  if (claude !== "none")
    await script(
      "claude",
      `[ "$1 $2 $3" = "auth status --json" ] || exit 2
echo '{"loggedIn": ${claude === "in"}, "email": "${accountSecret}"}'`,
    );
  if (codex !== "none")
    await script(
      "codex",
      `[ "$1 $2" = "login status" ] || exit 2
echo "${accountSecret}"
exit ${codex === "in" ? 0 : 1}`,
    );
  if (tailscale !== "none")
    await script(
      "tailscale",
      `[ "$1 $2" = "status --json" ] || exit 2
echo '{"BackendState": "${tailscale === "in" ? "Running" : "NeedsLogin"}", "Self": {"DNSName": "box.tail1234.ts.net."}}'`,
    );
  // Only the fakes: a real claude, codex or tailscale on this machine must never run.
  return dir;
}

/** Runs `cab-assistant init` as a subprocess; its output must hold no secret. */
async function init(
  t: TestContext,
  {
    path,
    args = [],
    stdin = password,
    dataDir,
    secrets = [password],
  }: {
    path: string;
    args?: string[];
    stdin?: string;
    dataDir?: string;
    secrets?: string[];
  },
) {
  const home = await temp(t, "cab-init-home-");
  const dir = dataDir ?? join(await temp(t), "data");
  const child = spawn(
    process.execPath,
    [cli, "init", "--data-dir", dir, ...args],
    { env: { HOME: home, PATH: path } },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => {
    stdout += c;
  });
  child.stderr.on("data", (c) => {
    stderr += c;
  });
  child.stdin.end(stdin);
  const [code] = (await once(child, "close")) as [number];
  for (const secret of [...secrets, accountSecret]) {
    assert.ok(!stdout.includes(secret), "a secret is in stdout");
    assert.ok(!stderr.includes(secret), "a secret is in stderr");
  }
  return { code, stdout, stderr, dir, home };
}

async function accepts(dataDir: string, candidate: string) {
  const auth = await PasswordAuth.open({
    authFile: join(dataDir, "auth.json"),
    db: openDatabase(":memory:"),
    origins: ["http://127.0.0.1:8788"],
  });
  try {
    const session = auth.createAnonymousSession("http://127.0.0.1:8788");
    return (
      (await auth.authenticate(
        session.id,
        candidate,
        "http://127.0.0.1:8788",
      )) !== undefined
    );
  } finally {
    auth.close();
  }
}

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

const configOf = async (dir: string) =>
  JSON.parse(await readFile(join(dir, "config.json"), "utf8"));

test("init writes a valid config and the password for a signed-in claude", async (t) => {
  const path = await fakes(t, { claude: "in", codex: "out" });
  const run = await init(t, { path });
  assert.equal(run.code, 0, run.stderr);
  const config = await configOf(run.dir);
  configSchema.parse(config);
  assert.deepEqual(config, { agent: { runtime: "claude" } });
  assert.equal((await stat(join(run.dir, "config.json"))).mode & 0o777, 0o600);
  assert.ok(await accepts(run.dir, password));
  assert.ok(!(await accepts(run.dir, "wrong")));
});

test("init picks the one runtime that is signed in and applies --model", async (t) => {
  const path = await fakes(t, { claude: "out", codex: "in" });
  const run = await init(t, { path, args: ["--model", "gpt-x"] });
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual((await configOf(run.dir)).agent, {
    runtime: "codex",
    model: "gpt-x",
  });
});

test("init with no signed-in runtime prints login commands and writes nothing", async (t) => {
  const path = await fakes(t, { claude: "out", codex: "out" });
  const run = await init(t, { path });
  assert.equal(run.code, 1);
  assert.match(run.stderr, /claude auth login/);
  assert.match(run.stderr, /codex login/);
  assert.ok(!(await exists(join(run.dir, "config.json"))));
  assert.ok(!(await exists(join(run.dir, "auth.json"))));
});

test("init keeps other config keys and replaces the agent only with --runtime", async (t) => {
  const path = await fakes(t, { claude: "in", codex: "out" });
  const dir = join(await temp(t), "data");
  await mkdir(dir);
  const kept = {
    wiki: "/tmp/wiki",
    secrets: { TOKEN: "s3cret-value" },
    agent: { runtime: "codex", instructions: "Be brief." },
  };
  await writeFile(join(dir, "config.json"), JSON.stringify(kept));
  const same = await init(t, {
    path,
    dataDir: dir,
    secrets: [password, "s3cret-value"],
  });
  assert.equal(same.code, 0, same.stderr);
  assert.deepEqual(await configOf(dir), kept);
  assert.ok(await accepts(dir, password));
  const changed = await init(t, {
    path,
    dataDir: dir,
    stdin: "second password\n",
    secrets: [password, "second password", "s3cret-value"],
  });
  assert.equal(changed.code, 0, changed.stderr);
  assert.match(changed.stdout, /Changed the sign-in password/);
  assert.ok(await accepts(dir, "second password"));
  assert.ok(!(await accepts(dir, password)));
  const kept2 = await init(t, { path, dataDir: dir, stdin: "" });
  assert.match(kept2.stdout, /Kept the existing sign-in password/);
  assert.ok(await accepts(dir, "second password"));

  const replaced = await init(t, {
    path,
    dataDir: dir,
    args: ["--runtime", "claude"],
    secrets: [password, "s3cret-value"],
  });
  assert.equal(replaced.code, 0, replaced.stderr);
  assert.deepEqual(await configOf(dir), {
    ...kept,
    agent: { runtime: "claude" },
  });
});

// Signals on stderr when the command first reads stdin: past its check for auth.json.
const stdinHook = `data:text/javascript,${encodeURIComponent(
  `const input = process.stdin, read = input[Symbol.asyncIterator];
input[Symbol.asyncIterator] = function () { process.stderr.write("reading stdin\\n"); return read.call(this); };`,
)}`;

/** Starts `cab-assistant <args>`, resolving once it reads stdin; `finish` sends it and waits. */
async function readingStdin(t: TestContext, args: string[], path = "") {
  const home = await temp(t, "cab-init-home-");
  const child = spawn(process.execPath, ["--import", stdinHook, cli, ...args], {
    env: { HOME: home, PATH: path },
  });
  t.after(() => child.kill());
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => {
    stdout += c;
  });
  const reading = new Promise<void>((resolve) =>
    child.stderr.on("data", (c) => {
      stderr += c;
      if (stderr.includes("reading stdin")) resolve();
    }),
  );
  await Promise.race([
    reading,
    once(child, "close").then(() => assert.fail(stderr)),
  ]);
  return {
    async finish(input: string) {
      child.stdin.end(input);
      const [code] = (await once(child, "close")) as [number];
      assert.ok(
        !`${stdout}${stderr}`.includes(input),
        "the password is output",
      );
      return { code, stdout, stderr };
    },
  };
}

/** The data directory's auth files: only auth.json itself, never a staged copy. */
const authFiles = async (dir: string) =>
  (await readdir(dir)).filter((name) => name.includes("auth.json"));

test("password sets a first password, then changes it in place", async (t) => {
  const dir = await temp(t);
  const first = await (
    await readingStdin(t, ["password", "--data-dir", dir])
  ).finish(password);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /^Set the sign-in password\.$/m);
  const changed = await (
    await readingStdin(t, ["password", "--data-dir", dir])
  ).finish("second password");
  assert.equal(changed.code, 0, changed.stderr);
  assert.match(
    changed.stdout,
    /Changed the sign-in password; restart a running service to apply it\./,
  );
  assert.ok(await accepts(dir, "second password"));
  assert.ok(!(await accepts(dir, password)));
  assert.equal((await stat(join(dir, "auth.json"))).mode & 0o777, 0o600);
  assert.deepEqual(await authFiles(dir), ["auth.json"]);
});

test("a first password fails and changes nothing when another setup sets one meanwhile", async (t) => {
  const other = join(await temp(t), "auth.json");
  await PasswordAuth.initialize(other, "other setup's");
  const passwordDir = await temp(t);
  const command = await readingStdin(t, [
    "password",
    "--data-dir",
    passwordDir,
  ]);
  await copyFile(other, join(passwordDir, "auth.json"));
  const set = await command.finish(password);
  assert.notEqual(set.code, 0, set.stdout);

  // init checks before its sign-in probes: the other password appears during one.
  const initDir = await temp(t);
  const bin = await temp(t, "cab-init-bin-");
  await writeFile(
    join(bin, "claude"),
    `#!/bin/sh\n/bin/cp ${JSON.stringify(other)} ${JSON.stringify(join(initDir, "auth.json"))}\necho '{"loggedIn": true}'\n`,
  );
  await chmod(join(bin, "claude"), 0o755);
  const initialized = await init(t, { path: bin, dataDir: initDir });
  assert.notEqual(initialized.code, 0, initialized.stdout);
  assert.ok(!(await exists(join(initDir, "config.json"))));

  for (const dir of [passwordDir, initDir]) {
    assert.ok(await accepts(dir, "other setup's"));
    assert.ok(!(await accepts(dir, password)));
    assert.deepEqual(await authFiles(dir), ["auth.json"]);
  }
});

test("init leaves an invalid config untouched and does not echo its text", async (t) => {
  const path = await fakes(t, { claude: "in" });
  for (const text of [
    '{"agent": {"runtime": "gpt"}, "secrets": {"A": "s3cret-value"}',
    '{"agent": {"runtime": "gpt"}, "secrets": {"A": "s3cret-value"}}',
  ]) {
    const dir = join(await temp(t), "data");
    await mkdir(dir);
    await writeFile(join(dir, "config.json"), text);
    const run = await init(t, {
      path,
      dataDir: dir,
      secrets: [password, "s3cret-value"],
    });
    assert.equal(run.code, 1);
    assert.match(run.stderr, /config\.json/);
    assert.equal(await readFile(join(dir, "config.json"), "utf8"), text);
    assert.ok(!(await exists(join(dir, "auth.json"))));
  }
});

test("init with tailscale signed in prints the serve command, URL and QR code", async (t) => {
  const path = await fakes(t, { claude: "in", tailscale: "in" });
  const run = await init(t, { path, args: ["--port", "9001"] });
  assert.equal(run.code, 0, run.stderr);
  assert.match(
    run.stdout,
    /^ {2}tailscale serve --bg http:\/\/127\.0\.0\.1:9001$/m,
  );
  assert.match(run.stdout, /https:\/\/box\.tail1234\.ts\.net/);
  assert.match(run.stdout, /[█▀▄]/);
  assert.match(
    run.stdout,
    /cab-assistant serve --port 9001 --origin https:\/\/box\.tail1234\.ts\.net/,
  );
  assert.match(
    run.stdout,
    /Sign in at https:\/\/box\.tail1234\.ts\.net once the tailscale serve command above is running\.$/m,
  );
});

test("init without a signed-in tailscale prints manual HTTPS guidance and succeeds", async (t) => {
  for (const tailscale of ["out", "none"] as const) {
    const path = await fakes(t, { claude: "in", tailscale });
    const run = await init(t, { path });
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /Phone access needs HTTPS/);
    assert.match(run.stdout, /--origin https:\/\/YOUR-HOST/);
    assert.ok(!run.stdout.includes("box.tail1234"));
  }
});

test("init --sample records one decision in Today and revokes its credential", async (t) => {
  const fixture = await createFixture(t);
  const web = await fixture.startWeb();
  const path = await fakes(t, { claude: "in" });
  const run = await init(t, {
    path,
    dataDir: fixture.dataDir,
    stdin: "",
    args: ["--sample", "--port", new URL(web.origin).port],
    secrets: [fixture.password],
  });
  assert.equal(run.code, 0, run.stderr);
  const operator = await sessionClient(web);
  const today = assistantTodayResponseSchema.parse(
    await (await operator.get("/api/assistant/v1/today")).json(),
  );
  const asked = today.decisions.filter(
    (d) => d.outside?.name === "cab-assistant init",
  );
  assert.equal(asked.length, 1);
  const credentials = fixture.service.credentials
    .list()
    .filter((c) => c.name === "cab-assistant init");
  assert.deepEqual(
    credentials.map((c) => c.state),
    ["revoked"],
  );
  // The token is never printed, and the revoked credential no longer works.
  assert.ok(!/ens_[0-9a-f-]{36}_/.test(run.stdout + run.stderr));
});

test("init --sample with the service not running skips the sample and succeeds", async (t) => {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  server.close();
  const path = await fakes(t, { claude: "in" });
  const run = await init(t, {
    path,
    args: ["--sample", "--port", String(port)],
  });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /not answering/);
});

test("init --sample sends nothing to a listener that is not cab-assistant", async (t) => {
  const requests: string[] = [];
  const foreign = createHttpServer((req, res) => {
    requests.push(
      `${req.method} ${req.url} ${req.headers.authorization ?? ""}`,
    );
    res.end("hello");
  });
  foreign.listen(0, "127.0.0.1");
  await once(foreign, "listening");
  t.after(() => foreign.close());
  const { port } = foreign.address() as { port: number };
  const path = await fakes(t, { claude: "in" });
  const run = await init(t, {
    path,
    args: ["--sample", "--port", String(port)],
  });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /not answering/);
  assert.deepEqual(requests, [`GET /api/session `]);
});

test("serve without a sign-in password points to init", async (t) => {
  const dir = join(await temp(t), "data");
  const child = spawn(process.execPath, [cli, "serve", "--data-dir", dir]);
  let stderr = "";
  child.stderr.on("data", (c) => {
    stderr += c;
  });
  const [code] = (await once(child, "close")) as [number];
  assert.equal(code, 1);
  assert.match(stderr, /run cab-assistant init/);
});

// In-process runs: they read PATH and drive prompts and bundled starters.

function sink() {
  const chunks: string[] = [];
  return {
    stream: new Writable({
      write(chunk, _encoding, done) {
        chunks.push(String(chunk));
        done();
      },
    }),
    text: () => chunks.join(""),
  };
}

/** A fake terminal; `modes` records each raw-mode change. */
function terminal() {
  const input = new PassThrough();
  const modes: boolean[] = [];
  return Object.assign(input, {
    modes,
    setRawMode: (mode: boolean) => {
      modes.push(mode);
      return input;
    },
  }) as TtyInput & PassThrough & { modes: boolean[] };
}

async function inProcess(
  t: TestContext,
  path: string,
  options: Partial<InitOptions> & { dataDir: string },
) {
  const previous = process.env.PATH;
  process.env.PATH = path;
  t.after(() => {
    process.env.PATH = previous;
  });
  const output = sink();
  const error = sink();
  const dbFile = join(options.dataDir, "assistant.sqlite");
  // Never the operator's own client config or skills.
  const home = await temp(t, "cab-init-home-");
  const code = await runInit({
    home,
    // Nothing listens here, so the sample offer is never made.
    port: 1,
    installService: false,
    sample: false,
    interactive: false,
    input: Readable.from([]),
    output: output.stream,
    error: error.stream,
    database: async (use) => {
      const db = openDatabase(dbFile);
      try {
        return use(db);
      } finally {
        db.close();
      }
    },
    ...options,
  });
  process.env.PATH = previous;
  return { code, stdout: output.text(), stderr: error.text(), home };
}

/** A loader for one bundled starter, `nudge`. */
const bundled = (file: string) => async () => [{ id: "nudge", file }];

test("a bundled starter imports paused, and none skips", async (t) => {
  const path = await fakes(t, { claude: "in" });
  const starters = bundled(
    "---\nname: PR nudge\nintervalMinutes: 30\nrequires: [gh]\n---\n\nCheck my open PRs.\n",
  );
  const dataDir = join(await temp(t), "data");
  const imported = await inProcess(t, path, {
    dataDir,
    starters,
    starter: "nudge",
    input: Readable.from([password]),
  });
  assert.equal(imported.code, 0, imported.stderr);
  assert.match(imported.stdout, /Imported starter nudge .*\(paused\)/);
  assert.match(imported.stdout, /^Requires: gh$/m);
  const db = openDatabase(join(dataDir, "assistant.sqlite"));
  t.after(() => db.close());
  assert.deepEqual(
    db
      .prepare("SELECT state FROM watches")
      .all()
      .map((r) => r.state),
    ["paused"],
  );
  const again = await inProcess(t, path, {
    dataDir,
    starters,
    starter: "nudge",
  });
  assert.match(again.stdout, /already imported/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM watches").get()!.n, 1);

  const missing = await inProcess(t, path, {
    dataDir,
    starters: async () => [],
  });
  assert.equal(missing.code, 0, missing.stderr);
  assert.match(missing.stdout, /No bundled starters/);
  const unknown = await inProcess(t, path, {
    dataDir,
    starters,
    starter: "nope",
  });
  assert.equal(unknown.code, 1);
});

test("a thread with the starter's name but no watch does not block the import", async (t) => {
  const path = await fakes(t, { claude: "in" });
  const starters = bundled(
    "---\nname: PR nudge\nintervalMinutes: 30\n---\n\nCheck my open PRs.\n",
  );
  const dataDir = join(await temp(t), "data");
  await mkdir(dataDir);
  const db = openDatabase(join(dataDir, "assistant.sqlite"));
  db.prepare("INSERT INTO threads (id, title, createdAt) VALUES (?, ?, ?)").run(
    "t1",
    "PR nudge",
    Date.now(),
  );
  db.close();
  const run = await inProcess(t, path, {
    dataDir,
    starters,
    starter: "nudge",
    input: Readable.from([password]),
  });
  assert.match(run.stdout, /Imported starter nudge/);
});

test("an installed macOS service is reported and its own address is the sign-in address", async (t) => {
  const path = await fakes(t, { claude: "in", tailscale: "in" });
  const dataDir = join(await temp(t), "data");
  await mkdir(join(dataDir, "service"), { recursive: true });
  const plist = join(dataDir, "service", "launchagent.plist");
  await writeFile(
    plist,
    launchAgentPlist({
      label: "local.cab.assistant",
      node: "/usr/bin/node",
      cli: "/opt/cab/cli.js",
      dataDir,
      port: 9100,
      origins: ["https://other.example.net"],
      path: "/usr/bin",
      stdout: "/tmp/out.log",
      stderr: "/tmp/err.log",
    }),
  );
  const run = await inProcess(t, path, {
    dataDir,
    installService: true,
    platform: "darwin",
    input: Readable.from([password]),
    starters: async () => [],
  });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Service already installed/);
  assert.ok(!/Run it yourself|install failed/.test(run.stdout));
  // Tailscale would suggest box.tail1234.ts.net; the installed job runs under another origin.
  assert.match(run.stdout, /^Sign in at https:\/\/other\.example\.net\.$/m);
  assert.match(
    run.stdout,
    /^Phone URL: https:\/\/other\.example\.net, the installed service's address\.$/m,
  );
  assert.ok(!run.stdout.includes("tailscale serve"));
  assert.ok(!run.stdout.includes("box.tail1234"));

  await writeFile(plist, "<plist/>");
  const unreadable = await inProcess(t, path, {
    dataDir,
    platform: "darwin",
    starters: async () => [],
  });
  assert.match(
    unreadable.stdout,
    /Sign in at the address `cab-assistant service status` shows/,
  );
  assert.ok(!/Sign in at https/.test(unreadable.stdout));
  assert.ok(!unreadable.stdout.includes("box.tail1234"));
});

test("init --sample with an installed service points to that service's address", async (t) => {
  const fixture = await createFixture(t);
  const web = await fixture.startWeb();
  const path = await fakes(t, { claude: "in", tailscale: "in" });
  await mkdir(join(fixture.dataDir, "service"), { recursive: true });
  await writeFile(
    join(fixture.dataDir, "service", "launchagent.plist"),
    launchAgentPlist({
      label: "local.cab.assistant",
      node: "/usr/bin/node",
      cli: "/opt/cab/cli.js",
      dataDir: fixture.dataDir,
      port: Number(new URL(web.origin).port),
      origins: ["https://other.example.net"],
      path: "/usr/bin",
      stdout: "/tmp/out.log",
      stderr: "/tmp/err.log",
    }),
  );
  // The default --port (1) is not the installed service's port.
  const run = await inProcess(t, path, {
    dataDir: fixture.dataDir,
    sample: true,
    platform: "darwin",
    starters: async () => [],
  });
  assert.equal(run.code, 0, run.stderr);
  assert.match(
    run.stdout,
    /^Sent a sample decision: open https:\/\/other\.example\.net to answer it in Today\.$/m,
  );
  assert.ok(!run.stdout.includes("box.tail1234"));
  const operator = await sessionClient(web);
  const today = assistantTodayResponseSchema.parse(
    await (await operator.get("/api/assistant/v1/today")).json(),
  );
  assert.equal(
    today.decisions.filter((d) => d.outside?.name === "cab-assistant init")
      .length,
    1,
  );
});

test("init imports a real bundled starter paused", async (t) => {
  const path = await fakes(t, { claude: "in" });
  const dataDir = join(await temp(t), "data");
  // No `starters` option: the package's own assistant/starters, through readStarters.
  const run = await inProcess(t, path, {
    dataDir,
    starter: "pr-review-nudge",
    input: Readable.from([password]),
  });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Imported starter pr-review-nudge .*\(paused\)/);
  assert.match(run.stdout, /^Requires: gh$/m);
  const db = openDatabase(join(dataDir, "assistant.sqlite"));
  t.after(() => db.close());
  assert.deepEqual(
    db
      .prepare(
        "SELECT w.state, t.title FROM watches w JOIN threads t ON t.id = w.homeThreadId",
      )
      .all()
      .map((r) => [r.state, r.title]),
    [["paused", "PR and review nudge"]],
  );
  const unknown = await inProcess(t, path, { dataDir, starter: "nope" });
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /pr-review-nudge/);
});

test("init adds a starter's domains to config.json only when the operator says yes", async (t) => {
  const path = await fakes(t, { claude: "in" });
  const config = `${JSON.stringify(
    {
      agent: { runtime: "claude" },
      secrets: { TOKEN: "x" },
      network: { allowedDomains: ["github.com"] },
    },
    null,
    2,
  )}\n`;
  const start = async () => {
    const dataDir = join(await temp(t), "data");
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "config.json"), config, { mode: 0o600 });
    return dataDir;
  };
  const interactive = async (answer: string) => {
    const dataDir = await start();
    const input = terminal();
    input.write(`skip\rpa55word\rpa55word\rn\rn\rn\r${answer}\r`);
    const run = await inProcess(t, path, {
      dataDir,
      interactive: true,
      input,
      starter: "pr-review-nudge",
      platform: "win32",
    });
    assert.equal(run.code, 0, run.stderr);
    assert.match(
      run.stdout,
      /Add api\.github\.com to config\.json's network\.allowedDomains/,
    );
    return { dataDir, run };
  };

  const yes = await interactive("y");
  assert.match(
    yes.run.stdout,
    /^Added api\.github\.com to config\.json's network\.allowedDomains\.$/m,
  );
  assert.deepEqual(await configOf(yes.dataDir), {
    agent: { runtime: "claude" },
    secrets: { TOKEN: "x" },
    network: { allowedDomains: ["github.com", "api.github.com"] },
  });
  assert.equal(
    (await stat(join(yes.dataDir, "config.json"))).mode & 0o777,
    0o600,
  );

  // The default answer is no.
  const no = await interactive("");
  assert.match(
    no.run.stdout,
    /Runs need api\.github\.com, which config\.json does not allow yet/,
  );
  assert.equal(await readFile(join(no.dataDir, "config.json"), "utf8"), config);

  const dataDir = await start();
  const unattended = await inProcess(t, path, {
    dataDir,
    starter: "pr-review-nudge",
    input: Readable.from([password]),
  });
  assert.equal(unattended.code, 0, unattended.stderr);
  assert.match(unattended.stdout, /"allowedDomains": \["api\.github\.com"\]/);
  assert.equal(await readFile(join(dataDir, "config.json"), "utf8"), config);
});

test("a loopback --origin is not called refused", async (t) => {
  const path = await fakes(t, { claude: "in" });
  const run = await init(t, {
    path,
    args: ["--port", "9002", "--origin", "http://127.0.0.1:9002"],
  });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /^Sign in at http:\/\/127\.0\.0\.1:9002\.$/m);
});

test("init passes every --origin to serve and signs in at the https one, without asking Tailscale", async (t) => {
  const path = await fakes(t, { claude: "in", tailscale: "in" });
  const run = await init(t, {
    path,
    args: [
      "--port",
      "9003",
      "--origin",
      "http://localhost:9003",
      "--origin",
      "https://a.example.net",
      "--origin",
      "https://a.example.net",
    ],
  });
  assert.equal(run.code, 0, run.stderr);
  assert.match(
    run.stdout,
    /cab-assistant serve --port 9003 --origin http:\/\/localhost:9003 --origin https:\/\/a\.example\.net/,
  );
  assert.match(run.stdout, /^Phone URL: https:\/\/a\.example\.net$/m);
  assert.match(run.stdout, /^Sign in at https:\/\/a\.example\.net\.$/m);
  assert.ok(!run.stdout.includes("box.tail1234"));
});
test("init refuses an --origin serve would refuse, before changing anything", async (t) => {
  const path = await fakes(t, { claude: "in" });
  for (const [origin, message] of [
    ["https://localhost:9004", /share the host localhost:9004/],
    ["http://box.example.net", /Invalid origin http:\/\/box\.example\.net/],
  ] as const) {
    const run = await init(t, {
      path,
      args: ["--port", "9004", "--origin", origin],
    });
    assert.equal(run.code, 2, origin);
    assert.match(run.stderr, message);
    assert.ok(!(await exists(join(run.dir, "auth.json"))));
  }
});

test("the service offer is skipped on unsupported platforms", async (t) => {
  const path = await fakes(t, { claude: "in" });
  const dataDir = join(await temp(t), "data");
  const run = await inProcess(t, path, {
    dataDir,
    installService: true,
    platform: "win32",
    input: Readable.from([password]),
    starters: async () => [],
  });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /runs on macOS and Linux only/);
});

test("init on Linux offers the service and reports an installed unit's address", async (t) => {
  const path = await fakes(t, { claude: "in" });
  const dataDir = join(await temp(t), "data");
  const input = terminal();
  input.write("skip\rpa55word\rpa55word\rn\rn\rn\rn\r");
  const offered = await inProcess(t, path, {
    dataDir,
    interactive: true,
    input,
    starters: async () => [],
    platform: "linux",
  });
  assert.equal(offered.code, 0, offered.stderr);
  assert.match(
    offered.stdout,
    /Install cab-assistant as a background service\?/,
  );
  assert.match(offered.stdout, /^Not installed as a service\. Run: /m);

  await mkdir(join(dataDir, "service"), { recursive: true });
  await writeFile(
    join(dataDir, "service", "cab-assistant.service"),
    systemdUnit({
      label: "cab-assistant",
      node: "/usr/bin/node",
      cli: "/opt/cab/cli.js",
      dataDir,
      port: 9100,
      origins: ["https://other.example.net"],
      path: "/usr/bin",
      stdout: "/tmp/out.log",
      stderr: "/tmp/err.log",
    }),
  );
  const installed = await inProcess(t, path, {
    dataDir,
    installService: true,
    platform: "linux",
    starters: async () => [],
  });
  assert.equal(installed.code, 0, installed.stderr);
  assert.match(installed.stdout, /Service already installed/);
  assert.match(
    installed.stdout,
    /^Phone URL: https:\/\/other\.example\.net, the installed service's address\.$/m,
  );
});

test("the masked prompt echoes nothing of the password and backspace edits it", async (t) => {
  const input = terminal();
  const output = sink();
  const prompter = new Prompter(input, output.stream);
  t.after(() => prompter.close());
  assert.deepEqual(input.modes, [], "raw mode is off until a prompt reads");
  const typed = prompter.line("Password:", true);
  input.write("hunterX\x7f2\r");
  assert.equal(await typed, "hunter2");
  assert.deepEqual(input.modes, [true, false]);
  const visible = prompter.line("Name:");
  input.write("ab\x7fc\r");
  assert.equal(await visible, "ac");
  assert.ok(!/hunter|X|2/.test(output.text().replace("Password:", "")));
  const cancelled = prompter.line("Password:", true);
  input.write("\x03");
  await assert.rejects(cancelled);
});

test("an interactive init asks for the password twice and keeps it off the screen", async (t) => {
  const path = await fakes(t, { claude: "in" });
  const dataDir = join(await temp(t), "data");
  const input = terminal();
  // Mismatch first, then a match; answers wait in the buffer for their prompts.
  input.write("skip\rone\rtwo\rpa55word\rpa55word\rn\rn\rn\r");
  const run = await inProcess(t, path, {
    dataDir,
    interactive: true,
    input,
    starters: async () => [],
    platform: "win32",
  });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /The passwords differ/);
  assert.ok(!run.stdout.includes("pa55word"));
  assert.ok(await accepts(dataDir, "pa55word"));
});

/** Sets the host time zone for the rest of the test. */
function hostZone(t: TestContext, zone: string) {
  const previous = process.env.TZ;
  process.env.TZ = zone;
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
}

/** An interactive init with no starters or service offer, answering `answers`. */
async function answered(
  t: TestContext,
  path: string,
  dataDir: string,
  answers: string,
) {
  const input = terminal();
  input.write(answers);
  return inProcess(t, path, {
    dataDir,
    interactive: true,
    input,
    starters: async () => [],
    platform: "win32",
  });
}

const london = ["08:30", "13:00", "17:30"];

test("accepting the default check-in times writes them in the host zone and Today shows the next one", async (t) => {
  hostZone(t, "Europe/London");
  const path = await fakes(t, { claude: "in" });
  const dataDir = join(await temp(t), "data");
  const run = await answered(
    t,
    path,
    dataDir,
    "\rpa55word\rpa55word\rn\rn\rn\r",
  );
  assert.equal(run.code, 0, run.stderr);
  assert.match(
    run.stdout,
    /^Check-ins: weekdays 08:30, 13:00, 17:30 in Europe\/London\.$/m,
  );
  const config = await configOf(dataDir);
  configSchema.parse(config);
  assert.deepEqual(config, {
    agent: { runtime: "claude" },
    attention: { checkIns: { weekdays: london, timeZone: "Europe/London" } },
  });
  assert.equal((await stat(join(dataDir, "config.json"))).mode & 0o777, 0o600);

  const fixture = await createFixture(t);
  const web = await fixture.startWeb();
  const today = async () =>
    assistantTodayResponseSchema.parse(
      await (
        await (await sessionClient(web)).get("/api/assistant/v1/today")
      ).json(),
    ).nextCheckInAt;
  assert.equal(await today(), null);
  // Defaults, then keep the password.
  const accepted = await answered(t, path, fixture.dataDir, "\r\rn\rn\rn\r");
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.notEqual(await today(), null);
});

test("an interactive init takes custom check-in times, re-asks after an invalid one, and skip sets none", async (t) => {
  hostZone(t, "Europe/London");
  const path = await fakes(t, { claude: "in" });
  const custom = join(await temp(t), "data");
  const run = await answered(
    t,
    path,
    custom,
    "25:00\r 09:00 , 17:00\rpa55word\rpa55word\rn\rn\rn\r",
  );
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /^Check-ins: "25:00" is not an HH:MM time\.$/m);
  assert.deepEqual((await configOf(custom)).attention, {
    checkIns: { weekdays: ["09:00", "17:00"], timeZone: "Europe/London" },
  });
  // Removing the only attention key drops `attention`.
  const removed = await inProcess(t, path, {
    dataDir: custom,
    checkIns: "none",
  });
  assert.equal(removed.code, 0, removed.stderr);
  assert.match(removed.stdout, /Removed check-ins/);
  assert.deepEqual(await configOf(custom), { agent: { runtime: "claude" } });

  const skipped = join(await temp(t), "data");
  const none = await answered(
    t,
    path,
    skipped,
    "skip\rpa55word\rpa55word\rn\rn\rn\r",
  );
  assert.equal(none.code, 0, none.stderr);
  assert.deepEqual(await configOf(skipped), { agent: { runtime: "claude" } });
});

test("--check-ins sets weekday times and keeps the rest; re-runs keep them; none removes them", async (t) => {
  hostZone(t, "Europe/London");
  const path = await fakes(t, { claude: "in" });
  const dataDir = join(await temp(t), "data");
  await mkdir(dataDir);
  await writeFile(
    join(dataDir, "config.json"),
    JSON.stringify({
      agent: { runtime: "claude" },
      secrets: { TOKEN: "x" },
      attention: {
        checkIntervalMinutes: 60,
        checkIns: { weekdays: ["10:00"], weekends: [] },
      },
    }),
  );
  const set = await inProcess(t, path, {
    dataDir,
    checkIns: "09:00,17:00",
    input: Readable.from([password]),
  });
  assert.equal(set.code, 0, set.stderr);
  assert.deepEqual(await configOf(dataDir), {
    agent: { runtime: "claude" },
    secrets: { TOKEN: "x" },
    attention: {
      checkIntervalMinutes: 60,
      checkIns: {
        weekdays: ["09:00", "17:00"],
        weekends: [],
        timeZone: "Europe/London",
      },
    },
  });

  const written = await readFile(join(dataDir, "config.json"), "utf8");
  const unattended = await inProcess(t, path, { dataDir });
  assert.equal(unattended.code, 0, unattended.stderr);
  // Keep the check-ins, keep the password.
  const kept = await answered(t, path, dataDir, "\r\rn\rn\rn\r");
  assert.equal(kept.code, 0, kept.stderr);
  assert.match(
    kept.stdout,
    /Check-ins: weekdays 09:00, 17:00 in Europe\/London\./,
  );
  assert.equal(await readFile(join(dataDir, "config.json"), "utf8"), written);

  const removed = await inProcess(t, path, { dataDir, checkIns: "none" });
  assert.equal(removed.code, 0, removed.stderr);
  assert.deepEqual((await configOf(dataDir)).attention, {
    checkIntervalMinutes: 60,
  });
});

test("an invalid --check-ins names the problem and writes nothing", async (t) => {
  const path = await fakes(t, { claude: "in" });
  const dataDir = join(await temp(t), "data");
  await mkdir(dataDir);
  const text = JSON.stringify({ agent: { runtime: "claude" } });
  await writeFile(join(dataDir, "config.json"), text);
  for (const [checkIns, reason] of [
    ["25:00", /"25:00" is not an HH:MM time/],
    ["9:00", /"9:00" is not an HH:MM time/],
    ["09:00, 09:00", /lists a time twice/],
  ] as const) {
    const run = await inProcess(t, path, {
      dataDir,
      checkIns,
      input: Readable.from([password]),
    });
    assert.equal(run.code, 1);
    assert.match(run.stderr, reason);
    assert.equal(await readFile(join(dataDir, "config.json"), "utf8"), text);
    assert.ok(!(await exists(join(dataDir, "auth.json"))));
  }
});

test("a host zone with no IANA name leaves timeZone out", async (t) => {
  hostZone(t, "Nowhere/Fake");
  const path = await fakes(t, { claude: "in" });
  const dataDir = join(await temp(t), "data");
  const run = await inProcess(t, path, {
    dataDir,
    checkIns: "09:00",
    input: Readable.from([password]),
  });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /in the system time zone/);
  assert.deepEqual((await configOf(dataDir)).attention, {
    checkIns: { weekdays: ["09:00"] },
  });
});

for (const [host, wrote] of [
  ["Europe/London", /in America\/New_York\./],
  ["Nowhere/Fake", /in America\/New_York\./],
] as const)
  test(`--check-ins keeps a saved time zone on host zone ${host}`, async (t) => {
    hostZone(t, host);
    const path = await fakes(t, { claude: "in" });
    const dataDir = join(await temp(t), "data");
    await mkdir(dataDir);
    await writeFile(
      join(dataDir, "config.json"),
      JSON.stringify({
        agent: { runtime: "claude" },
        attention: {
          checkIns: { weekdays: ["10:00"], timeZone: "America/New_York" },
        },
      }),
    );
    const run = await inProcess(t, path, {
      dataDir,
      checkIns: "09:00",
      input: Readable.from([password]),
    });
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, wrote);
    assert.deepEqual((await configOf(dataDir)).attention, {
      checkIns: { weekdays: ["09:00"], timeZone: "America/New_York" },
    });
  });

const tokenFile = (dataDir: string, client: string) =>
  join(dataDir, "tokens", `${client}.token`);

/** The data directory's credentials. */
function credentialsOf(t: TestContext, dataDir: string) {
  const db = openDatabase(join(dataDir, "assistant.sqlite"));
  t.after(() => db.close());
  return new CredentialStore(db);
}

test("an interactive init connects each accepted client with its own read-write credential in an owner-only file", async (t) => {
  const path = await fakes(t, { claude: "in", codex: "out" });
  const dataDir = join(await temp(t), "data");
  // Both runtimes are on PATH, so both offers default to yes.
  const run = await answered(
    t,
    path,
    dataDir,
    "skip\rpa55word\rpa55word\r\r\r\r",
  );
  assert.equal(run.code, 0, run.stderr);
  assert.match(
    run.stdout,
    /Connect Claude Code to cab \(cab-assistant mcp\)\? \[Y\/n\]/,
  );
  assert.equal((await stat(join(dataDir, "tokens"))).mode & 0o777, 0o700);
  const store = credentialsOf(t, dataDir);
  for (const [client, name] of [
    ["claude", "Claude Code"],
    ["codex", "Codex"],
  ] as const) {
    const file = tokenFile(dataDir, client);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const text = await readFile(file, "utf8");
    assert.match(text, /^ens_\S+\n$/);
    const token = text.trim();
    assert.ok(!run.stdout.includes(token), "the token is in stdout");
    assert.ok(!run.stderr.includes(token), "the token is in stderr");
    const verified = store.verify(token);
    assert.equal(verified?.scope, "read-write");
    assert.equal(store.list().find((c) => c.id === verified.id)?.name, name);
    assert.ok(run.stdout.includes(`Added cab in ${name}: ${client} mcp add`));
    assert.ok(!(await exists(join(run.home, `.${client}`, "skills", "cab"))));
  }
  assert.equal(store.list().length, 2);
});

test("declining the offers, or a non-interactive init without --connect, connects nothing", async (t) => {
  const path = await fakes(t, { claude: "in" });
  const declined = join(await temp(t), "data");
  // Codex is not on PATH, so Enter declines it.
  const run = await answered(
    t,
    path,
    declined,
    "skip\rpa55word\rpa55word\rn\r\r\r",
  );
  assert.equal(run.code, 0, run.stderr);
  assert.match(
    run.stdout,
    /Connect Codex to cab \(cab-assistant mcp\)\? \[y\/N\]/,
  );
  const unattended = join(await temp(t), "data");
  const quiet = await inProcess(t, path, {
    dataDir: unattended,
    input: Readable.from([password]),
    starters: async () => [],
  });
  assert.equal(quiet.code, 0, quiet.stderr);
  for (const [dataDir, output] of [
    [declined, run.stdout],
    [unattended, quiet.stdout],
  ] as const) {
    assert.ok(!(await exists(join(dataDir, "tokens"))));
    assert.deepEqual(credentialsOf(t, dataDir).list(), []);
    assert.ok(!/mcp add|mcp_servers/.test(output));
  }
});

test("init --connect codex connects only Codex, at --port's address", async (t) => {
  const path = await fakes(t, { claude: "in", codex: "in" });
  const run = await init(t, {
    path,
    args: ["--connect", "codex", "--port", "9003"],
  });
  assert.equal(run.code, 0, run.stderr);
  const file = tokenFile(run.dir, "codex");
  const token = (await readFile(file, "utf8")).trim();
  assert.ok(!run.stdout.includes(token) && !run.stderr.includes(token));
  assert.ok(
    run.stdout.includes(
      `Added cab in Codex: codex mcp add cab -- cab-assistant mcp --token-file ${shellWord(file)} --url http://127.0.0.1:9003`,
    ),
  );
  assert.ok(!run.stdout.includes("claude mcp add"));
  assert.ok(!(await exists(tokenFile(run.dir, "claude"))));
});

test("init --connect claude,codex,antigravity connects all three as connect does", async (t) => {
  const path = await fakes(t, { claude: "in", codex: "in" });
  await fakeMcpClients(path, ["agy"]);
  const run = await init(t, {
    path,
    args: ["--connect", "claude,codex,antigravity"],
  });
  assert.equal(run.code, 0, run.stderr);
  for (const [client, name, skills] of [
    ["claude", "Claude Code", ".claude/skills"],
    ["codex", "Codex", ".codex/skills"],
    ["antigravity", "Antigravity", ".gemini/config/skills"],
  ] as const) {
    assert.match(
      run.stdout,
      new RegExp(`Issued ${name} a read-write credential`),
    );
    assert.ok(run.stdout.includes(`Added cab in ${name}: `));
    // Only Antigravity gets the skill; the others read the server's instructions.
    assert.equal(
      await exists(join(run.home, skills, "cab", "SKILL.md")),
      client === "antigravity",
    );
    assert.equal((await stat(tokenFile(run.dir, client))).mode & 0o777, 0o600);
  }
  assert.match(
    await readFile(join(run.home, ".codex", "config.toml"), "utf8"),
    /tool_timeout_sec = 120/,
  );
  assert.deepEqual(
    credentialsOf(t, run.dir)
      .list()
      .map((c) => [c.name, c.scope])
      .sort(),
    [
      ["Antigravity", "read-write"],
      ["Claude Code", "read-write"],
      ["Codex", "read-write"],
    ],
  );
});

test("an unknown --connect client is a usage error that writes nothing", async (t) => {
  const path = await fakes(t, { claude: "in" });
  const run = await init(t, { path, args: ["--connect", "claude,cursor"] });
  assert.equal(run.code, 2);
  assert.match(run.stderr, /--connect takes claude, codex or antigravity/);
  assert.ok(!(await exists(run.dir)));
});

test("a re-run keeps an existing token file and issues no new credential", async (t) => {
  const path = await fakes(t, { claude: "in", codex: "in" });
  const dataDir = join(await temp(t), "data");
  const first = await inProcess(t, path, {
    dataDir,
    connect: ["codex"],
    input: Readable.from([password]),
    starters: async () => [],
  });
  assert.equal(first.code, 0, first.stderr);
  const file = tokenFile(dataDir, "codex");
  const written = await readFile(file);
  const again = await inProcess(t, path, {
    dataDir,
    connect: ["codex"],
    starters: async () => [],
    home: first.home,
  });
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual(await readFile(file), written);
  assert.equal(credentialsOf(t, dataDir).list().length, 1);
  assert.match(again.stdout, /Kept Codex's live credential/);
  assert.match(again.stdout, /Codex is connected; nothing changed/);
  assert.ok(!again.stdout.includes(written.toString().trim()));
});

test("the client setup names an installed service's port", async (t) => {
  const path = await fakes(t, { claude: "in" });
  const dataDir = join(await temp(t), "data");
  await mkdir(join(dataDir, "service"), { recursive: true });
  await writeFile(
    join(dataDir, "service", "launchagent.plist"),
    launchAgentPlist({
      label: "local.cab.assistant",
      node: "/usr/bin/node",
      cli: "/opt/cab/cli.js",
      dataDir,
      port: 9100,
      origins: ["https://other.example.net"],
      path: "/usr/bin",
      stdout: "/tmp/out.log",
      stderr: "/tmp/err.log",
    }),
  );
  const run = await inProcess(t, path, {
    dataDir,
    connect: ["claude"],
    platform: "darwin",
    input: Readable.from([password]),
    starters: async () => [],
  });
  assert.equal(run.code, 0, run.stderr);
  assert.ok(
    run.stdout.includes(
      mcpSetup("claude", tokenFile(dataDir, "claude"), "http://127.0.0.1:9100"),
    ),
  );
});

test("a tokens path that is not a directory issues no credential and fails init", async (t) => {
  const path = await fakes(t, { claude: "in" });
  const dataDir = join(await temp(t), "data");
  await mkdir(dataDir);
  // A file where the tokens directory belongs.
  await writeFile(join(dataDir, "tokens"), "");
  const run = await inProcess(t, path, {
    dataDir,
    connect: ["claude"],
    input: Readable.from([password]),
    starters: async () => [],
  });
  assert.equal(run.code, 1);
  assert.match(run.stdout, /Could not connect Claude Code/);
  assert.match(run.stdout, /^Sign in at /m);
  assert.deepEqual(credentialsOf(t, dataDir).list(), []);
});

test("a token file that appears before it is written is left alone and its new credential revoked", async (t) => {
  const path = await fakes(t, { claude: "in" });
  const dataDir = join(await temp(t), "data");
  await mkdir(join(dataDir, "tokens"), { recursive: true, mode: 0o700 });
  // Reads as no file, but the no-clobber link refuses it.
  const target = join(dataDir, "elsewhere");
  await symlink(target, tokenFile(dataDir, "claude"));
  const run = await inProcess(t, path, {
    dataDir,
    connect: ["claude"],
    input: Readable.from([password]),
    starters: async () => [],
  });
  assert.equal(run.code, 1);
  assert.match(run.stdout, /Could not connect Claude Code/);
  assert.equal(await readlink(tokenFile(dataDir, "claude")), target);
  assert.ok(!(await exists(target)));
  assert.deepEqual(await readdir(join(dataDir, "tokens")), ["claude.token"]);
  assert.deepEqual(
    credentialsOf(t, dataDir)
      .list()
      .map((c) => [c.name, c.state]),
    [["Claude Code", "revoked"]],
  );
});
