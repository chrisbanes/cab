import { apiErrorSchema } from "../../server/contracts.js";
import type { z } from "zod";
import {
  assistantApiPrefix,
  assistantCheckInSettingsSchema,
  assistantCredentialIssueResponseSchema,
  assistantCredentialListResponseSchema,
  assistantCredentialResponseSchema,
  assistantHostConnectionResponseSchema,
  assistantDecisionResponseSchema,
  assistantInboxResponseSchema,
  assistantLooksSchema,
  assistantPinResponseSchema,
  assistantPushKeyResponseSchema,
  assistantPushListResponseSchema,
  assistantPushSubscriptionResponseSchema,
  assistantSearchResponseSchema,
  assistantStandingInstructionListResponseSchema,
  assistantStandingInstructionResponseSchema,
  assistantThreadResponseSchema,
  assistantTodayResponseSchema,
  assistantWatchListResponseSchema,
  assistantWatchResponseSchema,
  assistantWatchFilePreviewResponseSchema,
  assistantWatchStartersResponseSchema,
  type AssistantCheckInUpdate,
  type AssistantContextLinkCreate,
  type AssistantCredential,
  type AssistantCredentialIssue,
  type AssistantContextLinkRevoke,
  type AssistantDecisionAnswer,
  type AssistantDecisionDismiss,
  type AssistantPushSubscribe,
  type AssistantSnooze,
  type AssistantStandingInstructionWithdraw,
  type AssistantTaskMove,
  type AssistantThreadCommand,
  type AssistantThreadStart,
  type AssistantWatchCreate,
  type AssistantWatchFileImport,
  type AssistantWatchLink,
  type AssistantWatchRemove,
  type AssistantWatchUpdate,
} from "../../server/contracts.js";
import type { McpClient } from "../../server/mcp-setup.js";
import {
  answersOf,
  questionAnswerSchema,
  questionAnswersSchema,
} from "../../server/questions.js";
import { ClientError } from "./api.js";
import { randomUUID } from "./browser-crypto.js";

const lenientSchemas = new WeakMap<z.ZodType, z.ZodType>();

/**
 * The schema without its `.strict()` catchalls, so unknown response fields at any depth
 * are stripped, not refused. Known fields and checks stay. It throws on any container it
 * does not know, so a new kind of schema fails a test instead of staying strict silently.
 */
export function lenient<S extends z.ZodType>(schema: S): S {
  const known = lenientSchemas.get(schema);
  if (known) return known as S;
  const def = schema._zod.def as z.core.$ZodTypeDef & Record<string, unknown>;
  const inner = (key: string) =>
    lenient(def[key] as z.ZodType) as unknown as z.core.$ZodType;
  let derived: z.ZodType;
  // A decision's answers are a transform over entries, not an object: derive them from the entry.
  if (schema === (questionAnswersSchema as z.ZodType)) {
    derived = answersOf(lenient(questionAnswerSchema));
    lenientSchemas.set(schema, derived);
    return derived as S;
  }
  switch (def.type) {
    case "object":
      derived = schema.clone({
        ...def,
        catchall: undefined,
        shape: Object.fromEntries(
          Object.entries(def.shape as Record<string, z.ZodType>).map(
            ([key, value]) => [key, lenient(value)],
          ),
        ),
      } as never);
      break;
    case "array":
      derived = schema.clone({ ...def, element: inner("element") } as never);
      break;
    case "record": // keys stay as validated; values may carry unknown fields
      derived = schema.clone({
        ...def,
        valueType: inner("valueType"),
      } as never);
      break;
    case "union": // the question form's discriminated union
      derived = schema.clone({
        ...def,
        options: (def.options as z.ZodType[]).map(lenient),
      } as never);
      break;
    case "optional":
    case "nullable":
      derived = schema.clone({
        ...def,
        innerType: inner("innerType"),
      } as never);
      break;
    case "string":
    case "number":
    case "boolean":
    case "enum":
    case "literal":
      derived = schema;
      break;
    default:
      throw new Error(`No lenient form of a ${def.type} schema`);
  }
  lenientSchemas.set(schema, derived);
  return derived as S;
}

/** Assistant API v1 over the signed-in browser session; responses are validated before use. */
export class AssistantClient {
  constructor(
    private readonly fetcher: typeof fetch = fetch,
    private readonly expired: () => void = () => {},
    /** The shared sign-in generation: a 401 from an earlier one must not end the current. */
    private readonly authenticationScope: () => () => boolean = () => () =>
      true,
  ) {}

  startThread(input: AssistantThreadStart, csrfToken: string) {
    return this.request(
      assistantThreadResponseSchema,
      `${assistantApiPrefix}/threads`,
      post(input, csrfToken),
    );
  }

  /** Adds a message to a thread; it starts a new task there. */
  sendMessage(
    threadId: string,
    input: AssistantThreadStart,
    csrfToken: string,
  ) {
    return this.request(
      assistantThreadResponseSchema,
      `${assistantApiPrefix}/threads/${encodeURIComponent(threadId)}/messages`,
      post(input, csrfToken),
    );
  }

  linkContext(
    threadId: string,
    input: AssistantContextLinkCreate,
    csrfToken: string,
  ) {
    return this.request(
      assistantThreadResponseSchema,
      `${assistantApiPrefix}/threads/${encodeURIComponent(threadId)}/context-links`,
      post(input, csrfToken),
    );
  }

  revokeContext(
    threadId: string,
    linkId: string,
    input: AssistantContextLinkRevoke,
    csrfToken: string,
  ) {
    return this.request(
      assistantThreadResponseSchema,
      `${assistantApiPrefix}/threads/${encodeURIComponent(threadId)}/context-links/${encodeURIComponent(linkId)}/revoke`,
      post(input, csrfToken),
    );
  }

  /** Moves a task to another thread or a new one; returns the thread it moved from. */
  moveTask(
    threadId: string,
    taskId: string,
    input: AssistantTaskMove,
    csrfToken: string,
  ) {
    return this.request(
      assistantThreadResponseSchema,
      `${assistantApiPrefix}/threads/${encodeURIComponent(threadId)}/tasks/${encodeURIComponent(taskId)}/move`,
      post(input, csrfToken),
    );
  }

  /** Stops a queued or running task; returns its thread, which shows it as it settled. */
  stopTask(
    threadId: string,
    taskId: string,
    input: { commandId: string },
    csrfToken: string,
  ) {
    return this.request(
      assistantThreadResponseSchema,
      `${assistantApiPrefix}/threads/${encodeURIComponent(threadId)}/tasks/${encodeURIComponent(taskId)}/stop`,
      post(input, csrfToken),
    );
  }

  /** Sends the next step an agent offered as the operator's follow-up; returns its thread. */
  chooseNextStep(
    threadId: string,
    stepId: string,
    input: { commandId: string },
    csrfToken: string,
  ) {
    return this.request(
      assistantThreadResponseSchema,
      `${assistantApiPrefix}/threads/${encodeURIComponent(threadId)}/next-steps/${encodeURIComponent(stepId)}/choose`,
      post(input, csrfToken),
    );
  }

  readThread(threadId: string, signal?: AbortSignal) {
    return this.request(
      assistantThreadResponseSchema,
      `${assistantApiPrefix}/threads/${encodeURIComponent(threadId)}`,
      signal ? { signal } : {},
    );
  }

  /** The Inbox, or the archived or snoozed threads. */
  readInbox(
    signal?: AbortSignal,
    view: "inbox" | "archived" | "snoozed" = "inbox",
  ) {
    return this.request(
      assistantInboxResponseSchema,
      `${assistantApiPrefix}/inbox${view === "inbox" ? "" : `?view=${view}`}`,
      signal ? { signal } : {},
    );
  }

  /** Threads whose shown title or text holds `q`, newest activity first. */
  search(q: string, signal?: AbortSignal) {
    return this.request(
      assistantSearchResponseSchema,
      `${assistantApiPrefix}/search?${new URLSearchParams({ q })}`,
      signal ? { signal } : {},
    );
  }

  /** Pins or unpins a thread; safe to repeat. */
  setPin(threadId: string, pinned: boolean, csrfToken: string) {
    return this.request(
      assistantPinResponseSchema,
      `${assistantApiPrefix}/threads/${encodeURIComponent(threadId)}/pin`,
      post({ pinned }, csrfToken),
    );
  }

  /** Archives or restores a thread. */
  archiveThread(
    threadId: string,
    action: "archive" | "restore",
    input: AssistantThreadCommand,
    csrfToken: string,
  ) {
    return this.request(
      assistantThreadResponseSchema,
      `${assistantApiPrefix}/threads/${encodeURIComponent(threadId)}/${action}`,
      post(input, csrfToken),
    );
  }

  /** Snoozes a thread until `until`, or ends its snooze (`until: null`). */
  snoozeThread(threadId: string, input: AssistantSnooze, csrfToken: string) {
    return this.request(
      assistantThreadResponseSchema,
      `${assistantApiPrefix}/threads/${encodeURIComponent(threadId)}/snooze`,
      post(input, csrfToken),
    );
  }

  /** Snoozes a decision until `until`, or ends its snooze (`until: null`). */
  snoozeDecision(
    decisionId: string,
    input: AssistantSnooze,
    csrfToken: string,
  ) {
    return this.request(
      assistantDecisionResponseSchema,
      `${assistantApiPrefix}/decisions/${encodeURIComponent(decisionId)}/snooze`,
      post(input, csrfToken),
    );
  }

  pushKey() {
    return this.request(
      assistantPushKeyResponseSchema,
      `${assistantApiPrefix}/push/key`,
      {},
    );
  }

  subscribePush(input: AssistantPushSubscribe, csrfToken: string) {
    return this.request(
      assistantPushSubscriptionResponseSchema,
      `${assistantApiPrefix}/push/subscriptions`,
      post(input, csrfToken),
    );
  }

  revokePush(endpoint: string, csrfToken: string) {
    return this.request(
      assistantPushSubscriptionResponseSchema,
      `${assistantApiPrefix}/push/subscriptions/revoke`,
      post({ endpoint }, csrfToken),
    );
  }

  pushStatus(endpoint: string, csrfToken: string) {
    return this.request(
      assistantPushSubscriptionResponseSchema,
      `${assistantApiPrefix}/push/subscriptions/status`,
      post({ endpoint }, csrfToken),
    );
  }

  /** The browsers alerts go to; `endpoint` is this one's, if it has a subscription. */
  listPush(endpoint: string | undefined, csrfToken: string) {
    return this.request(
      assistantPushListResponseSchema,
      `${assistantApiPrefix}/push/subscriptions/list`,
      post(endpoint === undefined ? {} : { endpoint }, csrfToken),
    );
  }

  revokePushById(id: string, csrfToken: string) {
    return this.request(
      assistantPushSubscriptionResponseSchema,
      `${assistantApiPrefix}/push/subscriptions/${encodeURIComponent(id)}/revoke`,
      post({}, csrfToken),
    );
  }

  /**
   * Records a look at Today, or at a thread opened from an alert. Best effort: every failure,
   * a 401 included, is dropped without a word and never ends the session.
   */
  async look(page: "today" | "thread", alert: boolean, csrfToken: string) {
    try {
      const fetcher = this.fetcher;
      await fetcher(`${assistantApiPrefix}/looks`, {
        ...post({ commandId: randomUUID(), page, alert }, csrfToken),
        credentials: "same-origin",
      });
    } catch {
      // A look that is not recorded changes nothing the operator sees.
    }
  }

  /** Looks at Today per day over the last 30 days. */
  readLooks(signal?: AbortSignal) {
    return this.request(
      assistantLooksSchema,
      `${assistantApiPrefix}/looks`,
      signal ? { signal } : {},
    );
  }

  readStandingInstructions(signal?: AbortSignal) {
    return this.request(
      assistantStandingInstructionListResponseSchema,
      `${assistantApiPrefix}/standing-instructions`,
      signal ? { signal } : {},
    );
  }

  withdrawStandingInstruction(
    id: string,
    input: AssistantStandingInstructionWithdraw,
    csrfToken: string,
  ) {
    return this.request(
      assistantStandingInstructionResponseSchema,
      `${assistantApiPrefix}/standing-instructions/${encodeURIComponent(id)}/withdraw`,
      post(input, csrfToken),
    );
  }

  readToday(signal?: AbortSignal) {
    return this.request(
      assistantTodayResponseSchema,
      `${assistantApiPrefix}/today`,
      signal ? { signal } : {},
    );
  }

  answerDecision(
    decisionId: string,
    input: AssistantDecisionAnswer,
    csrfToken: string,
  ) {
    return this.request(
      assistantDecisionResponseSchema,
      `${assistantApiPrefix}/decisions/${encodeURIComponent(decisionId)}/answer`,
      post(input, csrfToken),
    );
  }

  dismissDecision(
    decisionId: string,
    input: AssistantDecisionDismiss,
    csrfToken: string,
  ) {
    return this.request(
      assistantDecisionResponseSchema,
      `${assistantApiPrefix}/decisions/${encodeURIComponent(decisionId)}/dismiss`,
      post(input, csrfToken),
    );
  }

  /** Marks a decision's failed reply done, so it leaves Today; acknowledging again succeeds. */
  acknowledgeReply(decisionId: string, csrfToken: string) {
    return this.request(
      assistantDecisionResponseSchema,
      `${assistantApiPrefix}/decisions/${encodeURIComponent(decisionId)}/reply/acknowledge`,
      post({}, csrfToken),
    );
  }

  readWatches(signal?: AbortSignal) {
    return this.request(
      assistantWatchListResponseSchema,
      `${assistantApiPrefix}/watches`,
      signal ? { signal } : {},
    );
  }

  readWatch(watchId: string, signal?: AbortSignal) {
    return this.request(
      assistantWatchResponseSchema,
      `${assistantApiPrefix}/watches/${encodeURIComponent(watchId)}`,
      signal ? { signal } : {},
    );
  }

  createWatch(input: AssistantWatchCreate, csrfToken: string) {
    return this.request(
      assistantWatchResponseSchema,
      `${assistantApiPrefix}/watches`,
      post(input, csrfToken),
    );
  }

  readWatchStarters(signal?: AbortSignal) {
    return this.request(
      assistantWatchStartersResponseSchema,
      `${assistantApiPrefix}/watch-starters`,
      signal ? { signal } : {},
    );
  }

  /** What a watch file would import, or why it is refused. Writes nothing. */
  previewWatchFile(file: string, csrfToken: string) {
    return this.request(
      assistantWatchFilePreviewResponseSchema,
      `${assistantApiPrefix}/watch-files/preview`,
      post({ file }, csrfToken),
    );
  }

  importWatchFile(input: AssistantWatchFileImport, csrfToken: string) {
    return this.request(
      assistantWatchResponseSchema,
      `${assistantApiPrefix}/watch-files/import`,
      post(input, csrfToken),
    );
  }

  /** Edits, pauses or resumes a watch. */
  updateWatch(watchId: string, input: AssistantWatchUpdate, csrfToken: string) {
    return this.request(
      assistantWatchResponseSchema,
      `${assistantApiPrefix}/watches/${encodeURIComponent(watchId)}`,
      post(input, csrfToken),
    );
  }

  removeWatch(watchId: string, input: AssistantWatchRemove, csrfToken: string) {
    return this.request(
      assistantWatchResponseSchema,
      `${assistantApiPrefix}/watches/${encodeURIComponent(watchId)}/remove`,
      post(input, csrfToken),
    );
  }

  cancelOccurrence(
    watchId: string,
    occurrenceId: string,
    input: AssistantThreadCommand,
    csrfToken: string,
  ) {
    return this.request(
      assistantWatchResponseSchema,
      `${assistantApiPrefix}/watches/${encodeURIComponent(watchId)}/occurrences/${encodeURIComponent(occurrenceId)}/cancel`,
      post(input, csrfToken),
    );
  }

  linkWatchContext(
    watchId: string,
    input: AssistantWatchLink,
    csrfToken: string,
  ) {
    return this.request(
      assistantWatchResponseSchema,
      `${assistantApiPrefix}/watches/${encodeURIComponent(watchId)}/context-links`,
      post(input, csrfToken),
    );
  }

  revokeWatchContext(
    watchId: string,
    linkId: string,
    input: AssistantThreadCommand,
    csrfToken: string,
  ) {
    return this.request(
      assistantWatchResponseSchema,
      `${assistantApiPrefix}/watches/${encodeURIComponent(watchId)}/context-links/${encodeURIComponent(linkId)}/revoke`,
      post(input, csrfToken),
    );
  }

  /** Revokes one of the home thread's kept links for this watch only, or restores it. */
  setWatchThreadLink(
    watchId: string,
    linkId: string,
    action: "revoke" | "restore",
    input: AssistantThreadCommand,
    csrfToken: string,
  ) {
    return this.request(
      assistantWatchResponseSchema,
      `${assistantApiPrefix}/watches/${encodeURIComponent(watchId)}/thread-links/${encodeURIComponent(linkId)}/${action}`,
      post(input, csrfToken),
    );
  }

  readCheckIns(signal?: AbortSignal) {
    return this.request(
      assistantCheckInSettingsSchema,
      `${assistantApiPrefix}/settings/check-ins`,
      signal ? { signal } : {},
    );
  }

  /** Sets the check-in times, or clears them back to the interval. */
  setCheckIns(input: AssistantCheckInUpdate, csrfToken: string) {
    return this.request(
      assistantCheckInSettingsSchema,
      `${assistantApiPrefix}/settings/check-ins`,
      post(input, csrfToken),
    );
  }

  readCredentials(signal?: AbortSignal) {
    return this.request(
      assistantCredentialListResponseSchema,
      `${assistantApiPrefix}/credentials`,
      signal ? { signal } : {},
    );
  }

  /** Issues a credential; its token is in this response only. */
  issueCredential(input: AssistantCredentialIssue, csrfToken: string) {
    return this.request(
      assistantCredentialIssueResponseSchema,
      `${assistantApiPrefix}/credentials`,
      post(input, csrfToken),
    );
  }

  /** Sets the apps an active credential's asks may name; its token is unchanged. */
  setCredentialApps(
    credentialId: string,
    apps: AssistantCredential["apps"],
    csrfToken: string,
  ) {
    return this.request(
      assistantCredentialResponseSchema,
      `${assistantApiPrefix}/credentials/${encodeURIComponent(credentialId)}/apps`,
      post({ apps }, csrfToken),
    );
  }

  /** Sets how a credential's at-risk asks reach the operator; setting it again reverses it. */
  setCredentialDelivery(
    credentialId: string,
    delivery: AssistantCredential["delivery"],
    csrfToken: string,
  ) {
    return this.request(
      assistantCredentialResponseSchema,
      `${assistantApiPrefix}/credentials/${encodeURIComponent(credentialId)}/delivery`,
      post({ delivery }, csrfToken),
    );
  }

  /**
   * Connects or disconnects a coding agent on cab's host, as `cab-assistant connect` does. A
   * disconnect names the credential it confirmed, which must still be the agent's.
   */
  hostConnection(
    action: "connect" | "disconnect",
    body: { client: McpClient; credentialId?: string },
    csrfToken: string,
  ) {
    return this.request(
      assistantHostConnectionResponseSchema,
      `${assistantApiPrefix}/host-connections/${action}`,
      post(body, csrfToken),
    );
  }

  /** Revokes a credential: irreversible. */
  revokeCredential(credentialId: string, csrfToken: string) {
    return this.request(
      assistantCredentialResponseSchema,
      `${assistantApiPrefix}/credentials/${encodeURIComponent(credentialId)}/revoke`,
      post({}, csrfToken),
    );
  }

  private async request<T>(
    schema: z.ZodType<T>,
    path: string,
    init: RequestInit,
  ): Promise<T> {
    // Without a response or a valid one, a POST may have taken effect.
    const unknown =
      init.method === "POST" ? "command-outcome-unknown" : "unavailable";
    const isCurrentAuthentication = this.authenticationScope();
    let response: Response;
    try {
      // Called unbound: window.fetch refuses another `this`.
      const fetcher = this.fetcher;
      response = await fetcher(path, {
        ...init,
        credentials: "same-origin",
      });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      throw new ClientError(unknown, 503);
    }
    if (response.status === 401) {
      if (isCurrentAuthentication()) this.expired();
      throw new ClientError("unauthenticated", 401);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new ClientError(unknown, 503);
    }
    if (!response.ok) {
      const error = lenient(apiErrorSchema).safeParse(body);
      throw new ClientError(
        error.success ? error.data.error.code : unknown,
        response.status,
        error.success ? (error.data.error.fieldPaths ?? []) : [],
      );
    }
    const value = lenient(schema).safeParse(body);
    if (!value.success) throw new ClientError(unknown, 503);
    return value.data;
  }
}

function post(input: unknown, csrfToken: string): RequestInit {
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-csrf-token": csrfToken,
    },
    body: JSON.stringify(input),
  };
}
