import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Tests read these documents, so changing them still runs the checks.
const testedDocs = ["docs/design/", "docs/evidence/", "docs/operations/"];

export function docsOnly(paths) {
  return (
    paths.length > 0 &&
    paths.every(
      (path) =>
        path.endsWith(".md") &&
        (!path.includes("/") || path.startsWith("docs/")) &&
        !testedDocs.some((dir) => path.startsWith(dir)),
    )
  );
}

/** Whether the Mac app changed, which its own macOS job builds and tests. */
export function macChanged(paths) {
  return paths.some((path) => path.startsWith("mac/"));
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  // A PR's checkout is its merge commit, whose first parent is the base branch; on main, each
  // commit is one squashed PR.
  const paths = execFileSync(
    "git",
    ["diff", "--name-only", "--no-renames", "HEAD^1", "HEAD"],
    { encoding: "utf8" },
  )
    .split("\n")
    .filter(Boolean);
  const run =
    process.env.GITHUB_EVENT_NAME !== "pull_request" || !docsOnly(paths);
  const mac = macChanged(paths);
  appendFileSync(process.env.GITHUB_OUTPUT, `run=${run}\nmac=${mac}\n`);
  console.log(run ? "Run CI checks" : "Documentation-only change; skip checks");
  console.log(mac ? "Run the Mac job" : "No change under mac/; skip its job");
}
