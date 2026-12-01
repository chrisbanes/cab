import type {
  PublicationReasonCode,
  PublicationTargetReasonCode,
} from "../core/task-publication-contracts.js";

import { type TaskNoun, taskWords } from "./task-noun.js";

export {
  publicationReasonCodes,
  publicationTargetReasonCodes,
  type PublicationReasonCode,
  type PublicationTargetReasonCode,
} from "../core/task-publication-contracts.js";

/**
 * Why a task's issue comment cannot be posted, as the server decides it. Shared by the task
 * read's schema and the web, like `wait-reasons.ts`. Only the web shows these sentences, so
 * they say item (ADR-1039). The state of a source's last read has its
 * own record below (`sourceStates`); it does not widen `CommentReasonCode`.
 */
export const commentReasonCodes = [
  "no-source-issue",
  "no-comment-grant",
  "held",
  "no-delivery-credential",
] as const;
export type CommentReasonCode = (typeof commentReasonCodes)[number];

export const commentReasonSentences: Record<CommentReasonCode, string> = {
  "no-source-issue": "This item has no issue to comment on.",
  "no-comment-grant": "This project doesn't permit issue comments.",
  held: "Comments wait while the item's admission or delivery is held.",
  "no-delivery-credential": "This project has no delivery credential set.",
};

/**
 * Whether a comment can be posted, and if not, the one sentence that says why. `postable` is
 * `available` with no `reasonCode`: the server keeps `available` true without a delivery
 * credential, so a code alone also stops the web. An older read without `reasonCode` falls
 * back to its `reason` text.
 */
export function commentAvailability(
  policy:
    | {
        available: boolean;
        reason: string | null;
        reasonCode?: CommentReasonCode | null | undefined;
      }
    | undefined,
): { postable: boolean; sentence: string | null } {
  if (policy?.available && !policy.reasonCode)
    return { postable: true, sentence: null };
  const code = policy?.reasonCode;
  return {
    postable: false,
    sentence:
      (code && Object.hasOwn(commentReasonSentences, code)
        ? commentReasonSentences[code]
        : undefined) ??
      (policy?.reason
        ? `${policy.reason}.`
        : "Comments aren't available for this item."),
  };
}

/** How a source's last read ended, as `sourceObservationSchema` reports it. */
export const sourceStates = [
  "complete",
  "partial",
  "never",
  "unavailable",
] as const;
export type SourceState = (typeof sourceStates)[number];

/**
 * The lead words of a source's status sentence. `complete` and `partial` lead a sentence the
 * web finishes with a clock label and counts; `unavailable` is a sentence of its own, so the
 * word "unavailable" is never printed as a value.
 */
export const sourceStateSentences: Record<SourceState, string> = {
  complete: "Synced",
  partial: "Partly synced",
  never: "Not synced yet",
  unavailable: "Sync state can't be read right now",
};

/**
 * Why an imported task's issue cannot be improved and edited by the operator, in the order the
 * server reports them. The first reason that applies wins. Running work, an unready task and a
 * held task are not reasons: an edit does not wait for admission.
 */
export const issueEditReasonCodes = [
  "issue-tracker-unsupported",
  "no-source-issue",
  "task-not-open",
  "no-edit-grant",
  "no-project-lead",
  "action-unresolved",
  "no-delivery-credential",
] as const;
export type IssueEditReasonCode = (typeof issueEditReasonCodes)[number];

/** The delivery reason recorded when an operator edit finds the issue changed on GitHub. */
export const issueChangedReason = "provider-issue-changed";
/** The delivery reason recorded when a status-mapping write finds the item's Status changed on GitHub. */
export const projectFieldChangedReason = "provider-project-field-changed";

export const issueEditReasonSentences = (
  noun: TaskNoun,
): Record<IssueEditReasonCode, string> => ({
  "issue-tracker-unsupported":
    "Improve with lead isn’t available for Jira issues yet.",
  "no-source-issue": `This ${taskWords(noun).task} isn’t imported from a GitHub issue.`,
  "task-not-open": `Improve with lead needs an open ${taskWords(noun).task}.`,
  "no-edit-grant":
    "This repository doesn’t allow cab to edit issues. Allow issue edits in project configuration.",
  "no-project-lead":
    "Improve with lead needs a project lead. Choose a lead in project configuration.",
  "action-unresolved": `An earlier GitHub action on this ${taskWords(noun).task} has an unknown outcome. Resolve it first.`,
  "no-delivery-credential":
    "No GitHub credential is available for delivery. Add one in project configuration.",
});

/** Why a local task cannot be published to GitHub at all. */
export const publicationReasonSentences = (
  noun: TaskNoun,
): Record<PublicationReasonCode, string> => {
  const w = taskWords(noun);
  return {
    "issue-tracker-unsupported": `cab can’t publish ${w.tasks} to Jira yet.`,
    "task-imported": `This ${w.task} already is a GitHub issue.`,
    "task-not-open": `Only an open ${w.task} can be published.`,
    "task-started": `Work has already started on this ${w.task}, so it can no longer be published.`,
    "local-dependencies": `This ${w.task} waits on other ${w.tasks} here, and a GitHub issue follows GitHub dependencies only. Remove its dependencies to publish it.`,
    "publication-unresolved": `An earlier publish of this ${w.task} has not finished. Resolve it first.`,
    "no-github-source":
      "This project has no GitHub source and linked repository to publish to. Set them up in project configuration.",
    "no-delivery-credential":
      "No GitHub credential is available for delivery. Add one in project configuration.",
  };
};

/** Why one target cannot take the publication. */
export const publicationTargetReasonSentences = (
  noun: TaskNoun,
): Record<PublicationTargetReasonCode, string> => ({
  "selection-unpredictable":
    "cab can't tell whether a new issue would match this selection, so it can't publish here.",
  "no-create-grant":
    "This repository doesn't allow cab to create issues. Allow issue creation in project configuration.",
  "no-item-grant":
    "This project doesn't allow adding issues to this GitHub Project. Allow it in project configuration.",
  "no-field-grant":
    "This project doesn't allow setting the Project field the readiness rule needs. Allow it in project configuration.",
  "readiness-unsatisfiable": `Publishing here can't make the new issue meet the readiness rule: it needs a Project field this target can't set, or its labels and fields contradict each other. Change the readiness rule, or choose another target or a Draft ${taskWords(noun).task}.`,
  "would-become-ready": `A new issue here would already meet the readiness rule, so it would make a Draft ${taskWords(noun).task} Ready. Mark the ${taskWords(noun).task} Ready or change the readiness rule.`,
});

/**
 * The web's sentence for a reason code the read carries, so it can say item (ADR-1039) where the
 * service's text says task; the service's text when the code is absent or unknown.
 */
export const reasonFromCode = <C extends string>(
  sentences: Record<C, string>,
  code: C | null | undefined,
  text: string | null | undefined,
): string | null =>
  (code && Object.hasOwn(sentences, code) ? sentences[code] : text) ?? null;
