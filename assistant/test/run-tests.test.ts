import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cleanup } from "./fixtures.js";

// Compiled to dist/assistant/test, so the repository is three levels up.
const script = resolve(
  fileURLToPath(import.meta.url),
  "../../../../scripts/run-tests.mjs",
);

test("a test file that something keeps running fails the run by name, beside its own failures, though it ignores SIGTERM", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cab-run-tests-"));
  cleanup(t, () => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "leaves-a-server.test.mjs");
  const pid = join(dir, "pid");
  cleanup(t, async () =>
    process.kill(Number(await readFile(pid, "utf8")), "SIGKILL"),
  );
  await writeFile(
    file,
    `import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { test } from "node:test";
test("fails and leaves a server open", () => {
  writeFileSync(${JSON.stringify(pid)}, String(process.pid));
  process.on("SIGTERM", () => {});
  createServer().listen(0, "127.0.0.1");
  throw new Error("the cause");
});
`,
  );
  // A file, as the runner passes its own `--eval` on to the test files it starts.
  const driver = join(dir, "driver.mjs");
  await writeFile(
    driver,
    `import { runTests } from ${JSON.stringify(pathToFileURL(script).href)};
await runTests([${JSON.stringify(file)}], 3000);
`,
  );
  // The runner runs nothing when it finds itself inside another test file.
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const { code, output } = await new Promise<{ code: unknown; output: string }>(
    (done) =>
      execFile(
        process.execPath,
        [driver],
        { env, timeout: 15_000 },
        (error, stdout, stderr) =>
          done({ code: error?.code ?? 0, output: stdout + stderr }),
      ),
  );
  assert.equal(code, 1, output);
  assert.ok(output.includes(`${file} was still running after 3s`), output);
  assert.match(output, /✖ fails and leaves a server open/);
  assert.match(output, /the cause/);
});
