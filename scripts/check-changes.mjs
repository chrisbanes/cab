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

/**
 * Whether the macOS job, which builds and tests the Mac app, runs: when a PR or a push to main
 * changed the app or its release workflow, and on every other event, whose last commit may not be all that changed.
 */
export function macSelected(event, paths) {
  return (
    !["pull_request", "push"].includes(event) ||
    paths.some(
      (path) =>
        path.startsWith("mac/") || path === ".github/workflows/mac-release.yml",
    )
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  // A PR's checkout is its merge commit, whose first parent is the base branch; on main, each
  // commit is one squashed PR.
  const paths = execFileSync(
    "git",
    // NUL-separated: git quotes a path that isn't ASCII otherwise.
    ["diff", "--name-only", "-z", "--no-renames", "HEAD^1", "HEAD"],
    { encoding: "utf8" },
  )
    .split("\0")
    .filter(Boolean);
  const run =
    process.env.GITHUB_EVENT_NAME !== "pull_request" || !docsOnly(paths);
  const mac = macSelected(process.env.GITHUB_EVENT_NAME, paths);
  appendFileSync(process.env.GITHUB_OUTPUT, `run=${run}\nmac=${mac}\n`);
  console.log(run ? "Run CI checks" : "Documentation-only change; skip checks");
  console.log(
    mac ? "Run the Mac job" : "No change to the Mac app; skip its job",
  );
}
