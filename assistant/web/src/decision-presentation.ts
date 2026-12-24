import {
  type AssistantDecision,
  type AssistantMessage,
  type AssistantRepositoryTask,
  type AssistantRepositoryTasks,
  type RepositoryTaskStage,
  underWayStages,
} from "../../server/contracts.js";
import type {
  Evidence,
  QuestionAnswers,
  QuestionForm,
} from "../../server/questions.js";
import { answerSummary } from "./question-response-state.js";
import { shortDate } from "./date-presentation.js";
import { repositoryLabel } from "./repository-presentation.js";

export const statusLabels = {
  open: { label: "Open", tone: "warning" },
  answered: { label: "Answered", tone: "success" },
  dismissed: { label: "Dismissed", tone: "idle" },
  withdrawn: { label: "Withdrawn", tone: "idle" },
} as const;

/**
 * How a withdrawn decision reads: with its asker's reason when shown, "Expired" when its expiry
 * withdrew it, else plainly withdrawn.
 */
export function withdrawalNote(
  decision: Pick<
    AssistantDecision,
    "withdrawReason" | "expiresAt" | "disposedAt"
  >,
): string {
  if (decision.withdrawReason) return `Withdrawn: ${decision.withdrawReason}`;
  return decision.expiresAt !== null &&
    decision.disposedAt === decision.expiresAt
    ? "Expired"
    : "Withdrawn";
}

/** The label a decision's status shows: a withdrawn one says why, as `withdrawalNote` words it. */
export function statusLabel(decision: AssistantDecision): string {
  return decision.status === "withdrawn"
    ? withdrawalNote(decision)
    : statusLabels[decision.status].label;
}

/**
 * What Today's status line says for the status the service returned, which a replay can make
 * differ from the action sent, naming the card by its title's first line.
 */
export function settledAnnouncement(
  decision: Pick<AssistantDecision, "status" | "kind" | "question">,
): string | null {
  const title = `“${firstWords(cardTitle(decision))}”`;
  return decision.status === "answered"
    ? `Answered ${title}.`
    : decision.status === "dismissed"
      ? `Dismissed ${title}.`
      : null;
}

/** What a card is called: "Notice", as it asks nothing, else `otherwise`, such as "decision" within a sentence. */
export const cardNoun = (
  decision: Pick<AssistantDecision, "kind">,
  otherwise = "Decision",
) => (decision.kind === "notice" ? "Notice" : otherwise);

/** A card's title: its question or headline, or that it is withheld. */
export const cardTitle = (
  decision: Pick<AssistantDecision, "question" | "kind">,
) =>
  decision.question ??
  `${cardNoun(decision, "Question")} withheld: cab can't show it safely.`;

/** What Today announces when a focused card leaves for no reason this page knows, as when it expires. */
export const closedAnnouncement = (decision: Pick<AssistantDecision, "kind">) =>
  `That ${cardNoun(decision, "decision")} is no longer open.`;

/** Why a card's Undo window ended by itself: the decision it acted on changed, or is now settled. */
export function undoCancelledNote(
  decision: Pick<AssistantDecision, "status" | "kind">,
): string {
  const card = cardNoun(decision, "decision");
  return decision.status === "open"
    ? `This ${card} was updated, so your choice was cancelled and nothing was sent. Check it and choose again.`
    : `This ${card} is no longer open, so your choice was cancelled and nothing was sent.`;
}

/** Why an open card's typed or chosen answer went with no Undo window running. */
export const draftClearedNote =
  "This decision was updated, so what you entered was cleared and nothing was recorded. Check it and answer again.";

/** How many decisions are open: "1 decision", "4 decisions". */
export function decisionCount(count: number): string {
  return count === 1 ? "1 decision" : `${count} decisions`;
}

/** What a list of cards holds, its Notices counted apart: "2 decisions, 1 Notice". */
export function cardCount(
  cards: readonly Pick<AssistantDecision, "kind">[],
): string {
  const notices = cards.filter((card) => card.kind === "notice").length;
  const decisions = decisionCount(cards.length - notices);
  if (!notices) return decisions;
  const posted = notices === 1 ? "1 Notice" : `${notices} Notices`;
  return notices === cards.length ? posted : `${decisions}, ${posted}`;
}

/**
 * How many questions wait on the operator, which lights the sign: Today's open decisions, never a
 * Notice or Reading. A snoozed decision counts only while at risk, when Today lists it under At
 * risk. Null when unknown: not read yet, or the last read failed.
 */
export function waitingCount(state: {
  data: { decisions: readonly Pick<AssistantDecision, "kind">[] } | null;
  error: string | null;
}): number | null {
  if (!state.data || state.error) return null;
  return state.data.decisions.filter((d) => d.kind !== "notice").length;
}

/**
 * What Today says when no decision is open: the next check-in, with its weekday when it is not
 * today and its date too from a week on, or that nothing is waiting without one. Times are local.
 */
export function closureNote(
  nextCheckInAt: number | null,
  now: number,
  locales?: Intl.LocalesArgument,
): string {
  if (nextCheckInAt === null) return "Nothing needs you.";
  return `Nothing needs you until ${shortTime(nextCheckInAt, now, locales)}.`;
}

/**
 * A local 2-digit time, with its short weekday first when it is not `now`'s date, and its day and
 * month too from the same weekday next week on, or before today.
 */
function shortTime(
  at: number,
  now: number,
  locales?: Intl.LocalesArgument,
): string {
  const date = new Date(at);
  const today = new Date(now);
  const time = date.toLocaleTimeString(locales, {
    hour: "2-digit",
    minute: "2-digit",
  });
  if (date.toDateString() === today.toDateString()) return time;
  today.setHours(0, 0, 0, 0);
  // By calendar day, so the edge is a local midnight whatever the time of day or DST.
  const weekOn = new Date(today);
  weekOn.setDate(weekOn.getDate() + 7);
  const far = at >= weekOn.getTime() || at < today.getTime();
  return `${date.toLocaleDateString(locales, {
    weekday: "short",
    ...(far && { day: "numeric", month: "short" }),
  })} ${time}`;
}

/** The answer a decision recorded, its lines joined; empty when none is shown. */
function answeredText(decision: Pick<AssistantDecision, "form" | "answers">) {
  return decision.form && decision.answers
    ? answerSummary(decision.form, decision.answers).lines.join("; ")
    : "";
}

/**
 * What another client did with a decision first, with the answer it recorded, when the
 * operator's own answer or dismissal was refused for it: theirs was not sent.
 */
export function settledElsewhereNote(decision: AssistantDecision): string {
  const recorded = answeredText(decision);
  return `Already ${statusLabels[decision.status].label.toLowerCase()} elsewhere${
    recorded ? `: ${recorded}` : ""
  }. Yours was not sent.`;
}

/**
 * An Answered line, as its row and pane say it. `ticked`, once nothing more is owed: the answer,
 * then its time, which "delivered" marks as the reply's (none is owed for cab's own question, or to
 * an asker that collects the answer itself). Otherwise words alone: "Queued to T3 Code" and the
 * answer while its reply waits, or, when `refused` (this tab's own answer lost to it), the
 * `settledElsewhereNote`.
 */
export function answeredNote(
  decision: AssistantDecision,
  refused: boolean,
): { ticked: boolean; words: string; delivered: boolean; at: number | null } {
  const waiting = (words: string) => ({
    ticked: false,
    words,
    delivered: false,
    at: null,
  });
  if (refused) return waiting(settledElsewhereNote(decision));
  const answered = answeredText(decision);
  const reply = decision.reply;
  if (reply?.status === "pending")
    return waiting(
      `Queued${decision.source ? ` to ${sourceAppLabels[decision.source.app]}` : ""}${
        answered && ` · ${answered}`
      }`,
    );
  const delivered = reply?.status === "delivered" && reply.deliveredAt !== null;
  return {
    ticked: true,
    // A blank or withheld answer has no words of its own.
    words: answered || "Answered",
    delivered,
    at: delivered ? reply.deliveredAt : decision.disposedAt,
  };
}

/** The task a question is about, by its title in `repositories`, else by its repository; null for none. */
export function aboutTask(
  { repositoryTask }: Pick<AssistantDecision, "repositoryTask">,
  repositories: readonly Pick<
    AssistantRepositoryTasks,
    "name" | "displayName" | "tasks"
  >[] = [],
): string | null {
  if (!repositoryTask) return null;
  const title = repositories
    .flatMap(({ tasks }) => tasks)
    .find(({ id }) => id === repositoryTask.id)?.title;
  if (title) return `About: ${title}`;
  const repository = repositories.find(
    ({ name }) => name === repositoryTask.repository,
  );
  return `About a task in ${repository ? repositoryLabel(repository) : repositoryTask.repository}`;
}

/** A settled decision's recorded answer, as its "Reply not delivered" card shows it; else how it ended. */
export function recordedAnswer(decision: AssistantDecision): string {
  const answered = answeredText(decision);
  return answered ? `Recorded answer: ${answered}` : statusLabel(decision);
}

/**
 * Where a decision's reply to its outside asker stands, as its card says it; null when none is owed.
 */
export function replyNote(
  decision: Pick<AssistantDecision, "reply" | "source">,
): string | null {
  const reply = decision.reply;
  if (!reply) return null;
  const to = decision.source
    ? ` to ${sourceAppLabels[decision.source.app]}`
    : "";
  if (reply.status === "delivered") return `Reply delivered${to}`;
  if (reply.status === "pending") return `Sending reply${to}`;
  return `Reply not delivered${to}: ${reply.failure ?? "unknown failure"}`;
}

/** Each source app as a card names it. */
export const sourceAppLabels = {
  t3: "T3 Code",
  github: "GitHub",
  web: "Web",
} as const;

/**
 * Where a decision's Open link goes on this device: an iPhone or iPad opens the https address,
 * anything else the app link first. Null with the plain reason when nothing opens here, and
 * null outright for a decision with no source. A web address opens beside cab (`newTab`); an
 * app link opens the app.
 */
export function sourceLink(
  decision: Pick<AssistantDecision, "source">,
  ios: boolean,
): {
  name: string;
  href: string | null;
  newTab: boolean;
  note: string | null;
} | null {
  const source = decision.source;
  if (!source) return null;
  const name = sourceAppLabels[source.app];
  const href = ios ? source.links.web : (source.links.app ?? source.links.web);
  const protocol = href && URL.canParse(href) ? new URL(href).protocol : null;
  return {
    name,
    href,
    newTab: protocol === "http:" || protocol === "https:",
    note: href ? null : `No link back to ${name} on this device`,
  };
}

/**
 * The frame row of a Today card: who asked (the credential, or cab for its own), the avatar's
 * initials and hue (0 to 8, from the name), and when it was asked, or "Updated" and when its
 * asker last updated it, as `closureNote` words times. The source is the toolbar's.
 */
export function cardFrame(
  decision: Pick<AssistantDecision, "outside" | "createdAt" | "updatedAt">,
  now: number,
  locales?: Intl.LocalesArgument,
): {
  name: string;
  initials: string;
  hue: number;
  asked: string;
} {
  const name = decision.outside?.name ?? "cab";
  const words = name.match(/[\p{L}\p{N}]+/gu) ?? [name];
  const initials = (
    words.length > 1
      ? [...words[0]!][0]! + [...words[1]!][0]!
      : [...words[0]!].slice(0, 2).join("")
  ).toUpperCase();
  return {
    name,
    initials,
    hue: [...name].reduce((sum, c) => sum + c.codePointAt(0)!, 0) % 9,
    asked:
      decision.updatedAt === undefined
        ? shortDate(decision.createdAt, now, locales)
        : `Updated ${shortDate(decision.updatedAt, now, locales)}`,
  };
}

/** Whole words, in any case. */
const named = (words: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}])${words}(?![\\p{L}\\p{N}])`, "iu");

/** Each agent cab draws a glyph for, with the words in a credential's name that mean it. */
const agentNames = {
  claude: named("claude"),
  codex: named("codex"),
  antigravity: named("antigravity"),
  pi: named("pi"),
  opencode: named("open ?code"),
  cursor: named("cursor"),
};
export type AgentGlyph = keyof typeof agentNames;

/** The glyph of the agent a credential's name mentions as a whole word; null leaves its initials. */
export function agentGlyph(name: string): AgentGlyph | null {
  for (const [glyph, words] of Object.entries(agentNames))
    if (words.test(name)) return glyph as AgentGlyph;
  return null;
}

/**
 * The one context line a Today card shows under its title: a Notice's context, or a lone
 * question's description, unless it only repeats the title; null for none.
 */
export function contextLine(
  decision: Pick<AssistantDecision, "question" | "form" | "context">,
): string | null {
  if (decision.context) return decision.context;
  const [question, ...others] = decision.form?.questions ?? [];
  const description = question?.description;
  return !others.length && description && description !== decision.question
    ? description
    : null;
}

/**
 * What a finding's decision says about the decision it replaces: the earlier answer with the day
 * it was recorded, when that answer can be shown; otherwise only that it replaces one. Null when
 * it replaces none. `format` renders a day.
 */
export function lineageNote(
  decision: Pick<AssistantDecision, "follows">,
  format: (at: number) => string,
): string | null {
  const prior = decision.follows;
  if (!prior) return null;
  const lines =
    prior.status === "answered" && prior.form && prior.answers
      ? answerSummary(prior.form, prior.answers).lines
      : [];
  if (!lines.length || prior.disposedAt === null)
    return "Replaces an earlier decision";
  const summary = lines.join("; ");
  return `Follows your ${format(prior.disposedAt)} choice: ${summary}`;
}

/** A text's first line, at most 60 characters. */
function firstWords(text: string): string {
  const line = text.trim().split(/\r?\n/)[0]!;
  const characters = [...line];
  return characters.length <= 60
    ? line
    : `${characters.slice(0, 59).join("").trimEnd()}…`;
}

/** What an answer chose or said, as 'chose “Retry same key”'; null when every question was left blank. */
function answeredPhrase(
  form: QuestionForm,
  answers: QuestionAnswers,
): string | null {
  const { lines } = answerSummary(form, answers);
  // An optional question may have been left blank.
  if (!lines.length) return null;
  const chose = Object.values(answers).every((a) => a.text === "");
  return `${chose ? "chose" : "answered"} “${firstWords(lines.join("; "))}”`;
}

/**
 * What was last answered in a Today decision's thread before it was asked, up to the day the card
 * adds: 'Earlier: you chose “Retry same key”,'.
 */
export function earlierNote({
  form,
  answers,
}: Pick<
  NonNullable<AssistantDecision["earlier"]>,
  "form" | "answers"
>): string {
  const phrase = answeredPhrase(form, answers);
  return phrase ? `Earlier: you ${phrase},` : "Earlier: you answered,";
}

/** A settled decision's one line, before its day: 'You chose “Retry same key”,', 'Dismissed,'. */
export function settledNote(decision: AssistantDecision): string {
  const phrase =
    decision.status === "answered" &&
    decision.form &&
    decision.answers &&
    answeredPhrase(decision.form, decision.answers);
  return phrase ? `You ${phrase},` : `${statusLabel(decision)},`;
}

/** The watch that raised a decision, by its instruction's first 60 characters; null for none. */
export function watchNote(
  decision: Pick<AssistantDecision, "watch">,
): string | null {
  if (!decision.watch) return null;
  const instruction = firstWords(decision.watch.instruction ?? "");
  return instruction ? `From watch: ${instruction}` : "From a watch";
}

/**
 * A thread's messages in the order its read gives them, which a moved task's older messages
 * keep, with each decision placed before the first message sent after it was asked.
 */
export function threadEntries(
  messages: readonly AssistantMessage[],
  decisions: readonly AssistantDecision[],
): ({ message: AssistantMessage } | { decision: AssistantDecision })[] {
  const entries: (
    | { message: AssistantMessage }
    | { decision: AssistantDecision }
  )[] = [];
  let next = 0;
  for (const message of messages) {
    while (
      next < decisions.length &&
      decisions[next]!.createdAt < message.createdAt
    )
      entries.push({ decision: decisions[next++]! });
    entries.push({ message });
  }
  for (const decision of decisions.slice(next)) entries.push({ decision });
  return entries;
}

/** A state chip: its colour, its words, and the state whose icon goes beside them. */
export interface DecisionChip {
  tone: "attn" | "idle" | "risk";
  words: string;
  icon?: "at-risk" | "not-confirmed" | "not-delivered" | "snoozed";
}

/** The chip of an answer or dismissal whose outcome is unknown until Retry or Discard. */
export const notConfirmedChip: DecisionChip = {
  tone: "attn",
  words: "Not confirmed",
  icon: "not-confirmed",
};

/**
 * The one state chip a decision's card shows, first match wins: its reply failed, it is at risk
 * (with the time left), snoozed, due, expiring, or the next check-in; null for none. Times are
 * local, as `closureNote` words them.
 */
export function decisionChip(
  decision: Pick<
    AssistantDecision,
    "reply" | "atRisk" | "deadline" | "snoozedUntil" | "expiresAt"
  >,
  now: number,
  nextCheckInAt: number | null,
  locales?: Intl.LocalesArgument,
): DecisionChip | null {
  const at = (time: number) => shortTime(time, now, locales);
  if (decision.reply?.status === "failed")
    return {
      tone: "risk",
      words: "Reply not delivered",
      icon: "not-delivered",
    };
  if (decision.atRisk) {
    const left = (decision.deadline ?? now) - now;
    const words =
      left <= 0
        ? "overdue"
        : left < 3_600_000
          ? `${Math.floor(left / 60_000)}m left`
          : `${Math.floor(left / 3_600_000)}h left`;
    return { tone: "attn", words: `At risk · ${words}`, icon: "at-risk" };
  }
  if (decision.snoozedUntil !== null)
    return {
      tone: "idle",
      words: `Snoozed · until ${at(decision.snoozedUntil)}`,
      icon: "snoozed",
    };
  if (decision.deadline !== null)
    return { tone: "idle", words: `Due ${at(decision.deadline)}` };
  if (decision.expiresAt !== null)
    return { tone: "idle", words: `Expires ${at(decision.expiresAt)}` };
  if (nextCheckInAt !== null)
    return { tone: "idle", words: `Next check-in ${at(nextCheckInAt)}` };
  return null;
}

/** How long a decision needs before its deadline: "Allow 30 min to prepare"; null for none. */
export function preparationNote(
  decision: Pick<AssistantDecision, "preparationMinutes">,
): string | null {
  return decision.preparationMinutes
    ? `Allow ${decision.preparationMinutes} min to prepare`
    : null;
}

/** The snooze choices, each ending a snooze from `now`: in an hour, or 9:00 tomorrow locally. */
export const snoozeChoices: { label: string; until: (now: Date) => number }[] =
  [
    { label: "For 1 hour", until: (now) => now.getTime() + 60 * 60 * 1000 },
    {
      label: "Until tomorrow",
      until: (now) => {
        const tomorrow = new Date(now);
        tomorrow.setDate(tomorrow.getDate() + 1);
        tomorrow.setHours(9, 0, 0, 0);
        return tomorrow.getTime();
      },
    },
  ];

/**
 * The one answer a decision's Enter key and labelled button give: the sole recommended option
 * of a form that is a single single-choice question and preselects nothing else. Null for any
 * other form, which keeps its Answer button and cannot be answered by Enter alone.
 */
export function recommendedAnswer(
  form: QuestionForm | null,
): { questionId: string; optionId: string; label: string } | null {
  const [question, ...others] = form?.questions ?? [];
  if (!question || others.length || question.kind !== "single-choice")
    return null;
  const [optionId, ...more] = question.recommended ?? [];
  const option = question.options.find((o) => o.id === optionId);
  if (!option || more.length) return null;
  if (!(question.preselected ?? [optionId]).every((id) => id === optionId))
    return null;
  return { questionId: question.id, optionId: option.id, label: option.label };
}

/**
 * The options keys 1 to 9 choose: the first nine of a form that is exactly one single-choice
 * question; null for any other form.
 */
export function keyedOptions(form: QuestionForm | null): {
  questionId: string;
  options: { id: string; label: string }[];
} | null {
  const [question, ...others] = form?.questions ?? [];
  if (!question || others.length || question.kind !== "single-choice")
    return null;
  return {
    questionId: question.id,
    options: question.options
      .slice(0, 9)
      .map(({ id, label }) => ({ id, label })),
  };
}

export type Fact = Extract<Evidence[number], { kind: "fact" }>;

/** The text a fact's status shows; the colour only repeats it. */
export const evidenceStatusLabels = {
  ok: "OK",
  warn: "Warning",
  fail: "Failed",
} as const satisfies Record<NonNullable<Fact["status"]>, string>;

/**
 * What Today shows as a card's main element until agents can name one: the first four facts, in
 * the order sent. `rest` holds every other item, sources included, in its original order.
 */
export function collapsedFacts(evidence: Evidence): {
  facts: Fact[];
  rest: Evidence;
} {
  const facts = evidence
    .filter((item): item is Fact => item.kind === "fact")
    .slice(0, 4);
  return {
    facts,
    rest: evidence.filter(
      (item) => item.kind !== "fact" || !facts.includes(item),
    ),
  };
}

/** The disclosure holding the evidence Today's question does not show at once: "3 more checks". */
export const moreEvidenceLabel = (count: number) =>
  count === 1 ? "1 more check" : `${count} more checks`;

/** A source's link, only when it is an http: or https: URL; anything else is shown as plain text. */
export function webLink(url: string | undefined): string | null {
  try {
    const { protocol } = new URL(url ?? "");
    return protocol === "http:" || protocol === "https:" ? url! : null;
  } catch {
    return null;
  }
}

/** One row of Today's list: what it opens is named by its `id`, the address `/today/<id>`. */
export type TodayItem<D, R> =
  | { kind: "decision"; id: string; decision: D }
  | { kind: "snoozed"; id: string; decision: D; until: number }
  | { kind: "undelivered"; id: string; decision: D }
  | { kind: "sent"; id: string; decision: D }
  | {
      kind: "task";
      id: string;
      task: AssistantRepositoryTask;
      /** Its repository's name. */
      repository: string;
      /** What the operator calls that repository. */
      label: string;
    }
  | { kind: "reading"; id: string; reading: R };

export type TodaySectionKey =
  | "risk"
  | "stopped"
  | "holding"
  | "waiting"
  | "needs"
  | "tasks"
  | "undelivered"
  | "notices"
  | "snoozed"
  | "sent"
  | "reading";

const sectionTitles: Record<TodaySectionKey, string> = {
  risk: "At risk",
  stopped: "Stopped on you",
  holding: "Holding up work",
  waiting: "Waiting on you",
  needs: "Needs you",
  tasks: "Tasks",
  undelivered: "Not delivered",
  notices: "Notices",
  snoozed: "Snoozed",
  sent: "Answered",
  reading: "Reading",
};

/** The sections this browser remembers as folded; with nothing readable remembered, Answered alone. */
export function foldedSections(
  remembered: string | null,
): ReadonlySet<TodaySectionKey> {
  try {
    const keys: unknown = JSON.parse(remembered ?? "null");
    if (Array.isArray(keys))
      return new Set(
        (Object.keys(sectionTitles) as TodaySectionKey[]).filter((key) =>
          keys.includes(key),
        ),
      );
  } catch {
    // Not what cab stored: start afresh.
  }
  return new Set(["sent"]);
}

/** Where focus went when the open item left Today: to the next, or why to none. */
export function leftAnnouncement(
  left: "decision" | "reply",
  now: "next" | "folded" | "none",
): string {
  if (now === "next") return `Moved to the next ${left}.`;
  const plural = left === "reply" ? "replies" : "decisions";
  return now === "folded"
    ? `The other ${plural} are in folded sections.`
    : `No ${plural} left.`;
}

/**
 * Today's list in the order it shows: At risk (most urgent first: earliest deadline, then the
 * service's order), Stopped on you, Holding up work, Waiting on you, Not delivered, Notices,
 * Snoozed, Answered, then Reading. A question is in the first section it fits, by what its asker says it
 * blocks. Every other section keeps the service's order, and an empty section is left out.
 *
 * Once the operator has added a repository, one Needs you section holds the first four's questions
 * in that order, and one Tasks section follows Not delivered: those under way, stopped, up next and
 * held, then those finished on the local date `day`, newest first.
 */
export function todaySections<
  D extends Pick<
    AssistantDecision,
    "id" | "kind" | "atRisk" | "deadline" | "stopped" | "holdsUp"
  >,
  R extends { messageId: string },
>(today: {
  decisions: readonly D[];
  snoozed: readonly { decision: D; until: number }[];
  undelivered: readonly D[];
  sent: readonly D[];
  reading: readonly R[];
  repositories?:
    | readonly Pick<
        AssistantRepositoryTasks,
        "name" | "displayName" | "tasks"
      >[]
    | undefined;
  /** The local date, as `toDateString` writes it. */
  day?: string;
}): { key: TodaySectionKey; title: string; items: TodayItem<D, R>[] }[] {
  const position = new Map(today.decisions.map((d, i) => [d, i]));
  const open = (d: D) => ({ kind: "decision" as const, id: d.id, decision: d });
  const asking = today.decisions.filter(
    (d) => !d.atRisk && d.kind !== "notice",
  );
  const sections: [TodaySectionKey, TodayItem<D, R>[]][] = [
    [
      "risk",
      today.decisions
        .filter((d) => d.atRisk)
        .sort(
          (a, b) =>
            (a.deadline ?? Infinity) - (b.deadline ?? Infinity) ||
            position.get(a)! - position.get(b)!,
        )
        .map(open),
    ],
    ["stopped", asking.filter((d) => d.stopped).map(open)],
    ["holding", asking.filter((d) => !d.stopped && d.holdsUp).map(open)],
    ["waiting", asking.filter((d) => !d.stopped && !d.holdsUp).map(open)],
    [
      "undelivered",
      today.undelivered.map((d) => ({
        kind: "undelivered" as const,
        id: d.id,
        decision: d,
      })),
    ],
    [
      "notices",
      today.decisions.filter((d) => !d.atRisk && d.kind === "notice").map(open),
    ],
    [
      "snoozed",
      today.snoozed.map(({ decision, until }) => ({
        kind: "snoozed" as const,
        id: decision.id,
        decision,
        until,
      })),
    ],
    [
      "sent",
      today.sent.map((d) => ({ kind: "sent" as const, id: d.id, decision: d })),
    ],
    [
      "reading",
      today.reading.map((r) => ({
        kind: "reading" as const,
        id: r.messageId,
        reading: r,
      })),
    ],
  ];
  if (today.repositories?.length) {
    const [risk, stopped, holding, waiting, undelivered, ...rest] = sections;
    const tasks = today.repositories
      .flatMap((repository) =>
        repository.tasks.map((task) => ({
          kind: "task" as const,
          id: task.id,
          task,
          repository: repository.name,
          label: repositoryLabel(repository),
        })),
      )
      .sort((a, b) => a.task.createdAt - b.task.createdAt);
    const at = (...stages: RepositoryTaskStage[]) =>
      tasks.filter(({ task }) => stages.includes(task.stage));
    const day = today.day ?? new Date().toDateString();
    sections.splice(
      0,
      sections.length,
      [
        "needs",
        [risk!, stopped!, holding!, waiting!].flatMap(([, items]) => items),
      ],
      undelivered!,
      [
        "tasks",
        [
          ...at(...underWayStages),
          ...at("stopped"),
          ...at("queued"),
          ...at("held"),
          ...at("done", "cancelled")
            .filter(
              ({ task }) =>
                task.finishedAt !== null &&
                new Date(task.finishedAt).toDateString() === day,
            )
            .sort((a, b) => b.task.finishedAt! - a.task.finishedAt!),
        ],
      ],
      ...rest,
    );
  }
  return sections
    .filter(([, items]) => items.length > 0)
    .map(([key, items]) => ({ key, title: sectionTitles[key], items }));
}

/** The repository an item of Today's list belongs to; null for one about no repository. */
export const itemRepository = (
  item: TodayItem<Pick<AssistantDecision, "repositoryTask">, unknown>,
): string | null =>
  item.kind === "task"
    ? item.repository
    : item.kind === "reading"
      ? null
      : (item.decision.repositoryTask?.repository ?? null);

/** Beside a repository filter: how many waiting questions it leaves out; null for none. */
export const filteredOutNote = (count: number): string | null =>
  count
    ? `${count === 1 ? "1 question" : `${count} questions`} outside this repository`
    : null;

/**
 * The open decisions Today's list shows, so arrivals wait rather than move its rows: those it
 * already showed, and the one its address opens. All of them while it is opening (`all`), or when
 * none it showed is still `listed`. One that left, as by a snooze, waits when it comes back.
 * Returns `shown` itself when nothing changes.
 */
export function admittedIds(
  shown: ReadonlySet<string>,
  open: readonly string[],
  {
    listed,
    addressed,
    all,
  }: { listed: readonly string[]; addressed: string | null; all: boolean },
): ReadonlySet<string> {
  const next =
    all || !listed.some((id) => shown.has(id))
      ? open
      : open.filter((id) => shown.has(id) || id === addressed);
  return next.length === shown.size && next.every((id) => shown.has(id))
    ? shown
    : new Set(next);
}

/** The button that shows held arrivals: "3 new", "3 new, 1 at risk", or "1 new, at risk". */
export function newArrivalsLabel(
  held: readonly Pick<AssistantDecision, "atRisk">[],
): string {
  const risk = held.filter((d) => d.atRisk).length;
  const words = `${held.length} new`;
  if (!risk) return words;
  return held.length === 1 ? `${words}, at risk` : `${words}, ${risk} at risk`;
}

/** Read out once when arrivals start to wait; it stays the same while more join them. */
export const arrivalsWaitingNote =
  "New questions or Notices are waiting. Show them from Today's list.";

/** An action's words in the Undo bar: their first line, cut at 60 characters. */
function brief(text: string): string {
  const line = text.split("\n", 1)[0] ?? "";
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}

/** What the Undo bar says while an answer waits: 'Answering “Hold off”'. */
export const answeringLabel = (words: string) => `Answering “${brief(words)}”`;

/** What the Undo bar says while a dismissal waits: 'Dismissing “Ship 4.2?”'. */
export const dismissingLabel = (title: string) =>
  `Dismissing “${brief(title)}”`;

/** What the Undo bar says while a snooze waits; `until` is already formatted. */
export const snoozingLabel = (until: string) => `Snoozing until ${until}`;

/** What the Undo bar leaves for assistive technology once Undo takes an action back. */
export const undoneNote = "Undone.";

/** Why an action waits for Retry or Discard: `label` is what the Undo bar said. */
export const unconfirmedNote = (label: string) =>
  `${label}: we couldn't confirm this was recorded. Retry sends the same request and never records it twice.`;

/** The Retry button of an action whose outcome is unknown. */
export const retryLabel = (kind: "answer" | "dismiss" | "snooze") =>
  kind === "answer"
    ? "Retry answer"
    : kind === "dismiss"
      ? "Retry dismiss"
      : "Retry";

/** Why Sign out stopped: actions whose outcome is unknown would lose their Retry. */
export function signOutBlockedNote(unconfirmed: number): string {
  return unconfirmed === 1
    ? "Couldn't sign out: 1 choice isn't confirmed as recorded. Retry or discard it on its question, or in the bar at the foot of the page, then sign out."
    : `Couldn't sign out: ${unconfirmed} choices aren't confirmed as recorded. Retry or discard each on its question, or in the bar at the foot of the page, then sign out.`;
}

/** A choice this tab couldn't store, so it was neither queued nor sent. */
export const notQueuedNote =
  "Couldn't keep this choice in this tab, so nothing was sent. Try again.";

/** The Undo bar's label for an optional question answered with nothing. */
export const blankAnswerLabel = "Answering with no answer";

/** Why own words can't be sent yet: shorter or longer than the question allows. */
export function textBoundsNote(
  length: number,
  minLength: number | undefined,
  maxLength: number | undefined,
): string | null {
  if (minLength !== undefined && length > 0 && length < minLength)
    return `Write at least ${minLength} ${minLength === 1 ? "character" : "characters"}.`;
  if (maxLength !== undefined && length > maxLength)
    return `Keep it to ${maxLength} ${maxLength === 1 ? "character" : "characters"} or fewer.`;
  return null;
}
