import {
  lanOrigins,
  type OperatorNetworkSettings,
} from "../../src/operator/network-access.js";
import type { ReadinessResult } from "../../src/operator/readiness.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { Browser } from "playwright";
import { DeliveryStore } from "../../src/core/delivery.js";
import type { ExecutionHarness } from "../../src/core/execution-runtime.js";
import {
  claudePolicyLimits,
  claudeTemporaryBase,
} from "../../src/standalone/claude.js";
import type {
  Runtime,
  RuntimeToolCall,
  RuntimeToolDefinition,
  RuntimeTurnPolicy,
  RuntimeTurnSettings,
  RuntimeToolResult,
} from "../../src/standalone/codex.js";
import { LocalOperatorHttp } from "../../src/standalone/operator.js";
import { OperatorApi } from "../../src/standalone/operator-api.js";
import {
  OperatorPush,
  type OperatorPushOptions,
} from "../../src/standalone/operator-push.js";
import { serviceReadiness } from "../../src/standalone/readiness.js";
import { OperatorAuth } from "../../src/standalone/operator-auth.js";
import type { OperatorSetupSeams } from "../../src/standalone/operator-setup.js";
import {
  OperatorWebBoundary,
  OperatorWebBundle,
} from "../../src/standalone/operator-web.js";
import {
  type RuntimeSpawnContext,
  StandaloneService,
  type StandaloneServiceOptions,
} from "../../src/standalone/service.js";
import { killBrowser } from "./browser-diagnostics.js";
import { tmpdir } from "./temp.js";
import {
  FixtureLifecycle,
  FixtureStartupError,
  type FixtureLifecycleOptions,
  type FixtureStep,
  fixtureStepCompleted,
  fixtureStepPending,
  throwFixtureCleanup,
} from "./fixture-lifecycle.js";

const operatorFixtureThreadSequence = new WeakMap<
  OperatorFixtureRuntime,
  number
>();
export class OperatorFixtureRuntime implements Runtime {
  turns = 0;
  prompts: string[] = [];
  /** The per-turn policy each startTurn received, undefined when none. */
  policies: Array<RuntimeTurnPolicy | undefined> = [];
  private outcomes = new Map<string, (value: "completed" | "failed") => void>();
  private tool:
    | ((call: RuntimeToolCall) => Promise<RuntimeToolResult>)
    | undefined;
  private failureListener: ((error: Error) => void) | undefined;
  loginVerifications = 0;
  async start() {}
  /** The Codex login check reuses this on the running runtime; no model turn. */
  async verifyLoginAndPolicy() {
    this.loginVerifications += 1;
  }
  async stop() {
    for (const done of this.outcomes.values()) done("completed");
  }
  async startThread(
    _workspace: string,
    _tools?: readonly RuntimeToolDefinition[],
  ) {
    const sequence = (operatorFixtureThreadSequence.get(this) ?? 0) + 1;
    operatorFixtureThreadSequence.set(this, sequence);
    return sequence === 1 ? "fixture-thread" : `fixture-thread-${sequence}`;
  }
  async resumeThread() {}
  async startTurn(
    _thread: string,
    _workspace: string,
    prompt: string,
    _settings?: RuntimeTurnSettings,
    policy?: RuntimeTurnPolicy,
  ) {
    if (prompt) this.prompts.push(prompt);
    this.policies.push(policy);
    return `fixture-turn-${++this.turns}`;
  }
  async interruptTurn(_thread: string, _turn: string) {}
  waitForTurn(_thread: string, turn: string): Promise<"completed" | "failed"> {
    return new Promise((done) => this.outcomes.set(turn, done));
  }
  onUnexpectedRequest() {}
  onFailure(listener: (error: Error) => void) {
    this.failureListener = listener;
  }
  crash() {
    this.failureListener?.(new Error("Fixture runtime lost"));
  }
  onToolCall(listener: (call: RuntimeToolCall) => Promise<RuntimeToolResult>) {
    this.tool = listener;
  }
  callTool(call: RuntimeToolCall) {
    if (!this.tool) throw Error("Fixture listener unavailable");
    return this.tool(call);
  }
  complete(turn: number) {
    this.outcomes.get(`fixture-turn-${turn}`)?.("completed");
  }
  fail(turn: number) {
    this.outcomes.get(`fixture-turn-${turn}`)?.("failed");
  }
  hasPending(turn: number) {
    return this.outcomes.has(`fixture-turn-${turn}`);
  }
}

import type { GitHubReaderFactory } from "../../src/standalone/github-sync.js";

interface OwnedWeb {
  id: number;
  probe: Server;
  probeClosed: boolean;
  auth?: OperatorAuth;
  http?: LocalOperatorHttp;
  starting: boolean;
  startSteps: FixtureStep[];
  closeSteps: Map<string, FixtureStep>;
}

/** Browser push for a fixture web listener; ticks are manual unless an interval is given. */
export type FixturePushOptions = Partial<
  Pick<
    OperatorPushOptions,
    "transport" | "clock" | "intervalMs" | "timeoutMs" | "readInbox"
  >
>;

export interface OperatorFixture<R extends Runtime> {
  directory: string;
  readonly runtime: R;
  readonly service: StandaloneService;
  reopen(): Promise<void>;
  lifecycle: FixtureLifecycle;
  seedPersistedState(seed: (db: DatabaseSync) => void): void;
  advanceClock(ms: number): void;
  startWeb(
    controlPaths?: readonly string[],
    setup?: OperatorSetupSeams,
    push?: FixturePushOptions,
    readReadiness?: () => Promise<ReadinessResult>,
    lan?: NonNullable<OperatorNetworkSettings["lan"]> & {
      port?: number;
      authOrigin?: string;
    },
  ): Promise<{
    origin: string;
    lanOrigin?: string;
    lanOrigins?: string[];
    password: string;
    auth: OperatorAuth;
    http: LocalOperatorHttp;
    push: OperatorPush;
    close(): Promise<void>;
  }>;
  removeDirectoryAfterServiceStop(): Promise<void>;
  close(
    browser?: Browser,
    primaryFailure?: unknown,
    preserveDirectory?: boolean,
  ): Promise<void>;
}

/** A Codex fake that reports its supported models, as App Server `model/list` does. */
export class CodexShapedFixtureRuntime extends OperatorFixtureRuntime {
  supportedSettings(): Record<string, string[]> | undefined {
    return {
      default: ["low", "high"],
      "m-default": ["low", "high"],
      "m-alt": ["medium"],
    };
  }
}

/** A Claude-shaped fake: the optional seams the operator UI reads, no SDK. */
export class ClaudeShapedFixtureRuntime extends OperatorFixtureRuntime {
  readonly harness = "claude" as const;
  supportedSettings(): Record<string, string[]> | undefined {
    return { default: ["low", "high"], sonnet: ["high"] };
  }
  effectivePolicy(workspace: string) {
    return {
      writableRoots: [workspace, claudeTemporaryBase(workspace)],
      sharedWriteRoots: [] as string[],
      network: "denied" as const,
      fileToolConfinement: "hook" as const,
      limits: [...claudePolicyLimits],
    };
  }
}

export function createOperatorFixture<R extends Runtime>(
  readerFactory: GitHubReaderFactory | undefined,
  delivery: StandaloneServiceOptions["delivery"] | undefined,
  lifecycleOptions: FixtureLifecycleOptions,
  runtimeFactory: (
    context: RuntimeSpawnContext,
    harness: ExecutionHarness,
  ) => R,
  serviceOptions?: StandaloneServiceOptions,
): Promise<OperatorFixture<R>>;
export function createOperatorFixture(
  readerFactory?: GitHubReaderFactory,
  delivery?: StandaloneServiceOptions["delivery"],
  lifecycleOptions?: FixtureLifecycleOptions,
  runtimeFactory?: undefined,
  serviceOptions?: StandaloneServiceOptions,
): Promise<OperatorFixture<OperatorFixtureRuntime>>;
export async function createOperatorFixture<
  R extends Runtime = OperatorFixtureRuntime,
>(
  readerFactory?: GitHubReaderFactory,
  delivery?: StandaloneServiceOptions["delivery"],
  lifecycleOptions: FixtureLifecycleOptions = {},
  runtimeFactory?: (
    context: RuntimeSpawnContext,
    harness: ExecutionHarness,
  ) => R,
  serviceOptions: StandaloneServiceOptions = {},
): Promise<OperatorFixture<R>> {
  const lifecycle = new FixtureLifecycle(lifecycleOptions);
  const fixtureDeadline = performance.now() + lifecycle.startupTimeoutMs;
  // Set once the service is up. The first web start excludes the caller's time since then
  // (seeding), which is not startup work, so a heavy seed cannot leave its probe a sliver.
  let startedAt: number | undefined;
  const startupSteps: FixtureStep[] = [];
  let directory = "";
  const directoryOwner = {
    get directory() {
      return directory;
    },
    lifecycle,
    async close(primaryFailure?: unknown) {
      const step = startupSteps.some(fixtureStepPending)
        ? lifecycle.skip("directory.remove")
        : await lifecycle.attempt(
            "directory.remove",
            "cleanup",
            async () => {
              if (directory)
                await rm(directory, { recursive: true, force: true });
            },
            lifecycle.cleanupTimeoutMs,
          );
      throwFixtureCleanup([step], primaryFailure);
    },
  };
  try {
    await lifecycle.start(
      "directory.create",
      async () => {
        directory = await mkdtemp(join(tmpdir(), "cab-ui02-"));
      },
      fixtureDeadline,
      startupSteps,
    );
  } catch (error) {
    try {
      await directoryOwner.close(error);
    } catch (failure) {
      throw Object.assign(
        failure instanceof Error ? failure : Error(String(failure)),
        { fixture: directoryOwner },
      );
    }
    throw Object.assign(error instanceof Error ? error : Error(String(error)), {
      fixture: directoryOwner,
    });
  }
  let runtime: R | undefined;
  // One per harness, so a service running both starts two runtimes.
  const defaultRuntimes = new Map<ExecutionHarness, OperatorFixtureRuntime>();
  const makeService = () =>
    new StandaloneService(
      join(directory, "data"),
      (context, harness) => {
        let currentRuntime: R;
        if (runtimeFactory) currentRuntime = runtimeFactory(context, harness);
        else {
          const existing =
            defaultRuntimes.get(harness) ?? new OperatorFixtureRuntime();
          defaultRuntimes.set(harness, existing);
          currentRuntime = existing as unknown as R;
        }
        // `fixture.runtime` stays the default (Codex) harness's runtime.
        if (harness === "codex") runtime = currentRuntime;
        return currentRuntime;
      },
      undefined,
      {
        ...serviceOptions,
        // Fake turns never report, so a planned stop would otherwise wait out the default window.
        supervisor: { shutdownWaitMs: 50, ...serviceOptions.supervisor },
        ghExecutable:
          serviceOptions.ghExecutable ?? join(directory, "no-gh", "gh"),
        glabExecutable:
          serviceOptions.glabExecutable ?? join(directory, "no-glab", "glab"),
        power: serviceOptions.power ?? { enabled: false },
        ...(delivery ? { delivery } : {}),
        ...(readerFactory
          ? {
              issueTrackers: {
                ...serviceOptions.issueTrackers,
                readerFactories: {
                  ...serviceOptions.issueTrackers?.readerFactories,
                  github: readerFactory,
                },
              },
            }
          : {}),
      },
    );
  let service = makeService();
  const listeners = new Map<number, OwnedWeb>();
  let listenerSequence = 0;
  let ownedBrowser: Browser | undefined;
  let browserStep: FixtureStep | undefined;
  let serviceStep: FixtureStep | undefined;
  let directoryStep: FixtureStep | undefined;
  let initialized = false;
  let now = Date.now();
  const cleanupOperation = async (
    name: string,
    operation: () => Promise<void>,
    previous?: FixtureStep,
  ) =>
    previous && fixtureStepCompleted(previous)
      ? previous
      : lifecycle.attempt(
          name,
          "cleanup",
          operation,
          lifecycle.cleanupTimeoutMs,
        );
  const closeWeb = async (web: OwnedWeb, clientsClosed: boolean) => {
    const steps: FixtureStep[] = [];
    const pending = web.starting || web.startSteps.some(fixtureStepPending);
    const attempt = async (
      name: string,
      operation: () => Promise<void>,
      safe: boolean,
    ) => {
      const step = safe
        ? await cleanupOperation(name, operation, web.closeSteps.get(name))
        : lifecycle.skip(name);
      if (safe) web.closeSteps.set(name, step);
      steps.push(step);
      return fixtureStepCompleted(step);
    };
    if (pending) steps.push(lifecycle.skip(`web-${web.id}.cleanup`));
    const safe = clientsClosed && !pending;
    if (!web.probeClosed)
      await attempt(
        `probe-${web.id}.close`,
        async () => {
          if (web.probe.listening)
            await new Promise<void>((resolve, reject) =>
              web.probe.close((error) => (error ? reject(error) : resolve())),
            );
          web.probeClosed = true;
        },
        safe,
      );
    const { http, auth } = web;
    const listenerClosed = http
      ? await attempt(`listener-${web.id}.close`, () => http.stop(), safe)
      : safe;
    if (auth)
      await attempt(
        `auth-${web.id}.close`,
        async () => auth.close(),
        listenerClosed,
      );
    if (!pending && steps.every(fixtureStepCompleted)) listeners.delete(web.id);
    return steps;
  };
  const fixture: OperatorFixture<R> = {
    directory,
    get runtime() {
      if (!runtime) throw Error("Fixture runtime unavailable");
      return runtime;
    },
    get service() {
      return service;
    },
    async reopen() {
      if (listeners.size)
        throw Error("Close web clients/listeners before reopening");
      if (service.list().some((i) => i.state === "running"))
        throw Error("Settle active work before reopening");
      await service.stop();
      runtime = undefined;
      defaultRuntimes.clear();
      service = makeService();
      await service.start();
    },
    lifecycle,
    seedPersistedState(seed: (db: DatabaseSync) => void) {
      const db = new DatabaseSync(join(directory, "data", "standalone.sqlite"));
      try {
        seed(db);
      } finally {
        db.close();
      }
    },
    advanceClock(ms: number) {
      now += ms;
    },
    async startWeb(
      controlPaths: readonly string[] = [directory],
      setup?: OperatorSetupSeams,
      pushOptions?: FixturePushOptions,
      readReadiness?: () => Promise<ReadinessResult>,
      lan?: NonNullable<OperatorNetworkSettings["lan"]> & {
        port?: number;
        authOrigin?: string;
      },
    ) {
      const id = ++listenerSequence;
      const owned: OwnedWeb = {
        id,
        // Only reserves a port. A stray client of another process that reaches it (observed under
        // concurrent load) would otherwise hold server.close() open until the cleanup deadline.
        probe: createServer((socket) => socket.destroy()),
        probeClosed: false,
        starting: true,
        startSteps: [],
        closeSteps: new Map(),
      };
      listeners.set(id, owned);
      const deadline =
        id === 1
          ? fixtureDeadline + (startedAt ? performance.now() - startedAt : 0)
          : performance.now() + lifecycle.startupTimeoutMs;
      const start = (name: string, operation: () => Promise<void>) =>
        lifecycle.start(name, operation, deadline, owned.startSteps);
      try {
        const probe = owned.probe;
        await start(
          `probe-${id}.start`,
          () =>
            new Promise<void>((resolve, reject) => {
              probe.once("error", reject);
              probe.listen(lan?.port ?? 0, "127.0.0.1", resolve);
            }),
        );
        const address = probe.address();
        if (!address || typeof address === "string")
          throw Error("Fixture port unavailable");
        const port = address.port;
        await start(
          `probe-${id}.close`,
          () =>
            new Promise<void>((resolve, reject) =>
              probe.close((e) => (e ? reject(e) : resolve())),
            ),
        );
        owned.probeClosed = true;
        const origin = `http://127.0.0.1:${port}`,
          password = "fixture operator password",
          authFile = join(directory, "operator.auth");
        if (!initialized) {
          await start(`auth-${id}.initialize`, async () => {
            await OperatorAuth.initialize(authFile, password);
            initialized = true;
          });
        }
        await start(`auth-${id}.open`, async () => {
          owned.auth = await OperatorAuth.open({
            authFile,
            origin: lan?.authOrigin ?? origin,
            now: () => now,
            idleTimeoutMs: 1000 * 60,
            absoluteTimeoutMs: 1000 * 60 * 5,
          });
        });
        const auth = owned.auth;
        if (!auth) throw Error("Fixture authentication unavailable");

        let bundle!: OperatorWebBundle;
        await start(`bundle-${id}.open`, async () => {
          bundle = await OperatorWebBundle.open(
            fileURLToPath(new URL("../../operator", import.meta.url)),
          );
        });
        const api = new OperatorApi(
          service,
          controlPaths,
          undefined,
          readerFactory,
          {
            ...setup,
            // Fixtures never run the host's real gh unless a test provides one.
            ghExecutable: setup?.ghExecutable ?? join(directory, "no-gh", "gh"),
            glabExecutable:
              setup?.glabExecutable ?? join(directory, "no-glab", "glab"),
          },
          () => (readReadiness ? readReadiness() : readiness.read()),
        );
        const readiness = serviceReadiness(service, api, {
          dataDir: join(directory, "data"),
          authFile,
        });
        // Like the operator command, every listener has push; ticks are manual unless asked.
        const push = await OperatorPush.open({
          intervalMs: null,
          readInbox: (query) => api.readInbox(query),
          ...pushOptions,
          store: service.operatorPush(),
          keyFile: join(directory, "operator-push-vapid.json"),
        });
        const http = new LocalOperatorHttp(auth, {
          ...(lan
            ? {
                lan: {
                  address: lan.address,
                  ...(lan.origin === undefined ? {} : { origin: lan.origin }),
                  ...(lan.origins === undefined
                    ? {}
                    : { origins: lan.origins }),
                },
              }
            : {}),
          credentials: service.operatorCredentials(),
          push,
          changes: service.taskChanges(),
          web: new OperatorWebBoundary(bundle, api, {
            read: () => (readReadiness ? readReadiness() : readiness.read()),
            claudeToken: () => readiness.claudeToken(),
          }),
        });
        owned.http = http;
        await start(`listener-${id}.start`, async () => {
          await http.start(port);
        });
        const close = async () => {
          throwFixtureCleanup(
            await closeWeb(
              owned,
              !ownedBrowser || fixtureStepCompleted(browserStep),
            ),
          );
        };
        return {
          origin,
          ...(lan
            ? {
                lanOrigin: lanOrigins(lan, port)[0]!,
                lanOrigins: lanOrigins(lan, port),
              }
            : {}),
          password,
          auth,
          http,
          push,
          close,
        };
      } finally {
        owned.starting = false;
      }
    },
    async close(
      browser?: Browser,
      primaryFailure?: unknown,
      preserveDirectory = false,
    ) {
      // Clients must close before server.close waits for their connections.
      const steps: FixtureStep[] = [];
      let clientsClosed = true;
      if (browser && browser !== ownedBrowser) {
        if (ownedBrowser && !fixtureStepCompleted(browserStep))
          throwFixtureCleanup(
            [lifecycle.skip("browser.replace")],
            primaryFailure,
          );
        ownedBrowser = browser;
        browserStep = undefined;
      }
      if (ownedBrowser) {
        const client = ownedBrowser;
        const step =
          browserStep && fixtureStepCompleted(browserStep)
            ? browserStep
            : await lifecycle.attempt(
                "browser.close",
                "cleanup",
                () => client.close(),
                lifecycle.cleanupTimeoutMs,
              );
        browserStep = step;
        steps.push(step);
        if (!fixtureStepCompleted(step)) {
          const killed = await lifecycle.attempt(
            "browser.kill",
            "cleanup",
            () => killBrowser(client),
            lifecycle.cleanupTimeoutMs,
          );
          steps.push(killed);
          if (fixtureStepCompleted(killed)) browserStep = killed;
        }
        clientsClosed = fixtureStepCompleted(browserStep);
      }
      let listenersClosed = clientsClosed;
      for (const listener of listeners.values()) {
        const listenerSteps = await closeWeb(listener, clientsClosed);
        steps.push(...listenerSteps);
        if (listenerSteps.some((step) => !fixtureStepCompleted(step)))
          listenersClosed = false;
      }
      const stopped =
        listenersClosed && !startupSteps.some(fixtureStepPending)
          ? await cleanupOperation(
              "service.stop",
              () => service.stop(),
              serviceStep,
            )
          : lifecycle.skip("service.stop");
      if (stopped.status !== "dependency-skipped") serviceStep = stopped;
      steps.push(stopped);
      const removed = preserveDirectory
        ? lifecycle.skip("directory.remove")
        : fixtureStepCompleted(stopped)
          ? await cleanupOperation(
              "directory.remove",
              () => rm(directory, { recursive: true, force: true }),
              directoryStep,
            )
          : lifecycle.skip("directory.remove");
      if (removed.status !== "dependency-skipped") directoryStep = removed;
      steps.push(removed);
      throwFixtureCleanup(
        preserveDirectory ? steps.filter((step) => step !== removed) : steps,
        primaryFailure,
      );
    },
    async removeDirectoryAfterServiceStop() {
      if (!fixtureStepCompleted(serviceStep))
        throw new Error(
          "Fixture service must be stopped before directory removal",
        );
      const removed = await cleanupOperation(
        "directory.remove",
        () => rm(directory, { recursive: true, force: true }),
        directoryStep,
      );
      if (removed.status !== "dependency-skipped") directoryStep = removed;
      throwFixtureCleanup([removed]);
    },
  };
  // The browser's Origin must match the auth origin, so the port is picked before the
  // listener binds and another process can take it in between: pick again, up to 3 times.
  const startWebOnce = fixture.startWeb;
  fixture.startWeb = async (...args) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await startWebOnce(...args);
      } catch (error) {
        const id = /^listener-(\d+)\.start$/.exec(
          error instanceof FixtureStartupError ? error.step.name : "",
        )?.[1];
        const taken =
          (error as { cause?: { code?: unknown } }).cause?.code ===
          "EADDRINUSE";
        const web = id ? listeners.get(Number(id)) : undefined;
        if (!taken || !web || attempt >= 3) throw error;
        throwFixtureCleanup(await closeWeb(web, true), error);
      }
    }
  };
  try {
    await lifecycle.start(
      "service.start",
      () => service.start(),
      fixtureDeadline,
      startupSteps,
    );
    startedAt = performance.now();
  } catch (error) {
    try {
      await fixture.close(
        undefined,
        error,
        lifecycleOptions.preserveDirectoryOnStartupFailure ?? false,
      );
    } catch (failure) {
      throw Object.assign(
        failure instanceof Error ? failure : Error(String(failure)),
        { fixture },
      );
    }
    throw Object.assign(error instanceof Error ? error : Error(String(error)), {
      fixture,
    });
  }
  return fixture;
}

export function seedOperatorRecovery(
  f: Awaited<ReturnType<typeof createOperatorFixture>>,
  ids: { taskId: string; assignmentId: string; projectId: string },
  count = 21,
) {
  f.seedPersistedState((db) => {
    for (let i = 0; i < count; i++) {
      const workId = `recovery-generation-${i + 1}`;
      db.prepare(
        "INSERT INTO execution_intents (id,workId,prompt,workspace,state,reason,threadId,turnId,accountType,sandbox,approval) VALUES (?,?,'PRIVATE RECOVERY PROMPT','/PRIVATE/RECOVERY/PATH',?,'PRIVATE RECOVERY REASON','PRIVATE THREAD','PRIVATE TURN','chatgpt','workspaceWrite','never')",
      ).run(randomUUID(), workId, i === 0 ? "held" : "completed");
      db.prepare(
        "INSERT INTO execution_recovery_identities (workId,workRevision,requestSequence,processId,processStartedAt,bootId,threadId,turnId) VALUES (?,1,?,'PRIVATE PROCESS','PRIVATE START','PRIVATE BOOT','PRIVATE THREAD','PRIVATE TURN')",
      ).run(workId, i + 1);
      db.prepare(
        "INSERT INTO task_execution_bindings (workId,taskId,assignmentId,assignmentVersion,instructionsRevision,profileRevision,conversationRevision) VALUES (?,?,?,1,1,1,1)",
      ).run(workId, ids.taskId, ids.assignmentId);
      db.prepare(
        "INSERT INTO execution_recovery_observations (id,workId,kind,reason,recordedAt) VALUES (?,?,?,'PRIVATE OBSERVATION REASON',?)",
      ).run(
        `observation-${i}`,
        workId,
        i === 0 ? "unknown" : "exact-terminal-completed",
        i,
      );
      if (i === 0) {
        db.prepare(
          "INSERT INTO task_writer_admissions (workId,workspace) VALUES (?,'/PRIVATE/RECOVERY/PATH')",
        ).run(workId);
        db.prepare(
          "INSERT INTO execution_capacity_reservations (workId,projectId) VALUES (?,?)",
        ).run(workId, ids.projectId);
      }
      if (i === count - 1)
        db.prepare(
          "INSERT INTO execution_recovery_receipts (id,workId,workRevision,requestSequence,threadId,turnId,processId,processStartedAt,bootId,terminationMethod,terminationVerifiedAt,effectsState,workspaceDisposition,createdAt) VALUES ('newer-receipt',?,1,?,'PRIVATE THREAD','PRIVATE TURN','PRIVATE PROCESS','PRIVATE START','PRIVATE BOOT','mac-pid-absent-same-boot','PRIVATE TIME','settled','preserved',1)",
        ).run(workId, i + 1);
    }
    db.prepare(
      "INSERT INTO task_writer_holds (taskId,reason,holdKind) VALUES (?,'Task stopped','operator-stop')",
    ).run(ids.taskId);
  });
}

// A registered synthetic PR makes the retained settlement controls observable.
// No runtime admission or provider call occurs in this read-only fixture.
export function seedOperatorDelivery(
  f: Awaited<ReturnType<typeof createOperatorFixture>>,
  ids: { projectId: string; taskId: string; assignmentId: string },
) {
  const d = f.service.domain(),
    assignment = d.assignment(ids.assignmentId),
    task = d.task(ids.taskId),
    workId = "ui06-bound-delivery-work";
  const caller = {
    ...ids,
    taskVersion: Number(task.version),
    assignmentVersion: Number(assignment.version),
    workId,
    workRevision: 1,
    conversationRevision: 1,
  };
  f.seedPersistedState((db) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        "INSERT INTO execution_intents(id,workId,prompt,workspace,state,reason,threadId,turnId,accountType,sandbox,approval) VALUES (?,?,'fixture','fixture','completed',NULL,'fixture-thread','fixture-turn','chatgpt','workspaceWrite','never')",
      ).run(randomUUID(), workId);
      db.prepare(
        "INSERT INTO task_execution_bindings(workId,taskId,assignmentId,assignmentVersion,instructionsRevision,profileRevision,conversationRevision) VALUES (?,?,?,?,?,?,?)",
      ).run(
        workId,
        ids.taskId,
        ids.assignmentId,
        caller.assignmentVersion,
        Number(assignment.instructionsRevision),
        Number(assignment.profileRevision),
        caller.conversationRevision,
      );
      const binding = new DeliveryStore(db).registerPrWithinTransaction(
        caller,
        {
          repositoryId: "R1",
          nodeId: "P7",
          number: 7,
          baseRef: "main",
          headRef: "cb/change",
          headSha: "1".repeat(40),
          baseSha: "2".repeat(40),
          state: "OPEN",
          draft: false,
          merged: false,
          reviewDecision: null,
          checks: [],
          closedIssueNodeIds: [],
          mergeBlockers: [],
          allowedMethods: ["squash"],
        },
        ids.assignmentId,
      );
      db.exec("COMMIT");
      return binding;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
  return caller;
}
