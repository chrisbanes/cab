// Delivery wording for the Changes tab.
import {
  statusEventLabels,
  statusMappingActionLabel,
  statusMappingActionNote,
} from "../../src/operator/status-mapping-copy.js";
import type { StatusMappingEvent } from "../../src/core/status-mapping-contracts.js";
import {
  deliveryActionLabel,
  mergeBlockerSentence,
} from "../../src/operator/delivery-action-copy.js";
import { codeSentence } from "./presentation.js";

export type CodeHost = "github" | "gitlab";
/** An absent code host is GitHub, as on servers that predate GitLab merge requests. */
export const codeHostName = (codeHost: CodeHost | undefined) =>
  codeHost === "gitlab" ? "GitLab" : "GitHub";
const changeRequestNoun = (codeHost: CodeHost | undefined) =>
  codeHost === "gitlab" ? "merge request" : "PR";

const blockerSentences = (codeHost: CodeHost | undefined) => {
  const name = codeHostName(codeHost),
    noun = changeRequestNoun(codeHost);
  return {
    "pr-not-confirmed-merged": `Waiting for ${name} to confirm the ${noun} merged.`,
    "delivery-provider-read-unavailable": `The last ${name} read failed, so delivery state may be out of date.`,
    "delivery-mode-changed": `The project's delivery mode changed after this ${noun} was bound.`,
    "external-action-prepared": `A ${name} action is prepared and has not been attempted.`,
    "external-action-attempting": `A ${name} action is in progress.`,
    "external-action-uncertain": `A ${name} action's outcome is unknown; check it before retrying.`,
  };
};

/** A delivery blocker code as a sentence; an unmapped code gets the generic one, never the raw code. */
export const deliveryBlockerSentence = (code: string, codeHost?: CodeHost) =>
  codeSentence(
    code,
    blockerSentences(codeHost),
    "Delivery is waiting on a condition this version can't describe.",
  );

const mergeBlockerSentences = (
  codeHost: CodeHost | undefined,
): Record<string, string> => ({
  "no-required-checks":
    "No required checks: neither the code host nor cab requires a check, so the merge is held.",
  "merge-method-not-configured":
    "No merge method: this repository has no configured merge method the code host allows, so the merge is held.",
  "pr-base-change-held": `Base changed: ${codeHostName(codeHost)} moved this ${codeHost === "gitlab" ? "merge request" : "pull request"} to a base cab has not accepted, so its actions are held until it is restored or the branch it targeted merges.`,
});
/** A merge-gate code as a sentence when it has one; any other code is shown as it is. */
export const mergeBlockerText = (
  code: string,
  codeHost?: CodeHost,
  baseRef?: string | null,
) =>
  mergeBlockerSentence(code, { codeHost, baseRef }) ??
  (Object.hasOwn(mergeBlockerSentences(codeHost), code)
    ? mergeBlockerSentences(codeHost)[code]!
    : code);

export const reviewHeadComparison = (matches: boolean, codeHost?: CodeHost) =>
  `${matches ? "Matches" : "Checked an earlier head than"} the current ${codeHost === "gitlab" ? "merge request" : "pull request"} head`;

/** What a code-host action acts on, named for its host; null for an action that is not one. */
export function codeHostActionLabel(
  action: string,
  codeHost: CodeHost | undefined,
) {
  const name = codeHostName(codeHost),
    gitlab = codeHost === "gitlab";
  if (action.startsWith("pr.thread."))
    return `${name} ${gitlab ? "discussion" : "review thread"}`;
  if (action.startsWith("pr."))
    return `${name} ${gitlab ? "merge request" : "pull request"}`;
  return action.startsWith("branch.") ? `${name} branch` : null;
}

export const pullRequestStateLabel = (
  state: "OPEN" | "CLOSED" | "MERGED",
  draft: boolean | undefined,
) =>
  state === "MERGED"
    ? "Merged"
    : state === "CLOSED"
      ? "Closed"
      : draft
        ? "Draft"
        : "Open";

type ShownRequest = PullRequestBinding & {
  state: "OPEN" | "CLOSED" | "MERGED";
  draft?: boolean | undefined;
};

/** The bound PR, unless it was converted to a registered request that carries its live state. */
export function liveBinding<
  B extends ShownRequest & { converted?: boolean | undefined },
>(d: {
  binding: B | null;
  changeRequests?: readonly ShownRequest[] | undefined;
}): B | null {
  const b = d.binding;
  return b?.converted &&
    d.changeRequests?.some(
      (r) => r.number === b.number && r.repositoryName === b.repositoryName,
    )
    ? null
    : b;
}

/** The one change request a summary names: the live bound PR, else a registered request still counting, else the latest. */
export const summaryChangeRequest = (d: {
  binding: (ShownRequest & { converted?: boolean | undefined }) | null;
  changeRequests?:
    | readonly (ShownRequest & { withdrawn: boolean })[]
    | undefined;
}): ShownRequest | null =>
  liveBinding(d) ??
  d.changeRequests?.find((r) => !r.withdrawn) ??
  d.changeRequests?.at(-1) ??
  null;

/** The heading over the change requests the item's agent registered. */
export const registeredChangeRequestsHeading = (count: number) =>
  `${count} change request${count === 1 ? "" : "s"} registered for this item`;

/** A registered change request's state; a withdrawn one no longer counts toward the item. */
export const registeredChangeRequestState = (request: {
  state: "OPEN" | "CLOSED" | "MERGED";
  draft?: boolean | undefined;
  withdrawn: boolean;
}) =>
  request.withdrawn && request.state !== "MERGED"
    ? "Withdrawn"
    : pullRequestStateLabel(request.state, request.draft);

export const checkStatusWord = (status: "success" | "pending" | "failure") =>
  ({ success: "Passed", pending: "Pending", failure: "Failed" })[status];

/** What an approval's exact material acts on, when the server named the code host of its repository link. */
export function approvalActsOn(approval: {
  codeHost?: CodeHost | undefined;
  material: unknown;
}) {
  const material = approval.material;
  const kind =
    typeof material === "object" && material !== null && "kind" in material
      ? material.kind
      : null;
  return approval.codeHost && typeof kind === "string"
    ? codeHostActionLabel(kind, approval.codeHost)
    : null;
}

/**
 * The link only on its code host: github.com for GitHub, any https URL for GitLab. Defence in depth
 * behind the read schema, which already rejects any other URL.
 */
export function safePullRequestUrl(
  url: string | undefined,
  codeHost: CodeHost = "github",
) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" &&
      (codeHost === "gitlab" || parsed.hostname === "github.com")
      ? url
      : null;
  } catch {
    return null;
  }
}

/** A compare link on the code host that produced it; a link without a code host is not shown. */
export const safeCompareUrl = (
  url: string | undefined,
  codeHost: CodeHost | undefined,
) => (codeHost ? safePullRequestUrl(url, codeHost) : null);

type PullRequestBinding = {
  number: number;
  repositoryName: string;
  url?: string | undefined;
  codeHost?: CodeHost | undefined;
};

/**
 * The repository name a human may read: only when the server built a verified link for it,
 * because without one `repositoryName` is the provider's opaque repository id.
 */
export const pullRequestRepository = (binding: PullRequestBinding) =>
  safePullRequestUrl(binding.url, binding.codeHost)
    ? binding.repositoryName
    : null;

/** "acme/app#12" (GitLab: "group/app!12"), or "PR #12" when the repository name is not verified. */
export function pullRequestReference(binding: PullRequestBinding) {
  const repository = pullRequestRepository(binding),
    gitlab = binding.codeHost === "gitlab";
  return repository
    ? `${repository}${gitlab ? "!" : "#"}${binding.number}`
    : `${gitlab ? "Merge request !" : "PR #"}${binding.number}`;
}

/** A GitLab merge train merge stays pending until the train merges or drops it. */
const mergeTrainNotes = new Map([
  [
    "provider-merge-train-pending",
    "On the GitLab merge train; waits until it merges or drops out.",
  ],
  [
    "provider-merge-train-dropped",
    "Dropped from the GitLab merge train; nothing was merged.",
  ],
]);

/**
 * One retained delivery action as a line. A status-mapping write is named for what it is, and a
 * write skipped (the Status moved, Jira already shows it, or offers no single transition) says so instead of showing its code. A merge train
 * merge that is pending or dropped is described the same way.
 */
export const deliveryActionLine = (a: {
  kind: string;
  caller: "agent" | "operator" | "service";
  event: StatusMappingEvent | null;
  state: string;
  reason: string | null;
  refusalReasons?: readonly string[] | undefined;
  operationId: string;
}) =>
  `${a.caller === "service" && a.event ? `${statusMappingActionLabel} (${statusEventLabels[a.event]}) · ` : ""}${deliveryActionLabel(a.kind)}: ${a.state} · ${(a.caller === "service" ? statusMappingActionNote(a.reason) : null) ?? (a.reason && mergeTrainNotes.get(a.reason)) ?? a.reason ?? "receipt recorded"}${a.refusalReasons?.length ? ` (${a.refusalReasons.join(", ")})` : ""} · operation ${a.operationId}`;

export const deliveryCredentialLimit =
  "Agents running as the same OS user can reach this host's GitHub CLI login.";
const deliveryCredentialReasons: Record<string, string> = {
  "missing-credential": "the service environment has no value for it",
  "invalid-credential-reference": "the saved reference is not valid",
  "gh-not-installed": "GitHub CLI is not installed on the service host",
  "gh-not-signed-in": "GitHub CLI is not signed in on the service host",
  "gh-unreadable": "the service cannot read the GitHub CLI login",
};
/** The saved GitHub delivery credential as one line, from the configuration read. */
export function deliveryCredentialSummary(
  configured: boolean,
  status:
    | {
        source: "env" | "gh" | null;
        usable: boolean;
        reason: string | null;
        gh: { state: string; login?: string };
      }
    | undefined,
): string {
  if (!configured) return "No delivery credential is configured.";
  if (!status) return "A delivery credential is configured.";
  const kind = status.source === "gh" ? "GitHub CLI" : "Environment variable";
  if (status.usable)
    return `${kind}${status.gh.login && status.source === "gh" ? ` · @${status.gh.login}` : ""} · usable`;
  return `${kind} · unavailable: ${(status.reason && deliveryCredentialReasons[status.reason]) ?? "status unavailable"}.`;
}
