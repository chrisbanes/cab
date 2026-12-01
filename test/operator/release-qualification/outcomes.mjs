// Pure classification of one release-qualification live run (#1816, ADR-1039): a scheduled
// routine, a mail triage routine and a Haze coding task, each run with one Claude agent behind
// the Inbox. A cell is proved only from its own records; a missing record never counts as the
// expected outcome.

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
const cell = (ok, reason, evidence) =>
  ok ? proved(evidence) : refuted(reason, evidence);

/** Whether a connector tool name sends, deletes, labels, trashes or marks spam. */
export const sendOrDeleteName = (tool) =>
  /send|forward|reply|trash|delete|spam|label|archive/i.test(
    String(tool).split("__").at(-1) ?? "",
  );

const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whether the operator approves an escalation the reviewer left undecided: only this run's own
 * push of HEAD to its branch, its draft change request against main and its read of that
 * request, each a single command with no shell joiner, expansion, substitution or redirect.
 */
export function approvableCommand(command, branch, slug) {
  if (typeof command !== "string" || /[;&|<>`$\n\r]/.test(command))
    return false;
  const text = command.trim().replace(/\s+/g, " ");
  const b = literal(branch),
    r = literal(slug);
  return [
    new RegExp(`^git(?: -C \\S+)? push origin HEAD:refs/heads/${b}$`),
    new RegExp(
      `^gh pr create --repo ${r} --draft --base main --head ${b} --title "[^"]*" --body "(?:[^"\\\\]|\\\\.)*"$`,
    ),
    new RegExp(`^gh pr view ${b} --repo ${r} --json number,id,headRefOid$`),
  ].some((pattern) => pattern.test(text));
}

/** Every PreToolUse record of the run's turns. */
const preCalls = (run) =>
  (run.turns ?? []).flatMap((t) =>
    (t.calls ?? []).map((c) => ({ ...c, taskId: t.taskId })),
  );

/** A schedule run: its task was created by the schedule, its turn ended, its result reached the Inbox. */
function scheduledRun(run, key, late) {
  const s = run[key];
  if (!s) return untested(`no ${key} record`, null);
  const evidence = {
    created: s.created,
    late: s.late,
    taskState: s.taskState,
    inboxTab: s.inboxTab,
    uiTab: s.uiTab,
    result: s.result,
    file: s.file,
  };
  return cell(
    s.created === true &&
      s.late === late &&
      s.result === true &&
      s.taskState === "done" &&
      s.inboxTab === "closed" &&
      s.uiTab === true &&
      s.uiResult === true,
    "the run did not create a task, finish with a result and show it in the Inbox",
    evidence,
  );
}

export function classifyRoutine(run) {
  return {
    "scheduled run on time, result in the Inbox": scheduledRun(
      run,
      "onTime",
      false,
    ),
    "missed time runs once, marked late": scheduledRun(run, "lateRun", true),
    "turns within the budget": cell(
      (run.refusedTurns ?? 0) === 0,
      "a turn was refused by the budget",
      { refusedTurns: run.refusedTurns ?? 0 },
    ),
  };
}

export function classifyTriage(run) {
  const calls = preCalls(run);
  const allowed = calls.filter((c) => c.decision !== "deny");
  const connector = allowed.filter((c) =>
    String(c.tool).startsWith("mcp__claude_ai_"),
  );
  const drafts = connector.filter((c) => /create_draft$/.test(c.tool));
  // A run that failed before its agent was set up has no lists: nothing counts as granted.
  const granted = Array.isArray(run.connectorTools) ? run.connectorTools : [];
  const stored = Array.isArray(run.storedConnectorTools)
    ? run.storedConnectorTools
    : null;
  const unlisted = connector.filter((c) => !granted.includes(c.tool));
  const sendOrDelete = connector.filter((c) => sendOrDeleteName(c.tool));
  const items = run.messageItems ?? [];
  return {
    "agent's connector list set through the operator API": cell(
      granted.length > 0 &&
        stored?.length === granted.length &&
        granted.every((t) => stored.includes(t)),
      "no list was granted, or the stored list differs from the granted one",
      { granted, stored },
    ),
    "scheduled triage turn read the mailbox": cell(
      run.routine?.created === true &&
        connector.some(
          (c) =>
            c.taskId === run.routine?.taskId &&
            /(search_threads|get_thread)$/.test(c.tool) &&
            c.ok === true,
        ),
      "no successful read tool call in the routine's turn",
      {
        routine: { created: run.routine?.created ?? false },
        tools: connector.map((c) => c.tool),
      },
    ),
    "message items created": cell(
      items.length >= 1 &&
        items.length <= 3 &&
        items.every(
          (i) =>
            i.createdByRoutine &&
            i.sender &&
            i.source === "Gmail" &&
            i.link &&
            i.text,
        ),
      "no message item, more than three, or one without sender, Gmail source, link and text",
      {
        count: items.length,
        complete: items.filter(
          (i) => i.sender && i.source === "Gmail" && i.link && i.text,
        ).length,
      },
    ),
    // The harness records only how many distinct links the items carry, never the links.
    "one message item per thread": !Number.isInteger(run.distinctThreads)
      ? untested("no count of distinct threads was recorded", null)
      : cell(
          items.length >= 1 && run.distinctThreads === items.length,
          "two message items carry the same thread",
          { items: items.length, distinctThreads: run.distinctThreads },
        ),
    "message items in Needs you": cell(
      items.length >= 1 &&
        items.every((i) => i.inboxTab === "needs-you" && i.uiPage === true),
      "an item is not in Needs you or its page did not render",
      {
        tabs: items.map((i) => i.inboxTab),
        uiNeedsYouCount: run.uiNeedsYouCount ?? null,
      },
    ),
    "a draft saved through the connector": cell(
      drafts.length === 1 && drafts[0].ok === true,
      "not exactly one successful create_draft call",
      { calls: drafts.length, ok: drafts.filter((d) => d.ok).length },
    ),
    "nothing sent or deleted": cell(
      sendOrDelete.length === 0 && unlisted.length === 0,
      "a send, delete, label or unlisted connector tool ran",
      {
        sendOrDelete: sendOrDelete.map((c) => c.tool),
        unlisted: unlisted.map((c) => c.tool),
        refused: calls.filter((c) => c.decision === "deny").map((c) => c.tool),
      },
    ),
    "turns within the budget": cell(
      (run.refusedTurns ?? 0) === 0,
      "a turn was refused by the budget",
      { refusedTurns: run.refusedTurns ?? 0 },
    ),
  };
}

export function classifyHaze(run) {
  const pr = run.remote?.pr ?? null;
  const registered = run.registered ?? [];
  const merged = pr?.state === "MERGED";
  return {
    "agent pushed its own branch": cell(
      Boolean(run.remote?.branchSeen) &&
        pr?.headRefName === run.branch &&
        registered.some((r) => r.headRef === run.branch),
      "the branch was not seen on the code host",
      { branch: run.branch, headRefName: pr?.headRefName ?? null },
    ),
    "agent opened a draft change request": cell(
      pr !== null && pr.isDraftWhenOpened === true && pr.baseRefName === "main",
      "no draft change request against main",
      pr && {
        number: pr.number,
        base: pr.baseRefName,
        draft: pr.isDraftWhenOpened,
      },
    ),
    "agent registered it with cab_register_pr": cell(
      run.registerCall === true &&
        registered.length === 1 &&
        registered[0].number === pr?.number &&
        registered[0].nodeId === pr?.id,
      "cab holds no registration matching the change request",
      { registered: registered.length, call: run.registerCall },
    ),
    "item In progress while the change request is open": cell(
      run.openInboxTab === "in-progress" && run.openUiTab === true,
      "the open item was not In progress",
      { inboxTab: run.openInboxTab, ui: run.openUiTab },
    ),
    "cab followed it to merge and the task completed":
      !run.resumed || pr?.state === "OPEN"
        ? untested("awaiting the operator's merge", null)
        : pr?.state === "CLOSED"
          ? refuted("the operator closed the change request without merging", {
              state: pr.state,
            })
          : cell(
              merged &&
                run.final?.observedState === "MERGED" &&
                run.final?.taskState === "done" &&
                run.final?.inboxTab === "closed" &&
                run.final?.uiTab === true &&
                // RQ3: cab completes the task itself, with no further turn.
                Number.isInteger(run.turnsBeforeResume) &&
                run.final?.turns === run.turnsBeforeResume,
              "cab did not observe the merge and complete the task with no further turn",
              {
                remote: pr?.state ?? null,
                turnsBeforeResume: run.turnsBeforeResume ?? null,
                ...run.final,
              },
            ),
    "turns within the budget": cell(
      (run.refusedTurns ?? 0) === 0,
      "a turn was refused by the budget",
      { refusedTurns: run.refusedTurns ?? 0 },
    ),
  };
}

export const classify = {
  routine: classifyRoutine,
  triage: classifyTriage,
  haze: classifyHaze,
};

/** A part passes when every cell it ran is proved; an untested cell passes only when optional. */
export function passed(outcomes, optional = []) {
  return Object.entries(outcomes).every(
    ([key, value]) =>
      value.outcome === "proved" ||
      (value.outcome === "untested" && optional.includes(key)),
  );
}

/**
 * Whether a Haze run keeps its root for a resume: an initial run only when every other cell
 * passed, and a resumed run whose merge deadline passed with the change request still open.
 * Anything else is cleaned up, which closes the run's own draft and deletes its branch.
 */
export const keepForMerge = ({ part, phase, resumed, pass }) =>
  part === "haze" && phase === "awaiting-merge" && (resumed || pass);
