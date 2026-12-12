import { pathToFileURL } from "node:url";

export function ciFailures(jobs, run = true, legacy = false) {
  const result = run ? "success" : "skipped";
  const expected = {
    changes: "success",
    quality: result,
    assistant: result,
    suites: run && legacy ? "success" : "skipped",
  };
  if (!jobs || typeof jobs !== "object" || Array.isArray(jobs))
    return ["CI needs must be an object"];
  const failures = Object.keys(jobs)
    .filter((name) => !Object.hasOwn(expected, name))
    .map((name) => `Unexpected aggregate dependency: ${name}`);
  for (const [name, result] of Object.entries(expected))
    if (jobs[name]?.result !== result)
      failures.push(
        `${name}: expected ${result}, observed ${jobs[name]?.result ?? "missing"}`,
      );
  return failures;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (!["true", "false"].includes(process.env.RUN_CHECKS))
    throw Error("RUN_CHECKS must be true or false");
  if (!["true", "false"].includes(process.env.LEGACY_SUITES))
    throw Error("LEGACY_SUITES must be true or false");
  if (
    process.env.RUN_CHECKS === "false" &&
    process.env.GITHUB_EVENT_NAME !== "pull_request"
  )
    throw Error("Only pull request checks can be skipped");
  const failures = ciFailures(
    JSON.parse(process.env.RESULTS ?? "null"),
    process.env.RUN_CHECKS === "true",
    process.env.LEGACY_SUITES === "true",
  );
  for (const failure of failures) console.error(failure);
  if (failures.length) process.exitCode = 1;
}
