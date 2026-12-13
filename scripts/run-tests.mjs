import { spawn } from "node:child_process";
import {
  existsSync,
  globSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readdir, readlink, realpath } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { profileTimings } from "./test-timings.mjs";
import { availableParallelism, constants, homedir, tmpdir } from "node:os";
import {
  createTestEvidenceDirectory,
  writeTestEvidence,
} from "../dist/test/fixtures/browser-diagnostics.js";
import { operatorAuthFile } from "../dist/test/fixtures/legacy-harness/codex-home.js";

function diagnosticStream() {
  const result = { lines: [], omitted: 0, truncated: 0 };
  let pending = "",
    dropping = false,
    ended = false;
  const line = () => {
    const value = pending.replace(/^# /, "").trim();
    pending = "";
    const allowed =
      /^(cab-test-evidence (stdout|stderr) synthetic-ci-probe|AssertionError \[ERR_ASSERTION\]: Injected CI browser assertion remains primary|[ℹ#] (tests|suites|pass|fail|cancelled|skipped|todo) \d+)$/.test(
        value,
      );
    if (allowed && result.lines.length < 40) result.lines.push(value);
    else result.omitted++;
  };
  return {
    add(chunk) {
      if (ended) return;
      for (const character of chunk.toString("utf8")) {
        if (character === "\n") {
          if (!dropping) line();
          pending = "";
          dropping = false;
        } else if (!dropping) {
          if (pending.length === 4096) {
            pending = "";
            dropping = true;
            result.truncated++;
          } else pending += character;
        }
      }
    },
    finish() {
      if (!ended && pending && !dropping) line();
      ended = true;
      return result;
    },
  };
}

export async function runTestProcess(args, options = {}) {
  const started = performance.now();
  // The suite includes Chromium and WebKit journeys; keep headroom under the 30-minute CI job.
  const deadlineMs = options.deadlineMs ?? 900000;
  const graceMs = options.graceMs ?? 5000;
  const forceWaitMs = options.forceWaitMs ?? 5000;
  for (const limit of [deadlineMs, graceMs, forceWaitMs])
    if (!Number.isFinite(limit) || limit <= 0)
      throw Error("Runner deadlines must be finite positive milliseconds");
  // Only tests transfer a ready child, together with its exact creation grant.
  const group = options.ownedChild
    ? options.ownedChild.ownsGroup
    : process.platform !== "win32";
  if (typeof group !== "boolean")
    throw Error("Transferred test child requires its group ownership grant");
  const child =
    options.ownedChild?.child ??
    spawn(process.execPath, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: group,
    });
  const pid = child.pid;
  if (
    options.ownedChild &&
    (options.ownedChild.pid !== pid ||
      child.exitCode !== null ||
      child.signalCode !== null)
  )
    throw Error(
      "Transferred test child must retain its live creation identity",
    );
  const stdout = diagnosticStream(),
    stderr = diagnosticStream();
  child.stdout.on("data", (chunk) => {
    stdout.add(chunk);
    if (options.forwardOutput) process.stdout.write(chunk);
  });
  child.stderr.on("data", (chunk) => {
    stderr.add(chunk);
    if (options.forwardOutput) process.stderr.write(chunk);
  });
  const closed = new Promise((resolve) =>
    child.once("close", () => resolve(true)),
  );
  let observed;
  const exited = new Promise((resolve) => {
    child.once("exit", (code, signal) => {
      observed = { code, signal };
      resolve(observed);
    });
    child.once("error", () => {
      observed = { code: null, signal: null, spawnFailed: true };
      resolve(observed);
    });
  });
  const wait = async (milliseconds) => {
    let timer;
    try {
      return await Promise.race([
        exited,
        new Promise((resolve) => {
          timer = setTimeout(resolve, milliseconds);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const terminationSignals = [];
  const signalOwned = (signal) => {
    if (
      observed ||
      !pid ||
      child.exitCode !== null ||
      child.signalCode !== null
    )
      return;
    try {
      if (group) process.kill(-pid, signal);
      else child.kill(signal);
      terminationSignals.push(signal);
    } catch {
      /* An unsuccessful signal is not proof of exit. */
    }
  };
  let interrupted;
  let interrupt;
  const interruption = new Promise((resolve) => {
    interrupt = resolve;
  });
  const handlers = new Map();
  if (options.forwardSignals)
    for (const signal of ["SIGTERM", "SIGINT"]) {
      const handler = () => {
        interrupted ??= signal;
        interrupt({ interrupted: true });
      };
      handlers.set(signal, handler);
      process.on(signal, handler);
    }
  let deadlineTimer;
  const first = await Promise.race([
    exited,
    interruption,
    new Promise((resolve) => {
      deadlineTimer = setTimeout(
        resolve,
        Math.max(1, deadlineMs - (performance.now() - started)),
      );
    }),
  ]);
  clearTimeout(deadlineTimer);
  const timedOut = first === undefined;
  if (timedOut || interrupted) {
    signalOwned("SIGTERM");
    if (!(await wait(graceMs))) {
      signalOwned("SIGKILL");
      await wait(forceWaitMs);
    }
  }
  let drainTimer;
  const outputComplete = await Promise.race([
    closed,
    new Promise((resolve) => {
      drainTimer = setTimeout(() => resolve(false), 100);
    }),
  ]);
  clearTimeout(drainTimer);
  child.stdout.destroy();
  child.stderr.destroy();
  if (!observed) child.unref();
  for (const [signal, handler] of handlers) process.off(signal, handler);
  return {
    code: observed?.code ?? null,
    signal: observed?.signal ?? null,
    pid: pid ?? null,
    signalTarget: group ? "owned-process-group" : "owned-root-child",
    exitObserved: Boolean(observed && !observed.spawnFailed),
    spawnFailed: Boolean(observed?.spawnFailed),
    timedOut,
    interrupted: interrupted ?? null,
    ownershipHeld: !observed,
    elapsedMs: Math.round(performance.now() - started),
    limits: {
      deadlineMs,
      gracefulFollowupMs: graceMs,
      forcedFollowupMs: forceWaitMs,
    },
    terminationSignals,
    stdout: stdout.finish(),
    stderr: stderr.finish(),
    outputComplete,
    eventualExit: exited,
  };
}

export function runnerStatus(result) {
  if (result.timedOut) return result.exitObserved ? 124 : 125;
  if (result.interrupted)
    return result.exitObserved
      ? result.interrupted === "SIGINT"
        ? 130
        : 143
      : 125;
  return result.exitObserved
    ? (result.code ??
        (result.signal && constants.signals[result.signal]
          ? 128 + constants.signals[result.signal]
          : 1))
    : 125;
}

export async function recordRunnerEvidence(
  result,
  name,
  evidenceRoot,
  guard = { links: [], incomplete: null },
) {
  let timer;
  try {
    return await Promise.race([
      (async () => {
        const directory = await createTestEvidenceDirectory(
          "test-runner",
          name,
          evidenceRoot,
        );
        const { eventualExit: _eventualExit, ...manifest } = result;
        await writeTestEvidence(
          directory,
          "manifest.json",
          JSON.stringify(
            {
              ...manifest,
              wrapperStatus: guardedStatus(result, guard),
              operatorLoginLinks: guard.links,
              guardScanIncomplete: guard.incomplete,
              nodeVersion: process.version,
              exitProof: "owned root child only",
            },
            null,
            2,
          ),
        );
        for (const stream of ["stdout", "stderr"])
          await writeTestEvidence(
            directory,
            `${stream}.sanitized.log`,
            `${result[stream].lines.join("\n")}\nomitted=${result[stream].omitted} truncated=${result[stream].truncated}\n`,
          );
        return directory;
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(Error("Runner evidence wait ended after 5000ms")),
          5000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const runRootPattern = /^cab-run-[A-Za-z0-9]{6}$/;

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Only ESRCH proves the owner is gone; EPERM and anything else keeps the directory.
    return error?.code !== "ESRCH";
  }
}

export function createRunTempRoot(base) {
  const root = mkdtempSync(join(base, "cab-run-"));
  // Rename so a concurrent sweep never reads a partial pid.
  writeFileSync(join(root, "owner.pid.tmp"), String(process.pid));
  renameSync(join(root, "owner.pid.tmp"), join(root, "owner.pid"));
  return root;
}

/** Removes the pid file last, so a partial removal stays recognisable and is retried by the next sweep. */
function removeRunTempRoot(root) {
  for (const name of readdirSync(root))
    if (name !== "owner.pid")
      rmSync(join(root, name), { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}

/** Removes per-run roots whose recorded owner has exited; keeps anything it cannot prove stale. */
export function sweepStaleRunTempRoots(base, alive = pidAlive) {
  let entries;
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch (error) {
    process.stderr.write(`Stale test temp sweep skipped: ${error.message}\n`);
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !runRootPattern.test(entry.name)) continue;
    const root = join(base, entry.name);
    try {
      if (lstatSync(root).uid !== process.getuid()) continue;
      const file = join(root, "owner.pid");
      if (!lstatSync(file).isFile()) continue;
      const text = readFileSync(file, "utf8");
      if (!/^[1-9]\d*$/.test(text) || alive(Number(text))) continue;
      removeRunTempRoot(root);
    } catch (error) {
      // A root without an owner file is mid-creation or foreign: keep it quietly.
      if (error?.code !== "ENOENT")
        process.stderr.write(
          `Stale test temp ${root} kept: ${error.message}\n`,
        );
    }
  }
}

/** Runs `body` with a per-run temp root that is removed however the body ends. */
export async function withRunTempRoot(base, body) {
  sweepStaleRunTempRoots(base);
  const root = createRunTempRoot(base);
  try {
    return await body(root);
  } finally {
    try {
      removeRunTempRoot(root);
    } catch (error) {
      process.stderr.write(`Test temp ${root} not removed: ${error.message}\n`);
    }
  }
}

export function discoverTestFiles(root = ".") {
  const files = globSync("test/**/*.test.ts", { cwd: root })
    .sort()
    .map((source) => `dist/${source.slice(0, -3)}.js`);
  if (!files.length) throw Error("No test source files found");
  for (const file of files)
    if (!logicalSuites.some((suite) => file.startsWith(`dist/test/${suite}/`)))
      throw Error(`Test is outside the logical suites: ${file}`);
    else if (!existsSync(resolve(root, file)))
      throw Error(`Compiled test missing: ${file}; run npm run build first`);
  return files;
}

export const logicalSuites = [
  "coordination",
  "execution",
  "sources",
  "delivery",
  "workspaces",
  "operator",
  "operations",
  "infrastructure",
  "assistant",
];

export function parseTestOptions(args) {
  const options = {
    profile: "chromium",
    suite: "all",
    shard: 1,
    shards: 1,
    preflight: false,
    browserFilesOnly: false,
    allowEmpty: false,
  };
  const seen = new Set();
  for (const arg of args) {
    const key = arg.split("=")[0];
    if (seen.has(key)) throw Error(`Duplicate test option: ${key}`);
    seen.add(key);
    if (arg === "--fixture-preflight") options.preflight = true;
    else if (arg === "--browser-files-only") options.browserFilesOnly = true;
    else if (arg === "--allow-empty") options.allowEmpty = true;
    else if (arg.startsWith("--profile=")) options.profile = arg.slice(10);
    else if (arg.startsWith("--suite=")) options.suite = arg.slice(8);
    else if (arg.startsWith("--shard=")) {
      const match = /^--shard=([1-9])\/([1-9])$/.exec(arg);
      if (!match || Number(match[1]) > Number(match[2]))
        throw Error(
          "Shard must be <index>/<count> with 1 <= index <= count <= 9",
        );
      options.shard = Number(match[1]);
      options.shards = Number(match[2]);
    } else throw Error(`Unknown test option: ${arg}`);
  }
  if (!["all", "chromium", "service"].includes(options.profile))
    throw Error("Profile must be all, chromium or service");
  if (options.suite !== "all") {
    const suites = options.suite.split(",");
    if (
      new Set(suites).size !== suites.length ||
      suites.some((suite) => !logicalSuites.includes(suite))
    )
      throw Error(`Unknown or duplicate logical suites: ${options.suite}`);
  }
  if (
    options.preflight &&
    (options.suite !== "all" ||
      options.shards !== 1 ||
      options.profile === "service")
  )
    throw Error(
      "Fixture preflight requires all suites, no sharding and browser coverage",
    );
  if (options.allowEmpty && (options.preflight || options.shards !== 1))
    throw Error("Allow empty requires no fixture preflight and no sharding");
  if (options.browserFilesOnly && options.profile === "service")
    throw Error("Browser files only requires a browser profile");
  return options;
}

/**
 * The source with comments and string and template literal text blanked, so only code
 * remains. Template interpolations stay code.
 * shortcut: regex literals are scanned as code; a quote or `//` inside one blanks at most the
 * rest of its line, and a backtick could blank further. Upgrade to a tokenizer if that bites.
 */
export function codeOnly(text) {
  let out = "",
    i = 0,
    depth = 0;
  // The brace depth at which each open `${` returns to its template.
  const interpolations = [];
  const template = () => {
    while (i < text.length)
      if (text[i] === "\\") i += 2;
      else if (text[i] === "`") {
        i++;
        return;
      } else if (text[i] === "$" && text[i + 1] === "{") {
        i += 2;
        interpolations.push(depth);
        return;
      } else i++;
  };
  while (i < text.length) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/")
      while (i < text.length && text[i] !== "\n") i++;
    else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
    } else if (c === '"' || c === "'") {
      i++;
      while (i < text.length && text[i] !== c && text[i] !== "\n")
        i += text[i] === "\\" ? 2 : 1;
      i++;
    } else if (c === "`") {
      i++;
      template();
    } else if (c === "}" && interpolations.at(-1) === depth) {
      interpolations.pop();
      i++;
      template();
    } else {
      if (c === "{") depth++;
      else if (c === "}") depth--;
      out += c;
      i++;
      continue;
    }
    out += " ";
  }
  return out;
}

/**
 * Whether a compiled test's source registers browser cases, as AGENTS.md requires them to:
 * `browserSuite` or `browserTest` used in code, directly or through an aliased import
 * (`browserTest as test`), not only mentioned in a comment or string.
 */
export const hasBrowserCases = (file, root = ".") =>
  /\bbrowser(Suite|Test)\b/.test(
    codeOnly(
      readFileSync(
        resolve(root, file.replace(/^dist\//, "").replace(/\.js$/, ".ts")),
        "utf8",
      ),
    ),
  );

/** Whether the browser lane for `suite` has files to run; CI installs browsers only then. */
export const hasBrowserTestFiles = (suite, root = ".") =>
  selectTestFiles(
    discoverTestFiles(root),
    { suite, shard: 1, shards: 1, browserFilesOnly: true, allowEmpty: true },
    {},
    root,
  ).length > 0;

/**
 * Sources under the selected suites that look like tests but that discovery, which takes only
 * `*.test.ts`, never selects.
 */
export function undiscoveredTestSources(suite, root = ".") {
  const directories =
    suite === "all" ? ["test"] : suite.split(",").map((name) => `test/${name}`);
  return directories
    .flatMap((directory) =>
      globSync(
        `${directory}/**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}`,
        {
          cwd: root,
        },
      ),
    )
    .filter((file) => !file.endsWith(".test.ts"))
    .sort();
}

export function selectTestFiles(files, options, timings = {}, root = ".") {
  const selected = files.filter(
    (file) =>
      (options.suite === "all" ||
        options.suite
          .split(",")
          .some((suite) => file.startsWith(`dist/test/${suite}/`))) &&
      (!options.browserFilesOnly || hasBrowserCases(file, root)),
  );
  if (options.allowEmpty) {
    const undiscovered = undiscoveredTestSources(options.suite, root);
    if (undiscovered.length)
      throw Error(
        `Suite ${options.suite} has files that look like tests but are not discovered (name tests *.test.ts): ${undiscovered.join(", ")}`,
      );
    if (!selected.length) return [];
  }
  if (!selected.length)
    throw Error(`No tests selected for suite ${options.suite}`);
  if (options.shards === 1) return selected;
  const measured = Object.values(timings)
    .filter((value) => Number.isFinite(value) && value > 0)
    .sort((a, b) => a - b);
  const fallback = measured[Math.floor(measured.length / 2)] ?? 1000;
  const weight = (file) => {
    const value = timings[file.replace(/^dist\//, "").replace(/\.js$/, ".ts")];
    return Number.isFinite(value) && value >= 0 ? value : fallback;
  };
  const bins = Array.from({ length: options.shards }, () => ({
    files: [],
    weight: 0,
  }));
  for (const file of selected.toSorted(
    (a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0),
  )) {
    const bin = bins.reduce((best, candidate) =>
      candidate.weight < best.weight ? candidate : best,
    );
    bin.files.push(file);
    bin.weight += weight(file);
  }
  const result = bins[options.shard - 1].files.sort();
  if (!result.length) throw Error("Selected shard contains no tests");
  return result;
}

/**
 * Points `CODEX_HOME` at an absent directory inside the run root, so a service started by a
 * test links its Codex login to a dangling target there. Returns every Codex home the service
 * could otherwise link, for the link guard: the inherited `CODEX_HOME`, `$HOME/.codex` and the
 * account's `~/.codex`, which a host that scrubs the environment falls back to.
 */
export function isolateOperatorCodex(root, environment) {
  const homes = new Set(
    [environment, { HOME: environment.HOME }, { HOME: homedir() }].map(
      (source) => dirname(operatorAuthFile(source)),
    ),
  );
  environment.CODEX_HOME = join(root, "operator-codex");
  return [...homes];
}

const within = (path, directory) =>
  path === directory || path.startsWith(directory + sep);

/**
 * Root-relative paths of symlinks that expose the operator's Codex login: any link into an
 * operator Codex home (a path or an array of them), or a `codex/home/auth.json` link leaving the root. Reads link targets
 * only, never follows links or opens the login file.
 */
// Entries that vanish, or that this user cannot read, are skipped rather than failing the run.
const skippable = (error) =>
  ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EINVAL"].includes(error?.code);

export async function findOperatorLoginLinks(
  root,
  operatorCodexHomes,
  maxDepth = Infinity,
) {
  const homes = [operatorCodexHomes].flat();
  const operatorHomes = new Set(homes.map((home) => resolve(home)));
  const roots = new Set([resolve(root)]);
  // Targets are compared by path and, where the path exists, by realpath (macOS aliases /var).
  for (const [paths, path] of [
    ...homes.map((home) => [operatorHomes, home]),
    [roots, root],
  ])
    try {
      paths.add(await realpath(path));
    } catch {}
  const found = [];
  const walk = async (directory, depth) => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (skippable(error)) return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        let target;
        try {
          target = resolve(directory, await readlink(path));
        } catch (error) {
          if (skippable(error)) continue;
          throw error;
        }
        let canonical = target;
        try {
          canonical = join(await realpath(dirname(target)), basename(target));
        } catch {}
        const targets = [target, canonical];
        const name = relative(root, path);
        if (
          targets.some((t) =>
            [...operatorHomes].some((home) => within(t, home)),
          ) ||
          (name.endsWith(`${sep}codex${sep}home${sep}auth.json`) &&
            !targets.some((t) => [...roots].some((base) => within(t, base))))
        )
          found.push(name);
      } else if (entry.isDirectory() && depth < maxDepth)
        await walk(path, depth + 1);
    }
  };
  await walk(root, 1);
  return found.sort();
}

/**
 * Runs `run()` while scanning the root once a second for operator-login links, then once more
 * after it ends, because tests remove their own roots and an end-only scan would miss most links.
 */
export async function guardRunLinks(
  root,
  operatorCodexHome,
  run,
  scanLinks = findOperatorLoginLinks,
) {
  const links = new Set();
  let scan = Promise.resolve();
  let scanning = false;
  const timer = setInterval(() => {
    if (scanning) return;
    scanning = true;
    // Depth 6 reaches <test-root>/<dir>/data/codex/home/auth.json; the final scan is unbounded.
    scan = scanLinks(root, operatorCodexHome, 6)
      .then((found) => {
        for (const link of found) links.add(link);
      })
      .catch(() => {})
      .finally(() => (scanning = false));
  }, 1000);
  let result;
  try {
    result = await run();
  } finally {
    clearInterval(timer);
    await scan;
  }
  // A failed final scan must not replace the run's own status; report it as incomplete.
  let incomplete = null;
  try {
    for (const link of await scanLinks(root, operatorCodexHome))
      links.add(link);
  } catch (error) {
    incomplete = String(error?.code ?? error?.name ?? "Error");
  }
  return { result, links: [...links].sort(), incomplete };
}

/** The runner's exit status: the run's own, else 1 when the guard found an operator-login link. */
export const guardedStatus = (result, guard) =>
  runnerStatus(result) || (guard.links.length ? 1 : 0);

/** Reports the guard outcome, records evidence and returns the exit status for the run. */
export async function finishRun(
  result,
  guard,
  name,
  { evidenceRoot, stderr = process.stderr } = {},
) {
  if (guard.links.length)
    stderr.write(
      `Test run linked the operator Codex login inside its temp root:\n${guard.links.map((link) => `  ${link}\n`).join("")}`,
    );
  if (guard.incomplete)
    stderr.write(`Codex login guard scan incomplete (${guard.incomplete})\n`);
  const status = guardedStatus(result, guard);
  try {
    await recordRunnerEvidence(result, name, evidenceRoot, guard);
  } catch {
    stderr.write("Runner evidence incomplete\n");
    return status || 1;
  }
  return status;
}

/** Runs the test process under the link guard and returns the exit status. */
export async function runGuarded(
  root,
  operatorCodexHome,
  args,
  env,
  name,
  options = {},
) {
  const guard = await guardRunLinks(root, operatorCodexHome, () =>
    runTestProcess(args, {
      env,
      forwardOutput: true,
      forwardSignals: true,
      ...options.process,
    }),
  );
  return finishRun(guard.result, guard, name, options);
}

// A failed browser journey may hold state a live client could still use, which keeps
// its file's event loop alive; force-exit ends the file once it has reported.
export const testFileFlags = ["--test", "--test-force-exit"];

export async function main(
  base = realpathSync(tmpdir()),
  environment = process.env,
  run = runSelected,
) {
  // shortcut: TMPDIR is the POSIX temp root; Windows is not a supported test platform.
  await withRunTempRoot(base, (root) => {
    environment.TMPDIR = root;
    return run(root, isolateOperatorCodex(root, environment));
  });
}

async function runSelected(root, operatorCodexHome) {
  const options = parseTestOptions(process.argv.slice(2));
  const preflight = options.preflight;
  const files = preflight
    ? [
        "dist/test/infrastructure/operator-fixture-preflight.test.js",
        "dist/test/operator/operator-web-browser.test.js",
      ]
    : selectTestFiles(
        discoverTestFiles(),
        options,
        profileTimings(
          JSON.parse(
            readFileSync(
              new URL("./test-timings.json", import.meta.url),
              "utf8",
            ),
          ),
          options.profile,
        ),
      );
  const selection = `Test selection: suite=${options.suite} profile=${options.profile} shard=${options.shard}/${options.shards}${options.browserFilesOnly ? " browser-files-only" : ""} files=${files.length}`;
  if (!files.length && options.allowEmpty) {
    process.stdout.write(
      `${selection} (no tests yet; allowed by --allow-empty)\n`,
    );
    if (process.env.GITHUB_ACTIONS === "true")
      process.stdout.write(
        `::notice title=No tests selected::Suite ${options.suite} (${options.profile}${options.browserFilesOnly ? ", browser files only" : ""}) has no tests yet\n`,
      );
    // CI requires every lane to upload evidence, including one that ran no tests.
    const directory = await createTestEvidenceDirectory(
      "test-runner",
      `${options.suite} ${options.profile} empty selection`,
    );
    await writeTestEvidence(
      directory,
      "manifest.json",
      JSON.stringify(
        {
          suite: options.suite,
          profile: options.profile,
          browserFilesOnly: options.browserFilesOnly,
          files: 0,
          allowedEmpty: true,
        },
        null,
        2,
      ),
    );
    process.stdout.write(`Test evidence: ${directory}\n`);
    return;
  }
  if (!files.length) throw Error("No compiled test files found");
  process.stdout.write(`${selection}\n`);
  const args = [
    ...testFileFlags,
    // Half the cores plus one: Node's default (cores - 1) overloads dev machines.
    `--test-concurrency=${Math.ceil((availableParallelism() + 1) / 2)}`,
    ...(preflight
      ? [
          "--test-name-pattern=fixture preflight|failed browser assertion surfaces",
        ]
      : []),
    ...files,
  ];
  if (!preflight) {
    const directory = await createTestEvidenceDirectory(
      "test-runner",
      `${options.suite} ${options.profile} shard ${options.shard} timings`,
    );
    const destination = join(directory, "file-timings.ndjson");
    args.splice(
      1,
      0,
      "--test-reporter=spec",
      "--test-reporter-destination=stdout",
      "--test-reporter=./scripts/test-timing-reporter.mjs",
      `--test-reporter-destination=${destination}`,
    );
    process.stdout.write(`Test timings: ${destination}\n`);
  }
  process.exitCode = await runGuarded(
    root,
    operatorCodexHome,
    args,
    {
      ...process.env,
      CAB_TEST_PROFILE: options.profile,
      CAB_TEST_BROWSER_ENGINE: {
        all: "all",
        chromium: "chromium",
        service: "none",
      }[options.profile],
    },
    preflight
      ? "fixture preflight"
      : `${options.suite} ${options.profile} shard ${options.shard}/${options.shards}`,
  );
}
if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href ===
    pathToFileURL(fileURLToPath(import.meta.url)).href
)
  await main();
