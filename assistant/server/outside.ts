import { randomUUID } from "node:crypto";
import type {
  AssistantDecision,
  AssistantOutsideDecisionCreate,
  OutsideSource,
} from "./contracts.js";
import type { Database } from "./db.js";
import {
  type Evidence,
  type QuestionForm,
  questionToolRefusal,
} from "./questions.js";
import { evidenceStrings, formStrings } from "./redaction.js";

/** An outside decision's question as stored: a plain prompt, or a form. */
export interface OutsideQuestion {
  kind: "plain" | "form";
  prompt: string | null;
  form: QuestionForm | null;
  /** Its headline, which titles the task and any new thread. */
  headline: string;
  /** What the asker checked, as given. */
  evidence: Evidence;
  /** The asker's strings the secret check covers, evidence included. */
  strings: string[];
}

/**
 * The question an outside request asks, stored as the agent ask tool stores it, or null when the
 * ask tool's rules refuse it: its headline rules, or `preparationMinutes` without a `deadline`.
 */
export function outsideQuestion(
  request: AssistantOutsideDecisionCreate,
): OutsideQuestion | null {
  const {
    commandId: _c,
    threadId: _t,
    subject: _s,
    source: _source,
    ...asked
  } = request;
  if (questionToolRefusal(asked)) return null;
  if (asked.preparationMinutes !== undefined && !asked.deadline) return null;
  const evidence = asked.evidence ?? [];
  if ("form" in asked)
    return {
      kind: "form",
      prompt: null,
      form: asked.form,
      headline: asked.form.questions[0]!.label,
      evidence,
      strings: [...formStrings(asked.form), ...evidenceStrings(evidence)],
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
      kind: "form",
      prompt: null,
      form,
      headline: asked.question,
      evidence,
      strings: [...formStrings(form), ...evidenceStrings(evidence)],
    };
  }
  return {
    kind: "plain",
    prompt: asked.question,
    form: null,
    headline: asked.question,
    evidence,
    strings: [asked.question, ...evidenceStrings(evidence)],
  };
}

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
 * Records an outside task in `threadId` with its placeholder run and its one open decision, inside
 * the caller's transaction. The placeholder is done and never dispatched, and the decision counts
 * as carried by it, so no answer is ever owed to a run. Returns the decision's id.
 */
export function insertOutsideDecision(
  db: Database,
  input: {
    threadId: string;
    credentialId: string;
    subject: string | undefined;
    source: OutsideSource | undefined;
    title: string;
    question: OutsideQuestion;
    deadline: string | undefined;
    preparationMinutes: number | undefined;
    expiresAt: string | undefined;
    now: number;
  },
): string {
  const taskId = randomUUID(),
    runId = randomUUID(),
    decisionId = randomUUID(),
    { now, question } = input;
  db.prepare(
    "INSERT INTO tasks (id, threadId, title, state, runtime, sessionId, createdAt) VALUES (?, ?, ?, 'open', NULL, NULL, ?)",
  ).run(taskId, input.threadId, input.title, now);
  db.prepare(
    "INSERT INTO outside_tasks (taskId, credentialId, subject, source, createdAt) VALUES (?, ?, ?, ?, ?)",
  ).run(
    taskId,
    input.credentialId,
    input.subject ?? null,
    input.source ? JSON.stringify(input.source) : null,
    now,
  );
  db.prepare(
    "INSERT INTO runs (id, taskId, state, prompt, turnId, dispatchedAt, createdAt, finishedAt) VALUES (?, ?, 'done', '', NULL, NULL, ?, ?)",
  ).run(runId, taskId, now, now);
  db.prepare(
    `INSERT INTO questions (id, taskId, runId, kind, prompt, form, request, requestItemId, withheld, status, answers, revision,
      deliveredRunId, createdAt, deadline, preparationMs, evidence, expiresAt) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 0, 'open', NULL, 1, ?, ?, ?, ?, ?, ?)`,
  ).run(
    decisionId,
    taskId,
    runId,
    question.kind,
    question.prompt,
    question.form && JSON.stringify(question.form),
    runId,
    now,
    input.deadline === undefined ? null : Date.parse(input.deadline),
    (input.preparationMinutes ?? 0) * 60_000,
    question.evidence.length ? JSON.stringify(question.evidence) : null,
    input.expiresAt === undefined ? null : Date.parse(input.expiresAt),
  );
  return decisionId;
}

/**
 * Replaces an open outside decision's question, deadline and expiry in place, inside the caller's
 * transaction. The new revision refuses an answer or dismissal of the old content.
 */
export function updateOutsideDecision(
  db: Database,
  input: {
    decisionId: string;
    question: OutsideQuestion;
    deadline: string | undefined;
    preparationMinutes: number | undefined;
    expiresAt: string | undefined;
    now: number;
  },
): void {
  const { question } = input;
  db.prepare(
    `UPDATE questions SET kind = ?, prompt = ?, form = ?, evidence = ?, deadline = ?,
      preparationMs = ?, expiresAt = ?, updatedAt = ?, revision = revision + 1 WHERE id = ?`,
  ).run(
    question.kind,
    question.prompt,
    question.form && JSON.stringify(question.form),
    question.evidence.length ? JSON.stringify(question.evidence) : null,
    input.deadline === undefined ? null : Date.parse(input.deadline),
    (input.preparationMinutes ?? 0) * 60_000,
    input.expiresAt === undefined ? null : Date.parse(input.expiresAt),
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
