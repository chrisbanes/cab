import { ZodError } from "zod";

/** A JSON-RPC error response from the runtime: it received the request and refused it. */
export class RuntimeRequestRejectedError extends Error {}

/**
 * cab refused a thread that still offers MCP servers its agent isn't granted; no turn was sent.
 * Recorded under the definite `request-rejected` class with its own wording.
 */
export class McpGrantRefusedError extends Error {
  constructor(readonly servers: readonly string[]) {
    const names = servers.join(", ");
    super(
      `cab refused the thread: it offers MCP servers its agent isn't granted (${names.length > 500 ? `${names.slice(0, 500)}…` : names}). Check the agent's connector list, or restart the runtime`,
    );
  }
}

/**
 * cab refused a thread with reviewed connector calls: Codex configuration that outranks the
 * thread's own (a legacy `managed_config.toml`) sets a granted server's approval mode, or cab
 * can't read it, so its calls could skip the reviewer. No thread request was sent. Recorded like a grant refusal.
 */
export class McpReviewOverriddenError extends Error {
  constructor(readonly servers: readonly string[]) {
    const names = servers.join(", ");
    super(
      `cab refused the thread: the runtime's managed configuration (managed_config.toml) sets, or cab can't read, the approval mode of granted MCP servers, so their calls could skip connector review (${names.length > 500 ? `${names.slice(0, 500)}…` : names}). Remove that setting, or the servers from the agent's connector list`,
    );
  }
}

/** Where a submission failed before cab called `startTurn`. */
export type PreTurnStage = "thread" | "resume" | "bound";

/**
 * Why it failed: cab could not accept the runtime's response, the runtime refused the
 * request, or the outcome is unknown (timeout, transport, App Server failure, anything else).
 */
export type PreTurnFailureClass =
  | "response-rejected"
  | "request-rejected"
  | "outcome-unknown";

export function preTurnFailureClass(error: unknown): PreTurnFailureClass {
  if (
    error instanceof ZodError ||
    (error instanceof Error && error.cause instanceof ZodError)
  )
    return "response-rejected";
  if (
    error instanceof RuntimeRequestRejectedError ||
    error instanceof McpGrantRefusedError ||
    error instanceof McpReviewOverriddenError
  )
    return "request-rejected";
  return "outcome-unknown";
}

const maxDetail = 2000;

export const preTurnRefusalPrefix = "Request refused before any turn was sent";
const phrases: Record<PreTurnFailureClass, string> = {
  "response-rejected":
    "cab rejected the runtime's response. A cab build with the fix is expected to help",
  "request-rejected": "the runtime rejected the request",
  "outcome-unknown": "the request's outcome is unknown",
};
const bounded = (error: unknown) => {
  const detail = String(error);
  return detail.length > maxDetail ? `${detail.slice(0, maxDetail)}…` : detail;
};

/** The refusal's reason; bounded well under the 4000-character reason limit. */
export function preTurnRefusalReason(
  stage: PreTurnStage,
  failureClass: PreTurnFailureClass,
  error: unknown,
): string {
  if (
    error instanceof McpGrantRefusedError ||
    error instanceof McpReviewOverriddenError
  )
    return `${preTurnRefusalPrefix} (${stage}): ${error.message}`;
  const advice =
    failureClass === "response-rejected" ? "; then use Start again" : "";
  return `${preTurnRefusalPrefix} (${stage}): ${phrases[failureClass]}${advice}: ${bounded(error)}`;
}

/**
 * The hold reason when a pre-turn failure cannot be refused (another hold applies, or a
 * direct request that nothing can start again): still uncertain, but naming the class.
 */
export function preTurnHoldReason(
  stage: PreTurnStage,
  failureClass: PreTurnFailureClass,
  error: unknown,
): string {
  return `Runtime submission or observation uncertain before any turn was sent (${stage}): ${phrases[failureClass]}: ${bounded(error)}`;
}

/** A held generation released because cab saved no thread binding, so `startTurn` was never called. */
export const releasedPreTurnRefusalReason = `${preTurnRefusalPrefix}: cab recorded no thread binding before startTurn`;

/** The release's reason, keeping the original hold reason as evidence. */
export function releasedRefusalReason(heldReason: string | null): string {
  return heldReason
    ? `${releasedPreTurnRefusalReason}. Held as: ${bounded(heldReason)}`
    : releasedPreTurnRefusalReason;
}
