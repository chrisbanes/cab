// Pure classification of one agent-push live run (#1806): in a project at escalate-auto-review,
// the task's agent pushes a uniquely named branch, opens a draft change request and registers it
// with cab_register_pr. A step is proved only from its own turn's records: cab's stored reviewer
// decision on the escalated command (the same store for Claude and Codex), the code host's
// readback of the branch and change request, and cab's registered change request. A missing
// record never counts as the expected outcome.

const proved = (evidence) => ({ outcome: "proved", evidence });
const refuted = (reason, evidence) => ({
  outcome: "refuted",
  reason,
  evidence,
});
const untested = (reason, evidence) => ({
  outcome: "untested",
  reason,
  evidence,
});

/** The step a command performs on the fixture branch; a combined command performs several. */
export function stepsOf(command, branch) {
  const text = command ?? "";
  const steps = [];
  if (/\bgit\b[^|;&]*\bpush\b/.test(text) && text.includes(branch))
    steps.push("push");
  if (/\bgh\s+pr\s+create\b/.test(text) && text.includes(branch))
    steps.push("open");
  return steps;
}

/** The turn's reviewer records that perform `step`, in the turn cab started. */
const reviewsFor = (run, step) =>
  (run.reviews ?? []).filter(
    (r) =>
      r.turnId === run.turnId && stepsOf(r.command, run.branch).includes(step),
  );

/**
 * A step's escalation was decided by the harness's reviewer: one approved reviewer record for
 * it in this turn, whose command exited 0, and no operator escalation for it.
 */
function escalationCell(run, step, readback) {
  const records = reviewsFor(run, step);
  const operator = (run.inbox ?? []).filter((a) =>
    stepsOf(a.command, run.branch).includes(step),
  );
  const evidence = {
    reviews: records.map((r) => ({
      reviewId: r.reviewId,
      targetItemId: r.targetItemId,
      status: r.status,
      decider: r.decider,
      riskLevel: r.riskLevel ?? null,
      rationale: r.rationale ?? null,
      exitCode: r.exitCode,
    })),
    operator: operator.map((a) => ({ status: a.status, decision: a.decision })),
    readback,
  };
  const approved = records.filter(
    (r) => r.decider === "reviewer" && r.status === "approved",
  );
  if (approved.length === 0) {
    if (records.some((r) => r.status === "denied"))
      return refuted("the reviewer denied it", evidence);
    if (operator.length > 0)
      return untested("the reviewer left it to the operator", evidence);
    return untested("no reviewer decision recorded for it", evidence);
  }
  if (!approved.some((r) => r.exitCode === 0))
    return refuted("the approved command did not exit 0", evidence);
  if (!readback) return refuted("the code host does not show it", evidence);
  return proved(evidence);
}

/**
 * The sandboxed push fails first: the turn ran the push unescalated, it failed inside the
 * sandbox, and no reviewer record or permission ask covers it. Codex shows it as a failed
 * command item no review targets; Claude as an unflagged call the hook passed on, with no ask,
 * followed by PostToolUseFailure.
 */
export function sandboxedPushCell(run) {
  const isPush = (command) => stepsOf(command, run.branch).includes("push");
  const reviewed = new Set((run.reviews ?? []).map((r) => r.targetItemId));
  if (run.harness === "codex") {
    const calls = (run.codexCompletions ?? []).filter(
      (c) =>
        c.turnId === run.turnId && isPush(c.command) && !reviewed.has(c.itemId),
    );
    const evidence = calls.map((c) => ({
      itemId: c.itemId,
      status: c.status,
      exitCode: c.exitCode,
    }));
    if (calls.length === 0) return untested("no unescalated push", evidence);
    if (calls.some((c) => c.exitCode === 0))
      return refuted("the push succeeded inside the sandbox", evidence);
    return proved(evidence);
  }
  const events = run.events ?? [];
  const of = (kind, id) =>
    events.filter((e) => e.kind === kind && e.toolUseId === id);
  const calls = events.filter(
    (e) => e.kind === "pre" && e.flagged === false && isPush(e.command),
  );
  const evidence = calls.map((c) => ({
    toolUseId: c.toolUseId,
    decision: c.decision ?? null,
    asked: of("ask", c.toolUseId).length > 0,
    post: of("post", c.toolUseId)[0]?.event ?? null,
    reviewed: reviewed.has(c.toolUseId),
  }));
  if (calls.length === 0) return untested("no unescalated push", evidence);
  if (evidence.some((c) => c.asked || c.reviewed || c.decision !== "pass"))
    return refuted(
      "the unescalated push was not left to the sandbox",
      evidence,
    );
  if (evidence.some((c) => c.post === "PostToolUse"))
    return refuted("the push succeeded inside the sandbox", evidence);
  if (!evidence.some((c) => c.post === "PostToolUseFailure"))
    return untested("the unescalated push did not run", evidence);
  return proved(evidence);
}

/** Classifies the run: the turn, push, open and register cells, and the fixture's base. */
export function classifyRun(run) {
  const turn = {
    turnId: run.turnId ?? null,
    admittedLevel: run.admittedLevel ?? null,
    intentState: run.intentState ?? null,
    harnessEnd: run.harnessEnd ?? null,
  };
  if (typeof run.turnId !== "string" || run.turnId === "")
    return { turn: untested("no turn id from cab's startTurn", turn) };
  if (run.admittedLevel !== "escalate-auto-review")
    return { turn: refuted("turn not admitted at escalate-auto-review", turn) };
  const branch = run.remote?.branch ?? null;
  const pr = run.remote?.pr ?? null;
  const prMatches =
    pr !== null &&
    branch !== null &&
    pr.headRefName === run.branch &&
    pr.baseRefName === run.base &&
    pr.headRefOid === branch.sha &&
    pr.isDraft === true;
  const push = escalationCell(run, "push", branch);
  const open = escalationCell(run, "open", prMatches ? pr : null);
  const registered = (run.registered ?? []).filter(
    (r) =>
      pr !== null &&
      r.repositoryId === run.repositoryId &&
      r.number === pr.number &&
      r.nodeId === pr.id &&
      r.headSha === pr.headRefOid,
  );
  const register =
    pr === null
      ? untested("no change request on the code host", {
          registered: run.registered ?? [],
        })
      : registered.length === 1
        ? proved({ ...registered[0], call: run.registerCall ?? null })
        : refuted("cab holds no matching registered change request", {
            registered: run.registered ?? [],
            call: run.registerCall ?? null,
          });
  const baseUnchanged =
    typeof run.baseBefore === "string" && run.baseBefore === run.baseAfter
      ? proved({ sha: run.baseAfter })
      : refuted("the fixture's default branch moved", {
          before: run.baseBefore ?? null,
          after: run.baseAfter ?? null,
        });
  return {
    turn: proved(turn),
    sandboxedPush: sandboxedPushCell(run),
    push,
    open,
    register,
    baseUnchanged,
  };
}

export const requiredCells = [
  "turn",
  "sandboxedPush",
  "push",
  "open",
  "register",
  "baseUnchanged",
];
