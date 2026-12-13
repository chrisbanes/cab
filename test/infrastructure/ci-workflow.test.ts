import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const { ciFailures } = (await import(
  pathToFileURL(resolve("scripts/check-ci-results.mjs")).href
)) as {
  ciFailures(jobs: unknown, run?: boolean, legacy?: boolean): string[];
};
const { docsOnly } = (await import(
  pathToFileURL(resolve("scripts/check-changes.mjs")).href
)) as {
  docsOnly(paths: string[]): boolean;
};

test("pull requests skip checks only when every change is untested documentation", () => {
  assert.equal(docsOnly(["README.md", "docs/adr/1021-profile.md"]), true);
  for (const paths of [
    [],
    ["README.md", "src/index.ts"],
    ["docs/adr/diagram.png"],
    ["test/fixtures/notes.md"],
    ["design/DESIGN.md"],
  ])
    assert.equal(docsOnly(paths), false, paths.join());
  // Documents read by tests (quoted paths, not comments) must not be skippable.
  const docs = globSync("test/**/*.{ts,mjs}", {
    exclude: ["test/infrastructure/ci-workflow.test.ts"],
  }).flatMap(
    (path) =>
      readFileSync(path, "utf8").match(
        /(?<=["'`](?:\.\.\/)*)docs\/[\w./-]+/g,
      ) ?? [],
  );
  assert.ok(docs.length);
  for (const doc of docs.filter((d) => d.endsWith(".md") || !d.includes(".")))
    assert.equal(
      docsOnly([doc.endsWith(".md") ? doc : `${doc}/any.md`]),
      false,
      doc,
    );
});
const automatic = {
  changes: { result: "success" },
  quality: { result: "success" },
  assistant: { result: "success" },
  suites: { result: "skipped" },
};
const optIn = { ...automatic, suites: { result: "success" } };
test("aggregate check accepts a complete automatic run and a complete opt-in legacy run", () => {
  assert.deepEqual(ciFailures(automatic), []);
  assert.deepEqual(ciFailures(optIn, true, true), []);
  // Legacy suites that ran without being requested, or were skipped when requested, fail.
  assert.ok(ciFailures(optIn).length);
  assert.ok(ciFailures(automatic, true, true).length);
});
test("documentation-only skips require a successful change gate and every test job skipped", () => {
  const skipped = Object.fromEntries(
    Object.keys(automatic).map((name) => [
      name,
      { result: name === "changes" ? "success" : "skipped" },
    ]),
  );
  assert.deepEqual(ciFailures(skipped, false), []);
  for (const name of Object.keys(skipped)) {
    assert.ok(
      ciFailures({ ...skipped, [name]: { result: "failure" } }, false).length,
    );
    if (name !== "changes")
      assert.ok(
        ciFailures({ ...skipped, [name]: { result: "success" } }, false).length,
        `${name} ran`,
      );
    const missing = { ...skipped };
    delete missing[name];
    assert.ok(ciFailures(missing, false).length);
  }
});
test("failed, cancelled, missing and unexpectedly skipped applicable jobs cannot pass check", () => {
  for (const [expected, legacy] of [
    [automatic, false],
    [optIn, true],
  ] as const) {
    for (const name of Object.keys(expected)) {
      if (expected[name as keyof typeof expected].result !== "success")
        continue;
      for (const result of ["failure", "cancelled", "skipped", "pending"])
        assert.ok(
          ciFailures({ ...expected, [name]: { result } }, true, legacy).length,
          `${name} ${result} legacy=${legacy}`,
        );
    }
    for (const name of Object.keys(expected)) {
      const missing: Record<string, { result: string }> = { ...expected };
      delete missing[name];
      assert.ok(ciFailures(missing, true, legacy).length, `${name} missing`);
    }
    assert.ok(
      ciFailures({ ...expected, extra: { result: "success" } }, true, legacy)
        .length,
    );
  }
  assert.ok(ciFailures(null).length);
  assert.ok(ciFailures([]).length);
});
test("automatic events run only the assistant lanes and the legacy suites need a manual opt-in", () => {
  const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
  const job = (name: string) => {
    const start = workflow.indexOf(`\n  ${name}:\n`);
    assert.ok(start >= 0, `job ${name}`);
    const end = workflow.slice(start + 1).search(/\n {2}[\w-]+:\n/);
    return workflow.slice(start, end < 0 ? undefined : start + 1 + end);
  };
  const triggers = workflow.slice(
    workflow.indexOf("\non:\n"),
    workflow.indexOf("\njobs:\n"),
  );
  assert.doesNotMatch(triggers, /schedule:/);
  assert.match(
    triggers,
    /\n {6}legacy:\n {8}description: [^\n]+\n {8}type: boolean\n {8}default: false\n/,
  );
  assert.match(
    triggers,
    /\n {6}webkit:\n {8}description: [^\n]+\n {8}type: boolean\n {8}default: false\n/,
  );
  assert.doesNotMatch(workflow, /\n {2}timings:\n|test-timings/);
  assert.match(
    job("suites"),
    /\n {4}if: github\.event_name == 'workflow_dispatch' && \(inputs\.legacy == true \|\| inputs\.webkit == true\)\n/,
  );
  assert.match(
    job("check"),
    /\n {4}needs: \[changes, quality, assistant, suites\]\n/,
  );
  assert.match(
    job("check"),
    /LEGACY_SUITES: \$\{\{ \(github\.event_name == 'workflow_dispatch' && \(inputs\.legacy == true \|\| inputs\.webkit == true\)\) && 'true' \|\| 'false' \}\}/,
  );
  const assistant = job("assistant");
  // The browser install asks the runner's own selection, so it cannot drift from the lane;
  // the assistant browser lane runs the whole suite.
  assert.match(assistant, /hasTestFiles\(process\.argv\[1\]\)/);
  assert.doesNotMatch(assistant, /\bgrep\b|--browser-files-only/);
  assert.match(job("suites"), /--browser-files-only/);
  assert.doesNotMatch(assistant, /\n {4}if:/);
  assert.equal(assistant.match(/^ {10}- \{ lane: assistant-/gm)?.length, 2);
  assert.match(
    assistant,
    /npm run test:built -- --suite=\$\{\{ matrix\.suite \}\}.* --allow-empty\n/,
  );
});
