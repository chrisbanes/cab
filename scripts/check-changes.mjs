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

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  let run = true;
  let skip = "";
  if (process.env.GITHUB_EVENT_NAME === "pull_request") {
    // The checkout is the PR merge commit; its first parent is the base branch.
    const paths = execFileSync(
      "git",
      ["diff", "--name-only", "--no-renames", "HEAD^1", "HEAD"],
      { encoding: "utf8" },
    )
      .split("\n")
      .filter(Boolean);
    run = !docsOnly(paths);
    skip = "Documentation-only change; skip checks";
  }
  appendFileSync(process.env.GITHUB_OUTPUT, `run=${run}\n`);
  console.log(run ? "Run CI checks" : skip);
}
