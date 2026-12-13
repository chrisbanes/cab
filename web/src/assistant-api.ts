import { apiErrorSchema } from "../../src/operator/contracts.js";
import {
  assistantApiPrefix,
  assistantThreadResponseSchema,
  type AssistantThreadResponse,
  type AssistantThreadStart,
} from "../../src/operator/assistant-contracts.js";
import { ClientError } from "./api.js";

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
    return this.request(`${assistantApiPrefix}/threads`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": csrfToken,
      },
      body: JSON.stringify(input),
    });
  }

  readThread(threadId: string, signal?: AbortSignal) {
    return this.request(
      `${assistantApiPrefix}/threads/${encodeURIComponent(threadId)}`,
      signal ? { signal } : {},
    );
  }

  private async request(
    path: string,
    init: RequestInit,
  ): Promise<AssistantThreadResponse> {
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
      const error = apiErrorSchema.safeParse(body);
      throw new ClientError(
        error.success ? error.data.error.code : unknown,
        response.status,
        error.success ? (error.data.error.fieldPaths ?? []) : [],
      );
    }
    const value = assistantThreadResponseSchema.safeParse(body);
    if (!value.success) throw new ClientError(unknown, 503);
    return value.data;
  }
}
