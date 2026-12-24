import { execFile } from "node:child_process";
import { z } from "zod";
import type { PullRequestFact, ThreadFact } from "./contracts.js";
import { type T3Settings, t3EnvironmentId } from "./replies.js";

const timeoutMs = 10_000;
const maxBytes = 1024 * 1024;
const concurrent = 4;
/** How long a fact is used before it is read again, and before it is too old to show meanwhile. */
const freshMs = 30_000;
const shownMs = 2 * 60_000;
/** The most threads a list for Settings holds, across every project. */
const listedThreads = 200;
/** A project's whole thread list, settled threads included, is far longer and slower than a fact. */
const listLimits = { timeoutMs: 30_000, maxBytes: 16 * 1024 * 1024 };
/** How many lists run at once: apart from the facts' slots, which a slow list must not hold. */
const concurrentLists = 2;

/** At most `max` commands at once; the rest wait their turn. */
interface Gate {
  max: number;
  running: number;
  waiting: (() => void)[];
}
type ListedThread = { threadId: string; title: string };

const pullRequestOutput = z.object({
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  mergedAt: z.iso.datetime({ offset: true }).nullable(),
});
const threadOutput = z.object({
  thread: z.object({
    threadId: z.string(),
    status: z.string(),
    activeRunId: z.string().nullish(),
    updatedAt: z.iso.datetime({ offset: true }),
  }),
});
/** `t3 thread list --json`: the project's threads, subagents left out already. */
const threadListOutput = z.array(
  z.object({
    threadId: z.string(),
    title: z.string(),
    projectId: z.string(),
    updatedAt: z.iso.datetime({ offset: true }),
    settled: z.boolean().nullish(),
    parentThreadId: z.string().nullish(),
  }),
);

export interface FactsOptions {
  now: () => number;
  /** `config.json`'s `sources.t3` and `sources.github`. */
  t3: () => T3Settings;
  gh: () => string | undefined;
  /** The T3 projects whose threads Settings offers as a repository's lead. */
  threadProjects: () => Promise<string[]>;
}

interface Entry<T> {
  fact: T;
  /** When it was read; null before the first read ends. */
  readAt: number | null;
  reading: boolean;
}

/**
 * What cab reads itself about repository tasks, never an agent's word: whether a pull request has
 * merged, from the signed-in `gh`, and whether a T3 thread on this machine is running and when it
 * was last active, from `t3 thread show`. A read returns what is known at once and refreshes it in
 * the background; `settled` waits for those refreshes. A failed one says `unavailable`, never the
 * last known answer; a merge never changes, so it is kept.
 */
export class RepositoryFacts {
  // shortcut: entries are never dropped, a few dozen bytes for each PR and thread listed since the
  // service started; evict old ones if a service lists many thousands.
  private readonly pullRequests = new Map<string, Entry<PullRequestFact>>();
  private readonly threads = new Map<string, Entry<ThreadFact>>();
  private readonly pending = new Set<Promise<void>>();
  private readonly factsGate: Gate = {
    max: concurrent,
    running: 0,
    waiting: [],
  };
  private readonly listGate: Gate = {
    max: concurrentLists,
    running: 0,
    waiting: [],
  };
  /** The last list read, shared by every request while it is fresh. */
  private listing: {
    at: number;
    threads: Promise<ListedThread[] | undefined>;
  } | null = null;
  private readonly stopping = new AbortController();

  constructor(private readonly options: FactsOptions) {}

  pullRequest(repository: string, number: number): PullRequestFact {
    return this.current(
      this.pullRequests,
      `${repository}#${number}`,
      { state: "checking", mergedAt: null },
      { state: "unavailable", mergedAt: null },
      async () => {
        const { state, mergedAt } = pullRequestOutput.parse(
          await this.run(this.options.gh() ?? "gh", [
            "pr",
            "view",
            String(number),
            "--repo",
            repository,
            "--json",
            "state,mergedAt",
          ]),
        );
        return state === "MERGED"
          ? {
              state: "merged",
              mergedAt: mergedAt ? Date.parse(mergedAt) : null,
            }
          : { state: state === "OPEN" ? "open" : "closed", mergedAt: null };
      },
      (fact) => fact.state === "merged",
    );
  }

  thread(id: string): ThreadFact {
    return this.current(
      this.threads,
      id,
      { state: "checking", lastActiveAt: null },
      { state: "unavailable", lastActiveAt: null },
      async () => {
        const { executable, baseDir } = this.options.t3();
        const { thread } = threadOutput.parse(
          await this.run(executable ?? "t3", [
            "thread",
            "show",
            ...(baseDir ? ["--base-dir", baseDir] : []),
            "--json",
            "--messages",
            "1",
            // A thread id may start with "-": it must not read as a flag.
            "--",
            id,
          ]),
        );
        if (thread.threadId !== id) throw new Error("another thread");
        return {
          state:
            thread.activeRunId || thread.status === "running"
              ? "running"
              : "idle",
          lastActiveAt: Date.parse(thread.updatedAt),
        };
      },
    );
  }

  /**
   * The open top-level threads of the lead projects, each once, newest first and at most
   * `listedThreads`; their titles are T3's, unchecked. A project whose list can't be read is left
   * out; undefined when the projects can't be named or none of their lists can be read.
   */
  openThreads(): Promise<ListedThread[] | undefined> {
    const now = this.options.now();
    if (!this.listing || now - this.listing.at >= freshMs)
      this.listing = { at: now, threads: this.readThreads() };
    return this.listing.threads;
  }

  private async readThreads(): Promise<ListedThread[] | undefined> {
    let projects: string[];
    try {
      projects = [...new Set(await this.options.threadProjects())];
    } catch {
      return undefined;
    }
    const { executable, baseDir } = this.options.t3();
    const lists = await Promise.allSettled(
      projects.map((project) =>
        this.limited(this.listGate, () =>
          this.run(
            executable ?? "t3",
            [
              "thread",
              "list",
              ...(baseDir ? ["--base-dir", baseDir] : []),
              // One value with the flag: a project id starting with "-" must not read as a flag.
              `--project=${project}`,
              "--json",
            ],
            listLimits,
          ),
        ).then((output) => threadListOutput.parse(output)),
      ),
    );
    const read = lists.flatMap((list) =>
      list.status === "fulfilled" ? [list.value] : [],
    );
    if (projects.length && !read.length) return undefined;
    // Newest first, so a thread two lists hold keeps its newest copy.
    const newest = new Map<string, ListedThread>();
    for (const thread of read
      .flat()
      .filter((thread) => !thread.settled && !thread.parentThreadId)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)))
      if (!newest.has(thread.threadId)) newest.set(thread.threadId, thread);
    return [...newest.values()].slice(0, listedThreads);
  }

  /** This machine's T3 environment, which its threads' links name. */
  environmentId(): Promise<string | undefined> {
    return t3EnvironmentId(this.options.t3());
  }

  /** Resolves once every refresh under way has ended, or after `ms`. */
  async settled(ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(this.pending),
      new Promise((resolve) => (timer = setTimeout(resolve, ms))),
    ]);
    clearTimeout(timer);
  }

  /** Ends the commands in flight; resolves once none is left. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await Promise.all(this.pending);
  }

  private current<T>(
    entries: Map<string, Entry<T>>,
    key: string,
    checking: T,
    unavailable: T,
    read: () => Promise<T>,
    final: (fact: T) => boolean = () => false,
  ): T {
    let entry = entries.get(key);
    if (!entry) {
      entry = { fact: checking, readAt: null, reading: false };
      entries.set(key, entry);
    }
    if (final(entry.fact)) return entry.fact;
    const age = this.options.now() - (entry.readAt ?? -Infinity);
    if (age >= freshMs && !entry.reading && !this.stopping.signal.aborted) {
      const refreshed = entry;
      refreshed.reading = true;
      const work = this.limited(this.factsGate, read)
        .catch(() => unavailable)
        .then((fact) => {
          refreshed.fact = fact;
          refreshed.readAt = this.options.now();
          refreshed.reading = false;
          this.pending.delete(work);
        });
      this.pending.add(work);
    }
    return age < shownMs ? entry.fact : checking;
  }

  /** Runs `work` with at most `gate.max` at once: a long list must not start a command for each task. */
  private async limited<T>(gate: Gate, work: () => Promise<T>): Promise<T> {
    if (gate.running >= gate.max)
      await new Promise<void>((resolve) => gate.waiting.push(resolve));
    else gate.running++;
    try {
      return await work();
    } finally {
      // The next one takes this one's place.
      const next = gate.waiting.shift();
      if (next) next();
      else gate.running--;
    }
  }

  private run(
    executable: string,
    args: string[],
    limits = { timeoutMs, maxBytes },
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      execFile(
        executable,
        args,
        {
          timeout: limits.timeoutMs,
          maxBuffer: limits.maxBytes,
          signal: this.stopping.signal,
          // Repositories are github.com's, whatever host the environment prefers.
          env: { ...process.env, GH_HOST: "github.com" },
        },
        (error, stdout) => {
          if (error) return reject(error);
          try {
            resolve(JSON.parse(stdout));
          } catch (cause) {
            reject(cause);
          }
        },
      ).stdin?.end();
    });
  }
}
