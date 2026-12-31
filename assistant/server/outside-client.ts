import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import {
  type AssistantDecision,
  type AssistantDecisionListResponse,
  type AssistantOutsideDecisionCreate,
  type AssistantOutsideDecisionUpdate,
  type AssistantRepositoryTask,
  type AssistantRepositoryTaskCreate,
  type AssistantRepositoryTaskMay,
  type AssistantRepositoryTaskMayResponse,
  assistantRepositoryTaskMayResponseSchema,
  type AssistantRepositoryTasksResponse,
  type AssistantRepositoryTaskUpdate,
  apiErrorSchema,
  assistantApiPrefix,
  assistantDecisionListResponseSchema,
  assistantDecisionResponseSchema,
  assistantRepositoryTaskResponseSchema,
  assistantRepositoryTasksResponseSchema,
  loopback,
  type OutsideSource,
} from "./contracts.js";
import { lenient } from "./lenient.js";
import type { Evidence } from "./questions.js";

/**
 * A client for the outside decision routes (docs/design/assistant-api.md#outside-decisions):
 * an agent cab does not run asks the operator a decision and reads it until it is settled.
 */
export interface OutsideConnection {
  /** The assistant's origin, such as `http://127.0.0.1:8788`. */
  url: string;
  /** A bearer credential; it goes in the request header only, never in an error. */
  token: string;
  signal?: AbortSignal;
}

/** A failed request: `status` is absent when the assistant could not be reached. */
export class OutsideClientError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
    /** Whether trying again can succeed: the assistant is unreachable, restarting or overloaded. */
    readonly retryable = status === undefined ||
      status === 502 ||
      status === 503 ||
      status === 504,
  ) {
    super(message);
  }
}

/** How often a waiting client reads the decision, or retries a request that may succeed later. */
export const pollIntervalMs = 2000;
const requestTimeoutMs = 30_000;

/**
 * Whether a header can carry the credential: visible ASCII only. Anything else makes fetch
 * throw an error that quotes the header, credential included.
 */
export const usableToken = (token: string) => /^[\x21-\x7e]+$/.test(token);

/**
 * Why `url` cannot carry the credential, or undefined when it can: a plain `http:` origin is
 * readable on the way, so it is refused unless it is loopback.
 */
export function insecureOriginError(url: URL): string | undefined {
  if (url.protocol !== "http:" || loopback(url)) return undefined;
  return `${url.origin} is plain http, which would send the credential unencrypted: use an https:// address, such as one from tailscale serve`;
}

async function request<T>(
  connection: OutsideConnection,
  path: string,
  schema: z.ZodType<T>,
  body?: unknown,
  /** When the caller stops waiting, in epoch milliseconds; caps this request's timeout. */
  deadline = Infinity,
  /** What the reply should be, for the error when it is not. */
  noun = "a decision",
): Promise<T> {
  if (!usableToken(connection.token))
    throw new OutsideClientError(
      "The credential has characters a request header cannot carry",
      undefined,
      undefined,
      false,
    );
  const url = new URL(`${assistantApiPrefix}${path}`, connection.url);
  const timeout = AbortSignal.timeout(
    Math.max(1, Math.min(requestTimeoutMs, deadline - Date.now())),
  );
  let response: Response;
  try {
    response = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      // A redirect fails as a non-ok reply: following it could resend the credential elsewhere.
      redirect: "manual",
      headers: {
        authorization: `Bearer ${connection.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: connection.signal
        ? AbortSignal.any([connection.signal, timeout])
        : timeout,
    });
  } catch (error) {
    if (connection.signal?.aborted) throw error;
    // Fixed text and the system error code only: a fetch error's message may quote a header.
    const code = (error as { cause?: { code?: unknown } }).cause?.code;
    const detail =
      typeof code === "string"
        ? ` (${code})`
        : error instanceof Error && error.name === "TimeoutError"
          ? " (timed out)"
          : "";
    throw new OutsideClientError(`Could not reach ${url.origin}${detail}`);
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    if (connection.signal?.aborted) throw error;
    // The body was cut off, by a dropped socket or this request's timeout: try again.
    throw new OutsideClientError(`Could not read the reply from ${url.origin}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  if (!response.ok) {
    const parsed = lenient(apiErrorSchema).safeParse(json);
    if (!parsed.success)
      throw new OutsideClientError(
        `The assistant answered ${response.status}`,
        response.status,
      );
    const { code, message, fieldPaths } = parsed.data.error;
    throw new OutsideClientError(
      `${code}: ${message}${fieldPaths?.length ? ` (${fieldPaths.join(", ")})` : ""}`,
      response.status,
      code,
    );
  }
  const parsed = lenient(schema).safeParse(json);
  if (!parsed.success)
    throw new OutsideClientError(
      `The assistant's response is not ${noun}`,
      response.status,
    );
  return parsed.data;
}

const decisionOf = async (read: Promise<{ decision: AssistantDecision }>) =>
  (await read).decision;

/** Asks a decision, or posts a Notice. A replay under the same `commandId` returns it as it now stands. */
export async function askDecision(
  connection: OutsideConnection,
  ask: AssistantOutsideDecisionCreate,
  /** When the caller stops waiting, in epoch milliseconds. */
  deadline?: number,
): Promise<AssistantDecision> {
  return decisionOf(
    request(
      connection,
      "/decisions",
      assistantDecisionResponseSchema,
      ask,
      deadline,
    ),
  );
}

/**
 * Withdraws a decision this credential asked, saying why in one optional line. A settled one comes
 * back as it stands; a replay under the same `commandId` returns it as it now stands.
 */
export async function withdrawDecision(
  connection: OutsideConnection,
  id: string,
  withdraw: { commandId: string; reason?: string | undefined },
): Promise<AssistantDecision> {
  return decisionOf(
    request(
      connection,
      `/decisions/${encodeURIComponent(id)}/withdraw`,
      assistantDecisionResponseSchema,
      {
        commandId: withdraw.commandId,
        ...(withdraw.reason === undefined ? {} : { reason: withdraw.reason }),
      },
    ),
  );
}

/**
 * Replaces the content of an open decision or Notice this credential sent, in place. A settled one is
 * refused; a replay under the same `commandId` returns it as it now stands.
 */
export async function updateDecision(
  connection: OutsideConnection,
  id: string,
  update: AssistantOutsideDecisionUpdate,
): Promise<AssistantDecision> {
  return decisionOf(
    request(
      connection,
      `/decisions/${encodeURIComponent(id)}/update`,
      assistantDecisionResponseSchema,
      update,
    ),
  );
}

/** Reads a decision this credential asked. */
export async function readDecision(
  connection: OutsideConnection,
  id: string,
): Promise<AssistantDecision> {
  return decisionOf(
    request(
      connection,
      `/decisions/${encodeURIComponent(id)}`,
      assistantDecisionResponseSchema,
    ),
  );
}

/** Which of this credential's decisions `listDecisions` reads; the server applies its defaults. */
export interface DecisionListFilter {
  /** `all` includes settled decisions; open only by default. */
  status?: "open" | "all" | undefined;
  subject?: string | undefined;
  threadId?: string | undefined;
  /** 1 to 100. */
  limit?: number | undefined;
}

/** Lists the decisions this credential asked, newest first. */
export async function listDecisions(
  connection: OutsideConnection,
  filter: DecisionListFilter = {},
): Promise<AssistantDecisionListResponse> {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(filter))
    if (value !== undefined) query.set(key, String(value));
  return request(
    connection,
    `/decisions${query.size ? `?${query}` : ""}`,
    assistantDecisionListResponseSchema,
    undefined,
    undefined,
    "a decision list",
  );
}

/**
 * When the operator next checks in, from Today (a bearer credential of either scope reads it):
 * epoch milliseconds, or null when no check-in windows are configured. Nothing else of Today
 * is parsed or returned.
 */
export async function readNextCheckIn(
  connection: OutsideConnection,
): Promise<number | null> {
  const today = await request(
    connection,
    "/today",
    z.object({ nextCheckInAt: z.number().nullable() }),
    undefined,
    undefined,
    "a Today response",
  );
  return today.nextCheckInAt;
}

const taskOf = async (read: Promise<{ task: AssistantRepositoryTask }>) =>
  (await read).task;

/** Adds a task to a repository in cab. A replay under the same `commandId` returns it as it now stands. */
export async function addRepositoryTask(
  connection: OutsideConnection,
  task: AssistantRepositoryTaskCreate,
): Promise<AssistantRepositoryTask> {
  return taskOf(
    request(
      connection,
      "/repository-tasks",
      assistantRepositoryTaskResponseSchema,
      task,
      undefined,
      "a task",
    ),
  );
}

/** Changes the fields given of a task; a repeat is a new update. */
export async function updateRepositoryTask(
  connection: OutsideConnection,
  id: string,
  update: AssistantRepositoryTaskUpdate,
): Promise<AssistantRepositoryTask> {
  return taskOf(
    request(
      connection,
      `/repository-tasks/${encodeURIComponent(id)}/update`,
      assistantRepositoryTaskResponseSchema,
      update,
      undefined,
      "a task",
    ),
  );
}

/** "May I?" start or merge a task now. */
export async function mayRepositoryTask(
  connection: OutsideConnection,
  id: string,
  ask: AssistantRepositoryTaskMay,
): Promise<AssistantRepositoryTaskMayResponse> {
  return request(
    connection,
    `/repository-tasks/${encodeURIComponent(id)}/may`,
    assistantRepositoryTaskMayResponseSchema,
    ask,
    undefined,
    "a yes or no",
  );
}

/** A repository's settings, tasks and the questions about them. */
export async function listRepositoryTasks(
  connection: OutsideConnection,
  repository: string,
): Promise<AssistantRepositoryTasksResponse> {
  return request(
    connection,
    `/repository-tasks?${new URLSearchParams({ repository })}`,
    assistantRepositoryTasksResponseSchema,
    undefined,
    undefined,
    "a task list",
  );
}

/**
 * Reads a decision every `intervalMs` until it is no longer open, or until `timeoutMs` passes.
 * Retryable failures (see `OutsideClientError.retryable`) are retried, which rides out a
 * restart; any other failure is thrown. On timeout, `decision` is the last one read, if any.
 */
export async function waitForDecision(
  connection: OutsideConnection,
  id: string,
  {
    timeoutMs,
    intervalMs = pollIntervalMs,
  }: { timeoutMs?: number; intervalMs?: number },
): Promise<{ decision: AssistantDecision | null; timedOut: boolean }> {
  const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs;
  let last: AssistantDecision | null = null;
  for (;;) {
    try {
      last = await decisionOf(
        request(
          connection,
          `/decisions/${encodeURIComponent(id)}`,
          assistantDecisionResponseSchema,
          undefined,
          deadline,
        ),
      );
      if (last.status !== "open") return { decision: last, timedOut: false };
    } catch (error) {
      if (!(error instanceof OutsideClientError && error.retryable))
        throw error;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { decision: last, timedOut: true };
    await sleep(
      Math.min(intervalMs, remaining),
      undefined,
      connection.signal ? { signal: connection.signal } : {},
    );
    // No read once the time is up: its request could not finish.
    if (Date.now() >= deadline) return { decision: last, timedOut: true };
  }
}

/** A decision to ask, in the fields `cab-assistant ask` and `cab-assistant mcp` take. */
export interface OutsideAsk {
  /** The headline: one line, at most 120 characters, no identifiers. */
  question: string;
  context?: string | undefined;
  /** Each option's label, and what choosing it causes. */
  options?: { label: string; effect: string }[] | undefined;
  /** An option's label. */
  recommended?: string | undefined;
  /** The label of the option that approves the merge of `task`. */
  approvesMerge?: string | undefined;
  deadline?: string | undefined;
  preparationMinutes?: number | undefined;
  /** When it stops mattering and reads withdrawn. */
  expiresAt?: string | undefined;
  subject?: string | undefined;
  threadId?: string | undefined;
  commandId?: string | undefined;
  /** What the agent checked: facts and sources, shown with the decision. */
  evidence?: Evidence | undefined;
  /** Why the agent cannot continue at all without the answer: one line, at most 200 characters. */
  stopped?: string | undefined;
  /** What waits on the answer: 1 to 5 lines of at most 120 characters. */
  holdsUp?: string[] | undefined;
  /** The app and place it was asked from; its credential must allow the app. */
  source?: OutsideSource | undefined;
  /** The id of the repository task it is about. */
  task?: string | undefined;
}

/** A Notice to post, in the fields `cab-assistant notify` and `cab_notify` take. */
export interface OutsideNotice
  extends Pick<
    OutsideAsk,
    | "context"
    | "expiresAt"
    | "subject"
    | "threadId"
    | "commandId"
    | "evidence"
    | "source"
  > {
  /** The headline, under the question's rules. */
  notice: string;
}

/** The fields an ask and a Notice share, with a command id made when none is given. */
const sharedFields = (sent: Omit<OutsideNotice, "notice">) => ({
  commandId: sent.commandId ?? randomUUID(),
  ...(sent.expiresAt === undefined ? {} : { expiresAt: sent.expiresAt }),
  ...(sent.threadId === undefined ? {} : { threadId: sent.threadId }),
  ...(sent.subject === undefined ? {} : { subject: sent.subject }),
  ...(sent.evidence === undefined ? {} : { evidence: sent.evidence }),
  ...(sent.source === undefined ? {} : { source: sent.source }),
});

/** The request body for a Notice. The server checks it. */
export const outsideNotice = (
  sent: OutsideNotice,
): AssistantOutsideDecisionCreate => ({
  ...sharedFields(sent),
  notice: sent.notice,
  ...(sent.context === undefined ? {} : { context: sent.context }),
});

/**
 * The request body for `ask`, or a problem with it. Options make it a one-question form
 * whose question is `answer` and whose option ids are the labels. The server checks the rest.
 */
export function outsideAsk(
  ask: OutsideAsk,
): AssistantOutsideDecisionCreate | string {
  const common = {
    ...sharedFields(ask),
    ...(ask.deadline === undefined ? {} : { deadline: ask.deadline }),
    ...(ask.preparationMinutes === undefined
      ? {}
      : { preparationMinutes: ask.preparationMinutes }),
    ...(ask.stopped === undefined ? {} : { stopped: ask.stopped }),
    ...(ask.holdsUp === undefined ? {} : { holdsUp: ask.holdsUp }),
    ...(ask.task === undefined ? {} : { repositoryTaskId: ask.task }),
    ...(ask.approvesMerge === undefined
      ? {}
      : { approvesMerge: ask.approvesMerge }),
  };
  if (!ask.options?.length) {
    if (ask.recommended !== undefined) return "recommended needs options";
    if (ask.approvesMerge !== undefined) return "approvesMerge needs options";
    return {
      ...common,
      question: ask.question,
      ...(ask.context === undefined ? {} : { context: ask.context }),
    };
  }
  if (
    ask.recommended !== undefined &&
    !ask.options.some((o) => o.label === ask.recommended)
  )
    return `recommended must name an option label: ${ask.recommended}`;
  if (
    ask.approvesMerge !== undefined &&
    ask.options.filter((o) => o.label === ask.approvesMerge).length !== 1
  )
    return `approvesMerge must name exactly one option label: ${ask.approvesMerge}`;
  // The one-question form.
  return {
    ...common,
    form: {
      version: 1,
      questions: [
        {
          id: "answer",
          kind: "single-choice",
          label: ask.question,
          ...(ask.context === undefined ? {} : { description: ask.context }),
          required: true,
          customAllowed: false,
          options: ask.options.map(({ label, effect }) => ({
            id: label,
            label,
            description: effect,
          })),
          ...(ask.recommended === undefined
            ? {}
            : { recommended: [ask.recommended] }),
        },
      ],
    },
  };
}

/**
 * The credential for `command`: the first line of `tokenFile` when given, else
 * `CAB_ASSISTANT_TOKEN`. A problem is a `usage` error, or an `error` when the file cannot be
 * read. No message quotes the credential.
 */
export function outsideCredential(
  command: string,
  tokenFile: string | undefined,
): { token: string } | { usage: string } | { error: string } {
  let token = process.env.CAB_ASSISTANT_TOKEN;
  if (tokenFile !== undefined) {
    try {
      token = readFileSync(tokenFile, "utf8").split(/\r?\n/)[0];
    } catch {
      return { error: `Could not read the token file ${tokenFile}` };
    }
  }
  if (!token?.trim())
    return {
      usage: `${command} needs a read-write credential in CAB_ASSISTANT_TOKEN or --token-file`,
    };
  if (!usableToken(token.trim()))
    return {
      usage:
        "The credential has characters a request header cannot carry: check CAB_ASSISTANT_TOKEN or --token-file",
    };
  return { token: token.trim() };
}
