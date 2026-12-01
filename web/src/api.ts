import { z } from "zod";
import {
  checkoutVerificationSchema,
  folderListingSchema,
  operatorCredentialIssuedSchema,
  operatorCredentialListSchema,
  operatorCredentialSchema,
  pushNotificationsReadSchema,
  pushSubscriptionResultSchema,
  pushTestResultSchema,
  sourceObservationSchema,
  apiErrorSchema,
  type sourceCredentialReasonSchema,
  commandReceiptSchema,
  operationReadSchema,
  type operationTypeSchema,
  operatorCommandSchema,
  sessionSchema,
  type CommandReceipt,
  type OperatorCommand,
} from "../../src/operator/contracts.js";
export class ClientError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly fieldPaths: readonly string[] = [],
    readonly credentialReason?: z.infer<typeof sourceCredentialReasonSchema>,
    /** The service's public message; only a few refusals show it verbatim. */
    readonly publicMessage?: string,
    /** A workspace removal refused for unpushed work the operator may discard. */
    readonly unpushed?: readonly { repositoryId: string; head: string }[],
  ) {
    super(code);
  }
}
export type CommandState =
  | { state: "recorded"; receipt: CommandReceipt }
  | {
      state: "conflict" | "rejected" | "unknown";
      command: OperatorCommand;
      code: string;
      fieldPaths?: readonly string[];
      credentialReason?: z.infer<typeof sourceCredentialReasonSchema>;
      message?: string;
      unpushed?: readonly { repositoryId: string; head: string }[];
    };
export class OperatorClient {
  private authenticationGeneration = 0;
  invalidateAuthentication() {
    this.authenticationGeneration++;
  }
  captureAuthenticationScope() {
    const generation = this.authenticationGeneration;
    return () => generation === this.authenticationGeneration;
  }
  constructor(
    private readonly fetcher: typeof fetch = fetch,
    private readonly expired: () => void = () => {},
  ) {}
  private async request<T>(
    path: string,
    schema: z.ZodType<T>,
    init: RequestInit = {},
  ): Promise<T> {
    if (!path.startsWith("/api/operator/") || path.includes("://"))
      throw new ClientError("invalid-input", 400);
    const isCurrentAuthentication = this.captureAuthenticationScope();
    let response: Response;
    try {
      const fetcher = this.fetcher;
      response = await fetcher(path, {
        ...init,
        credentials: "same-origin",
      });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      throw new ClientError(
        init.method === "POST" ? "command-outcome-unknown" : "unavailable",
        503,
      );
    }
    if (response.status === 401) {
      if (path !== "/api/operator/login" && isCurrentAuthentication())
        this.expired();
      throw new ClientError("unauthenticated", 401);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new ClientError(
        init.method === "POST" ? "command-outcome-unknown" : "unavailable",
        503,
      );
    }
    if (!response.ok) {
      const error = apiErrorSchema.safeParse(body);
      throw new ClientError(
        error.success
          ? error.data.error.code
          : init.method === "POST"
            ? "command-outcome-unknown"
            : "unavailable",
        response.status,
        error.success ? (error.data.error.fieldPaths ?? []) : [],
        error.success ? error.data.error.credentialReason : undefined,
        error.success ? error.data.error.message : undefined,
        error.success ? error.data.error.unpushed : undefined,
      );
    }
    const value = schema.safeParse(body);
    if (!value.success)
      throw new ClientError(
        init.method === "POST" ? "command-outcome-unknown" : "invalid-response",
        503,
      );
    return value.data;
  }
  read<T>(path: string, schema: z.ZodType<T>, signal?: AbortSignal) {
    return this.request(path, schema, signal ? { signal } : {});
  }
  operation(
    query: {
      scope: string;
      type: z.infer<typeof operationTypeSchema>;
      key: string;
    },
    signal?: AbortSignal,
  ) {
    return this.read(
      `/api/operator/operations?${new URLSearchParams(query)}`,
      operationReadSchema,
      signal,
    );
  }
  session() {
    return this.read("/api/operator/session", sessionSchema);
  }
  login(password: string, csrfToken: string) {
    return this.request("/api/operator/login", sessionSchema, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": csrfToken,
      },
      body: JSON.stringify({ password }),
    });
  }
  logout(csrfToken: string) {
    return this.request(
      "/api/operator/logout",
      z.object({ authenticated: z.literal(false) }).strict(),
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
        },
        body: "{}",
      },
    );
  }
  private post<T>(
    path: string,
    schema: z.ZodType<T>,
    body: unknown,
    csrfToken: string,
  ) {
    return this.request(path, schema, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": csrfToken,
      },
      body: JSON.stringify(body),
    });
  }
  refreshSources(csrfToken: string) {
    return this.post(
      "/api/operator/source-refresh",
      sourceObservationSchema,
      {},
      csrfToken,
    );
  }
  /** Subfolders of a home-relative path; the path travels only in the POST body. */
  folders(path: string, csrfToken: string) {
    return this.post(
      "/api/operator/setup/folders",
      folderListingSchema,
      { path },
      csrfToken,
    );
  }
  verifyCheckout(
    input: {
      path: string;
      repository:
        | { owner: string; name: string }
        | { codeHost: "gitlab"; host: string; projectPath: string };
      ref: string;
    },
    csrfToken: string,
  ) {
    return this.post(
      "/api/operator/setup/verify-checkout",
      checkoutVerificationSchema,
      input,
      csrfToken,
    );
  }
  credentials(signal?: AbortSignal) {
    return this.read(
      "/api/operator/credentials",
      operatorCredentialListSchema,
      signal,
    );
  }
  issueCredential(
    input: {
      name: string;
      scope: "read" | "read-write";
      expiresInDays?: number;
    },
    csrfToken: string,
  ) {
    return this.post(
      "/api/operator/credentials",
      operatorCredentialIssuedSchema,
      input,
      csrfToken,
    );
  }
  rotateCredential(id: string, csrfToken: string) {
    return this.post(
      `/api/operator/credentials/${encodeURIComponent(id)}/rotate`,
      operatorCredentialIssuedSchema,
      {},
      csrfToken,
    );
  }
  revokeCredential(id: string, csrfToken: string) {
    return this.post(
      `/api/operator/credentials/${encodeURIComponent(id)}/revoke`,
      z.object({ credential: operatorCredentialSchema }).strict(),
      {},
      csrfToken,
    );
  }
  notifications(signal?: AbortSignal) {
    return this.read(
      "/api/operator/notifications",
      pushNotificationsReadSchema,
      signal,
    );
  }
  subscribeNotifications(
    input: {
      endpoint: string;
      keys: { p256dh: string; auth: string };
      label: string;
    },
    csrfToken: string,
  ) {
    return this.post(
      "/api/operator/notifications/subscriptions",
      pushSubscriptionResultSchema,
      input,
      csrfToken,
    );
  }
  revokeNotification(id: string, csrfToken: string) {
    return this.post(
      `/api/operator/notifications/subscriptions/${encodeURIComponent(id)}/revoke`,
      pushSubscriptionResultSchema,
      {},
      csrfToken,
    );
  }
  testNotification(id: string, csrfToken: string) {
    return this.post(
      `/api/operator/notifications/subscriptions/${encodeURIComponent(id)}/test`,
      pushTestResultSchema,
      {},
      csrfToken,
    );
  }
  async command(
    input: OperatorCommand,
    csrfToken: string,
  ): Promise<CommandState> {
    // Locally invalid input was never sent, so it is a definitive rejection.
    const parsed = operatorCommandSchema.safeParse(input);
    if (!parsed.success)
      return { state: "rejected", command: input, code: "invalid-input" };
    const command = parsed.data;
    try {
      return {
        state: "recorded",
        receipt: await this.request(
          "/api/operator/commands",
          commandReceiptSchema,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
            },
            body: JSON.stringify(command),
          },
        ),
      };
    } catch (error) {
      const e =
        error instanceof ClientError
          ? error
          : new ClientError("command-outcome-unknown", 503);
      return {
        state:
          e.status === 409
            ? "conflict"
            : e.code === "command-outcome-unknown"
              ? "unknown"
              : "rejected",
        command,
        code: e.code,
        fieldPaths: e.fieldPaths,
        ...(e.credentialReason ? { credentialReason: e.credentialReason } : {}),
        ...(e.publicMessage ? { message: e.publicMessage } : {}),
        ...(e.unpushed ? { unpushed: e.unpushed } : {}),
      };
    }
  }
}
