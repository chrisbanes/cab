import type { AssistantDecision } from "../../server/contracts.js";
import { answerSummary } from "./question-response-state.js";

export const statusLabels = {
  open: { label: "Open", tone: "warning" },
  answered: { label: "Answered", tone: "success" },
  dismissed: { label: "Dismissed", tone: "idle" },
  withdrawn: { label: "Withdrawn", tone: "idle" },
} as const;

/** What Today announces for the status the service returned, which a replay can make differ from the action sent. */
export function settledAnnouncement(
  status: AssistantDecision["status"],
): string | null {
  return status === "answered"
    ? "Answer recorded."
    : status === "dismissed"
      ? "Decision dismissed."
      : null;
}

/** What another client did with a decision first, with the answer it recorded. */
export function settledElsewhereNote(decision: AssistantDecision): string {
  const recorded =
    decision.form && decision.answers
      ? answerSummary(decision.form, decision.answers).lines.join("; ")
      : "";
  return `Already ${statusLabels[decision.status].label.toLowerCase()} elsewhere${
    recorded ? `: ${recorded}` : ""
  }.`;
}

/** Who asked a decision from outside cab, by the credential it was asked with; null for cab's own. */
export function outsideNote(
  decision: Pick<AssistantDecision, "outside">,
): string | null {
  return decision.outside
    ? `Asked from outside cab by ${decision.outside.name}`
    : null;
}

/**
 * What a decision's deadline says on its card: at risk, or simply due, with any preparation
 * time; null without a deadline. `format` renders a time.
 */
export function deadlineNote(
  decision: Pick<
    AssistantDecision,
    "deadline" | "preparationMinutes" | "atRisk"
  >,
  format: (at: number) => string,
): string | null {
  if (decision.deadline === null) return null;
  const preparation = decision.preparationMinutes
    ? `; allow ${decision.preparationMinutes} min to prepare`
    : "";
  return `${decision.atRisk ? "At risk: due" : "Due"} ${format(decision.deadline)}${preparation}`;
}

/** The snooze choices, each ending a snooze from `now`: in an hour, or 9:00 tomorrow locally. */
export const snoozeChoices: { label: string; until: (now: Date) => number }[] =
  [
    { label: "For 1 hour", until: (now) => now.getTime() + 60 * 60 * 1000 },
    {
      label: "Until tomorrow",
      until: (now) => {
        const tomorrow = new Date(now);
        tomorrow.setDate(tomorrow.getDate() + 1);
        tomorrow.setHours(9, 0, 0, 0);
        return tomorrow.getTime();
      },
    },
  ];
