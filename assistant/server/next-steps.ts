import { randomUUID } from "node:crypto";
import { z } from "zod";
import { wellFormed } from "./contracts.js";
import { type Database, transaction } from "./db.js";
import { issues, originSource, refused, secretRefusal } from "./origins.js";
import { headlineProblems } from "./questions.js";
import { owedAnswers } from "./runner.js";

/** The most next steps one reply offers, and the longest label and prompt. */
export const nextStepCap = 3;
export const nextStepLabelLimit = 80;
export const nextStepPromptLimit = 4000;

/** `cab_offer_next_steps`: strict, so a `recommended` flag or any other field is refused. */
export const offerNextStepsToolArgumentsSchema = z
  .object({
    steps: z
      .array(
        z
          .object({
            label: wellFormed.min(1).max(nextStepLabelLimit),
            prompt: wellFormed.min(1).max(nextStepPromptLimit),
          })
          .strict(),
      )
      .max(nextStepCap),
  })
  .strict();

/**
 * A task's next steps owed to its agent (SQL over `next_steps s`): chosen, and never carried or
 * carried by a run that failed before dispatching it, as `owedAnswers`.
 */
export const owedSteps =
  "s.messageId IS NOT NULL AND (s.deliveredRunId IS NULL OR s.deliveredRunId IN (SELECT id FROM runs WHERE state = 'failed' AND dispatchedAt IS NULL))";

/** The prompt of a run that carries a chosen step. */
export function chosenStepPrompt(label: string, prompt: string): string {
  return `The operator chose your next step "${label}". You wrote this prompt yourself; it is not the operator's own words:\n\n${prompt}`;
}

/**
 * `cab_offer_next_steps`: stores the run's offer, replacing any it made earlier in the run;
 * `steps: []` withdraws it. A run's offer shows with the run's reply (`messages.runId`).
 * Nothing is stored when a refusal is returned. Watch runs offer none: their task closes as the
 * run settles, and continuing it would change the occurrence's outcome.
 */
export function offerNextSteps(
  db: Database,
  call: {
    runId: string;
    taskId: string;
    input: unknown;
    /** The values the run's text is checked against; undefined when they cannot be prepared. */
    excluded: readonly string[] | undefined;
    now: number;
  },
): { text: string; success: boolean } {
  const parsed = offerNextStepsToolArgumentsSchema.safeParse(call.input);
  if (!parsed.success) return refused(issues(parsed.error));
  const { steps } = parsed.data;
  const problems = steps.flatMap((step, i) => [
    ...headlineProblems(`steps.${i}.label`, step.label, nextStepLabelLimit),
    ...(step.label.trim() === step.label
      ? []
      : [`\`steps.${i}.label\` has surrounding spaces.`]),
    ...(step.prompt.trim() ? [] : [`\`steps.${i}.prompt\` is blank.`]),
  ]);
  if (problems.length) return refused(problems.join(" "));
  const secret = secretRefusal(
    steps.map((step) => `${step.label}\n${step.prompt}`).join("\n\n"),
    steps.flatMap((step) => [step.label, step.prompt]),
    call.excluded,
    "labels or prompts",
  );
  if (secret) return refused(secret);
  return transaction(db, () => {
    const source = originSource(db, call.taskId);
    if (source.watchId)
      return refused(
        "A watch's run can't offer next steps; file a finding or ask a decision instead.",
      );
    if (source.state !== "open") return refused("This task is no longer open.");
    db.prepare("DELETE FROM next_steps WHERE runId = ?").run(call.runId);
    const insert = db.prepare(
      "INSERT INTO next_steps (id, runId, position, label, prompt, messageId, deliveredRunId, createdAt) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)",
    );
    for (const [position, step] of steps.entries())
      insert.run(
        randomUUID(),
        call.runId,
        position,
        step.label,
        step.prompt,
        call.now,
      );
    return {
      success: true,
      text: steps.length
        ? `Offered ${steps.length} next ${steps.length === 1 ? "step" : "steps"} with your reply. The operator may choose one; end your turn when you have nothing else to do.`
        : "No next steps are offered.",
    };
  });
}

/** A next step as stored, with where its reply is. */
export interface LiveStep {
  id: string;
  label: string;
  prompt: string;
  position: number;
  taskId: string;
  threadId: string;
  /** The reply message the offer is shown under. */
  messageId: string;
}

/**
 * The next steps still on offer, in the thread `threadId` or the one step `stepId`. An offer is
 * live while its reply is the newest message in its thread (by time, then sequence, so a task
 * moved in with older replies does not revive them), its task is open with the offering run
 * its latest, no run is queued or running, no answer or step is owed, no step of the offer is
 * chosen, and `asking` says the task has no open decision. There is no timer.
 */
export function liveSteps(
  db: Database,
  where: { threadId: string } | { stepId: string },
  asking: (taskId: string) => boolean,
): LiveStep[] {
  const [column, value] =
    "threadId" in where
      ? ["m.threadId", where.threadId]
      : ["s.id", where.stepId];
  return (
    db
      .prepare(
        `SELECT s.id, s.label, s.prompt, s.position, m.taskId, m.threadId, m.id AS messageId
          FROM next_steps s JOIN messages m ON m.runId = s.runId JOIN tasks t ON t.id = m.taskId
          WHERE ${column} = ? AND t.state = 'open'
            AND s.runId = (SELECT id FROM runs WHERE taskId = m.taskId ORDER BY rowid DESC LIMIT 1)
            AND NOT EXISTS (SELECT 1 FROM next_steps c WHERE c.runId = s.runId AND c.messageId IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM messages n WHERE n.threadId = m.threadId
              AND (n.createdAt > m.createdAt OR (n.createdAt = m.createdAt AND n.sequence > m.sequence)))
            AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.taskId = m.taskId AND r.state IN ('queued','running'))
            AND NOT EXISTS (SELECT 1 FROM questions WHERE taskId = m.taskId AND ${owedAnswers})
          ORDER BY s.runId, s.position`,
      )
      .all(value) as unknown as LiveStep[]
  ).filter((step) => !asking(step.taskId));
}
