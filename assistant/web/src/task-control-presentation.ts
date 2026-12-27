import {
  type AssistantRepositoryTask,
  type MayReason,
  underWayStages,
} from "../../server/contracts.js";

/** One reason "may I?" or a button said no, in the operator's words. */
export function reasonWords({ code, tasks }: MayReason): string {
  const titles = tasks.map(({ title }) => `“${title}”`).join(", ");
  switch (code) {
    case "stopped":
      return "it is stopped";
    case "held":
      return "it is held";
    case "finished":
      return "it is already finished";
    case "slots-full":
      return "all its repository's slots are full";
    case "waiting-for":
      return `it waits for ${titles}`;
    case "files-clash":
      return `its files overlap with ${titles}`;
    case "no-files":
      return "it lists no files yet";
    case "needs-approval":
      return "merging it needs your approval";
  }
}

const reasonsWords = (reasons: readonly MayReason[]) =>
  reasons.map(reasonWords).join("; ");

/** Under a queued task, or one refused a merge: why. Null when nothing stands in the way. */
export function refusalNote(
  task: Pick<AssistantRepositoryTask, "blockers" | "mergeRefused">,
): string | null {
  if (task.mergeRefused)
    return `cab refused to merge it: ${reasonsWords(task.mergeRefused.reasons)}.`;
  return task.blockers.length
    ? `Can't start yet: ${reasonsWords(task.blockers)}.`
    : null;
}

/** What a Start or Resume that changed nothing says. */
export const refusedNote = (
  button: TaskButton,
  reasons: readonly MayReason[],
) =>
  `Not ${button === "resume" ? "resumed" : "started"}: ${reasonsWords(reasons)}.`;

export type TaskButton =
  "start" | "start-anyway" | "hold" | "release" | "stop" | "resume";

export const taskButtonLabels: Record<TaskButton, string> = {
  start: "Start",
  "start-anyway": "Start anyway",
  hold: "Hold",
  release: "Release",
  stop: "Stop",
  resume: "Resume",
};

/**
 * The buttons a task has now. "Start anyway" only when full slots are all that refuse it: the
 * missing file list is the lead's to settle, so it doesn't count.
 */
export function taskButtons(
  task: Pick<AssistantRepositoryTask, "stage" | "control" | "blockers">,
): TaskButton[] {
  if (task.stage === "queued") {
    const standing = task.blockers.filter(({ code }) => code !== "no-files");
    return standing.length === 1 && standing[0]?.code === "slots-full"
      ? ["start", "start-anyway", "hold"]
      : ["start", "hold"];
  }
  if (task.stage === "held") return ["release"];
  if (task.stage === "stopped")
    return task.control === "stopped" ? ["resume"] : [];
  return underWayStages.has(task.stage) ? ["stop"] : [];
}

/** What the Stop dialog says: what is kept, and what waits behind the task. */
export function stopWords(
  task: Pick<AssistantRepositoryTask, "id">,
  tasks: readonly Pick<
    AssistantRepositoryTask,
    "title" | "stage" | "waitsFor"
  >[],
): string[] {
  const behind = tasks.filter(
    (other) =>
      other.stage !== "done" &&
      other.stage !== "cancelled" &&
      other.waitsFor.some(({ id }) => id === task.id),
  );
  return [
    "Its branch, worktree and pull request are kept, and Resume lets it go on.",
    behind.length
      ? `Waiting behind it: ${behind.map(({ title }) => `“${title}”`).join(", ")}.`
      : "No task waits behind it.",
  ];
}

/** Where cab's last message about a task stands; null once there's nothing to say. */
export function controlNote(
  task: Pick<
    AssistantRepositoryTask,
    "stage" | "stoppingSince" | "startApprovedAt" | "wake"
  >,
): string | null {
  const { wake } = task;
  return (
    [
      task.stoppingSince !== null ? "Stopping…" : null,
      task.stage === "queued" && task.startApprovedAt !== null
        ? "You approved its start."
        : null,
      wake?.status === "pending" ? "Telling the agent…" : null,
      wake?.status === "failed" ? "cab couldn't reach the agent." : null,
      wake?.silent ? "The agent hasn't reacted for 10 minutes." : null,
    ]
      .filter((part) => part !== null)
      .join(" ") || null
  );
}

/** "Start a task" takes an issue number, as `12` or `#12`, or else a description. */
export function newTaskFrom(
  text: string,
): { issue: number } | { title: string } | null {
  const given = text.trim();
  const issue = Number(/^#?([1-9]\d{0,9})$/.exec(given)?.[1]);
  // The server's bound on an issue number.
  if (issue <= 2_147_483_647) return { issue };
  return given ? { title: given } : null;
}

/** Why a button, or "Start a task", didn't go through. */
export function taskFailureNote(code: string, fields: readonly string[] = []) {
  if (code === "conflict")
    return "cab already has that task, or it changed since it was shown.";
  if (code === "not-found")
    return "That task or repository is no longer in cab.";
  if (code === "invalid-input")
    return fields.includes("title")
      ? "Keep the description to one line of up to 200 characters."
      : "cab couldn't take that. A description may not hold a secret.";
  if (code === "command-outcome-unknown")
    return "We couldn't confirm this was saved. Check the task before trying again.";
  return "That didn't work. Try again.";
}
