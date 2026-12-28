import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// Compiled to dist/assistant/test, so the repository is three levels up.
const script = resolve(
  fileURLToPath(import.meta.url),
  "../../../../scripts/run-tests.mjs",
);

test("a test file that something keeps running fails the run by name, beside its own failures", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cab-run-tests-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "leaves-a-server.test.mjs");
  await writeFile(
    file,
    `import { createServer } from "node:net";
import { test } from "node:test";
test("fails and leaves a server open", () => {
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
process.exit((await runTests([${JSON.stringify(file)}], 2000)) ? 0 : 7);
`,
  );
  // The runner runs nothing when it finds itself inside another test file.
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const { code, output } = await new Promise<{ code: unknown; output: string }>(
    (done) =>
      execFile(
        process.execPath,
        [driver],
        { env, timeout: 30_000 },
        (error, stdout, stderr) =>
          done({ code: error?.code ?? 0, output: stdout + stderr }),
      ),
  );
  assert.equal(code, 7, output);
  assert.ok(output.includes(`${file} was still running after 2s`), output);
  assert.match(output, /✖ fails and leaves a server open/);
  assert.match(output, /the cause/);
});
