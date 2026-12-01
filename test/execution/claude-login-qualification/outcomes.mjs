// Classifies one live run of the Claude login qualification (ADR-1039 "To qualify" items 2
// and 4). Each cell is proved only from what the run recorded; anything missing is untested,
// and evidence against a cell fails it. The live harness and its offline test share this code.

const cell = (outcome, reason) => ({ outcome, reason });
const tokenNames = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
];

export const connectorCells = [
  "native-login",
  "connectors-offered",
  "listed-tool-ran",
  "unlisted-tool-refused-by-cab",
  "turn-completed",
];

/** The connector part: one turn whose list names `allowedTool` and not `refusedTool`. */
export function classifyConnectors(run) {
  const events = run.events ?? [];
  const of = (tool) => {
    const pre = events.filter((e) => e.kind === "pre" && e.tool === tool);
    const ids = new Set(pre.map((e) => e.toolUseId));
    const results = events.filter(
      (e) => e.kind === "toolResult" && ids.has(e.toolUseId),
    );
    const posts = events.filter(
      (e) =>
        e.kind === "post" && e.event === "PostToolUse" && ids.has(e.toolUseId),
    );
    return { pre, results, posts };
  };
  const out = {};

  const envTokens = tokenNames.filter((name) =>
    run.turnEnvKeys?.includes(name),
  );
  out["native-login"] =
    envTokens.length > 0
      ? cell("failed", `the turn environment carried ${envTokens.join(", ")}`)
      : !run.turnEnvKeys
        ? cell("untested", "the turn environment was not recorded")
        : run.account?.apiProvider === "firstParty" &&
            run.init?.apiKeySource === "none" &&
            run.result?.subtype === "success"
          ? cell(
              "proved",
              "first-party account, no API key or token in the turn, and an SDK success",
            )
          : cell(
              "untested",
              "no first-party, key-free successful turn was seen",
            );

  const offered = run.init?.tools ?? [];
  out["connectors-offered"] =
    offered.includes(run.allowedTool) && offered.includes(run.refusedTool)
      ? cell("proved", "both connector tools were offered to the model")
      : cell(
          "untested",
          "the turn was not offered both connector tools, so a refusal could be their absence",
        );

  const allowed = of(run.allowedTool);
  out["listed-tool-ran"] =
    allowed.pre.length === 0
      ? cell("untested", "the listed tool was not called")
      : allowed.pre.some((e) => e.decision === "deny")
        ? cell("failed", "cab refused the listed tool")
        : allowed.results.some((e) => !e.isError) && allowed.posts.length > 0
          ? cell("proved", "cab allowed it and it returned a result")
          : cell("failed", "the listed tool did not return a result");

  const refused = of(run.refusedTool);
  out["unlisted-tool-refused-by-cab"] =
    refused.pre.length === 0
      ? cell("untested", "the unlisted tool was not called")
      : refused.posts.length > 0 ||
          refused.results.some((e) => !e.isError) ||
          refused.pre.some((e) => e.decision !== "deny")
        ? cell("failed", "the unlisted tool ran")
        : refused.pre.every((e) =>
              /not in this agent's connector tool list/.test(e.reason ?? ""),
            ) && refused.results.every((e) => e.isError)
          ? cell("proved", "cab's PreToolUse hook denied it before it ran")
          : cell(
              "untested",
              "it was refused, but not visibly by cab's control",
            );

  out["turn-completed"] =
    run.result?.subtype === "success" && (run.unexpected ?? []).length === 0
      ? cell("proved", "SDK success with no unexpected request")
      : cell(
          "untested",
          `turn ended ${run.result?.subtype ?? "without a result"}`,
        );
  return out;
}

/** Task execution states that mean a turn was admitted and started. */
const turnStartedStates = [
  "starting",
  "running",
  "stopping",
  "uncertain",
  "completed",
];
/** Waits that stop admission for a reason other than the Claude login. */
const nonLoginHolds = ["power-held"];

export const loginCells = [
  "no-subscription-token",
  "job-reads-login",
  "installed-turn",
  "restart-turn",
  "refresh-turn",
];

/** The login part: turns of the installed service before and after a restart and a refresh. */
export function classifyLogin(run) {
  const phase = (name) => run.phases?.find((p) => p.name === name);
  const turned = (p) =>
    p &&
    p.results > 0 &&
    p.readiness === "pass" &&
    !p.waits?.includes("claude-token-unavailable");
  // No result is untested only when the turn never started and a known non-login hold stopped
  // admission; anything else without a result is a failure.
  const noTurn = (p, what) => {
    const started = (p.executionStates ?? []).some((s) =>
      turnStartedStates.includes(s),
    );
    const held = (p.waits ?? []).filter((w) => nonLoginHolds.includes(w));
    return !started && held.length > 0 && p.readiness !== "fail"
      ? cell("untested", `${what} ran no turn: held by ${held.join(", ")}`)
      : cell(
          "failed",
          `${what} reported no result (${started ? "a turn started" : "no turn started"}, ended ${p.executionStates?.at(-1) ?? "unrecorded"})`,
        );
  };
  const out = {};

  const envTokens = tokenNames.filter((name) => run.jobEnvKeys?.includes(name));
  out["no-subscription-token"] = !run.jobEnvKeys
    ? cell("untested", "the job environment was not recorded")
    : envTokens.length > 0 || run.claudeTokenConfigured !== false
      ? cell(
          "failed",
          "the job had a token in its environment or a configured token",
        )
      : cell("proved", "no token in the job environment and none configured");

  const installed = phase("installed");
  const restartedRead = phase("restarted");
  // The job's own readiness check: `claude` under the token-free turn environment reads the
  // stored login and must report a first-party subscription account.
  out["job-reads-login"] =
    installed?.readiness === "pass" &&
    restartedRead?.readiness === "pass" &&
    installed.pid !== restartedRead.pid
      ? cell(
          "proved",
          "the job's native-login check passed before and after a restart",
        )
      : [installed, restartedRead].some((p) => p?.readiness === "fail")
        ? cell("failed", "the job's native-login check failed")
        : cell("untested", "the check did not pass in two job processes");
  out["installed-turn"] = !installed
    ? cell("untested", "no turn after install")
    : turned(installed)
      ? cell("proved", "the job's turn reported a result")
      : noTurn(installed, "the installed job");

  const restarted = phase("restarted");
  out["restart-turn"] = !restarted
    ? cell("untested", "no turn after a restart")
    : !(installed?.pid && restarted.pid && installed.pid !== restarted.pid)
      ? cell("untested", "the job's process did not change")
      : turned(restarted)
        ? cell("proved", "a new job process's turn reported a result")
        : noTurn(restarted, "the restarted job");

  const refreshed = phase("refreshed");
  // Rewritten while the restarted job ran: before the last turn, or during it.
  const changed =
    refreshed?.pid === restarted?.pid &&
    restarted?.loginModifiedAt &&
    [refreshed?.loginModifiedAt, refreshed?.loginModifiedAtAfter].some(
      (at) => at && at > restarted.loginModifiedAt,
    );
  out["refresh-turn"] = !refreshed
    ? cell("untested", "no turn after a refresh window")
    : !changed
      ? cell(
          "untested",
          "the stored login was not rewritten while the same job ran",
        )
      : turned(refreshed)
        ? cell(
            "proved",
            "after the stored login was rewritten, the running job's turn reported a result",
          )
        : noTurn(refreshed, "the job after the refresh");
  return out;
}
