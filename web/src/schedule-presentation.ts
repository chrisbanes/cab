import type { CommandState } from "./api.js";

/** The sentence a refused or unsettled schedule change shows. */
export function scheduleCommandFailure(
  state: Exclude<CommandState["state"], "recorded">,
  message?: string,
): string {
  if (message) return message;
  if (state === "conflict")
    return "The schedule changed since this page read it. Refresh, then try again.";
  if (state === "unknown")
    return "cab may not have recorded this change. Refresh to check before trying again.";
  return "cab refused this change. Check the agent is permitted for the project, then try again.";
}

/** The delete confirmation: deletion is final, and the items it created stay. */
export const scheduleDeleteCopy = {
  title: (name: string) => `Delete ${name}?`,
  body: "Deleting a schedule can't be undone. The items it already created stay. To stop it for a while instead, pause it.",
};

/** The task strip's mark for an item a schedule created: "Scheduled" or "Scheduled, ran late". */
export const scheduledRunLabel = (run: { late: boolean }) =>
  run.late ? "Scheduled, ran late" : "Scheduled";
