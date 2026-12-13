// Runs the built assistant tests. `--profile=service` skips browser cases, for runs without
// browser executables; `chromium` (the default) runs every case.
import { spawn } from "node:child_process";
import { existsSync, globSync } from "node:fs";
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

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const profile = parseProfile(process.argv.slice(2));
  const files = testFiles();
  console.log(`Test selection: profile=${profile} files=${files.length}`);
  const child = spawn(
    process.execPath,
    ["--test", "--test-timeout=120000", ...files],
    {
      stdio: "inherit",
      env: { ...process.env, CAB_TEST_PROFILE: profile },
    },
  );
  child.on("exit", (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0);
  });
}
