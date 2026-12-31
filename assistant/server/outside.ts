import { randomUUID } from "node:crypto";
import type {
  AssistantDecision,
  AssistantOutsideDecisionCreate,
  AssistantOutsideDecisionUpdate,
  OutsideSource,
} from "./contracts.js";
import type { Database } from "./db.js";
import {
  type Evidence,
  expiryRefusal,
  type QuestionForm,
  questionToolRefusal,
} from "./questions.js";
import { evidenceStrings, formStrings } from "./redaction.js";

/** An outside decision's question, or a Notice, as stored: a plain prompt, or a form. */
export interface OutsideQuestion {
  /** It asks nothing: its headline and context are stored as a question's are, and never answered. */
  notice: boolean;
  kind: "plain" | "form";
  prompt: string | null;
  form: QuestionForm | null;
  /** Its headline, which titles the task and any new thread. */
  headline: string;
  /** What the asker checked, as given. */
  evidence: Evidence;
  /** Why the asker says it cannot continue, and what it says waits on the answer; null when not given. */
  stopped: string | null;
  holdsUp: string[] | null;
  /** The id of the option that approves the merge; null when the asker marked none. */
  approvesMerge: string | null;
  /** The asker's strings the secret check covers, evidence and what it blocks included. */
  strings: string[];
}

const dayMs = 24 * 60 * 60_000;
/** How long a Notice shows when its request sets no expiry, and the longest it may ask for. */
const noticeMs = { default: dayMs, max: 7 * dayMs };

/** When an outside card is due and expires, in epoch milliseconds. */
export interface OutsideTimes {
  deadline: number | null;
  preparationMs: number;
  expiresAt: number | null;
}

/**
 * The times an outside request sets, or null when its expiry is refused: not later than `now`,
 * before its deadline, or for a Notice, which always expires, too far ahead.
 */
export function outsideTimes(
  request: AssistantOutsideDecisionUpdate,
  now: number,
): OutsideTimes | null {
  const at = (time: string | undefined) =>
    time === undefined ? null : Date.parse(time);
  if ("notice" in request) {
    const expiresAt = at(request.expiresAt) ?? now + noticeMs.default;
    return expiresAt > now && expiresAt <= now + noticeMs.max
      ? { deadline: null, preparationMs: 0, expiresAt }
      : null;
  }
  const deadline = at(request.deadline),
    expiresAt = at(request.expiresAt);
  return expiryRefusal(deadline, expiresAt, now)
    ? null
    : {
        deadline,
        preparationMs: (request.preparationMinutes ?? 0) * 60_000,
        expiresAt,
      };
}

/**
 * The question an outside request asks, stored as the agent ask tool stores it, or null when the
 * ask tool's rules refuse it (its headline rules, or `preparationMinutes` without a `deadline`)
 * or `approvesMerge` does not name exactly one option of a one-question form.
 * A Notice's headline and context are held to the same rules and stored the same way.
 */
export function outsideQuestion(
  request: AssistantOutsideDecisionCreate,
): OutsideQuestion | null {
  const {
    commandId: _c,
    threadId: _t,
    subject: _s,
    source: _source,
    repositoryTaskId: _repositoryTask,
    approvesMerge: mark,
    ...content
  } = { repositoryTaskId: undefined, approvesMerge: undefined, ...request };
  const notice = "notice" in content;
  const asked = notice
    ? {
        question: content.notice,
        context: content.context,
        evidence: content.evidence,
      }
    : content;
  if (questionToolRefusal(asked)) return null;
  if (
    !notice &&
    content.preparationMinutes !== undefined &&
    content.deadline === undefined
  )
    return null;
  let approvesMerge: string | null = null;
  if (mark !== undefined) {
    const [only, ...others] =
      "form" in asked ? asked.form.questions : ([] as never[]);
    const [option, ...same] =
      !others.length && only && "options" in only
        ? only.options.filter((o) => o.label === mark)
        : [];
    if (!option || same.length) return null;
    approvesMerge = option.id;
  }
  const evidence = asked.evidence ?? [];
  const blocks = {
    stopped: (!notice && content.stopped) || null,
    holdsUp: (!notice && content.holdsUp) || null,
  };
  const attached = [
    ...evidenceStrings(evidence),
    ...blockStrings(blocks.stopped, blocks.holdsUp),
  ];
  if ("form" in asked)
    return {
      notice,
      kind: "form",
      prompt: null,
      form: asked.form,
      headline: asked.form.questions[0]!.label,
      evidence,
      ...blocks,
      approvesMerge,
      strings: [...formStrings(asked.form), ...attached],
    };
  // A plain question with context is stored as a one-question form, as the ask tool does.
  if (asked.context) {
    const form: QuestionForm = {
      version: 1,
      questions: [
        {
          id: "answer",
          kind: "free-text",
          label: asked.question,
          description: asked.context,
          required: true,
          minLength: 1,
        },
      ],
    };
    return {
      notice,
      kind: "form",
      prompt: null,
      form,
      headline: asked.question,
      evidence,
      ...blocks,
      approvesMerge,
      strings: [...formStrings(form), ...attached],
    };
  }
  return {
    notice,
    kind: "plain",
    prompt: asked.question,
    form: null,
    headline: asked.question,
    evidence,
    ...blocks,
    approvesMerge,
    strings: [asked.question, ...attached],
  };
}

/** What a question says it blocks, as strings the secret check covers like the question's. */
export const blockStrings = (
  stopped: string | null,
  holdsUp: readonly string[] | null,
): string[] => [...(stopped === null ? [] : [stopped]), ...(holdsUp ?? [])];

/**
 * The thread an outside decision goes in: the one named, else the thread the same credential's
 * latest outside task with this subject is in now, else none (the caller makes one). A named
 * thread must exist.
 */
export function outsideThread(
  db: Database,
  credentialId: string,
  request: Pick<AssistantOutsideDecisionCreate, "threadId" | "subject">,
): string | undefined {
  if (request.threadId !== undefined) return request.threadId;
  if (request.subject === undefined) return undefined;
  // Insertion order: the clock can go back.
  const row = db
    .prepare(
      `SELECT t.threadId FROM outside_tasks o JOIN tasks t ON t.id = o.taskId
        WHERE o.credentialId = ? AND o.subject = ? ORDER BY o.rowid DESC LIMIT 1`,
    )
    .get(credentialId, request.subject) as { threadId: string } | undefined;
  return row?.threadId;
}

/**
 * Records an outside task in `threadId` with its placeholder run and its one open decision or
 * Notice, inside the caller's transaction. The placeholder is done and never dispatched, and the decision counts
 * as carried by it, so no answer is ever owed to a run. Returns the decision's id.
 */
export function insertOutsideDecision(
  db: Database,
  input: {
    threadId: string;
    credentialId: string;
    subject: string | undefined;
    source: OutsideSource | undefined;
    /** The repository task it is about. */
    repositoryTaskId: string | undefined;
    title: string;
    question: OutsideQuestion;
    times: OutsideTimes;
    now: number;
  },
): string {
  const taskId = randomUUID(),
    runId = randomUUID(),
    decisionId = randomUUID(),
    { now, question, times } = input;
  db.prepare(
    "INSERT INTO tasks (id, threadId, title, state, runtime, sessionId, createdAt) VALUES (?, ?, ?, 'open', NULL, NULL, ?)",
  ).run(taskId, input.threadId, input.title, now);
  db.prepare(
    "INSERT INTO outside_tasks (taskId, credentialId, subject, source, notice, repositoryTaskId, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(
    taskId,
    input.credentialId,
    input.subject ?? null,
    input.source ? JSON.stringify(input.source) : null,
    question.notice ? 1 : 0,
    input.repositoryTaskId ?? null,
    now,
  );
  db.prepare(
    "INSERT INTO runs (id, taskId, state, prompt, turnId, dispatchedAt, createdAt, finishedAt) VALUES (?, ?, 'done', '', NULL, NULL, ?, ?)",
  ).run(runId, taskId, now, now);
  db.prepare(
    `INSERT INTO questions (id, taskId, runId, kind, prompt, form, request, requestItemId, withheld, status, answers, revision,
      deliveredRunId, createdAt, deadline, preparationMs, evidence, expiresAt, stopped, holdsUp, approvesMerge)
      VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 0, 'open', NULL, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    decisionId,
    taskId,
    runId,
    question.kind,
    question.prompt,
    question.form && JSON.stringify(question.form),
    runId,
    now,
    times.deadline,
    times.preparationMs,
    question.evidence.length ? JSON.stringify(question.evidence) : null,
    times.expiresAt,
    question.stopped,
    question.holdsUp && JSON.stringify(question.holdsUp),
    question.approvesMerge,
  );
  return decisionId;
}

/**
 * Replaces an open outside decision's question, what it blocks, deadline and expiry in place, inside the caller's
 * transaction. The new revision refuses an answer or dismissal of the old content.
 */
export function updateOutsideDecision(
  db: Database,
  input: {
    decisionId: string;
    question: OutsideQuestion;
    times: OutsideTimes;
    now: number;
  },
): void {
  const { question, times } = input;
  db.prepare(
    `UPDATE questions SET kind = ?, prompt = ?, form = ?, evidence = ?, deadline = ?,
      preparationMs = ?, expiresAt = ?, stopped = ?, holdsUp = ?, approvesMerge = ?, updatedAt = ?, revision = revision + 1 WHERE id = ?`,
  ).run(
    question.kind,
    question.prompt,
    question.form && JSON.stringify(question.form),
    question.evidence.length ? JSON.stringify(question.evidence) : null,
    times.deadline,
    times.preparationMs,
    times.expiresAt,
    question.stopped,
    question.holdsUp && JSON.stringify(question.holdsUp),
    question.approvesMerge,
    input.now,
    input.decisionId,
  );
}

/** A source's own strings, which the secret check covers like the question's. */
export function sourceStrings(source: OutsideSource | undefined): string[] {
  if (!source) return [];
  const strings =
    source.app === "t3"
      ? [source.environmentId, source.threadId]
      : source.app === "github"
        ? [source.url]
        : [source.url, ...(source.replyWebhook ? [source.replyWebhook] : [])];
  return strings.flatMap((value) => {
    const decoded = percentDecoded(value);
    return decoded === value ? [value] : [value, decoded];
  });
}

// Non-fatal, so invalid bytes become U+FFFD rather than hiding the valid bytes around them;
// ignoreBOM keeps a leading U+FEFF that a secret may start with.
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** One decoding pass that never throws, so a secret sent percent-encoded is still found. */
function percentDecoded(value: string): string {
  return value.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) =>
    utf8.decode(
      Uint8Array.from(run.slice(1).split("%"), (hex) => parseInt(hex, 16)),
    ),
  );
}

/**
 * A source as a decision read shows it: its app and the links that open it. T3's web link needs
 * `t3WebUrl`, the https origin T3 serves its threads at; its webhook is never shown.
 */
export function shownSource(
  source: OutsideSource,
  t3WebUrl: string | undefined,
): NonNullable<AssistantDecision["source"]> {
  if (source.app !== "t3")
    return { app: source.app, links: { app: null, web: source.url } };
  const { environmentId: env, threadId: thread } = source;
  return {
    app: "t3",
    links: {
      // The app link carries the ids as T3 writes them; its web router decodes each path segment.
      app: `t3-thread://v2/${env}/${thread}`,
      // `t3WebUrl` is an origin, as config.json's schema leaves it.
      web: t3WebUrl
        ? `${t3WebUrl}/${encodeURIComponent(env)}/${encodeURIComponent(thread)}`
        : null,
    },
  };
}
