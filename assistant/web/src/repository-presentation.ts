import {
  type AssistantRepositoryTask,
  type AssistantRepositoryTasks,
  type AssistantT3ThreadList,
  type RepositoryTaskStage,
  underWayStages,
} from "../../server/contracts.js";
import { shortDate } from "./date-presentation.js";

export const stageLabels: Record<RepositoryTaskStage, string> = {
  queued: "Up next",
  planning: "Planning",
  working: "Working",
  reviewing: "Reviewing",
  merging: "Merging",
  stopped: "Stopped",
  held: "Held",
  done: "Done",
  cancelled: "Cancelled",
};

/** The stages a task passes through, in order, as its page shows its progress. */
export const progressStages = [
  "queued",
  "planning",
  "working",
  "reviewing",
  "merging",
  "done",
] as const satisfies readonly RepositoryTaskStage[];

/** The questions, or the repositories' tasks: two views of one read. */
export type TodayView = "today" | "tasks";

/** A view's address, with one item open or not, kept to one repository or not. */
export const viewAddress = (
  view: TodayView,
  id: string | null,
  repository: string | null,
): string =>
  `/${view}${id ? `/${id}` : ""}${
    repository ? `?repository=${encodeURIComponent(repository)}` : ""
  }`;

/** The Tasks view's two layouts of the same tasks. */
export type TodayLayout = "list" | "board";

/** The layout the operator last chose; with none, the board, or the list in a phone's width. */
export const todayLayout = (
  remembered: string | null,
  narrow: boolean,
): TodayLayout =>
  remembered === "list" || remembered === "board"
    ? remembered
    : narrow
      ? "list"
      : "board";

const columns = [
  { key: "next", title: "Up next", empty: "Nothing up next" },
  { key: "building", title: "Building", empty: "Nothing building" },
  { key: "review", title: "In review", empty: "Nothing in review" },
  { key: "ready", title: "Ready", empty: "Nothing ready" },
  { key: "finished", title: "Finished today", empty: "Nothing finished today" },
] as const;

/** Each stage's column, where it isn't Up next. */
const stageColumns: Partial<
  Record<RepositoryTaskStage, (typeof columns)[number]["key"]>
> = {
  planning: "building",
  working: "building",
  reviewing: "review",
  merging: "ready",
  done: "finished",
  cancelled: "finished",
};

/** A stopped task is in the column it stopped in, which only its history says. */
function columnOf({
  stage,
  history,
}: Pick<AssistantRepositoryTask, "stage" | "history">) {
  const at =
    stage === "stopped"
      ? history
          .map(({ changes }) => changes.stage)
          // Finished today holds only what is finished, so a stopped task never goes there.
          .findLast(
            (s) => s && s !== "stopped" && s !== "done" && s !== "cancelled",
          )
      : stage;
  return (at && stageColumns[at]) ?? "next";
}

/**
 * The board's columns over the Tasks section's items: oldest first with held ones at the bottom,
 * and Finished today in the order given, newest first.
 */
export function boardColumns<
  T extends {
    task: Pick<AssistantRepositoryTask, "stage" | "createdAt" | "history">;
  },
>(items: readonly T[]) {
  return columns.map((column) => {
    const inColumn = items.filter(({ task }) => columnOf(task) === column.key);
    if (column.key !== "finished")
      inColumn.sort(
        ({ task: a }, { task: b }) =>
          Number(a.stage === "held") - Number(b.stage === "held") ||
          a.createdAt - b.createdAt,
      );
    return { ...column, items: inColumn };
  });
}

/** What cab calls a repository to the operator; its `owner/repo` stays its identity. */
export const repositoryLabel = ({
  name,
  displayName,
}: Pick<AssistantRepositoryTasks, "name" | "displayName">): string =>
  displayName ?? name;

/** What cab read about a task's pull request, never what an agent said; null without one. */
export function pullRequestNote(
  task: Pick<AssistantRepositoryTask, "pr" | "prFact">,
): string | null {
  if (task.pr === null || !task.prFact) return null;
  const pr = `PR #${task.pr}`;
  switch (task.prFact.state) {
    case "merged":
      return `${pr} merged`;
    case "open":
      return `${pr} not merged`;
    case "closed":
      return `${pr} closed without merging`;
    case "checking":
      return `${pr}: checking GitHub…`;
    case "unavailable":
      return `${pr}: couldn't check GitHub`;
  }
}

/** What cab read about a task's T3 thread; null without one, or once the task is finished. */
export function threadNote(
  task: Pick<AssistantRepositoryTask, "threadFact">,
  now: number,
  locales?: Intl.LocalesArgument,
): string | null {
  const fact = task.threadFact;
  if (!fact) return null;
  if (fact.state === "running") return "Agent running";
  if (fact.state === "checking") return "Checking T3 Code…";
  if (fact.state === "unavailable" || fact.lastActiveAt === null)
    return "Couldn't check T3 Code";
  return `Agent not running, last active ${shortDate(fact.lastActiveAt, now, locales)}`;
}

/** How many unfinished tasks a queued or held one waits for; null for none. */
export function waitingNote(
  task: Pick<AssistantRepositoryTask, "waitsFor">,
): string | null {
  const left = task.waitsFor.filter(
    ({ stage }) => stage !== "done" && stage !== "cancelled",
  ).length;
  return left ? `waits for ${left === 1 ? "1 task" : `${left} tasks`}` : null;
}

/** After a task's stage in the list: its repository, its waits and its pull request. */
export function taskFacts(
  task: Pick<AssistantRepositoryTask, "stage" | "waitsFor" | "pr" | "prFact">,
  label: string,
): string {
  const state = task.prFact?.state;
  return [
    label,
    task.stage === "queued" || task.stage === "held" ? waitingNote(task) : null,
    // Under way, an open one or one still being read needs no more than its number.
    underWayStages.has(task.stage) && (state === "open" || state === "checking")
      ? `PR #${task.pr}`
      : pullRequestNote(task),
  ]
    .filter((part) => part !== null)
    .join(" · ");
}

/**
 * What Today says about a repository whose lead may need a look: it has gone quiet, or cab
 * couldn't check. Null while it is active, being checked, or has nothing under way.
 */
export function leadNote(
  repository: Pick<AssistantRepositoryTasks, "name" | "displayName" | "lead">,
  now: number,
  locales?: Intl.LocalesArgument,
): { quiet: boolean; words: string } | null {
  const { status, lastActiveAt } = repository.lead;
  const label = repositoryLabel(repository);
  if (status === "unavailable")
    return {
      quiet: false,
      words: `Couldn't check whether the lead of ${label} is active.`,
    };
  if (status !== "quiet") return null;
  return {
    quiet: true,
    words: `The lead of ${label} has gone quiet with tasks under way.${
      lastActiveAt === null
        ? ""
        : ` Last heard from ${shortDate(lastActiveAt, now, locales)}.`
    }`,
  };
}

/** One entry of a task's history: what changed, in words. */
export function changesNote(
  changes: AssistantRepositoryTask["history"][number]["changes"],
): string {
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  return [
    changes.approval &&
      (changes.approval === "start"
        ? "You pressed Start"
        : "You pressed Start anyway"),
    changes.title !== undefined && `Title: ${changes.title}`,
    changes.stage && `Moved to ${stageLabels[changes.stage]}`,
    changes.issue !== undefined &&
      (changes.issue === null ? "Issue removed" : `Issue #${changes.issue}`),
    changes.pr !== undefined &&
      (changes.pr === null ? "PR removed" : `PR #${changes.pr}`),
    changes.waitsFor &&
      (changes.waitsFor.length
        ? `Waits for ${count(changes.waitsFor.length, "task")}`
        : "Waits for nothing"),
    changes.files &&
      (changes.files.length
        ? `Expects to change ${count(changes.files.length, "file")}`
        : "Expects to change no files"),
    changes.thread !== undefined &&
      (changes.thread === null ? "Thread removed" : "Thread set"),
    changes.note !== undefined &&
      (changes.note === null ? "Note removed" : changes.note),
  ]
    .filter((part) => typeof part === "string")
    .join(" · ");
}

export const repositoryUrl = (
  name: string,
  kind: "issues" | "pull",
  number: number,
) => `https://github.com/${name}/${kind}/${number}`;

/** A T3 thread's id from what the operator pasted: the id itself, or a T3 Code link to the thread. */
export function threadIdFrom(pasted: string): string {
  const text = pasted.trim();
  const path =
    /^t3-thread:\/\/v2\/[^/]+\/([^/?#]+)/.exec(text)?.[1] ??
    /^https:\/\/[^/]+\/(?:threads\/)?[^/]+\/([^/?#]+)/.exec(text)?.[1];
  if (path === undefined) return text;
  // A web link escapes the id once; an app link carries it as it is.
  if (text.startsWith("t3-thread:")) return path;
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * Under a repository's name in Settings: its lead, by its thread's title once `threads` lists it
 * and by its id otherwise, and its T3 folder. `threads` is null while they are being read.
 */
export function repositoryDetail(
  { leadThread, t3Project }: { leadThread: string; t3Project: string | null },
  threads: AssistantT3ThreadList["threads"] | null,
): string {
  const lead = threads
    ? (threads.find(({ threadId }) => threadId === leadThread)?.title ??
      leadThread)
    : "…";
  return [`Lead: ${lead}`, t3Project].filter(Boolean).join(" · ");
}

/** Where listing a T3 project's threads for the lead stands: under way, refused as no folder, or done. */
export type ThreadListing = AssistantT3ThreadList | "loading" | "invalid";

/** What Settings says under the T3 project folder about its threads; null once there are some. */
export function threadListNote(listing: ThreadListing | null): string | null {
  if (listing === null) return null;
  if (listing === "loading") return "Reading that project's threads…";
  if (listing === "invalid")
    return "Give the folder's full path, starting with /.";
  if (!listing.available)
    return listing.reason === "no-project"
      ? "No T3 project contains that folder."
      : "Couldn't read that project's threads. Paste a thread ID or link instead.";
  return listing.threads.length
    ? null
    : "That project has no open threads. Paste a thread ID or link instead.";
}

/** Why adding, saving or removing a repository was refused. */
export function repositoryRefusal(
  action: "add" | "save" | "remove",
  code: string,
  fields: readonly string[] = [],
): string {
  if (code === "conflict") return "That repository is already in cab.";
  if (code === "invalid-input")
    return fields.includes("name")
      ? "Name the repository as owner/repo."
      : fields.includes("leadThread")
        ? "Give the lead's T3 thread: its id, or a link copied from T3 Code."
        : fields.includes("slots")
          ? "Slots are a number from 1 to 20."
          : fields.includes("t3Project")
            ? "Give the T3 project folder's full path, starting with /."
            : "Review the fields and try again.";
  if (code === "not-found")
    return "That repository is no longer in cab. Add it again.";
  if (code === "command-outcome-unknown")
    return "We couldn't confirm this was saved. Check the list before trying again.";
  return `Couldn't ${action} the repository. Try again.`;
}
