import { childProcessEnvironment } from "../core/child-environment.js";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { isDeepStrictEqual, promisify } from "node:util";
import type { PowerEventCursor } from "./state.js";
import type { ExecutionState } from "./state.js";

export interface PowerEvent {
  cursor: PowerEventCursor;
  previousCursor: PowerEventCursor | null;
  transition: "sleep" | "wake";
}

export interface PowerEventBatch {
  complete: boolean;
  fromCursor: PowerEventCursor | null;
  cursor: PowerEventCursor | null;
  events: PowerEvent[];
  /** Set by a source on a complete read: a cursor for when the read began. */
  readStartCursor?: PowerEventCursor;
}

/** Asynchronous sleep/wake signals from a running listener. */
export interface PowerSignalListener {
  transition(kind: "sleep" | "wake"): void;
  /** The listener stopped working; no further signals arrive until it restarts. */
  failure(reason: string): void;
}

export interface PowerEventSource {
  readSince(cursor: PowerEventCursor | null): Promise<PowerEventBatch>;
  /** Wall-clock ms of the latest sleep or wake since boot (0 for none); throws when unknown. */
  lastSleepOrWakeAt?(): Promise<number>;
  /**
   * Starts the sleep/wake listener; resolves once it is subscribed and rejects
   * with the reason it is not. A source with `start` reports every later failure.
   */
  start?(signals: PowerSignalListener): Promise<void>;
  stop?(): Promise<void>;
}

export type PowerLogReader = (
  command: string,
  args: string[],
  options: { timeoutMs: number; idleTimeoutMs: number; maxLineBytes: number },
) => AsyncIterable<string>;

/** A power-log read killed for making no output progress or for running too long. */
export class PowerLogReadTimeout extends Error {
  constructor(readonly kind: "idle" | "total") {
    super(`Power-log read timed out (${kind})`);
    this.name = "PowerLogReadTimeout";
  }
}

const pmsetTimeCursor = /^pmset-time:(\d+)$/;
const pmsetEventCursorPattern = /^pmset-event:(\d+):(\d+):([a-f0-9]{16})$/;
const timestampPrefix =
  /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{4})\s+(.+)$/;
// Exact, tab-delimited `pmset -g log` domains; matching is case-sensitive.
const transitionDomains = new Map<string, "sleep" | "wake">([
  ["Sleep", "sleep"],
  ["Wake", "wake"],
  ["DarkWake", "wake"],
]);
// Real rows whose text mentions sleep or wake without being a transition.
const nonTransitionDomains = new Set([
  "Assertions",
  "Wake Requests",
  "Sleep Service",
  "Kernel Client Acks",
  "PM Client Acks",
  "WakeDetails",
]);

function createPmsetEventCursor(value: string): PowerEventCursor {
  return { version: 1, value };
}

function parseTimestamp(value: string): number | undefined {
  const milliseconds = Date.parse(value);
  return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
}

function knownPmsetSummary(line: string): boolean {
  const value = line.trim();
  return (
    value === "" ||
    value.startsWith("PM ASL data store:") ||
    value.startsWith("Assertion status system-wide:") ||
    value.startsWith("Listed by owning process:") ||
    value.startsWith("Kernel Assertions:") ||
    /^(pid |id=|Details:|Localized=)/.test(value)
  );
}

// macOS 27 prints these three lines, in order, before the first timestamped row; 27.0.1
// prints them between rows, after the rows `PM ASL data store:` replays and at UUID changes.
const pmsetPreamble = [
  /^Time stamp\s+Domain\s+Message\b.*\bDuration\s+Delay$/,
  /^=+(?:\s+=+)*$/,
  /^UUID: (?:\(null\)|[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12})$/,
];

/**
 * Incremental parser for the documented, timestamped Sleep/Wake rows of
 * `pmset -g log`. Feed it the pieces of `output.split(/\r?\n/)`; state grows
 * with events, not log size. An event cursor names a row by timestamp, hash and
 * its ordinal among equal rows, so it survives the log trimming rows above it.
 */
function createPmsetParser(requested: PowerEventCursor | null) {
  const requestedTime = requested?.value.match(pmsetTimeCursor);
  const requestedEvent = requested?.value.match(pmsetEventCursorPattern);
  const rejected = (): PowerEventBatch => ({
    complete: false,
    fromCursor: requested,
    cursor: requested,
    events: [],
  });
  const unusable =
    requested !== null &&
    (requested.version !== 1 || (!requestedTime && !requestedEvent));

  const events: Array<{
    cursor: PowerEventCursor;
    timestamp: number;
    hash: string;
    transition: "sleep" | "wake";
  }> = [];
  const occurrences = new Map<string, number>();
  let earliestTimestamp: number | undefined;
  let previousTimestamp = Number.NEGATIVE_INFINITY;
  let malformed = false;
  let inSummary = false;
  let preambleStage = 0;

  const preambleIncomplete = () => preambleStage > 0;

  function line(text: string): void {
    if (unusable) return;
    const trimmed = text.trimEnd();
    if (trimmed.trim().startsWith("Assertion status system-wide:")) {
      inSummary = true;
      return;
    }
    if (inSummary || knownPmsetSummary(trimmed)) return;
    const normalized = trimmed.trim();
    // A preamble carries no rows, so any number of complete ones may appear; each
    // must be whole and in order, and a partial one fails closed wherever it appears.
    if (pmsetPreamble[preambleStage]?.test(normalized)) {
      preambleStage = (preambleStage + 1) % pmsetPreamble.length;
      return;
    }
    const match = timestampPrefix.exec(normalized);
    if (!match) {
      malformed = true;
      return;
    }
    const timestamp = parseTimestamp(match[1] ?? "");
    if (timestamp === undefined || timestamp < previousTimestamp) {
      malformed = true;
      return;
    }
    if (preambleIncomplete()) {
      malformed = true;
      return;
    }
    earliestTimestamp ??= timestamp;
    previousTimestamp = timestamp;
    const body = match[2] ?? "";
    const domain = body.split("\t", 1)[0]?.trim() ?? "";
    const transition = transitionDomains.get(domain);
    if (transition) {
      const hash = createHash("sha256")
        .update(normalized)
        .digest("hex")
        .slice(0, 16);
      const key = `${timestamp}:${hash}`;
      const ordinal = occurrences.get(key) ?? 0;
      occurrences.set(key, ordinal + 1);
      events.push({
        cursor: createPmsetEventCursor(
          `pmset-event:${timestamp}:${ordinal}:${hash}`,
        ),
        timestamp,
        hash,
        transition,
      });
      return;
    }
    if (!nonTransitionDomains.has(domain) && /sleep|wake/i.test(body))
      malformed = true;
  }

  function finish(): PowerEventBatch {
    if (
      unusable ||
      malformed ||
      preambleIncomplete() ||
      earliestTimestamp === undefined
    )
      return rejected();
    let selected: typeof events = [];
    if (requestedEvent) {
      // The hash covers the whole row, so a unique timestamp+hash match names the
      // cursor's row whatever its ordinal says; equal rows are told apart by ordinal.
      const matches = events.filter(
        (event) =>
          event.timestamp === Number(requestedEvent[1]) &&
          event.hash === requestedEvent[3],
      );
      const found =
        matches.length === 1 ? matches[0] : matches[Number(requestedEvent[2])];
      if (!found) return rejected();
      selected = events.slice(events.indexOf(found) + 1);
    } else if (requestedTime) {
      const timestamp = Number(requestedTime[1]);
      if (
        !Number.isSafeInteger(timestamp) ||
        timestamp < 0 ||
        earliestTimestamp > timestamp
      )
        return rejected();
      selected = events.filter((event) => event.timestamp >= timestamp);
    }
    let previous = requested;
    const chained: PowerEvent[] = selected.map((event) => {
      const item = {
        cursor: event.cursor,
        previousCursor: previous,
        transition: event.transition,
      };
      previous = event.cursor;
      return item;
    });
    return {
      complete: true,
      fromCursor: requested,
      cursor: chained.at(-1)?.cursor ?? requested,
      events: chained,
    };
  }

  return { line, finish };
}

/** Parses only the documented, timestamped Sleep/Wake rows from `pmset -g log`. */
export function parsePmsetPowerLog(
  output: string,
  requested: PowerEventCursor | null,
): PowerEventBatch {
  const parser = createPmsetParser(requested);
  for (const line of output.split(/\r?\n/)) parser.line(line);
  return parser.finish();
}

/**
 * Streams stdout of a child as the same pieces `split(/\r?\n/)` yields, with no
 * total-size cap. An over-long line or non-zero exit rejects; no output for
 * `idleTimeoutMs` or a read over `timeoutMs` rejects with `PowerLogReadTimeout`.
 * The child is killed on any of those or when the consumer stops early.
 */
export async function* spawnPowerLogReader(
  command: string,
  args: string[],
  options: { timeoutMs: number; idleTimeoutMs: number; maxLineBytes: number },
): AsyncGenerator<string> {
  const child = spawn(command, args, {
    stdio: ["ignore", "pipe", "ignore"],
    env: childProcessEnvironment(),
  });
  const exited = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) =>
      code === 0
        ? resolve()
        : reject(new Error(`${command} exited (${code ?? signal})`)),
    );
  });
  exited.catch(() => {});
  let timedOut: "idle" | "total" | undefined;
  const expire = (kind: "idle" | "total") => () => {
    timedOut ??= kind;
    child.kill("SIGKILL");
  };
  const total = setTimeout(expire("total"), options.timeoutMs);
  const idle = setTimeout(expire("idle"), options.idleTimeoutMs);
  const checked = (line: string) => {
    if (Buffer.byteLength(line) > options.maxLineBytes)
      throw new Error("Power-log line exceeds the line limit");
    return line;
  };
  try {
    child.stdout.setEncoding("utf8");
    let pending = "";
    for await (const chunk of child.stdout) {
      idle.refresh();
      pending += chunk;
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        const end = pending[newline - 1] === "\r" ? newline - 1 : newline;
        yield checked(pending.slice(0, end));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
      checked(pending);
    }
    if (timedOut) throw new PowerLogReadTimeout(timedOut);
    yield checked(pending);
    await exited;
  } catch (error) {
    // Any failure after a bound fired, such as the killed child's exit, is that timeout.
    throw timedOut ? new PowerLogReadTimeout(timedOut) : error;
  } finally {
    clearTimeout(total);
    clearTimeout(idle);
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  }
}

export type SleepClockReader = () => Promise<string>;

const readSleepClock: SleepClockReader = async () =>
  (
    await promisify(execFile)(
      "/usr/sbin/sysctl",
      ["-n", "kern.sleeptime", "kern.waketime"],
      { timeout: 5000, env: childProcessEnvironment() },
    )
  ).stdout;

const sysctlTimeval = /^\{ sec = (\d+), usec = (\d+) \}/;

// JXA keeps the listener in a supported system binary with no native addon. It
// exits on its own once its parent changes, so a crashed service cannot leak it.
const sleepWakeHelper = `ObjC.import("AppKit");
ObjC.bindFunction("getppid", ["int", []]);
const parent = $.getppid();
const stdout = $.NSFileHandle.fileHandleWithStandardOutput;
const out = (line) => stdout.writeData($(line + "\\n").dataUsingEncoding($.NSUTF8StringEncoding));
const center = $.NSWorkspace.sharedWorkspace.notificationCenter;
center.addObserverForNameObjectQueueUsingBlock("NSWorkspaceWillSleepNotification", $(), $.NSOperationQueue.mainQueue, () => out("sleep"));
center.addObserverForNameObjectQueueUsingBlock("NSWorkspaceDidWakeNotification", $(), $.NSOperationQueue.mainQueue, () => out("wake"));
out("ready");
while ($.getppid() === parent)
  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(1));
`;

export type ListenerSpawn = (command: string, args: string[]) => ChildProcess;

const maxListenerLineBytes = 64;

/**
 * Owns one `osascript` child observing NSWorkspace sleep and wake. Its stdout is
 * exactly `ready`, then `sleep` or `wake` lines; anything else, no `ready` within
 * the start bound, or an exit not caused by `stop()` is a failure.
 */
export class SleepWakeListener {
  private child: ChildProcess | undefined;
  private stopping = false;
  // Settles the current child's start or failure once; stop() uses it after a kill.
  private release: ((reason: string) => void) | undefined;

  constructor(
    private readonly spawnProcess: ListenerSpawn = (command, args) =>
      spawn(command, args, {
        stdio: ["ignore", "pipe", "ignore"],
        env: childProcessEnvironment(),
      }),
    private readonly startTimeoutMs = 5000,
    private readonly stopTimeoutMs = 1000,
  ) {
    if (
      ![startTimeoutMs, stopTimeoutMs].every(
        (bound) => Number.isSafeInteger(bound) && bound > 0,
      )
    )
      throw new Error("Sleep/wake listener bounds must be positive integers");
  }

  start(signals: PowerSignalListener): Promise<void> {
    if (this.child) return Promise.resolve();
    this.stopping = false;
    let child: ChildProcess;
    try {
      child = this.spawnProcess("/usr/bin/osascript", [
        "-l",
        "JavaScript",
        "-e",
        sleepWakeHelper,
      ]);
    } catch {
      return Promise.reject(new Error("Sleep/wake listener failed to start"));
    }
    this.child = child;
    return new Promise<void>((resolve, reject) => {
      let ready = false;
      const timer = setTimeout(
        () => fail("Sleep/wake listener did not become ready"),
        this.startTimeoutMs,
      );
      const settle = (reason: string) => {
        clearTimeout(timer);
        if (!ready) reject(new Error(reason));
        else if (!this.stopping) signals.failure(reason);
      };
      const release = (reason: string) => {
        if (this.child !== child) return;
        this.child = undefined;
        this.release = undefined;
        settle(this.stopping ? "Sleep/wake listener stopped" : reason);
      };
      this.release = release;
      const fail = (reason: string) => {
        if (this.child !== child) return;
        child.kill("SIGKILL");
        release(reason);
      };
      child.once("error", () => fail("Sleep/wake listener failed"));
      child.once(
        "close",
        (code: number | null, signal: NodeJS.Signals | null) =>
          release(
            `Sleep/wake listener exited (${code ?? signal ?? "unknown"})`,
          ),
      );
      let pending = "";
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        pending += chunk;
        let newline = pending.indexOf("\n");
        while (newline >= 0 && this.child === child) {
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          if (!ready && line === "ready") {
            ready = true;
            clearTimeout(timer);
            resolve();
          } else if (ready && (line === "sleep" || line === "wake")) {
            if (!this.stopping) signals.transition(line);
          } else fail("Sleep/wake listener sent unexpected output");
          newline = pending.indexOf("\n");
        }
        if (pending.length > maxListenerLineBytes)
          fail("Sleep/wake listener sent unexpected output");
      });
    });
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.stopping = true;
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        child.removeListener("close", finish);
        resolve();
      };
      // A child that ignores SIGTERM is killed so no listener outlives stop().
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish();
      }, this.stopTimeoutMs);
      timer.unref();
      child.once("close", finish);
      try {
        child.kill("SIGTERM");
      } catch {
        finish();
      }
    });
    this.release?.("Sleep/wake listener stopped");
  }
}

/**
 * Reads a bounded macOS power history and owns the asynchronous sleep/wake
 * listener; missing or unfamiliar history is incomplete
 * and a read killed by its idle or total bound throws `PowerLogReadTimeout`. The
 * total bound matches the longest power poll interval.
 */
export class MacPowerEventSource implements PowerEventSource {
  constructor(
    private readonly readLog: PowerLogReader = spawnPowerLogReader,
    private readonly timeoutMs = 60_000,
    private readonly idleTimeoutMs = 10_000,
    private readonly maxLineBytes = 64 * 1024,
    private readonly now: () => number = Date.now,
    private readonly readSleepTimes: SleepClockReader = readSleepClock,
    private readonly listener = new SleepWakeListener(),
  ) {
    if (
      ![timeoutMs, idleTimeoutMs, maxLineBytes].every(
        (bound) => Number.isSafeInteger(bound) && bound > 0,
      )
    )
      throw new Error("Power-event read bounds must be positive integers");
    if (idleTimeoutMs > timeoutMs)
      throw new Error("Power-event idle bound must not exceed the total bound");
  }

  /** The later of `kern.sleeptime` and `kern.waketime`; unfamiliar output throws. */
  async lastSleepOrWakeAt(): Promise<number> {
    const lines = (await this.readSleepTimes()).trimEnd().split("\n");
    if (lines.length !== 2)
      throw new Error("Sleep and wake times are not readable");
    return Math.max(
      ...lines.map((line) => {
        const [, sec, usec] = sysctlTimeval.exec(line) ?? [];
        const ms = Number(sec) * 1000 + Math.floor(Number(usec) / 1000);
        if (!sec || !Number.isSafeInteger(ms))
          throw new Error("Sleep and wake times are not readable");
        return ms;
      }),
    );
  }

  start(signals: PowerSignalListener): Promise<void> {
    return this.listener.start(signals);
  }

  stop(): Promise<void> {
    return this.listener.stop();
  }

  async readSince(cursor: PowerEventCursor | null): Promise<PowerEventBatch> {
    try {
      // pmset timestamps have one-second resolution, so flooring keeps a row
      // logged later in the same second at or after the cursor.
      const startedAt = Math.floor(this.now() / 1000) * 1000;
      const parser = createPmsetParser(cursor);
      for await (const line of this.readLog("/usr/bin/pmset", ["-g", "log"], {
        timeoutMs: this.timeoutMs,
        idleTimeoutMs: this.idleTimeoutMs,
        maxLineBytes: this.maxLineBytes,
      }))
        parser.line(line);
      const parsed = parser.finish();
      if (!parsed.complete || !Number.isSafeInteger(startedAt) || startedAt < 0)
        return parsed;
      const readStartCursor = createPmsetEventCursor(`pmset-time:${startedAt}`);
      return cursor === null
        ? { ...parsed, cursor: readStartCursor }
        : { ...parsed, readStartCursor };
    } catch (error) {
      if (error instanceof PowerLogReadTimeout) throw error;
      return { complete: false, fromCursor: cursor, cursor, events: [] };
    }
  }
}

export type CaffeinateSpawn = (command: string, args: string[]) => ChildProcess;

/** Owns one macOS idle-sleep assertion and reports unexpected child failure. */
export class CaffeinateAssertion extends EventEmitter {
  private child: ChildProcess | undefined;
  private stopping = false;
  private transition: Promise<void> = Promise.resolve();

  constructor(
    private readonly spawnProcess: CaffeinateSpawn = (command, args) =>
      spawn(command, args, { stdio: "ignore", env: childProcessEnvironment() }),
    private readonly stopTimeoutMs = 1000,
  ) {
    super();
    if (!Number.isSafeInteger(stopTimeoutMs) || stopTimeoutMs <= 0)
      throw new Error("Caffeinate stop timeout must be a positive integer");
  }

  start(): Promise<void> {
    return this.runTransition(() => this.startUnlocked());
  }

  private async startUnlocked(): Promise<void> {
    if (this.child) return;
    this.stopping = false;
    let child: ChildProcess;
    try {
      // -w ties the assertion to this process so a crash cannot leak it.
      child = this.spawnProcess("/usr/bin/caffeinate", [
        "-i",
        "-w",
        String(process.pid),
      ]);
    } catch {
      this.emit("failure", "caffeinate process failed to start");
      return;
    }
    this.child = child;
    child.once("error", () => {
      if (this.child === child && !this.stopping)
        this.emit("failure", "caffeinate process failed");
    });
    child.once(
      "close",
      (code: number | null, signal: NodeJS.Signals | null) => {
        if (this.child !== child) return;
        this.child = undefined;
        if (!this.stopping)
          this.emit(
            "failure",
            `caffeinate process exited (${code === null ? (signal ?? "unknown") : code})`,
          );
      },
    );
  }

  stop(): Promise<void> {
    return this.runTransition(() => this.stopUnlocked());
  }

  private async stopUnlocked(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.stopping = true;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.removeListener("close", finish);
        resolve();
      };
      const timer = setTimeout(finish, this.stopTimeoutMs);
      timer.unref();
      child.once("close", finish);
      try {
        child.kill("SIGTERM");
      } catch {
        finish();
      }
    });
    if (this.child === child) this.child = undefined;
    this.stopping = false;
  }

  private runTransition(action: () => Promise<void>): Promise<void> {
    const current = this.transition.then(action, action);
    this.transition = current.catch(() => {});
    return current;
  }
}

function validCursor(value: unknown): value is PowerEventCursor {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.version === 1 &&
    typeof candidate.value === "string" &&
    candidate.value.length > 0 &&
    candidate.value.length <= 512
  );
}

function sameCursor(
  left: PowerEventCursor | null,
  right: PowerEventCursor | null,
): boolean {
  return isDeepStrictEqual(left, right);
}

function validBatch(
  value: unknown,
  requested: PowerEventCursor | null,
): value is PowerEventBatch {
  if (typeof value !== "object" || value === null) return false;
  const batch = value as Record<string, unknown>;
  if (
    typeof batch.complete !== "boolean" ||
    !sameCursor(batch.fromCursor as PowerEventCursor | null, requested) ||
    (batch.cursor !== null && !validCursor(batch.cursor)) ||
    !Array.isArray(batch.events) ||
    (batch.readStartCursor !== undefined && !validCursor(batch.readStartCursor))
  )
    return false;

  let previous = requested;
  const seen = new Set<string>();
  for (const item of batch.events) {
    if (typeof item !== "object" || item === null) return false;
    const event = item as Record<string, unknown>;
    if (
      !validCursor(event.cursor) ||
      (event.previousCursor !== null && !validCursor(event.previousCursor)) ||
      !sameCursor(event.previousCursor as PowerEventCursor | null, previous) ||
      (event.transition !== "sleep" && event.transition !== "wake")
    )
      return false;
    const key = `${event.cursor.version}:${event.cursor.value}`;
    if (seen.has(key) || sameCursor(event.cursor, previous)) return false;
    seen.add(key);
    previous = event.cursor;
  }
  if (
    batch.events.length === 0 &&
    requested !== null &&
    !sameCursor(batch.cursor as PowerEventCursor | null, requested)
  )
    return false;
  if (
    batch.events.length > 0 &&
    !sameCursor(batch.cursor as PowerEventCursor | null, previous)
  )
    return false;
  return true;
}

const assertionRestartMinIntervalMs = 1000;

/** Owns active-only sleep assertion and durable sleep/wake admission quarantine. */
export class ExecutionPower {
  private readonly activeWork = new Set<string>();
  private assertionFailure: string | null = null;
  private lastAssertionRestartAt = 0;
  private started = false;
  private polling: Promise<void> | undefined;
  // Wall clock, comparable with the kernel's sleep and wake times.
  private lastEndedAt: number | undefined;
  private observedPollStartedAt: number | undefined;
  private observedPollCompletedAt: number | undefined;
  // Counts notifications and listener failures; a poll that saw it change is not fresh.
  private invalidations = 0;
  private listenerFailure: string | null = null;
  // Counts listener failures only; a start that saw one cannot report health.
  private listenerFailures = 0;
  private readonly signals: PowerSignalListener = {
    transition: () =>
      this.invalidate(
        "Power sleep/wake notification requires execution reconciliation",
      ),
    failure: (reason) => {
      if (!this.started) return;
      this.listenerFailures++;
      this.listenerFailure = reason.slice(0, 200);
      this.invalidate(this.listenerFailure);
      // Queued work re-reads its wait reason; no poll runs while unhealthy.
      this.admissionResumed().catch(() => {});
    },
  };

  constructor(
    private readonly state: ExecutionState,
    private readonly events: PowerEventSource,
    private readonly assertion: CaffeinateAssertion,
    private readonly reconcile: () => Promise<void>,
    private readonly admissionResumed: () => Promise<void> = async () => {},
  ) {
    this.assertion.on("failure", (reason: unknown) => {
      this.assertionFailure =
        typeof reason === "string"
          ? reason.slice(0, 500)
          : "caffeinate process failed";
      // The assertion otherwise only starts when work goes 0 to 1. start() is a no-op while a
      // child exists, so this cannot double-spawn; the interval stops an immediate-failure loop.
      const now = Date.now();
      if (
        this.activeWork.size === 0 ||
        now - this.lastAssertionRestartAt < assertionRestartMinIntervalMs
      )
        return;
      this.lastAssertionRestartAt = now;
      this.assertion.start().catch(() => {
        this.assertionFailure = "caffeinate process failed to restart";
      });
    });
  }

  /** A listener that cannot start holds admission instead of failing startup. */
  async start(): Promise<void> {
    this.started = true;
    await this.startListener();
  }

  private async startListener(): Promise<void> {
    if (!this.events.start) return;
    const failures = this.listenerFailures;
    try {
      await this.events.start(this.signals);
    } catch (error) {
      this.signals.failure(
        error instanceof Error && error.message
          ? error.message
          : "Sleep/wake listener failed to start",
      );
      return;
    }
    // A failure reported in the same output chunk as `ready` stays in force.
    if (!this.started || failures !== this.listenerFailures) return;
    this.listenerFailure = null;
    // Only a poll that starts after recovery can be fresh.
    this.invalidations++;
  }

  /**
   * A sleep/wake notification or listener failure stales the observation and holds
   * admission durably. The hold's new revision fences any older reconciliation, so
   * only a later poll can release it.
   */
  private invalidate(reason: string): void {
    if (!this.started) return;
    this.invalidations++;
    this.observedPollStartedAt = undefined;
    this.observedPollCompletedAt = undefined;
    try {
      this.state.holdPowerAdmission(reason);
    } catch {
      // Freshness is already gone; the next poll installs the hold.
    }
  }

  async executionStarted(workId: string): Promise<void> {
    if (!this.started)
      throw new Error("Execution power supervision is not started");
    if (this.activeWork.has(workId)) return;
    this.activeWork.add(workId);
    if (this.activeWork.size === 1) {
      try {
        await this.assertion.start();
      } catch {
        this.assertionFailure = "caffeinate process failed to start";
      }
    }
  }

  async executionEnded(workId: string): Promise<void> {
    this.lastEndedAt = Date.now();
    this.activeWork.delete(workId);
    if (this.activeWork.size === 0) await this.assertion.stop();
  }

  async poll(): Promise<void> {
    if (!this.started)
      throw new Error("Execution power supervision is not started");
    if (this.polling) return this.polling;
    const run = () => {
      // stop() during a listener restart skips the poll.
      if (!this.started) return Promise.resolve();
      const startedAt = Date.now();
      const invalidations = this.invalidations;
      return this.pollUnlocked().then(() => {
        // Node's monotonic clock keeps running during macOS sleep, so only the
        // kernel's sleep/wake times show whether the Mac slept during this poll.
        // Completion is taken first; a later sleep still ages it by wall clock.
        const completedAt = Date.now();
        const observe = (freshFrom: number | undefined) => {
          // A notification or listener failure since this poll started wins.
          if (
            invalidations !== this.invalidations ||
            this.listenerFailure !== null
          )
            freshFrom = undefined;
          this.observedPollStartedAt =
            freshFrom === undefined ? undefined : startedAt;
          this.observedPollCompletedAt = freshFrom;
        };
        // Without a sleep clock, record synchronously as before (no extra tick).
        if (!this.events.lastSleepOrWakeAt) return observe(startedAt);
        return this.events.lastSleepOrWakeAt().then(
          (transitionAt) =>
            observe(transitionAt < startedAt ? completedAt : undefined),
          () => observe(undefined),
        );
      });
    };
    // A failed listener is restarted at most once per poll, so the poll interval bounds churn.
    const current =
      this.listenerFailure === null ? run() : this.startListener().then(run);
    this.polling = current;
    try {
      await current;
    } finally {
      if (this.polling === current) this.polling = undefined;
    }
  }

  private async pollUnlocked(): Promise<void> {
    if (this.listenerFailure !== null) {
      await this.holdAndReconcile(this.listenerFailure);
      return;
    }
    const persisted = this.state.powerAdmissionState();
    let batch: unknown;
    try {
      batch = await this.events.readSince(persisted.cursor);
    } catch (error) {
      await this.holdAndReconcile(
        error instanceof PowerLogReadTimeout
          ? "Power-event history read timed out"
          : "Power-event history is unavailable",
      );
      return;
    }

    if (!validBatch(batch, persisted.cursor) || !batch.complete) {
      await this.holdAndReconcile(
        "Power-event history is incomplete or ambiguous",
      );
      return;
    }

    const active = this.state.admittedWorkIds().length > 0;
    if (
      persisted.cursor === null &&
      batch.events.length === 0 &&
      !persisted.held
    ) {
      if (batch.cursor && this.state.setPowerCursorBaseline(batch.cursor))
        return;
      await this.holdAndReconcile(
        "Power-event baseline is missing for admitted work",
      );
      return;
    }

    if (persisted.cursor === null && batch.events.length === 0 && active) {
      await this.holdAndReconcile(
        "Power-event history is missing for admitted work",
      );
      return;
    }

    if (batch.events.length === 0 && !persisted.held) {
      // An idle complete read proves no transition after the persisted cursor, so
      // move it to this read's start to stay inside pmset's retention window. A
      // hold that landed during the read fences the write; the next poll retries.
      if (persisted.cursor && batch.readStartCursor)
        this.state.advancePowerCursor(
          persisted.cursor,
          batch.readStartCursor,
          persisted.revision,
        );
      return;
    }

    let cursor = batch.cursor;
    let revision = this.state.holdPowerAdmission(
      batch.events.length > 0
        ? "Power transition requires execution reconciliation"
        : "Power-event admission is awaiting reconciliation",
    );
    await this.reconcileSafely();
    if (this.state.powerReconciliationPending() > 0) return;

    // Re-read from the source's high-water cursor after T4 reconciliation. Any
    // newly observed transition refreshes the durable pending set before the
    // next asynchronous pass; only an empty complete advancement can clear it.
    for (let pass = 0; pass < 4; pass++) {
      if (!cursor) return;
      let next: unknown;
      try {
        next = await this.events.readSince(cursor);
      } catch (error) {
        this.state.holdPowerAdmission(
          error instanceof PowerLogReadTimeout
            ? "Power-event advancement read timed out"
            : "Power-event advancement is unavailable",
        );
        return;
      }
      if (!validBatch(next, cursor) || !next.complete) {
        this.state.holdPowerAdmission(
          "Power-event advancement is incomplete or ambiguous",
        );
        return;
      }
      if (next.events.length === 0) {
        if (this.state.powerReconciliationPending() > 0) return;
        // A listener that failed during this poll keeps its hold and reason,
        // even though this poll's own hold has a newer revision.
        if (this.listenerFailure !== null) {
          this.state.holdPowerAdmission(this.listenerFailure);
          return;
        }
        const resumed = this.state.completePowerReconciliation(
          next.cursor ?? cursor,
          revision,
        );
        if (resumed) {
          try {
            await this.admissionResumed();
          } catch {
            // Admission is durable; the service scheduler can be woken again.
          }
        }
        return;
      }
      cursor = next.cursor;
      revision = this.state.holdPowerAdmission(
        "Power transition arrived during execution reconciliation",
      );
      await this.reconcileSafely();
      if (this.state.powerReconciliationPending() > 0) return;
    }
  }

  private async holdAndReconcile(reason: string): Promise<void> {
    this.state.holdPowerAdmission(reason);
    await this.reconcileSafely();
  }

  private async reconcileSafely(): Promise<void> {
    try {
      await this.reconcile();
    } catch {
      // Keep the durable gate and pending-generation ledger for a later pass.
    }
  }

  /**
   * True when a poll that started after the last execution ended is less than
   * 15 s old. When the source proves no sleep or wake happened during the poll,
   * age counts from completion, so a read slower than 15 s still admits instead
   * of re-polling forever; otherwise, or without that proof, from its start.
   */
  observedForAdmission(now = Date.now()): boolean {
    if (this.listenerFailure !== null) return false;
    const startedAt = this.observedPollStartedAt;
    const completedAt = this.observedPollCompletedAt;
    if (startedAt === undefined || completedAt === undefined) return false;
    if (this.lastEndedAt !== undefined && startedAt <= this.lastEndedAt)
      return false;
    const age = now - completedAt;
    return age >= 0 && age < 15_000;
  }

  /** Why the sleep/wake listener is unhealthy, or null while it is healthy. */
  sleepWakeListenerFailure(): string | null {
    return this.listenerFailure;
  }

  admissionHeld(): boolean {
    return this.state.powerAdmissionState().held;
  }

  status(): {
    assertionFailure: string | null;
    admissionHeld: boolean;
    admissionReason: string | null;
  } {
    const gate = this.state.powerAdmissionState();
    return {
      assertionFailure: this.assertionFailure,
      admissionHeld: gate.held,
      admissionReason: gate.reason,
    };
  }

  async stop(): Promise<void> {
    this.started = false;
    this.activeWork.clear();
    await this.polling?.catch(() => {});
    const failures: Array<{ stage: string; error: unknown }> = [];
    try {
      await this.assertion.stop();
    } catch (error) {
      failures.push({ stage: "assertion stop", error });
    }
    try {
      await this.events.stop?.();
    } catch (error) {
      failures.push({ stage: "power event source stop", error });
    }
    if (failures.length === 1) {
      const [failure] = failures;
      if (failure) throw failure.error;
    }
    if (failures.length > 1)
      throw new AggregateError(
        failures.map(({ error }) => error),
        `Execution power shutdown failed during ${failures.map(({ stage }) => stage).join(", ")}`,
      );
  }
}
