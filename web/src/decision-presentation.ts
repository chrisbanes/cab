import type { AssistantDecision } from "../../src/operator/assistant-contracts.js";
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
