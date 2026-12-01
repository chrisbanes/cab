import type { StatusMappingEvent } from "../core/status-mapping-contracts.js";
import { projectFieldChangedReason } from "./github-reasons.js";

/**
 * The one wording for the status mapping (SPEC "Status mapping"). The server refusal, the web
 * editor and the task's delivery actions import it, so every surface reads the same. Copy only
 * the web reads says item (ADR-1039).
 */
export const statusEventLabels: Record<StatusMappingEvent, string> = {
  turnStarted: "First turn started",
  handedBack: "PR handed back for review",
  held: "Stopped, uncertain or blocked",
  done: "Done",
};

export const statusEventHints: Record<StatusMappingEvent, string> = {
  turnStarted: "In flight: the Status must still make the item Ready.",
  handedBack: "In flight: the Status must still make the item Ready.",
  held: "May remove readiness: the item then waits until it is Ready again.",
  done: "Written while the item is Ready, or once it is done and its issue is closed. May remove readiness.",
};

/** Why a mapped option cannot be saved, naming the event and the option. */
export const statusMappingRefusalSentence = (
  reason: "no-selection" | "readiness",
  event: StatusMappingEvent | null,
  option: string,
  tracker: "github" | "jira" = "github",
) => {
  const jira = tracker === "jira";
  const named = `${event ? statusEventLabels[event] : "The mapping"} → ${option}`;
  switch (reason) {
    case "no-selection":
      return jira
        ? "The mapping needs a Jira source of this project. Add one first."
        : "The mapping needs a GitHub Project source of this project. Add one first.";
    case "readiness":
      return `${named}: the readiness rule does not accept this ${jira ? "status" : "option"}, so cab's own write would make the task not Ready.`;
  }
};

/** What a saved mapping lets cab write, as the delivery reads report it. Names fall back to IDs. */
export type StatusMappingAuthority = {
  tracker: "github" | "jira";
  statuses: readonly { id: string; name: string | null }[];
  /** GitHub only: the Project the Status belongs to. */
  projectNodeId?: string;
};

/** `title` is the Project's title where a read supplied one; the node ID otherwise. */
const statusMappingAuthorityPhrase = (
  a: StatusMappingAuthority,
  title?: string,
) => {
  const names = a.statuses.map((s) => s.name ?? s.id).join(", ");
  return a.tracker === "jira"
    ? `move issues to ${names}`
    : `set Status to ${names} on Project ${title ?? a.projectNodeId}`;
};

/** What saving the mapping allows, beside its editor. */
export const statusMappingSaveStatement = (
  a: StatusMappingAuthority,
  title?: string,
) => `Saving allows cab to ${statusMappingAuthorityPhrase(a, title)}`;

/** What the saved mapping lets cab do, or that none is set. */
export const statusMappingAuthorityText = (
  a: StatusMappingAuthority | null,
  title?: string,
) => (a ? `cab may ${statusMappingAuthorityPhrase(a, title)}` : "not set");

/** The read-only line of the delivery reads; `null` is no mapping. */
export const statusMappingAuthorityLine = (
  a: StatusMappingAuthority | null,
  title?: string,
) => `Status mapping: ${statusMappingAuthorityText(a, title)}`;

/** What the mapping does and does not do, beside its editor. */
export const statusMappingBoundary = [
  "cab writes the Status, not an agent. Saving the mapping is the authority for these writes; no delivery grant is needed.",
  "It writes only for items that are already Ready, or Done once the item is done and its issue is closed, and never makes an item Ready. In-flight events must name an option the readiness rule accepts.",
  "Immediately before writing it reads the Status again. If the card moved on GitHub since cab last saw it, the write is skipped and the item says so.",
  "A write whose result is not proved shows on the item but does not hold it or block the next write.",
];

/** The Jira variant of the boundary. */
export const jiraStatusMappingBoundary = [
  "cab moves the issue, not an agent. Saving the mapping is the authority for these writes; no delivery grant is needed.",
  "It writes only for items that are already Ready, or Done once the item is done and its issue is closed, and never makes an item Ready. In-flight events must name a status the readiness rule accepts.",
  "Immediately before writing it reads the issue and its transitions. The write is skipped, and the item says so, if the status changed in Jira since cab last saw it, the issue is already there, or not exactly one transition reaches the status.",
  "A write whose result is not proved shows on the item but does not hold it or block the next write.",
];

export const statusMappingCaveat =
  "cab writes only for items that are already Ready, except Done on a closed issue. If a Project filter excludes an in-flight Status, the item leaves the source on the next sync and is held.";

export const jiraStatusMappingCaveat =
  "cab writes only for items that are already Ready, except Done on a closed issue. If a query excludes an in-flight status, the item leaves the source on the next sync and is held.";

/** The label of a task's status-mapping write; the board is reflected, not driven. */
export const statusMappingActionLabel = "Status mapping";

/** The reasons a Jira status write is skipped: nothing is sent. */
export const jiraStatusSkipReasons = {
  changed: "provider-issue-status-changed",
  current: "provider-issue-status-current",
  unavailable: "provider-transition-unavailable",
  ambiguous: "provider-transition-ambiguous",
} as const;

const statusSkipNotes = new Map<string, string>([
  [
    projectFieldChangedReason,
    "Skipped: Status changed on GitHub since cab last saw it.",
  ],
  [
    jiraStatusSkipReasons.changed,
    "Skipped: the status changed in Jira since cab last saw it.",
  ],
  [
    jiraStatusSkipReasons.current,
    "Skipped: the issue is already in the mapped status.",
  ],
  [
    jiraStatusSkipReasons.unavailable,
    "Skipped: no available transition reaches the mapped status.",
  ],
  [
    jiraStatusSkipReasons.ambiguous,
    "Skipped: several transitions reach the mapped status.",
  ],
]);

/** The task-level wording of a mapped write that did not happen or is not proved. */
export const statusMappingActionNote = (reason: string | null) =>
  (reason && statusSkipNotes.get(reason)) || null;
