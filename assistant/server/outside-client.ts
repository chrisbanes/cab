import { setTimeout as sleep } from "node:timers/promises";
import {
  type AssistantDecision,
  type AssistantOutsideDecisionCreate,
  apiErrorSchema,
  assistantApiPrefix,
  assistantDecisionResponseSchema,
} from "./contracts.js";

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

async function request(
  connection: OutsideConnection,
  path: string,
  body?: unknown,
  /** When the caller stops waiting, in epoch milliseconds; caps this request's timeout. */
  deadline = Infinity,
): Promise<AssistantDecision> {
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
  let json: unknown;
  try {
    json = await response.json();
  } catch {
    json = undefined;
  }
  if (!response.ok) {
    const parsed = apiErrorSchema.safeParse(json);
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
  const parsed = assistantDecisionResponseSchema.safeParse(json);
  if (!parsed.success)
    throw new OutsideClientError(
      "The assistant's response is not a decision",
      response.status,
    );
  return parsed.data.decision;
}

/** Asks a decision. A replay under the same `commandId` returns it as it now stands. */
export async function askDecision(
  connection: OutsideConnection,
  ask: AssistantOutsideDecisionCreate,
  /** When the caller stops waiting, in epoch milliseconds. */
  deadline?: number,
): Promise<AssistantDecision> {
  return request(connection, "/decisions", ask, deadline);
}

/** Reads a decision this credential asked. */
export async function readDecision(
  connection: OutsideConnection,
  id: string,
): Promise<AssistantDecision> {
  return request(connection, `/decisions/${encodeURIComponent(id)}`);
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
      last = await request(
        connection,
        `/decisions/${encodeURIComponent(id)}`,
        undefined,
        deadline,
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
