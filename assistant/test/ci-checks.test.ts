import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Compiled to dist/assistant/test, so the repository is three levels up.
const scripts = new URL("../../../scripts/", import.meta.url);

/** The exit code and errors of the required `check` job for these job results. */
function check(mac: string, runMac: string, rest = "success") {
  const { status, stderr } = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("check-ci-results.mjs", scripts))],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: "pull_request",
        RUN_CHECKS: String(rest === "success"),
        RUN_MAC: runMac,
        RESULTS: JSON.stringify({
          changes: { result: "success" },
          quality: { result: rest },
          assistant: { result: rest },
          mac: { result: mac },
        }),
      },
    },
  );
  return { status, stderr };
}

test("CI passes with the Mac job skipped only when nothing under mac/ changed", () => {
  assert.deepEqual(check("skipped", "false"), { status: 0, stderr: "" });
  assert.equal(check("skipped", "false", "skipped").status, 0);
  assert.deepEqual(check("success", "true"), { status: 0, stderr: "" });
  for (const result of ["failure", "skipped", "cancelled"]) {
    const { status, stderr } = check(result, "true");
    assert.equal(status, 1, result);
    assert.equal(stderr, `mac: expected success, observed ${result}\n`);
  }
  // What the `changes` job says is missing, so nothing says the skip was meant.
  assert.equal(check("skipped", "").status, 1);
});

test("the Mac job runs for a change under mac/ or to its release workflow, and always in a run started by hand", async () => {
  const { macSelected } = await import(
    new URL("check-changes.mjs", scripts).href
  );
  const others = ["assistant/web/src/mac-app.ts", "docs/mac/x.md"];
  for (const event of ["pull_request", "push"]) {
    assert.equal(
      macSelected(event, [...others, "mac/Cab/Popover.swift"]),
      true,
    );
    assert.equal(
      macSelected(event, [...others, ".github/workflows/mac-release.yml"]),
      true,
    );
    assert.equal(macSelected(event, others), false);
  }
  // Its branch may hold more commits than the one that is compared.
  for (const event of ["workflow_dispatch", "schedule", undefined])
    assert.equal(macSelected(event, others), true);
});

test("the change check sees a path under mac/ whose name isn't ASCII", (t) => {
  const repository = mkdtempSync(join(tmpdir(), "cab-changes-"));
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      { cwd: repository, stdio: "ignore" },
    );
  git("init");
  git("commit", "--allow-empty", "-m", "First");
  mkdirSync(join(repository, "mac"));
  writeFileSync(join(repository, "mac/Café.swift"), "");
  git("add", ".");
  git("commit", "-m", "Second");
  const output = join(repository, "output");
  execFileSync(
    process.execPath,
    [fileURLToPath(new URL("check-changes.mjs", scripts))],
    {
      cwd: repository,
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_OUTPUT: output,
      },
    },
  );
  assert.equal(readFileSync(output, "utf8"), "run=true\nmac=true\n");
});
