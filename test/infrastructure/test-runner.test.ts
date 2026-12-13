import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { tmpdir } from "../fixtures/temp.js";

interface RunnerResult {
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  exitObserved: boolean;
  elapsedMs: number;
  signalTarget: string;
  terminationSignals: string[];
  stdout: { lines: string[]; omitted: number; truncated: number };
  stderr: { lines: string[]; omitted: number; truncated: number };
}
interface Guard {
  result: RunnerResult;
  links: string[];
  incomplete: string | null;
}
const runner = (await import(
  pathToFileURL(resolve("scripts/run-tests.mjs")).href
)) as {
  discoverTestFiles(root: string): string[];
  logicalSuites: string[];
  parseTestOptions(args: string[]): {
    profile: string;
    suite: string;
    shard: number;
    shards: number;
    preflight: boolean;
    browserFilesOnly: boolean;
    allowEmpty: boolean;
  };
  hasBrowserCases(file: string, root?: string): boolean;
  hasBrowserTestFiles(suite: string, root?: string): boolean;
  selectTestFiles(
    files: string[],
    options: {
      suite: string;
      shard: number;
      shards: number;
      browserFilesOnly?: boolean;
      allowEmpty?: boolean;
    },
    timings?: Record<string, number>,
    root?: string,
  ): string[];
  runTestProcess(
    args: string[],
    options?: {
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      deadlineMs?: number;
      graceMs?: number;
      forceWaitMs?: number;
      ownedChild?: { child: ChildProcess; pid: number; ownsGroup: boolean };
    },
  ): Promise<RunnerResult>;
  withRunTempRoot<T>(
    base: string,
    body: (root: string) => Promise<T>,
  ): Promise<T>;
  createRunTempRoot(base: string): string;
  isolateOperatorCodex(root: string, environment: NodeJS.ProcessEnv): string[];
  findOperatorLoginLinks(
    root: string,
    operatorCodexHomes: string | string[],
    maxDepth?: number,
  ): Promise<string[]>;
  guardRunLinks(
    root: string,
    operatorCodexHome: string,
    run: () => Promise<RunnerResult>,
    scanLinks?: (
      root: string,
      home: string,
      maxDepth?: number,
    ) => Promise<string[]>,
  ): Promise<Guard>;
  finishRun(
    result: RunnerResult,
    guard: Guard,
    name: string,
    options?: { evidenceRoot?: string; stderr?: { write(text: string): void } },
  ): Promise<number>;
  runGuarded(
    root: string,
    operatorCodexHome: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    name: string,
    options?: {
      evidenceRoot?: string;
      stderr?: { write(text: string): void };
      process?: { forwardOutput?: boolean; forwardSignals?: boolean };
    },
  ): Promise<number>;
  main(
    base: string,
    environment: NodeJS.ProcessEnv,
    run: (root: string, operatorCodexHomes: string[]) => Promise<void>,
  ): Promise<void>;
  sweepStaleRunTempRoots(base: string, alive?: (pid: number) => boolean): void;
  runnerStatus(
    result: Pick<RunnerResult, "timedOut" | "exitObserved" | "code"> & {
      signal?: string | null;
      interrupted?: string | null;
    },
  ): number;
};

test("CI options reject ambiguous, empty and incompatible selections", () => {
  assert.deepEqual(runner.parseTestOptions([]), {
    profile: "chromium",
    suite: "all",
    shard: 1,
    shards: 1,
    preflight: false,
    browserFilesOnly: false,
    allowEmpty: false,
  });
  for (const args of [
    ["--profile=unknown"],
    ["--profile="],
    ["--suite=missing"],
    ["--suite=operator,operator"],
    ["--suite=all,operator"],
    ["--suite=operator,"],
    ["--shard=0/2"],
    ["--shard=3/2"],
    ["--shard=1/0"],
    ["--shard=1/10"],
    ["--profile=all", "--profile=service"],
    ["--unknown"],
    ["--fixture-preflight", "--profile=service"],
    ["--fixture-preflight", "--suite=operator"],
    ["--fixture-preflight", "--shard=1/2"],
    ["--browser-files-only", "--profile=service"],
    ["--allow-empty", "--allow-empty"],
    ["--allow-empty", "--fixture-preflight"],
    ["--allow-empty", "--shard=1/2"],
  ])
    assert.throws(() => runner.parseTestOptions(args), args.join(" "));
  assert.equal(runner.parseTestOptions(["--shard=3/3"]).shards, 3);
  assert.equal(
    runner.parseTestOptions(["--browser-files-only"]).browserFilesOnly,
    true,
  );
  assert.equal(runner.parseTestOptions(["--allow-empty"]).allowEmpty, true);
  assert.equal(
    runner.parseTestOptions(["--allow-empty", "--shard=1/1"]).allowEmpty,
    true,
  );
});

/** Writes each source and its compiled copy under `root`, as `npm run build` would. */
async function writeTests(root: string, sources: Record<string, string>) {
  for (const [source, text] of Object.entries(sources))
    for (const file of source.endsWith(".test.ts")
      ? [source, `dist/${source.slice(0, -3)}.js`]
      : [source]) {
      await mkdir(join(root, file, ".."), { recursive: true });
      await writeFile(join(root, file), text);
    }
}

const passingTest = `import { test } from "node:test"; test("passes", () => {});`;

test("the assistant suite allows an empty selection only when no test could have been selected", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cab-test-assistant-"));
  const select = (suite: string, extra = {}) =>
    runner.selectTestFiles(
      runner.discoverTestFiles(directory),
      { suite, shard: 1, shards: 1, ...extra },
      {},
      directory,
    );
  try {
    await writeTests(directory, {
      "test/operator/view.test.ts": `browserSuite("view", () => {});`,
    });
    assert.ok(runner.logicalSuites.includes("assistant"));
    assert.deepEqual(select("assistant", { allowEmpty: true }), []);
    assert.throws(() => select("assistant"), /No tests selected/);

    await writeTests(directory, {
      "test/assistant/reply.test.ts": passingTest,
    });
    assert.deepEqual(select("assistant", { allowEmpty: true }), [
      "dist/test/assistant/reply.test.js",
    ]);
    assert.ok(select("all").includes("dist/test/assistant/reply.test.js"));
    // The browser lane has nothing to run, and CI installs no browser, until an assistant
    // test registers browser cases in code; mentions in comments and literals do not count.
    await writeTests(directory, {
      "test/assistant/comment.test.ts": `// browserTest is intentionally absent here.\n/* browserSuite("x") */\n${passingTest}`,
      "test/assistant/literal.test.ts": `const a = "browserTest(";\nconst b = 'browserSuite';\nconst c = \`\${a} browserTest(\`;\n${passingTest}`,
    });
    assert.deepEqual(
      select("assistant", { allowEmpty: true, browserFilesOnly: true }),
      [],
    );
    assert.equal(runner.hasBrowserTestFiles("assistant", directory), false);
    await writeTests(directory, {
      "test/assistant/inbox.test.ts": `browserTest("inbox", () => {});`,
    });
    assert.deepEqual(
      select("assistant", { allowEmpty: true, browserFilesOnly: true }),
      ["dist/test/assistant/inbox.test.js"],
    );
    assert.equal(runner.hasBrowserTestFiles("assistant", directory), true);
    // Aliased helper imports, and helpers used inside a template interpolation, count too.
    await writeTests(directory, {
      "test/assistant/thread.test.ts": `import { browserTest as test } from "../fixtures/browser-engines.js";\ntest("thread", () => {});`,
      "test/assistant/threads.test.ts": `import { browserSuite as suite } from "../fixtures/browser-engines.js";\nsuite("threads", () => {});`,
      "test/assistant/title.test.ts": `const name = \`\${browserTest("title", () => {})}\`;`,
    });
    assert.deepEqual(
      select("assistant", { allowEmpty: true, browserFilesOnly: true }),
      [
        "dist/test/assistant/inbox.test.js",
        "dist/test/assistant/thread.test.js",
        "dist/test/assistant/threads.test.js",
        "dist/test/assistant/title.test.js",
      ],
    );

    await rm(join(directory, "test/assistant"), { recursive: true });
    await rm(join(directory, "dist/test/assistant"), { recursive: true });
    for (const misnamed of [
      "reply.spec.ts",
      "reply.test.tsx",
      "reply.test.js",
    ]) {
      await writeTests(directory, { [`test/assistant/${misnamed}`]: "" });
      const undiscovered = new RegExp(
        `not discovered.*test/assistant/${misnamed.replace(".", "\\.")}`,
      );
      assert.throws(
        () => select("assistant", { allowEmpty: true }),
        undiscovered,
        misnamed,
      );
      // A discovered test beside it does not hide the misnamed one.
      await writeTests(directory, {
        "test/assistant/valid.test.ts": passingTest,
      });
      assert.throws(
        () => select("assistant", { allowEmpty: true }),
        undiscovered,
        `${misnamed} beside a valid test`,
      );
      // Without --allow-empty, selection is unchanged.
      assert.deepEqual(select("assistant"), [
        "dist/test/assistant/valid.test.js",
      ]);
      await rm(join(directory, "test/assistant"), { recursive: true });
      await rm(join(directory, "dist/test/assistant"), { recursive: true });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the runner reports an allowed empty assistant selection and the status of assistant tests", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cab-test-assistant-run-"));
  // An inherited NODE_TEST_CONTEXT makes the nested `node --test` skip its files.
  const { NODE_TEST_CONTEXT: _context, ...environment } = process.env;
  const run = async (args: string[]) => {
    const child = spawn(
      process.execPath,
      [resolve("scripts/run-tests.mjs"), "--suite=assistant", ...args],
      {
        cwd: directory,
        env: {
          ...environment,
          GITHUB_ACTIONS: "true",
          CAB_TEST_EVIDENCE_DIR: join(directory, "evidence"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const [code] = await once(child, "close");
    return { code, output };
  };
  try {
    // The runner passes its reporter by a path relative to the working directory.
    await symlink(resolve("scripts"), join(directory, "scripts"));
    await writeTests(directory, {
      "test/operator/view.test.ts": passingTest,
    });
    const empty = await run(["--profile=service", "--allow-empty"]);
    assert.equal(empty.code, 0, empty.output);
    assert.match(
      empty.output,
      /Test selection: suite=assistant profile=service shard=1\/1 files=0 \(no tests yet; allowed by --allow-empty\)/,
    );
    assert.match(empty.output, /^::notice title=No tests selected::/m);
    const evidence = await readdir(join(directory, "evidence"), {
      recursive: true,
    });
    const manifest = evidence.find((file) => file.endsWith("manifest.json"));
    assert.ok(manifest, evidence.join());
    assert.deepEqual(
      JSON.parse(await readFile(join(directory, "evidence", manifest), "utf8")),
      {
        suite: "assistant",
        profile: "service",
        browserFilesOnly: false,
        files: 0,
        allowedEmpty: true,
      },
    );
    const strict = await run(["--profile=service"]);
    assert.notEqual(strict.code, 0);
    assert.match(strict.output, /No tests selected for suite assistant/);

    await writeTests(directory, {
      "test/assistant/reply.test.ts": passingTest,
    });
    const passing = await run(["--profile=service", "--allow-empty"]);
    assert.equal(passing.code, 0, passing.output);
    assert.match(passing.output, /files=1\n/);
    await writeTests(directory, {
      "test/assistant/reply.test.ts": `import { test } from "node:test"; test("fails", () => { throw Error("assistant failure"); });`,
    });
    const failing = await run(["--profile=service", "--allow-empty"]);
    assert.notEqual(failing.code, 0, failing.output);

    // A failing browser case registered through an aliased import fails the browser lane.
    await symlink(
      resolve("dist/test/fixtures"),
      join(directory, "dist/test/fixtures"),
    );
    await writeTests(directory, {
      "test/assistant/reply.test.ts": passingTest,
      "test/assistant/thread.test.ts": `import { browserTest as test } from "../fixtures/browser-engines.js"; test("aliased browser case fails", () => { throw Error("assistant browser failure"); });`,
    });
    const browser = await run([
      "--profile=chromium",
      "--browser-files-only",
      "--allow-empty",
    ]);
    assert.match(
      browser.output,
      /suite=assistant profile=chromium shard=1\/1 browser-files-only files=1\n/,
    );
    assert.match(browser.output, /assistant browser failure/);
    assert.notEqual(browser.code, 0, browser.output);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("CI lanes partition every test file once per profile, assistant tests included", async () => {
  const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
  const lanes = [
    ...workflow.matchAll(
      /- \{ lane: ([\w-]+), suite: "?([\w,]+)"?, shard: (\d+), shards: (\d+)(, preflight: true)?(, profile: service)? \}/g,
    ),
  ].map((m) => ({
    allowEmpty: m[1]!.startsWith("assistant-"),
    suite: m[2]!,
    shard: Number(m[3]),
    shards: Number(m[4]),
    service: Boolean(m[6]),
  }));
  assert.equal(
    lanes.length,
    workflow.match(/^ {10}- \{ lane:/gm)?.length,
    "every matrix entry parses",
  );
  assert.deepEqual(
    lanes
      .filter((lane) => lane.allowEmpty)
      .map((lane) => [lane.suite, lane.service]),
    [
      ["assistant", true],
      ["assistant", false],
    ],
  );
  // The repository's sources plus a synthetic API and browser assistant test, so the
  // partition holds once assistant tests exist.
  const root = await mkdtemp(join(tmpdir(), "cab-test-lanes-"));
  try {
    await mkdir(join(root, "test"));
    for (const suite of runner.logicalSuites)
      if (suite !== "assistant")
        await symlink(resolve("test", suite), join(root, "test", suite));
    if (existsSync("test/assistant"))
      await cp(resolve("test/assistant"), join(root, "test/assistant"), {
        recursive: true,
      });
    await writeTests(root, {
      "test/assistant/synthetic-api.test.ts": `// Not a browserTest.\nconst note = "browserSuite";\n${passingTest}`,
      "test/assistant/synthetic-browser.test.ts": `browserTest("x", () => {});`,
      "test/assistant/synthetic-aliased.test.ts": `import { browserSuite as suite } from "../fixtures/browser-engines.js";\nsuite("x", () => {});`,
    });
    const syntheticBrowser = [
      "dist/test/assistant/synthetic-aliased.test.js",
      "dist/test/assistant/synthetic-browser.test.js",
    ];
    const real = runner.discoverTestFiles(".");
    const all = [
      ...real,
      "dist/test/assistant/synthetic-api.test.js",
      ...syntheticBrowser,
    ].sort();
    for (const service of [false, true]) {
      const selected = lanes
        .filter((lane) => lane.service === service)
        .flatMap((lane) =>
          runner.selectTestFiles(
            all,
            { ...lane, browserFilesOnly: !service },
            {},
            root,
          ),
        );
      assert.equal(
        selected.length,
        new Set(selected).size,
        `service=${service}`,
      );
      assert.deepEqual(
        selected.sort(),
        service
          ? all
          : [
              ...real.filter((file) => runner.hasBrowserCases(file)),
              ...syntheticBrowser,
            ].sort(),
      );
    }
    // Against the earlier rule (a direct call anywhere in the text), the browser lanes gain
    // the file that imports `browserTest as test` and drop this file, whose helper names
    // appear only in fixture strings.
    const directCall = (file: string) =>
      /\bbrowser(Suite|Test)\(/.test(
        readFileSync(
          file.replace(/^dist\//, "").replace(/\.js$/, ".ts"),
          "utf8",
        ),
      );
    assert.deepEqual(
      real
        .filter((file) => directCall(file) !== runner.hasBrowserCases(file))
        .map((file) => `${runner.hasBrowserCases(file) ? "+" : "-"} ${file}`),
      [
        "- dist/test/infrastructure/test-runner.test.js",
        "+ dist/test/workspaces/operator-pdf-render-browser.test.js",
      ],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("weighted shards separate heavy files and include newly added files", () => {
  const files = ["heavy", "medium", "small", "new"].map(
    (name) => `dist/test/operator/${name}.test.js`,
  );
  const timings = {
    "test/operator/heavy.test.ts": 100,
    "test/operator/medium.test.ts": 80,
    "test/operator/small.test.ts": 20,
  };
  const first = runner.selectTestFiles(
    files,
    { suite: "operator", shard: 1, shards: 2 },
    timings,
  );
  const second = runner.selectTestFiles(
    files,
    { suite: "operator", shard: 2, shards: 2 },
    timings,
  );
  assert.notEqual(
    first.includes(files[0] as string),
    first.includes(files[1] as string),
  );
  assert.deepEqual([...first, ...second].sort(), files.sort());
  assert.throws(
    () => runner.selectTestFiles([], { suite: "all", shard: 1, shards: 1 }),
    /No tests selected/,
  );
  assert.throws(
    () =>
      runner.selectTestFiles([files[0] as string], {
        suite: "operator",
        shard: 2,
        shards: 2,
      }),
    /no tests/,
  );
});

test("test discovery includes nested suites once and ignores stale compiled tests", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cab-test-discovery-"));
  try {
    for (const file of [
      "test/coordination/task.test.ts",
      "test/coordination/operator-project-instructions.test.ts",
      "test/execution/runtime.test.ts",
      "test/execution/fixtures/helper.ts",
      "dist/test/coordination/task.test.js",
      "dist/test/coordination/operator-project-instructions.test.js",
      "dist/test/operator/operator-browser.test.js",
      "dist/test/execution/runtime.test.js",
      "dist/test/old-milestone.test.js",
    ]) {
      await mkdir(join(directory, file, ".."), { recursive: true });
      await writeFile(join(directory, file), "");
    }
    const discovered = runner.discoverTestFiles(directory);
    assert.equal(new Set(discovered).size, discovered.length);
    assert.deepEqual(discovered, [
      "dist/test/coordination/operator-project-instructions.test.js",
      "dist/test/coordination/task.test.js",
      "dist/test/execution/runtime.test.js",
    ]);
    await rm(join(directory, "dist/test/execution/runtime.test.js"));
    assert.throws(
      () => runner.discoverTestFiles(directory),
      /Compiled test missing: dist\/test\/execution\/runtime.test.js/,
    );
    await rm(join(directory, "test"), { recursive: true });
    assert.throws(
      () => runner.discoverTestFiles(directory),
      /No test source files found/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the owned runner preserves an actual npm run check failure status", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cab-runner-status-"));
  try {
    await writeFile(
      join(directory, "package.json"),
      JSON.stringify({
        name: "synthetic-check-failure",
        scripts: { check: 'node -e "process.exit(23)"' },
      }),
    );
    const npmCli = process.env.npm_execpath;
    assert.ok(
      npmCli,
      "Run this test through the pinned npm process or supply its standard npm_execpath",
    );
    const result = await runner.runTestProcess([npmCli, "run", "check"], {
      cwd: directory,
      deadlineMs: 5000,
    });
    assert.equal(result.exitObserved, true);
    assert.equal(result.timedOut, false);
    assert.equal(result.code, 23);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// Transfer only this exact test-owned child after its signal handler is ready.
async function readyChild(
  cooperative: boolean,
  ownsGroup = process.platform !== "win32",
) {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `process.on("SIGTERM", ${cooperative ? "()=>process.exit(0)" : "()=>{}"}); setInterval(()=>{},1000); setTimeout(()=>process.exit(99),5000); process.send("ready");`,
    ],
    { detached: ownsGroup, stdio: ["ignore", "pipe", "pipe", "ipc"] },
  );
  assert.ok(child.pid);
  const ownedChild = { child, pid: child.pid, ownsGroup };
  try {
    const [message] = await once(child, "message", {
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(message, "ready");
    child.disconnect();
    return ownedChild;
  } catch (error) {
    if (child.connected) child.disconnect();
    if (child.exitCode === null && child.signalCode === null)
      await runner.runTestProcess([], {
        ownedChild,
        deadlineMs: 1,
        graceMs: 1000,
        forceWaitMs: 1000,
      });
    throw error;
  }
}

test("the runner deadline ends waiting and observes graceful exact-child exit", async () => {
  const result = await runner.runTestProcess([], {
    ownedChild: await readyChild(true),
    deadlineMs: 150,
    graceMs: 1000,
    forceWaitMs: 1000,
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.exitObserved, true);
  assert.equal(result.code, 0);
  assert.equal(result.signal, null);
  assert.deepEqual(result.terminationSignals, ["SIGTERM"]);
  assert.ok(
    result.elapsedMs >= 140 && result.elapsedMs < 2400,
    `Observed ${result.elapsedMs}ms`,
  );
});

test("bounded followup forces only the retained child group after ignored SIGTERM", async () => {
  const result = await runner.runTestProcess([], {
    ownedChild: await readyChild(false),
    deadlineMs: 150,
    graceMs: 50,
    forceWaitMs: 1000,
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.exitObserved, true);
  assert.equal(result.code, null);
  assert.equal(result.signal, "SIGKILL");
  assert.deepEqual(result.terminationSignals, ["SIGTERM", "SIGKILL"]);
  assert.ok(
    result.elapsedMs >= 190 && result.elapsedMs < 1400,
    `Observed ${result.elapsedMs}ms`,
  );
});

test("runner evidence retains only bounded known synthetic stdout and stderr", async () => {
  const result = await runner.runTestProcess([
    "-e",
    'console.log("cab-test-evidence stdout synthetic-ci-probe"); console.error("cab-test-evidence stderr synthetic-ci-probe"); console.error("AssertionError [ERR_ASSERTION]: Injected CI browser assertion remains primary"); console.log("SYNTHETIC_PRIVATE_MARKER token=private"); console.error("x".repeat(10000)); for(let i=0;i<100;i++) console.log("cab-test-evidence stdout synthetic-ci-probe"); process.exitCode=1;',
  ]);
  assert.equal(result.code, 1);
  assert.equal(result.stdout.lines.length, 40);
  assert.equal(result.stdout.omitted, 62);
  assert.equal(result.stderr.truncated, 1);
  assert.deepEqual(result.stderr.lines, [
    "cab-test-evidence stderr synthetic-ci-probe",
    "AssertionError [ERR_ASSERTION]: Injected CI browser assertion remains primary",
  ]);
  assert.equal(
    JSON.stringify(result).includes("SYNTHETIC_PRIVATE_MARKER"),
    false,
  );
  assert.ok(Buffer.byteLength(JSON.stringify(result.stdout)) < 65536);
});

test("wrapper timeout and uncertainty statuses remain separate from observed child status", () => {
  assert.equal(
    runner.runnerStatus({ timedOut: true, exitObserved: true, code: 0 }),
    124,
  );
  assert.equal(
    runner.runnerStatus({ timedOut: true, exitObserved: false, code: null }),
    125,
  );
  assert.equal(
    runner.runnerStatus({ timedOut: false, exitObserved: false, code: null }),
    125,
  );
  assert.equal(
    runner.runnerStatus({ timedOut: false, exitObserved: true, code: 23 }),
    23,
  );
  assert.equal(
    runner.runnerStatus({
      timedOut: false,
      exitObserved: true,
      code: 0,
      interrupted: "SIGINT",
    }),
    130,
  );
  assert.equal(
    runner.runnerStatus({
      timedOut: false,
      exitObserved: true,
      code: 0,
      interrupted: "SIGTERM",
    }),
    143,
  );
  assert.equal(
    runner.runnerStatus({
      timedOut: false,
      exitObserved: false,
      code: null,
      interrupted: "SIGTERM",
    }),
    125,
  );
});

test("wrapper interruption uses bounded exact-child cleanup before returning", async () => {
  const code = `import {spawn} from "node:child_process"; import {once} from "node:events"; const {runTestProcess}=await import(${JSON.stringify(pathToFileURL(resolve("scripts/run-tests.mjs")).href)}); const ownsGroup=process.platform!=="win32"; const child=spawn(process.execPath,["-e",'process.on("SIGTERM",()=>process.exit(0));setInterval(()=>{},1000);setTimeout(()=>process.exit(99),5000);process.send("ready")'],{detached:ownsGroup,stdio:["ignore","pipe","pipe","ipc"]}); const [ready]=await once(child,"message",{signal:AbortSignal.timeout(5000)}); if(ready!=="ready") throw Error("Expected child readiness"); child.disconnect(); const pending=runTestProcess([],{ownedChild:{child,pid:child.pid,ownsGroup},forwardSignals:true,deadlineMs:5000,graceMs:1000,forceWaitMs:1000}); setTimeout(()=>process.kill(process.pid,"SIGTERM"),150); const r=await pending; if(r.interrupted==="SIGTERM"&&r.exitObserved&&r.code===0&&!r.timedOut) console.log("cab-test-evidence stdout synthetic-ci-probe"); else process.exitCode=17;`;
  const result = await runner.runTestProcess(
    ["--input-type=module", "-e", code],
    { deadlineMs: 10000 },
  );
  assert.equal(result.code, 0);
  assert.equal(result.signal, null);
  assert.deepEqual(result.stdout.lines, [
    "cab-test-evidence stdout synthetic-ci-probe",
  ]);
});

test("an ordinary observed child signal preserves its conventional failure status", async () => {
  const result = await runner.runTestProcess([
    "-e",
    'process.kill(process.pid,"SIGTERM")',
  ]);
  assert.equal(result.timedOut, false);
  assert.equal(result.exitObserved, true);
  assert.equal(result.code, null);
  assert.equal(result.signal, "SIGTERM");
  assert.equal(runner.runnerStatus(result), 143);
});

test("a transferred ready child without a detached group is signalled individually", async () => {
  const result = await runner.runTestProcess([], {
    ownedChild: await readyChild(true, false),
    deadlineMs: 150,
    graceMs: 1000,
    forceWaitMs: 1000,
  });
  assert.equal(result.signalTarget, "owned-root-child");
  assert.equal(result.exitObserved, true);
  assert.equal(result.code, 0);
  assert.deepEqual(result.terminationSignals, ["SIGTERM"]);
});

const withBase = async (body: (base: string) => Promise<void>) => {
  const base = await mkdtemp(join(tmpdir(), "cab-run-root-test-"));
  try {
    await body(base);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
};

const childEnv = (root: string) => ({ ...process.env, TMPDIR: root });

test("the per-run temp root is removed after a passing, failing or throwing run", () =>
  withBase(async (base) => {
    for (const [code, exit] of [
      ["", 0],
      ["process.exitCode=3", 3],
    ] as const) {
      let root = "";
      const result = await runner.withRunTempRoot(base, async (dir) => {
        root = dir;
        return runner.runTestProcess(
          [
            "-e",
            `require("node:fs").writeFileSync(process.env.TMPDIR+"/probe","x");${code}`,
          ],
          { env: childEnv(dir) },
        );
      });
      assert.equal(result.code, exit);
      assert.match(root, /\/cab-run-[A-Za-z0-9]{6}$/);
      assert.ok(basename(root).length <= 14);
      assert.deepEqual(await readdir(base), []);
    }
    await assert.rejects(
      runner.withRunTempRoot(base, async () => {
        throw new Error("body failed");
      }),
      /body failed/,
    );
    assert.deepEqual(await readdir(base), []);
  }));

for (const [name, signal, limits] of [
  ["a deadline", false, "deadlineMs:200"],
  ["a forwarded SIGTERM", true, "forwardSignals:true,deadlineMs:5000"],
] as const)
  test(`the per-run temp root is removed after ${name}`, () =>
    withBase(async (base) => {
      const code = `const {withRunTempRoot,runTestProcess}=await import(${JSON.stringify(pathToFileURL(resolve("scripts/run-tests.mjs")).href)}); const r=await withRunTempRoot(${JSON.stringify(base)},(dir)=>{${signal ? 'setTimeout(()=>process.kill(process.pid,"SIGTERM"),200);' : ""} return runTestProcess(["-e","setInterval(()=>{},1000)"],{env:{...process.env,TMPDIR:dir},graceMs:1000,forceWaitMs:1000,${limits}});}); console.log(JSON.stringify({timedOut:r.timedOut,interrupted:r.interrupted}));`;
      const child = spawn(process.execPath, [
        "--input-type=module",
        "-e",
        code,
      ]);
      let out = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      const [status] = await once(child, "close");
      assert.equal(status, 0);
      const seen = JSON.parse(out) as {
        timedOut: boolean;
        interrupted: string | null;
      };
      assert.equal(
        signal ? seen.interrupted === "SIGTERM" : seen.timedOut,
        true,
      );
      assert.deepEqual(await readdir(base), []);
    }));

test("the stale-root sweep removes only provably dead runs it owns", () =>
  withBase(async (base) => {
    const dead = spawn(process.execPath, ["-e", ""]);
    await once(dead, "close");
    const stale = async (name: string, pid?: string) => {
      await mkdir(join(base, name));
      if (pid !== undefined)
        await writeFile(join(base, name, "owner.pid"), pid);
    };
    await stale("cab-run-aaaaaa", String(dead.pid));
    await stale("cab-run-bbbbbb", String(process.pid));
    await stale("cab-run-cccccc");
    await stale("cab-run-dddddd", "not-a-pid");
    await stale("other-dir", String(dead.pid));
    const victim = join(base, "victim");
    await mkdir(victim);
    await writeFile(join(victim, "file"), "keep");
    await writeFile(join(victim, "owner.pid"), String(dead.pid));
    await symlink(victim, join(base, "cab-run-eeeeee"));
    await mkdir(join(base, "cab-run-gggggg"));
    await symlink(
      join(victim, "owner.pid"),
      join(base, "cab-run-gggggg", "owner.pid"),
    );
    await writeFile(join(base, "cab-run-ffffff"), String(dead.pid));

    runner.sweepStaleRunTempRoots(base, () => true);
    assert.ok((await readdir(base)).includes("cab-run-aaaaaa"));

    runner.sweepStaleRunTempRoots(base);
    assert.deepEqual((await readdir(base)).sort(), [
      "cab-run-bbbbbb",
      "cab-run-cccccc",
      "cab-run-dddddd",
      "cab-run-eeeeee",
      "cab-run-ffffff",
      "cab-run-gggggg",
      "other-dir",
      "victim",
    ]);
    assert.equal(await readFile(join(victim, "file"), "utf8"), "keep");
    assert.ok((await stat(join(base, "other-dir"))).isDirectory());
  }));

test(
  "a partly removed run root keeps its pid file so a later sweep retries it",
  { skip: process.getuid?.() === 0 },
  () =>
    withBase(async (base) => {
      const dead = spawn(process.execPath, ["-e", ""]);
      await once(dead, "close");
      const root = join(base, "cab-run-hhhhhh");
      const locked = join(root, "locked");
      await mkdir(locked, { recursive: true });
      await writeFile(join(locked, "file"), "x");
      await writeFile(join(root, "owner.pid"), String(dead.pid));
      await chmod(locked, 0o500);
      try {
        runner.sweepStaleRunTempRoots(base);
        assert.ok((await readdir(root)).includes("owner.pid"));
      } finally {
        await chmod(locked, 0o700);
      }
      runner.sweepStaleRunTempRoots(base);
      assert.deepEqual(await readdir(base), []);
    }),
);

/** A fake operator login plus a run root, with `link` creating `<root>/<dir>/data/codex/home/auth.json`. */
const withLoginRoot = (
  body: (fixture: {
    root: string;
    operator: string;
    link(dir: string, target: string): Promise<void>;
  }) => Promise<void>,
) =>
  withBase(async (base) => {
    const operator = join(base, "operator", ".codex");
    await mkdir(operator, { recursive: true });
    await writeFile(join(operator, "auth.json"), "{}");
    const root = runner.createRunTempRoot(base);
    await body({
      root,
      operator,
      link: async (dir, target) => {
        const home = join(root, dir, "data", "codex", "home");
        await mkdir(home, { recursive: true });
        await symlink(target, join(home, "auth.json"));
      },
    });
  });

test("the link scanner flags operator-login links and ignores deliberate outside links", () =>
  withLoginRoot(async ({ root, operator, link }) => {
    const elsewhere = join(root, "..", "elsewhere");
    await link("a", join(operator, "auth.json"));
    await link("b", join(root, "operator-codex", "auth.json"));
    await link("e", join(elsewhere, "auth.json"));
    await mkdir(join(root, "c"));
    await symlink(elsewhere, join(root, "c", "node_modules"));
    await mkdir(join(root, "d"));
    await symlink(operator, join(root, "d", "link"));
    assert.deepEqual(await runner.findOperatorLoginLinks(root, operator), [
      "a/data/codex/home/auth.json",
      "d/link",
      "e/data/codex/home/auth.json",
    ]);
    assert.deepEqual(await runner.findOperatorLoginLinks(root, operator, 2), [
      "d/link",
    ]);
  }));

const transientLink = (root: string, target: string) =>
  `const fs=require("node:fs");const h=${JSON.stringify(root)}+"/x/data/codex/home";fs.mkdirSync(h,{recursive:true});fs.symlinkSync(${JSON.stringify(join(target, "auth.json"))},h+"/auth.json");setTimeout(()=>fs.rmSync(${JSON.stringify(root + "/x")},{recursive:true}),2500)`;

test("the guard catches an operator-login link that exists only during the run", () =>
  withLoginRoot(async ({ root, operator }) => {
    const { result, links } = await runner.guardRunLinks(root, operator, () =>
      runner.runTestProcess(["-e", transientLink(root, operator)], {
        env: childEnv(root),
      }),
    );
    assert.equal(result.code, 0);
    assert.deepEqual(links, ["x/data/codex/home/auth.json"]);
    assert.deepEqual(
      await runner.findOperatorLoginLinks(root, operator),
      [],
      "the link is gone before the final scan",
    );
  }));

test("the guard accepts a link to the disposable Codex home", () =>
  withLoginRoot(async ({ root, operator }) => {
    const { result, links } = await runner.guardRunLinks(root, operator, () =>
      runner.runTestProcess(
        ["-e", transientLink(root, join(root, "operator-codex"))],
        { env: childEnv(root) },
      ),
    );
    assert.equal(result.code, 0);
    assert.deepEqual(links, []);
  }));

test("the runner points CODEX_HOME at an absent directory inside the run root", () =>
  withLoginRoot(async ({ root, operator }) => {
    const environment: NodeJS.ProcessEnv = {
      CODEX_HOME: operator,
      HOME: "/home/operator",
    };
    assert.deepEqual(runner.isolateOperatorCodex(root, environment), [
      operator,
      "/home/operator/.codex",
      join(homedir(), ".codex"),
    ]);
    assert.equal(environment.CODEX_HOME, join(root, "operator-codex"));
    await assert.rejects(stat(environment.CODEX_HOME), { code: "ENOENT" });
    assert.deepEqual(runner.isolateOperatorCodex(root, {}), [
      join(homedir(), ".codex"),
    ]);
  }));

const captured = () => {
  const chunks: string[] = [];
  return {
    write: (text: string) => void chunks.push(text),
    text: () => chunks.join(""),
  };
};

/** Runs a short child under the whole runner path (guard, status, evidence) and reads back what it recorded. */
const runGuardedChild = async (
  base: string,
  root: string,
  operator: string,
  script: string,
) => {
  const evidenceRoot = join(base, "evidence");
  await mkdir(evidenceRoot, { mode: 0o700 });
  const stderr = captured();
  const status = await runner.runGuarded(
    root,
    operator,
    ["-e", script],
    childEnv(root),
    "wiring",
    {
      evidenceRoot,
      stderr,
      process: { forwardOutput: false, forwardSignals: false },
    },
  );
  const manifest = (await readdir(evidenceRoot, { recursive: true })).find(
    (entry) => entry.endsWith("manifest.json"),
  );
  assert.ok(manifest);
  const recorded = JSON.parse(
    await readFile(join(evidenceRoot, manifest), "utf8"),
  ) as { wrapperStatus: number; operatorLoginLinks: string[] };
  return { status, stderr: stderr.text(), recorded };
};

test("a guard hit fails the run and its evidence manifest", () =>
  withBase(async (base) => {
    const root = runner.createRunTempRoot(base);
    const operator = join(base, "operator", ".codex");
    await mkdir(operator, { recursive: true });
    const { status, stderr, recorded } = await runGuardedChild(
      base,
      root,
      operator,
      transientLink(root, operator),
    );
    assert.equal(status, 1);
    assert.match(stderr, /linked the operator Codex login/);
    assert.match(stderr, /^ {2}x\/data\/codex\/home\/auth\.json$/m);
    assert.equal(stderr.includes(operator), false);
    assert.equal(recorded.wrapperStatus, 1);
    assert.deepEqual(recorded.operatorLoginLinks, [
      "x/data/codex/home/auth.json",
    ]);
  }));

test(
  "an unreadable directory in the run root neither crashes the guard nor changes the run status",
  { skip: process.getuid?.() === 0 },
  () =>
    withBase(async (base) => {
      const root = runner.createRunTempRoot(base);
      const operator = join(base, "operator", ".codex");
      const locked = join(root, "locked");
      await mkdir(join(locked, "inner"), { recursive: true });
      await chmod(locked, 0o000);
      try {
        const { status, stderr, recorded } = await runGuardedChild(
          base,
          root,
          operator,
          "process.exitCode=3",
        );
        assert.equal(status, 3);
        assert.equal(stderr, "");
        assert.equal(recorded.wrapperStatus, 3);
      } finally {
        await chmod(locked, 0o700);
      }
    }),
);

test("a failed final scan reports an incomplete guard and keeps the run status", () =>
  withBase(async (base) => {
    const root = runner.createRunTempRoot(base);
    const guard = await runner.guardRunLinks(
      root,
      join(base, "operator"),
      () => runner.runTestProcess(["-e", "process.exitCode=3"]),
      () =>
        Promise.reject(
          Object.assign(new Error(`${root} broke`), { code: "EIO" }),
        ),
    );
    assert.equal(guard.incomplete, "EIO");
    assert.equal(guard.result.code, 3);
    const stderr = captured();
    const status = await runner.finishRun(guard.result, guard, "incomplete", {
      evidenceRoot: join(base, "evidence"),
      stderr,
    });
    assert.equal(status, 3);
    assert.equal(
      stderr.text().startsWith("Codex login guard scan incomplete (EIO)"),
      true,
    );
    assert.equal(stderr.text().includes(root), false);
  }));

test("main gives the test tree a disposable CODEX_HOME and TMPDIR inside the run root", () =>
  withBase(async (base) => {
    const environment: NodeJS.ProcessEnv = {
      CODEX_HOME: join(base, "real"),
      HOME: join(base, "user"),
    };
    let seen:
      | { root: string; homes: string[]; environment: NodeJS.ProcessEnv }
      | undefined;
    await runner.main(base, environment, async (root, homes) => {
      seen = { root, homes, environment: { ...environment } };
    });
    assert.ok(seen);
    assert.equal(seen.environment.TMPDIR, seen.root);
    assert.equal(
      seen.environment.CODEX_HOME,
      join(seen.root, "operator-codex"),
    );
    assert.deepEqual(seen.homes, [
      join(base, "real"),
      join(base, "user", ".codex"),
      join(homedir(), ".codex"),
    ]);
    assert.deepEqual(await readdir(base), []);
  }));

test("the link scanner also catches links to the account home, including through an alias", () =>
  withLoginRoot(async ({ root, operator }) => {
    const base = join(root, "..");
    const account = join(base, "account", ".codex");
    await mkdir(account, { recursive: true });
    await symlink(join(base, "account"), join(base, "alias"));
    for (const [dir, target] of [
      ["d", join(account, "auth.json")],
      ["e", join(base, "alias", ".codex", "auth.json")],
      ["f", join(root, "operator-codex", "auth.json")],
    ] as const) {
      await mkdir(join(root, dir));
      await symlink(target, join(root, dir, "link"));
    }
    assert.deepEqual(await runner.findOperatorLoginLinks(root, operator), []);
    assert.deepEqual(
      await runner.findOperatorLoginLinks(root, [operator, account]),
      ["d/link", "e/link"],
    );
  }));
