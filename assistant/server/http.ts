import { readFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { extname, join, normalize, sep } from "node:path";
import { z } from "zod";
import { ApiError } from "./assistant.js";
import {
  type ApiErrorCode,
  apiErrorSchema,
  assistantApiPrefix,
  assistantApiVersion,
  assistantCredentialListResponseSchema,
  assistantEventsPath,
  assistantPushKeyResponseSchema,
  assistantSearchQueryLimit,
  sessionSchema,
  t3ProjectSchema,
  watchFileLimit,
} from "./contracts.js";
import { PasswordAuth, type Session, servedOrigins } from "./auth.js";
import { ChangeStreams } from "./events.js";
import { readLooks, recordLook } from "./looks.js";
import { questionPayloadLimit } from "./questions.js";
import type { AssistantService } from "./service.js";
import {
  previewWatchFile,
  readStarters,
  WatchFileError,
} from "./watch-file.js";
import { logUnexpected } from "./log.js";

const SESSION_COOKIE = "cab_assistant_session";
const MAX_JSON_BYTES = 64 * 1024;
/** A decision answer carries a structured answer: 256 KiB of answers plus the command fields. */
const ANSWER_JSON_BYTES =
  questionPayloadLimit +
  Buffer.byteLength(
    JSON.stringify({
      commandId: "f".repeat(36),
      expectedRevision: Number.MAX_SAFE_INTEGER,
      answers: {},
    }),
  ) -
  2;
const THREADS = `${assistantApiPrefix}/threads`;
const THREAD = new RegExp(`^${assistantApiPrefix}/threads/([^/]+)$`);
const MESSAGES = new RegExp(`^${assistantApiPrefix}/threads/([^/]+)/messages$`);
const LINKS = new RegExp(
  `^${assistantApiPrefix}/threads/([^/]+)/context-links$`,
);
const REVOKE = new RegExp(
  `^${assistantApiPrefix}/threads/([^/]+)/context-links/([^/]+)/revoke$`,
);
const TASK_COMMAND = new RegExp(
  `^${assistantApiPrefix}/threads/([^/]+)/tasks/([^/]+)/(move|stop)$`,
);
const NEXT_STEP_CHOOSE = new RegExp(
  `^${assistantApiPrefix}/threads/([^/]+)/next-steps/([^/]+)/choose$`,
);
const DECISION = new RegExp(
  `^${assistantApiPrefix}/decisions/([^/]+)/(answer|dismiss|snooze)$`,
);
/** The operator marks a decision's failed reply done. Session only. */
const REPLY_ACKNOWLEDGE = new RegExp(
  `^${assistantApiPrefix}/decisions/([^/]+)/reply/acknowledge$`,
);
/** Outside decisions: an agent outside cab asks one, lists its own, or reads one by id. Bearer only. */
const DECISIONS = `${assistantApiPrefix}/decisions`;
const OUTSIDE_DECISION = new RegExp(
  `^${assistantApiPrefix}/decisions/([^/]+)$`,
);
const OUTSIDE_WITHDRAW = new RegExp(
  `^${assistantApiPrefix}/decisions/([^/]+)/withdraw$`,
);
const OUTSIDE_UPDATE = new RegExp(
  `^${assistantApiPrefix}/decisions/([^/]+)/update$`,
);
const THREAD_COMMAND = new RegExp(
  `^${assistantApiPrefix}/threads/([^/]+)/(archive|restore|snooze)$`,
);
const PIN = new RegExp(`^${assistantApiPrefix}/threads/([^/]+)/pin$`);
const SEARCH = `${assistantApiPrefix}/search`;
/** `/watches` and one watch are read with GET and written with POST. */
const WATCHES = `${assistantApiPrefix}/watches`;
const WATCH = new RegExp(`^${assistantApiPrefix}/watches/([^/]+)$`);
/** Watch files: the bundled starters, a preview of a file, and its import. Outside `/watches/`. */
const WATCH_STARTERS = `${assistantApiPrefix}/watch-starters`;
const WATCH_FILE_PREVIEW = `${assistantApiPrefix}/watch-files/preview`;
const WATCH_FILE_IMPORT = `${assistantApiPrefix}/watch-files/import`;
/** A file under its limit fits after JSON escaping (at most six characters a character). */
const WATCH_FILE_JSON_BYTES = 6 * watchFileLimit + MAX_JSON_BYTES;
const WATCH_REMOVE = new RegExp(
  `^${assistantApiPrefix}/watches/([^/]+)/remove$`,
);
const WATCH_CANCEL = new RegExp(
  `^${assistantApiPrefix}/watches/([^/]+)/occurrences/([^/]+)/cancel$`,
);
const WATCH_LINKS = new RegExp(
  `^${assistantApiPrefix}/watches/([^/]+)/context-links$`,
);
const WATCH_REVOKE = new RegExp(
  `^${assistantApiPrefix}/watches/([^/]+)/context-links/([^/]+)/revoke$`,
);
/** One of the home thread's kept links, revoked or restored for one watch. */
const WATCH_THREAD_LINK = new RegExp(
  `^${assistantApiPrefix}/watches/([^/]+)/thread-links/([^/]+)/(revoke|restore)$`,
);
const STANDING_INSTRUCTIONS = `${assistantApiPrefix}/standing-instructions`;
const STANDING_INSTRUCTION_WITHDRAW = new RegExp(
  `^${assistantApiPrefix}/standing-instructions/([^/]+)/withdraw$`,
);
/** Repositories: any reader may list them; only the operator's browser adds, changes or removes one. */
const REPOSITORIES = `${assistantApiPrefix}/repositories`;
/** The T3 threads a repository's lead may be: the operator's browser only, to choose one. */
const T3_THREADS = `${REPOSITORIES}/t3-threads`;
const REPOSITORY = new RegExp(`^${REPOSITORIES}/([^/]+)$`);
const REPOSITORY_REMOVE = new RegExp(`^${REPOSITORIES}/([^/]+)/remove$`);
/** A repository's tasks: any reader may list them; agents add and update them. */
const REPOSITORY_TASKS = `${assistantApiPrefix}/repository-tasks`;
const REPOSITORY_TASK_UPDATE = new RegExp(
  `^${REPOSITORY_TASKS}/([^/]+)/update$`,
);
/** "May I?", asked by an agent before it starts or merges. */
const REPOSITORY_TASK_MAY = new RegExp(`^${REPOSITORY_TASKS}/([^/]+)/may$`);
/** The operator's buttons: "Start a task", and each task's. */
const REPOSITORY_TASK_NEW = `${REPOSITORY_TASKS}/start`;
const REPOSITORY_TASK_BUTTON = new RegExp(
  `^${REPOSITORY_TASKS}/([^/]+)/(start|hold|release|stop|resume)$`,
);
/** Push routes serve a signed-in browser only. */
const PUSH_KEY = `${assistantApiPrefix}/push/key`;
const PUSH_SUBSCRIPTIONS = `${assistantApiPrefix}/push/subscriptions`;
const PUSH_REVOKE = `${PUSH_SUBSCRIPTIONS}/revoke`;
const PUSH_STATUS = `${PUSH_SUBSCRIPTIONS}/status`;
const PUSH_LIST = `${PUSH_SUBSCRIPTIONS}/list`;
const PUSH_REVOKE_ID = new RegExp(`^${PUSH_SUBSCRIPTIONS}/([^/]+)/revoke$`);
/** The Mac app's poll for alerts, from its signed-in page: a credential never counts as the app. */
const APP_ALERTS = `${assistantApiPrefix}/alerts/app`;
/** Settings and credentials serve a signed-in browser only: a credential never lists or mints one. */
const CHECK_INS = `${assistantApiPrefix}/settings/check-ins`;
const CREDENTIALS = `${assistantApiPrefix}/credentials`;
const CREDENTIAL_REVOKE = new RegExp(
  `^${assistantApiPrefix}/credentials/([^/]+)/revoke$`,
);
const CREDENTIAL_APPS = new RegExp(
  `^${assistantApiPrefix}/credentials/([^/]+)/apps$`,
);
const CREDENTIAL_DELIVERY = new RegExp(
  `^${assistantApiPrefix}/credentials/([^/]+)/delivery$`,
);
/** Connects or disconnects a coding agent on cab's own host: a browser session only. */
const HOST_CONNECT = `${assistantApiPrefix}/host-connections/connect`;
const HOST_DISCONNECT = `${assistantApiPrefix}/host-connections/disconnect`;
/** Looks at Today: a signed-in browser records them; any reader may read the daily counts. */
const LOOKS = `${assistantApiPrefix}/looks`;
const READS = new Set([
  `${assistantApiPrefix}/inbox`,
  `${assistantApiPrefix}/today`,
  SEARCH,
]);
/** The pages the web app renders; any other address gets the app with 404. */
const PAGE =
  /^\/(?:|login|today|today\/[0-9a-f-]{36}|tasks|tasks\/[0-9a-f-]{36}|threads|threads\/new|threads\/archived|threads\/snoozed|threads\/[0-9a-f-]{36}|automations|automations\/new|automations\/[0-9a-f-]{36}|settings)$/;
/** The push service worker: served from the root so its scope is the whole app, never cached. */
const WORKER = "/service-worker.js";
/** Home Screen files at the root, unhashed so never cached for long. */
const HOME_SCREEN_FILES = new Set([
  "/manifest.webmanifest",
  "/apple-touch-icon.png",
  "/icon-192.png",
  "/icon-512.png",
]);

const RESPONSE_HEADERS = {
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; manifest-src 'self'; form-action 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'",
  "referrer-policy": "same-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
};

class HttpError extends Error {
  constructor(readonly status: 400 | 413 | 415) {
    super();
  }
}

const messages: Record<ApiErrorCode, string> = {
  unauthenticated: "Sign in required.",
  forbidden: "Request denied.",
  "not-found": "Not found.",
  "method-not-allowed": "Method not allowed.",
  "invalid-input": "Review the request fields.",
  "unsupported-media": "JSON input required.",
  "body-too-large": "Request is too large.",
  conflict: "Saved state conflicts with this request. Review before retrying.",
  unavailable: "Service unavailable. Try again.",
  "redaction-limit":
    "Too much private material to redact safely. Contact the operator.",
  "command-outcome-unknown":
    "Command outcome is unknown. Reconcile the same key and input.",
  "credential-invalid": "Credential is invalid.",
  "insufficient-scope": "Credential scope does not allow this request.",
  "source-not-allowed":
    "This credential may not name that source. Let it name that app in cab's Settings › Connected agents.",
  "config-invalid":
    "config.json is unreadable or invalid. Fix it, or run cab-assistant init.",
};

function writeJson(
  response: ServerResponse,
  status: number,
  value: unknown,
  extra: Record<string, string> = {},
): void {
  response.writeHead(status, {
    ...RESPONSE_HEADERS,
    "content-type": "application/json; charset=utf-8",
    ...extra,
  });
  response.end(JSON.stringify(value));
}

function apiError(code: ApiErrorCode, fieldPaths?: string[], detail?: string) {
  return apiErrorSchema.parse({
    error: {
      code,
      message: detail ?? messages[code],
      ...(fieldPaths ? { fieldPaths } : {}),
    },
  });
}

/** Maps a handler failure to its public JSON error. */
function failure(error: unknown, method: string | undefined) {
  if (error instanceof ApiError)
    return {
      status: error.status,
      body: apiError(error.code, undefined, error.detail),
    };
  if (error instanceof HttpError)
    return {
      status: error.status,
      body: apiError(
        error.status === 413
          ? "body-too-large"
          : error.status === 415
            ? "unsupported-media"
            : "invalid-input",
      ),
    };
  if (error instanceof WatchFileError)
    return { status: 400, body: apiError("invalid-input", ["file"]) };
  if (error instanceof z.ZodError)
    return {
      status: 400,
      body: apiError("invalid-input", [
        ...new Set(
          error.issues
            .map((i) =>
              i.path
                .filter(
                  (p) =>
                    typeof p === "string" && /^[A-Za-z][A-Za-z0-9]*$/.test(p),
                )
                .join("."),
            )
            .filter(Boolean),
        ),
      ]),
    };
  logUnexpected("request failed", error);
  return {
    status: 503,
    body: apiError(
      method === "POST" ? "command-outcome-unknown" : "unavailable",
    ),
  };
}

async function readJson(
  request: IncomingMessage,
  limit: number,
): Promise<unknown> {
  if (
    !/^application\/json(?:;\s*charset=utf-8)?$/i.test(
      String(request.headers["content-type"] ?? ""),
    )
  ) {
    request.resume();
    throw new HttpError(415);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) {
      // The iterator removes its listener asynchronously; resume after that cleanup, or the
      // rejected upload can strand a keepalive socket.
      await new Promise<void>((resolve) => setImmediate(resolve));
      request.resume();
      throw new HttpError(413);
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    );
  } catch {
    throw new HttpError(400);
  }
}

/**
 * The session cookie's name for each origin. Browsers scope cookies by hostname, not port, so
 * origins sharing a hostname each get the name suffixed with their port (443 or 80 by default).
 */
function cookieNames(origins: readonly string[]): Map<string, string> {
  const urls = origins.map((origin) => new URL(origin));
  return new Map(
    urls.map((url) => [
      url.origin,
      urls.filter((other) => other.hostname === url.hostname).length > 1
        ? `${SESSION_COOKIE}_${url.port || (url.protocol === "https:" ? 443 : 80)}`
        : SESSION_COOKIE,
    ]),
  );
}

function cookieId(request: IncomingMessage, name: string): string | undefined {
  const values = String(request.headers.cookie ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`));
  if (values.length !== 1) return undefined;
  const value = values[0]?.slice(name.length + 1);
  return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : undefined;
}

/** The bearer credential a bearer-only route was called with; never absent there. */
function bearerId(credentialId: string | undefined): string {
  if (credentialId === undefined) throw new ApiError(403, "forbidden");
  return credentialId;
}

function decodeSegment(segment: string): string | undefined {
  try {
    const decoded = decodeURIComponent(segment);
    return /[\p{Cc}/\\]/u.test(decoded) ? undefined : decoded;
  } catch {
    return undefined;
  }
}

export interface HttpOptions {
  port: number;
  /** Public origins, such as one an HTTPS proxy serves; both loopback origins are always accepted. */
  origins?: readonly string[];
  /** The built web app; pages answer 404 without it. */
  webDir: string;
  /** The IPv6 loopback address to listen on as well; `::1` unless a test needs another. */
  ipv6Loopback?: string;
}

/** Errors that mean the host has no IPv6 loopback, so there is no `[::1]` listener to own. */
const NO_IPV6 = new Set(["EADDRNOTAVAIL", "EAFNOSUPPORT"]);

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

/** The assistant's HTTP surface on 127.0.0.1 and [::1]: the web app, sign-in and assistant API v1. */
export class AssistantHttp {
  /** Each origin by its host: a request's Host picks one, or a proxy's X-Forwarded-Host. */
  private readonly originByHost: ReadonlyMap<string, string>;
  /** `http://127.0.0.1:PORT` and `http://localhost:PORT`: only their Host may be overridden. */
  private readonly loopbackOrigins: ReadonlySet<string>;
  /** Each origin's session cookie name. */
  private readonly cookieNames: ReadonlyMap<string, string>;

  private constructor(
    /** The 127.0.0.1 listener, then the [::1] one when the host has IPv6 loopback. */
    private readonly servers: readonly Server[],
    private readonly auth: PasswordAuth,
    private readonly streams: ChangeStreams,
    /** Every origin served: the listed ones, then `http://127.0.0.1:PORT` and `http://localhost:PORT`. */
    readonly origins: readonly string[],
    /** `http://127.0.0.1:PORT` on the port listened on: where an agent on this host reaches cab. */
    private readonly loopback: string,
  ) {
    this.originByHost = new Map(
      origins.map((origin) => [new URL(origin).host, origin]),
    );
    this.loopbackOrigins = new Set(
      [loopback, loopback.replace("127.0.0.1", "localhost")].map(
        (origin) => new URL(origin).origin,
      ),
    );
    this.cookieNames = cookieNames(origins);
  }

  /** The first origin served: the first listed one, or `http://127.0.0.1:PORT`. */
  get origin(): string {
    return this.origins[0]!;
  }

  static async start(
    service: AssistantService,
    options: HttpOptions,
  ): Promise<AssistantHttp> {
    let http: AssistantHttp | undefined;
    const handler = (request: IncomingMessage, response: ServerResponse) => {
      if (!http) {
        request.resume();
        response.writeHead(503).end();
        return;
      }
      void http.handle(service, options, request, response).catch((error) => {
        logUnexpected("request failed", error);
        if (!response.headersSent)
          writeJson(response, 503, apiError("unavailable"));
        else response.destroy();
      });
    };
    const server = createServer(handler);
    await listen(server, options.port, "127.0.0.1");
    const servers = [server];
    try {
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("No listening address");
      // localhost may resolve to [::1]: listening there too means no other process can take
      // that address and receive the localhost session cookie.
      const v6Host = options.ipv6Loopback ?? "::1";
      const v6 = createServer(handler);
      try {
        await listen(v6, address.port, v6Host);
        servers.push(v6);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        if (!NO_IPV6.has(code))
          throw new Error(
            `Could not listen on [${v6Host}]:${address.port} (${code || (error as Error).message}): another process listening there would receive the localhost session cookie`,
          );
      }
      const origins = servedOrigins(options.origins ?? [], address.port);
      const auth = await PasswordAuth.open({
        authFile: service.authFile,
        db: service.db,
        origins,
      });
      http = new AssistantHttp(
        servers,
        auth,
        new ChangeStreams(() => service.changeKey()),
        origins,
        `http://127.0.0.1:${address.port}`,
      );
      return http;
    } catch (error) {
      await Promise.all(
        servers.map((open) => new Promise((resolve) => open.close(resolve))),
      );
      throw error;
    }
  }

  async close(): Promise<void> {
    this.streams.closeAll();
    this.auth.close();
    await Promise.all(
      this.servers.map((server) => {
        server.closeAllConnections();
        return new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }),
    );
  }

  private async handle(
    service: AssistantService,
    options: HttpOptions,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    // The Host selects the origin: its session, CSRF scope, cookie and Origin check.
    const host = request.headers.host;
    let origin = host === undefined ? undefined : this.originByHost.get(host);
    if (!origin) {
      request.resume();
      response.writeHead(403, RESPONSE_HEADERS).end("Request denied");
      return;
    }
    // A proxy on this host may send a loopback Host and the public name in X-Forwarded-Host:
    // exactly one value naming a listed https origin selects that origin instead.
    const forwarded = request.headersDistinct["x-forwarded-host"];
    if (forwarded?.length === 1 && this.loopbackOrigins.has(origin)) {
      const named = this.originByHost.get(forwarded[0]!);
      if (named?.startsWith("https:")) origin = named;
    }
    const target = request.url ?? "/";
    if (
      !target.startsWith("/") ||
      target.startsWith("//") ||
      target.includes("\\") ||
      target.includes("#") ||
      /\p{Cc}/u.test(target)
    ) {
      request.resume();
      response.writeHead(400, RESPONSE_HEADERS).end("Request rejected");
      return;
    }
    const url = new URL(target, origin);
    const path = url.pathname,
      method = request.method;
    if (
      path
        .split("/")
        .slice(1)
        .some((part) => part && decodeSegment(part) === undefined)
    ) {
      request.resume();
      response.writeHead(404, RESPONSE_HEADERS).end("Not found");
      return;
    }
    if (!path.startsWith("/api/")) {
      await this.page(options.webDir, path, method, request, response);
      return;
    }
    const deny = (status: number, code: ApiErrorCode) => {
      request.resume();
      writeJson(response, status, apiError(code));
    };
    const route = this.route(path, method);
    if (!route) return deny(404, "not-found");
    if (method !== route.method) return deny(405, "method-not-allowed");
    try {
      if (request.headers.authorization !== undefined)
        await this.bearer(service, route, url, origin, request, response);
      else await this.browser(service, route, url, origin, request, response);
    } catch (error) {
      // A client that left mid-upload is owed no answer, and its reset is not cab's failure.
      if (request.destroyed && !request.complete) return;
      const { status, body } = failure(error, method);
      request.resume();
      writeJson(response, status, body);
    }
  }

  private route(
    path: string,
    method?: string,
  ):
    | {
        method: "GET" | "POST";
        kind:
          | "session"
          | "login"
          | "logout"
          | "logout-others"
          | "start"
          | "read"
          | "command"
          | "events";
        path: string;
        sessionOnly?: true;
        /** Records the asking credential, so a browser session cannot use it. */
        bearerOnly?: true;
      }
    | undefined {
    if (path === PUSH_KEY)
      return { method: "GET", kind: "read", path, sessionOnly: true };
    if (
      path === PUSH_SUBSCRIPTIONS ||
      path === PUSH_REVOKE ||
      path === PUSH_STATUS ||
      path === PUSH_LIST ||
      path === APP_ALERTS ||
      PUSH_REVOKE_ID.test(path)
    )
      return { method: "POST", kind: "command", path, sessionOnly: true };
    if (path === CHECK_INS || path === CREDENTIALS)
      return method === "POST"
        ? { method: "POST", kind: "command", path, sessionOnly: true }
        : { method: "GET", kind: "read", path, sessionOnly: true };
    if (
      path === HOST_CONNECT ||
      path === HOST_DISCONNECT ||
      CREDENTIAL_REVOKE.test(path) ||
      CREDENTIAL_APPS.test(path) ||
      CREDENTIAL_DELIVERY.test(path) ||
      REPLY_ACKNOWLEDGE.test(path)
    )
      return { method: "POST", kind: "command", path, sessionOnly: true };
    if (path === REPOSITORIES)
      return method === "POST"
        ? { method: "POST", kind: "command", path, sessionOnly: true }
        : { method: "GET", kind: "read", path };
    if (path === T3_THREADS)
      return { method: "GET", kind: "read", path, sessionOnly: true };
    if (REPOSITORY.test(path) || REPOSITORY_REMOVE.test(path))
      return { method: "POST", kind: "command", path, sessionOnly: true };
    if (path === REPOSITORY_TASKS)
      return method === "POST"
        ? { method: "POST", kind: "command", path, bearerOnly: true }
        : { method: "GET", kind: "read", path };
    if (path === REPOSITORY_TASK_NEW || REPOSITORY_TASK_BUTTON.test(path))
      return { method: "POST", kind: "command", path, sessionOnly: true };
    if (REPOSITORY_TASK_UPDATE.test(path) || REPOSITORY_TASK_MAY.test(path))
      return { method: "POST", kind: "command", path, bearerOnly: true };
    if (path === LOOKS)
      return method === "POST"
        ? { method: "POST", kind: "command", path, sessionOnly: true }
        : { method: "GET", kind: "read", path };
    if (path === DECISIONS)
      return method === "POST"
        ? { method: "POST", kind: "command", path, bearerOnly: true }
        : { method: "GET", kind: "read", path, bearerOnly: true };
    if (OUTSIDE_DECISION.test(path))
      return { method: "GET", kind: "read", path, bearerOnly: true };
    if (OUTSIDE_WITHDRAW.test(path) || OUTSIDE_UPDATE.test(path))
      return { method: "POST", kind: "command", path, bearerOnly: true };
    // Settling or hiding a question takes the operator: no credential may.
    if (DECISION.test(path) || THREAD_COMMAND.exec(path)?.[2] === "snooze")
      return { method: "POST", kind: "command", path, sessionOnly: true };
    if (path === "/api/session")
      return { method: "GET", kind: "session", path };
    if (path === assistantEventsPath)
      return { method: "GET", kind: "events", path };
    if (path === "/api/login") return { method: "POST", kind: "login", path };
    if (path === "/api/logout") return { method: "POST", kind: "logout", path };
    if (path === "/api/logout-others")
      return {
        method: "POST",
        kind: "logout-others",
        path,
        sessionOnly: true,
      };
    if (path === THREADS || MESSAGES.test(path))
      return { method: "POST", kind: "start", path };
    if (
      THREAD_COMMAND.test(path) ||
      PIN.test(path) ||
      LINKS.test(path) ||
      REVOKE.test(path) ||
      TASK_COMMAND.test(path) ||
      NEXT_STEP_CHOOSE.test(path)
    )
      return { method: "POST", kind: "command", path };
    if (path === WATCH_STARTERS) return { method: "GET", kind: "read", path };
    if (path === WATCH_FILE_PREVIEW || path === WATCH_FILE_IMPORT)
      return { method: "POST", kind: "command", path };
    if (path === WATCHES || WATCH.test(path))
      return method === "POST"
        ? { method: "POST", kind: "command", path }
        : { method: "GET", kind: "read", path };
    if (
      WATCH_REMOVE.test(path) ||
      WATCH_CANCEL.test(path) ||
      WATCH_LINKS.test(path) ||
      WATCH_REVOKE.test(path) ||
      WATCH_THREAD_LINK.test(path)
    )
      return { method: "POST", kind: "command", path };
    if (path === STANDING_INSTRUCTIONS)
      return { method: "GET", kind: "read", path };
    if (STANDING_INSTRUCTION_WITHDRAW.test(path))
      return { method: "POST", kind: "command", path };
    if (THREAD.test(path) || READS.has(path))
      return { method: "GET", kind: "read", path };
    return undefined;
  }

  /**
   * A GET read: one thread, the Inbox (or with `view=archived` or `view=snoozed`, those threads),
   * Today, a search (`q` only), the repositories, the T3 threads a lead may be (`project` only), the tasks of one (`repository` only), the watches or one watch, the push key, the daily looks, or
   * `credentialId`'s outside decisions (its list's filters) or one of them. No other query is
   * accepted.
   */
  private async read(
    service: AssistantService,
    path: string,
    query: URLSearchParams,
    credentialId?: string,
  ) {
    if (path === SEARCH) {
      const q = query.get("q")?.trim() ?? "";
      if (
        [...query].length !== 1 ||
        !q ||
        Array.from(q).length > assistantSearchQueryLimit
      )
        throw new ApiError(400, "invalid-input");
      return service.assistant.search(q, service.access());
    }
    if (path === DECISIONS) {
      const keys = [...query.keys()];
      if (new Set(keys).size !== keys.length)
        throw new ApiError(400, "invalid-input");
      return service.assistant.outsideDecisions(
        bearerId(credentialId),
        Object.fromEntries(query),
        service.access(),
      );
    }
    if (path === T3_THREADS) {
      const project = t3ProjectSchema.safeParse(query.get("project"));
      if ([...query].length !== 1 || !project.success)
        throw new ApiError(400, "invalid-input");
      return service.repositories.t3Threads(project.data, service.access());
    }
    if (path === REPOSITORY_TASKS) {
      const name = query.get("repository");
      if ([...query].length !== 1 || !name)
        throw new ApiError(400, "invalid-input");
      return service.repositories.read(
        name,
        service.access(),
        credentialId !== undefined,
      );
    }
    const view = query.get("view");
    const listed =
      path.endsWith("/inbox") &&
      [...query].length === 1 &&
      (view === "archived" || view === "snoozed")
        ? view
        : undefined;
    if ([...query].length && !listed) throw new ApiError(400, "invalid-input");
    if (path === REPOSITORIES)
      return service.repositories.list(service.access());
    if (path === LOOKS) return readLooks(service.db, service.assistant.now);
    if (path === CHECK_INS) return service.checkInSettings();
    if (path === CREDENTIALS)
      return assistantCredentialListResponseSchema.parse({
        apiVersion: assistantApiVersion,
        credentials: service.credentials.list(),
        hostConnections: await service.hostConnections(),
      });
    if (path === PUSH_KEY)
      return assistantPushKeyResponseSchema.parse({
        apiVersion: assistantApiVersion,
        publicKey: await service.attention.publicKey(),
      });
    const assistant = service.assistant,
      access = service.access();
    const outside = OUTSIDE_DECISION.exec(path);
    if (outside)
      return assistant.outsideDecision(
        decodeSegment(outside[1] ?? "") ?? "",
        bearerId(credentialId),
        access,
      );
    const thread = THREAD.exec(path);
    if (thread)
      return assistant.read(decodeSegment(thread[1] ?? "") ?? "", access);
    if (path === STANDING_INSTRUCTIONS)
      return service.standingInstructions.list(access);
    if (path === WATCHES) return service.watches.list(access);
    if (path === WATCH_STARTERS) return readStarters();
    const watch = WATCH.exec(path);
    if (watch)
      return service.watches.read(decodeSegment(watch[1] ?? "") ?? "", access);
    if (path.endsWith("/inbox"))
      return assistant.inbox(access, listed ?? "inbox");
    const configWarning = service.configWarning();
    return assistant
      .today(access)
      .then((today) => (configWarning ? { ...today, configWarning } : today));
  }

  /** Starts a thread, or adds a message to the thread a messages path names. */
  private started(
    service: AssistantService,
    path: string,
    body: unknown,
    authorized: () => void,
  ) {
    const thread = MESSAGES.exec(path);
    return thread
      ? service.assistant.followUp(
          decodeSegment(thread[1] ?? "") ?? "",
          body,
          service.access(),
          authorized,
        )
      : service.assistant.start(body, service.access(), authorized);
  }

  /**
   * Answers, dismisses or snoozes the decision a decision path names; archives, restores or
   * snoozes a thread; pins or unpins it; links or revokes a thread's context; moves a task; creates, edits, removes or links a
   * watch or cancels its occurrence; or makes a push endpoint active,
   * revokes it or reports whether it is active; or lists the active ones or revokes one by id; or answers the Mac app's poll for alerts; or records a look; or acknowledges a failed reply;
   * or connects or disconnects a coding agent on this host;
   * or adds, changes or removes a repository, or adds or updates one of its tasks;
   * or asks, updates or withdraws an outside decision for `credentialId`. `authorized` runs inside its write transaction. Returns the
   * status and body.
   */
  private async command(
    service: AssistantService,
    path: string,
    body: unknown,
    authorized: () => void,
    origin: string,
    credentialId?: string,
  ): Promise<{ status: number; body: unknown }> {
    const assistant = service.assistant,
      // A standing instruction records who gave or withdrew it: this credential, or the operator.
      access = {
        ...service.access(),
        ...(credentialId === undefined ? {} : { credentialId }),
      },
      segment = (part: string | undefined) => decodeSegment(part ?? "") ?? "";
    if (path === CHECK_INS)
      return { status: 200, body: await service.setCheckIns(body, authorized) };
    if (path === CREDENTIALS)
      return {
        status: 201,
        body: service.issueCredential(body, origin, authorized),
      };
    if (path === HOST_CONNECT || path === HOST_DISCONNECT)
      return {
        status: 200,
        body: await service.hostConnection(
          path === HOST_CONNECT ? "connect" : "disconnect",
          body,
          this.loopback,
          authorized,
        ),
      };
    const credentialApps = CREDENTIAL_APPS.exec(path);
    if (credentialApps)
      return {
        status: 200,
        body: service.setCredentialApps(
          segment(credentialApps[1]),
          body,
          authorized,
        ),
      };
    const credentialDelivery = CREDENTIAL_DELIVERY.exec(path);
    if (credentialDelivery)
      return {
        status: 200,
        body: service.setCredentialDelivery(
          segment(credentialDelivery[1]),
          body,
          authorized,
        ),
      };
    const credentialRevoke = CREDENTIAL_REVOKE.exec(path);
    if (credentialRevoke)
      return {
        status: 200,
        body: service.revokeCredential(
          segment(credentialRevoke[1]),
          body,
          authorized,
        ),
      };
    const replyAcknowledge = REPLY_ACKNOWLEDGE.exec(path);
    if (replyAcknowledge)
      return {
        status: 200,
        body: await assistant.acknowledgeReply(
          segment(replyAcknowledge[1]),
          access,
          authorized,
        ),
      };
    if (path === DECISIONS) {
      const asked = await assistant.askFromOutside(
        bearerId(credentialId),
        body,
        access,
        authorized,
      );
      return { status: asked.created ? 201 : 200, body: asked.response };
    }
    const outsideWithdraw = OUTSIDE_WITHDRAW.exec(path);
    if (outsideWithdraw)
      return {
        status: 200,
        body: await assistant.withdrawFromOutside(
          segment(outsideWithdraw[1]),
          bearerId(credentialId),
          body,
          access,
          authorized,
        ),
      };
    const outsideUpdate = OUTSIDE_UPDATE.exec(path);
    if (outsideUpdate)
      return {
        status: 200,
        body: await assistant.updateFromOutside(
          segment(outsideUpdate[1]),
          bearerId(credentialId),
          body,
          access,
          authorized,
        ),
      };
    const repositories = service.repositories;
    if (path === REPOSITORIES)
      return { status: 200, body: repositories.add(body, authorized) };
    const repository = REPOSITORY.exec(path);
    if (repository)
      return {
        status: 200,
        body: repositories.update(segment(repository[1]), body, authorized),
      };
    const repositoryRemove = REPOSITORY_REMOVE.exec(path);
    if (repositoryRemove)
      return {
        status: 200,
        body: repositories.remove(
          segment(repositoryRemove[1]),
          body,
          authorized,
        ),
      };
    if (path === REPOSITORY_TASKS) {
      const added = await repositories.addTask(
        bearerId(credentialId),
        body,
        access,
        authorized,
      );
      return { status: added.created ? 201 : 200, body: added.response };
    }
    if (path === REPOSITORY_TASK_NEW)
      return {
        status: 200,
        body: await repositories.startNew(body, access, authorized),
      };
    const button = REPOSITORY_TASK_BUTTON.exec(path);
    if (button)
      return {
        status: 200,
        body: await repositories[
          button[2] as "start" | "hold" | "release" | "stop" | "resume"
        ](segment(button[1]), body, access, authorized),
      };
    const mayI = REPOSITORY_TASK_MAY.exec(path);
    if (mayI)
      return {
        status: 200,
        body: repositories.may(segment(mayI[1]), body, authorized),
      };
    const taskUpdate = REPOSITORY_TASK_UPDATE.exec(path);
    if (taskUpdate)
      return {
        status: 200,
        body: await repositories.updateTask(
          segment(taskUpdate[1]),
          bearerId(credentialId),
          body,
          access,
          authorized,
        ),
      };
    const withdraw = STANDING_INSTRUCTION_WITHDRAW.exec(path);
    if (withdraw)
      return {
        status: 200,
        body: await service.standingInstructions.withdraw(
          segment(withdraw[1]),
          body,
          access,
          authorized,
        ),
      };
    const watches = service.watches;
    if (path === WATCH_FILE_PREVIEW)
      return {
        status: 200,
        body: previewWatchFile(
          body,
          service.config().network?.allowedDomains ?? [],
        ),
      };
    if (path === WATCH_FILE_IMPORT) {
      const imported = await watches.import(body, access, authorized);
      return { status: imported.created ? 201 : 200, body: imported.response };
    }
    if (path === WATCHES) {
      const created = await watches.create(body, access, authorized);
      return { status: created.created ? 201 : 200, body: created.response };
    }
    const watch = WATCH.exec(path);
    if (watch)
      return {
        status: 200,
        body: await watches.update(segment(watch[1]), body, access, authorized),
      };
    const remove = WATCH_REMOVE.exec(path);
    if (remove)
      return {
        status: 200,
        body: await watches.remove(
          segment(remove[1]),
          body,
          access,
          authorized,
        ),
      };
    const cancel = WATCH_CANCEL.exec(path);
    if (cancel)
      return {
        status: 200,
        body: await watches.cancel(
          segment(cancel[1]),
          segment(cancel[2]),
          body,
          access,
          authorized,
        ),
      };
    const watchLink = WATCH_LINKS.exec(path);
    if (watchLink) {
      const linked = await watches.link(
        segment(watchLink[1]),
        body,
        access,
        authorized,
      );
      return { status: linked.created ? 201 : 200, body: linked.response };
    }
    const watchRevoke = WATCH_REVOKE.exec(path);
    if (watchRevoke)
      return {
        status: 200,
        body: await watches.unlink(
          segment(watchRevoke[1]),
          segment(watchRevoke[2]),
          body,
          access,
          authorized,
        ),
      };
    const threadLink = WATCH_THREAD_LINK.exec(path);
    if (threadLink)
      return {
        status: 200,
        body: await watches.exclude(
          segment(threadLink[1]),
          segment(threadLink[2]),
          threadLink[3] === "revoke",
          body,
          access,
          authorized,
        ),
      };
    const link = LINKS.exec(path);
    if (link) {
      const linked = await assistant.link(
        segment(link[1]),
        body,
        access,
        authorized,
      );
      return { status: linked.created ? 201 : 200, body: linked.response };
    }
    const revoke = REVOKE.exec(path);
    if (revoke)
      return {
        status: 200,
        body: await assistant.unlink(
          segment(revoke[1]),
          segment(revoke[2]),
          body,
          access,
          authorized,
        ),
      };
    const task = TASK_COMMAND.exec(path);
    if (task)
      return {
        status: 200,
        body: await (task[3] === "stop"
          ? assistant.stopTask
          : assistant.moveTask
        ).call(
          assistant,
          segment(task[1]),
          segment(task[2]),
          body,
          access,
          authorized,
        ),
      };
    const choose = NEXT_STEP_CHOOSE.exec(path);
    if (choose)
      return {
        status: 200,
        body: await assistant.chooseNextStep(
          segment(choose[1]),
          segment(choose[2]),
          body,
          access,
          authorized,
        ),
      };
    const pin = PIN.exec(path);
    if (pin)
      return {
        status: 200,
        body: assistant.pin(segment(pin[1]), body, authorized),
      };
    const threadCommand = THREAD_COMMAND.exec(path);
    if (threadCommand)
      return {
        status: 200,
        body: await assistant.threadCommand(
          segment(threadCommand[1]),
          threadCommand[2] as "archive" | "restore" | "snooze",
          body,
          access,
          authorized,
        ),
      };
    if (path === PUSH_SUBSCRIPTIONS)
      return { status: 200, body: assistant.subscribe(body, authorized) };
    if (path === PUSH_REVOKE)
      return {
        status: 200,
        body: assistant.revokeSubscription(body, authorized),
      };
    if (path === PUSH_STATUS)
      return { status: 200, body: assistant.subscriptionStatus(body) };
    if (path === PUSH_LIST)
      return { status: 200, body: assistant.subscriptions(body) };
    if (path === APP_ALERTS)
      return {
        status: 200,
        body: service.attention.appAlerts(body, authorized),
      };
    const pushRevoke = PUSH_REVOKE_ID.exec(path);
    if (pushRevoke)
      return {
        status: 200,
        body: assistant.revokeSubscriptionById(
          segment(pushRevoke[1]),
          body,
          authorized,
        ),
      };
    if (path === LOOKS)
      return {
        status: 200,
        body: recordLook(service.db, assistant.now, body, authorized),
      };
    const [, id, action] = DECISION.exec(path) ?? [];
    return {
      status: 200,
      body: await (action === "answer"
        ? assistant.answer(segment(id), body, access, authorized)
        : action === "dismiss"
          ? assistant.dismiss(segment(id), body, access, authorized)
          : assistant.snoozeDecision(segment(id), body, access, authorized)),
    };
  }

  private bodyLimit(path: string) {
    if (path === WATCH_FILE_PREVIEW || path === WATCH_FILE_IMPORT)
      return WATCH_FILE_JSON_BYTES;
    return DECISION.exec(path)?.[2] === "answer"
      ? ANSWER_JSON_BYTES
      : // A form may take the whole question payload limit.
        path === DECISIONS || OUTSIDE_UPDATE.test(path)
        ? questionPayloadLimit + MAX_JSON_BYTES
        : MAX_JSON_BYTES;
  }

  /** A client with a bearer credential: `read` scope reads, `read-write` also writes; no cookie applies. */
  private async bearer(
    service: AssistantService,
    route: NonNullable<ReturnType<AssistantHttp["route"]>>,
    url: URL,
    origin: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const deny = (status: number, code: ApiErrorCode) => {
      request.resume();
      writeJson(response, status, apiError(code));
    };
    const token = /^Bearer ([^\s]+)$/.exec(
      String(request.headers.authorization),
    )?.[1];
    const verify = () =>
      token === undefined ? undefined : service.credentials.verify(token);
    const credential = verify();
    if (!credential) return deny(401, "credential-invalid");
    if (
      ["session", "login", "logout"].includes(route.kind) ||
      route.sessionOnly
    )
      return deny(403, "forbidden");
    if (route.kind === "events")
      return this.events(
        `credential:${credential.id}`,
        request,
        response,
        // Checked every tick: by id, so an open stream records no use.
        () => service.credentials.active(credential.id),
      );
    if (route.kind === "read") {
      // The read can outlast the credential; check it again whether the read returns or fails.
      const body = await this.read(
        service,
        route.path,
        url.searchParams,
        credential.id,
      ).finally(() => {
        if (!verify()) throw new ApiError(401, "credential-invalid");
      });
      writeJson(response, 200, body);
      return;
    }
    if (credential.scope !== "read-write")
      return deny(403, "insufficient-scope");
    const body = await readJson(request, this.bodyLimit(route.path));
    if (route.kind === "start") {
      // The body upload can outlast the credential; check it again, the last time inside the
      // write transaction.
      if (!verify()) return deny(401, "credential-invalid");
      let revoked = false;
      try {
        const started = await this.started(service, route.path, body, () => {
          revoked = !verify();
          if (revoked) throw new ApiError(401, "unauthenticated");
        });
        if (!verify()) return deny(401, "credential-invalid");
        writeJson(response, started.created ? 201 : 200, started.response);
      } catch (error) {
        if (!revoked) throw error;
        deny(401, "credential-invalid");
      }
      return;
    }
    // The body upload and the question read can outlast the credential.
    let revoked = false;
    try {
      const settled = await this.command(
        service,
        route.path,
        body,
        () => {
          revoked = !verify();
          if (revoked) throw new ApiError(401, "unauthenticated");
        },
        origin,
        credential.id,
      );
      if (!verify()) return deny(401, "credential-invalid");
      writeJson(response, settled.status, settled.body);
    } catch (error) {
      if (!revoked) throw error;
      deny(401, "credential-invalid");
    }
  }

  /** A browser: the session cookie of `origin`; every POST also needs that origin and the session's CSRF token. */
  private async browser(
    service: AssistantService,
    route: NonNullable<ReturnType<AssistantHttp["route"]>>,
    url: URL,
    origin: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const deny = (status: number, code: ApiErrorCode) => {
      request.resume();
      writeJson(response, status, apiError(code));
    };
    const secure = new URL(origin).protocol === "https:";
    const name = this.cookieNames.get(origin)!;
    const cookie = (id: string) =>
      `${name}=${id}; Path=/; Max-Age=${Math.floor(this.auth.absoluteTimeoutMs / 1_000)}; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
    const id = cookieId(request, name);
    const session = id ? this.auth.getSession(id, origin) : undefined;
    const current = (held: Session | undefined) => {
      const now = held && this.auth.getSession(held.id, origin);
      return !!now?.authenticated && now.csrfToken === held?.csrfToken;
    };
    if (route.kind === "session") {
      const shown = session ?? this.auth.createAnonymousSession(origin);
      writeJson(
        response,
        200,
        sessionSchema.parse({
          authenticated: shown.authenticated,
          csrfToken: shown.csrfToken,
        }),
        // Only a new session sets the cookie: echoing the request's could replace a newer one.
        shown === session ? {} : { "set-cookie": cookie(shown.id) },
      );
      return;
    }
    if (route.kind !== "login" && !session?.authenticated)
      return deny(401, "unauthenticated");
    if (route.bearerOnly) return deny(403, "forbidden");
    if (route.kind === "events" && session)
      return this.events(session.id, request, response, () => {
        // Checked every tick without refreshing the idle clock: a stream alone keeps no session.
        const now = this.auth.peekSession(session.id, origin);
        return !!now?.authenticated && now.csrfToken === session.csrfToken;
      });
    if (route.kind === "read") {
      // The read can outlast the session; check it again whether the read returns or fails.
      const body = await this.read(
        service,
        route.path,
        url.searchParams,
      ).finally(() => {
        if (!current(session)) throw new ApiError(401, "unauthenticated");
      });
      writeJson(response, 200, body);
      return;
    }
    if (
      !session ||
      request.headers.origin !== origin ||
      !this.auth.validateCsrf(
        session.id,
        String(request.headers["x-csrf-token"] ?? ""),
        origin,
      )
    )
      return deny(403, "forbidden");
    const body = await readJson(request, this.bodyLimit(route.path));
    if (route.kind === "login") {
      const input = z
        .object({ password: z.string().max(8192) })
        .strict()
        .parse(body);
      if (session.authenticated) return deny(403, "forbidden");
      const signedIn = await this.auth.authenticate(
        session.id,
        input.password,
        origin,
      );
      if (!signedIn) return deny(401, "unauthenticated");
      writeJson(
        response,
        200,
        sessionSchema.parse({
          authenticated: true,
          csrfToken: signedIn.csrfToken,
        }),
        { "set-cookie": cookie(signedIn.id) },
      );
      return;
    }
    if (!current(session)) return deny(401, "unauthenticated");
    if (route.kind === "logout") {
      z.object({}).strict().parse(body);
      this.auth.logout(session.id, origin);
      this.streams.closeOwner(session.id);
      // The cookie stays: clearing it would also clear one a sign-in set while this request
      // was in flight. A cookie naming the ended session authenticates nothing.
      writeJson(response, 200, { authenticated: false });
      return;
    }
    if (route.kind === "logout-others") {
      z.object({}).strict().parse(body);
      // Their open change streams end on the next tick, which finds no session.
      this.auth.logoutOthers(session.id, origin);
      writeJson(
        response,
        200,
        sessionSchema.parse({
          authenticated: true,
          csrfToken: session.csrfToken,
        }),
      );
      return;
    }
    if (route.kind === "start") {
      const started = await this.started(service, route.path, body, () => {
        if (!current(session)) throw new ApiError(401, "unauthenticated");
      });
      // The session is checked again after the write, so a 401 can follow a recorded start.
      if (!current(session)) return deny(401, "unauthenticated");
      writeJson(response, started.created ? 201 : 200, started.response);
      return;
    }
    const settled = await this.command(
      service,
      route.path,
      body,
      () => {
        if (!current(session)) throw new ApiError(401, "unauthenticated");
      },
      origin,
    );
    if (!current(session)) return deny(401, "unauthenticated");
    writeJson(response, settled.status, settled.body);
  }

  /** Opens a change stream for the session or credential `owner`, within the stream limits. */
  private events(
    owner: string,
    request: IncomingMessage,
    response: ServerResponse,
    current: () => boolean,
  ): void {
    request.resume();
    if (this.streams.admits(owner))
      this.streams.open(owner, response, RESPONSE_HEADERS, current);
    else writeJson(response, 503, apiError("unavailable"));
  }

  /** The web app: built assets, and the app's page for every other GET. */
  private async page(
    webDir: string,
    path: string,
    method: string | undefined,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    request.resume();
    if (method !== "GET" && method !== "HEAD") {
      writeJson(response, 405, apiError("method-not-allowed"));
      return;
    }
    const asset = path.startsWith("/assets/") || path === "/favicon.svg";
    const served = asset || path === WORKER || HOME_SCREEN_FILES.has(path);
    const file = normalize(join(webDir, served ? path : "index.html"));
    if (!file.startsWith(normalize(webDir) + sep)) {
      response.writeHead(404, RESPONSE_HEADERS).end("Not found");
      return;
    }
    let body: Buffer;
    try {
      body = await readFile(file);
    } catch {
      response.writeHead(404, RESPONSE_HEADERS).end("Not found");
      return;
    }
    response.writeHead(served || PAGE.test(path) ? 200 : 404, {
      ...RESPONSE_HEADERS,
      "content-type":
        CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
      ...(asset
        ? { "cache-control": "public, max-age=31536000, immutable" }
        : {}),
    });
    response.end(method === "HEAD" ? undefined : body);
  }
}
