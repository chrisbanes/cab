import type { ResetReason, StartAgainReason } from "./contracts.js";
import { type TaskNoun, taskWords } from "./task-noun.js";

/** Where an unavailable action sends the operator: a task recovery page or its source review. */
export type RestartDestination = "recovery" | "source-review" | "none";

/**
 * The reason sentences and destinations of Start again and Reset task, read by the service,
 * the CLI and the web so every entry point explains the same way.
 */
export const startAgainUnavailable = (
  noun: TaskNoun,
): Record<
  StartAgainReason,
  { text: string; destination: RestartDestination }
> => ({
  "nothing-refused": {
    text: "no request was refused before it ran",
    destination: "none",
  },
  "task-not-open": {
    text: `the ${taskWords(noun).task} is Done or Cancelled`,
    destination: "none",
  },
  "source-held": {
    text: `the ${taskWords(noun).task}'s source is held and needs source review first`,
    destination: "source-review",
  },
  "assignment-held": {
    text: "the assignment is held",
    destination: "recovery",
  },
  "submission-interrupted": {
    text: "a request was cut off while it was being submitted, so it may have run",
    destination: "recovery",
  },
  "execution-unresolved": {
    text: "an execution is unresolved and may still be live",
    destination: "recovery",
  },
});

export const resetUnavailable = (
  noun: TaskNoun,
): Record<ResetReason, { text: string; destination: RestartDestination }> => ({
  "task-not-open": {
    text: `the ${taskWords(noun).task} is Done or Cancelled`,
    destination: "none",
  },
  "task-not-ready": {
    text: `the ${taskWords(noun).task} is not Ready`,
    destination: "none",
  },
  "lead-unconfigured": {
    text: "the project has no project lead",
    destination: "none",
  },
  "nothing-to-reset": {
    text: "the project lead has not started any work yet",
    destination: "none",
  },
  "execution-unresolved": {
    text: "an execution is queued, running or unresolved and may still be live",
    destination: "recovery",
  },
  "task-held": {
    text: `the ${taskWords(noun).task} or an assignment is held, or its source is held`,
    destination: "recovery",
  },
});

export const startAgainUnavailableText = (
  reason: StartAgainReason,
  noun: TaskNoun,
) => `Start again unavailable: ${startAgainUnavailable(noun)[reason].text}`;

export const resetUnavailableText = (reason: ResetReason, noun: TaskNoun) =>
  `Reset unavailable: ${resetUnavailable(noun)[reason].text}`;

/** What Reset does; the web dialog and the CLI say it before sending. */
export const resetIrreversibleText =
  "Reset replaces the conversation of every assignment and starts the lead fresh in the same workspace. The old conversations and the workspace stay readable, but this cannot be undone.";

/** One explanation for task and recovery entry points, including independent blockers. */
export function requestRefusalText(
  refusal: import("./contracts.js").RequestRefusal,
  noun: TaskNoun,
): string {
  return `${refusal.reason ?? "This request was refused before it ran."} ${
    refusal.startAgain.available
      ? `Start again is available on the ${taskWords(noun).task}.`
      : startAgainUnavailableText(
          refusal.startAgain.reason ?? "nothing-refused",
          noun,
        )
  }`;
}

/**
 * Why a held turn whose thread was saved but whose turn ID never was stays held: cab can't
 * match runtime events to it, so silence proves nothing. Null when no record is like that.
 */
export const unsavedTurnHoldText = (
  records: readonly {
    intentState: string;
    threadId: string | null;
    turnId: string | null;
  }[],
  noun: TaskNoun,
): string | null =>
  records.some(
    (r) => r.intentState === "held" && r.threadId !== null && r.turnId === null,
  )
    ? `cab never saved this held turn's ID, so it can't match runtime events to the turn, and quiet time won't release it. It waits until the runtime reports the turn's ID and its end, or its process is verified to have exited. To act now, end the runtime process so cab can verify it exited (ending a runtime shared by other ${taskWords(noun).tasks} also ends their turns); Stop only keeps the ${taskWords(noun).task} from continuing, and holds the turn until Resume.`
    : null;
