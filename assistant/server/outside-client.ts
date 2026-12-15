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
  ) {
    super(message);
  }

  /** Whether trying again can succeed: the assistant is unreachable, restarting or overloaded. */
  get retryable(): boolean {
    return (
      this.status === undefined ||
      this.status === 502 ||
      this.status === 503 ||
      this.status === 504
    );
  }
}

const requestTimeoutMs = 30_000;

async function request(
  connection: OutsideConnection,
  path: string,
  body?: unknown,
  timeoutMs = requestTimeoutMs,
): Promise<{ status: number; decision: AssistantDecision }> {
  const url = new URL(`${assistantApiPrefix}${path}`, connection.url);
  const timeout = AbortSignal.timeout(Math.max(1, timeoutMs));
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
    // The cause names the network failure; fetch errors never carry request headers.
    const cause =
      error instanceof Error && error.cause instanceof Error
        ? error.cause.message
        : error instanceof Error
          ? error.message
          : String(error);
    throw new OutsideClientError(`Could not reach ${url.origin}: ${cause}`);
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
  return { status: response.status, decision: parsed.data.decision };
}

/** Asks a decision. A replay under the same `commandId` returns it as it now stands. */
export async function askDecision(
  connection: OutsideConnection,
  ask: AssistantOutsideDecisionCreate,
): Promise<AssistantDecision> {
  return (await request(connection, "/decisions", ask)).decision;
}

/** Reads a decision this credential asked. */
export async function readDecision(
  connection: OutsideConnection,
  id: string,
): Promise<AssistantDecision> {
  return (await request(connection, `/decisions/${encodeURIComponent(id)}`))
    .decision;
}

/**
 * Reads a decision every `intervalMs` until it is no longer open, or until `timeoutMs` passes.
 * Retryable failures (see `OutsideClientError.retryable`) are retried, which rides out a
 * restart; any other failure is thrown. On timeout, `decision` is the last one read, if any.
 */
export async function waitForDecision(
  connection: OutsideConnection,
  id: string,
  { timeoutMs, intervalMs = 2000 }: { timeoutMs?: number; intervalMs?: number },
): Promise<{ decision: AssistantDecision | null; timedOut: boolean }> {
  const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs;
  let last: AssistantDecision | null = null;
  for (;;) {
    try {
      last = (
        await request(
          connection,
          `/decisions/${encodeURIComponent(id)}`,
          undefined,
          Math.min(requestTimeoutMs, deadline - Date.now()),
        )
      ).decision;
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
  }
}
