// Runs the built assistant tests. `--profile=service` skips browser cases, for runs without
// browser executables; `chromium` (the default) runs every case.
import { existsSync, globSync } from "node:fs";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { pathToFileURL } from "node:url";

export const profiles = ["chromium", "service"];

/** The compiled test for each test source, so stale build output never runs. */
export function testFiles(root = ".") {
  const files = globSync("assistant/test/**/*.test.ts", { cwd: root })
    .sort()
    .map((source) => `dist/${source.replace(/\.ts$/, ".js")}`);
  const missing = files.filter((file) => !existsSync(`${root}/${file}`));
  if (missing.length)
    throw Error(`Not built: ${missing.join(", ")}. Run npm run build.`);
  return files;
}

export function parseProfile(args) {
  let profile = "chromium";
  for (const arg of args)
    if (arg.startsWith("--profile=")) profile = arg.slice(10);
    else throw Error(`Unknown argument ${arg}; use --profile=chromium|service`);
  if (!profiles.includes(profile))
    throw Error("Profile must be chromium or service");
  return profile;
}

/**
 * Runs `files`, and exits with 1 unless they all passed. Node's test timeout can't end a file whose tests
 * are done but which something left open, such as a server, keeps alive, or whose event loop is blocked;
 * a file still running after `fileTimeoutMs` is named and the run stopped. The slowest file takes about
 * 5 minutes in CI.
 */
export async function runTests(files, fileTimeoutMs = 10 * 60_000) {
  const stop = new AbortController();
  const running = new Map();
  let passed = true;
  const events = run({
    files,
    concurrency: true,
    timeout: 120_000,
    signal: stop.signal,
  });
  // The runner reports each file as a test named by its path, around the file's own tests.
  events.on("test:dequeue", ({ name }) => {
    if (!files.includes(name)) return;
    const expire = () => {
      passed = false;
      console.error(
        `${name} was still running after ${fileTimeoutMs / 1000}s; stopping the run. Files listed as aborted below were running then.`,
      );
      stop.abort();
    };
    running.set(name, setTimeout(expire, fileTimeoutMs));
  });
  events.on("test:complete", ({ name }) => clearTimeout(running.get(name)));
  events.on("test:fail", () => {
    passed = false;
  });
  for await (const text of events.compose(spec)) process.stdout.write(text);
  // Exits rather than waiting: a stopped file can ignore SIGTERM, or leave a child holding its output.
  if (!passed) process.stdout.write("", () => process.exit(1));
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const profile = parseProfile(process.argv.slice(2));
  const files = testFiles();
  console.log(`Test selection: profile=${profile} files=${files.length}`);
  process.env.CAB_TEST_PROFILE = profile;
  await runTests(files);
}
