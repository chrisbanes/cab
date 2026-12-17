import { z } from "zod";
import type { runUsageSchema } from "./contracts.js";
import type {
  StructuredQuestionAnswers,
  StructuredQuestionSet,
} from "./questions.js";

/** The one configured agent: which runtime runs it, with what model and instructions. */
export const agentSchema = z
  .object({
    runtime: z.enum(["claude", "codex"]),
    model: z.string().min(1).max(256).optional(),
    instructions: z
      .string()
      .max(64 * 1024)
      .optional(),
  })
  .strict();
export type Agent = z.infer<typeof agentSchema>;

/** One agent item a turn produced: its text, or why the text was not kept. */
export type TurnItem =
  | { itemId: string; kind: "completed"; text: string }
  | { itemId: string; kind: "omitted"; reason: string };

export interface TurnInput {
  /** The task's agent session to resume, or null to start one. */
  sessionId: string | null;
  workspace: string;
  /**
   * Builds the turn's prompt as it is handed over, given every directory the turn may write:
   * its text, the wiki the agent may read but must not change, when it is available, and the
   * configured read-only directories available now (`readOnly`, real paths). Call it
   * immediately before handing the text to the runtime, with nothing awaited between, and
   * before `hooks.dispatched()`. It throws when the turn must not start.
   */
  prompt(writable: readonly string[]): {
    text: string;
    wiki?: string;
    readOnly?: string[];
  };
  agent: Agent;
  /** Secret values the agent gets as environment variables. */
  env: Readonly<Record<string, string>>;
  /** The hosts the turn may reach over the network; none when empty or missing. */
  allowedDomains?: readonly string[];
  /** Aborted when the operator stops the task: the runtime ends the turn as best it can. */
  signal?: AbortSignal;
}

/** Tokens and cost a turn's runtime reported for that turn. */
export type RunUsage = z.infer<typeof runUsageSchema>;

/** What a turn reports to cab while it runs. */
export interface TurnHooks {
  /**
   * The prompt is about to go to the runtime (Codex `turn/start`, Claude `query()`). From here
   * the agent may have it, so its answers count as delivered even if the turn then fails.
   */
  dispatched(): void;
  /**
   * The turn is about to create or use these directories as writable. Throws, refusing the
   * turn before any of them is created, when one shares a directory with the wiki or a
   * read-only directory.
   */
  writable(dirs: readonly string[]): void;
  /** The turn reached its runtime: the session (new or resumed) and the turn's own id. */
  started(at: { sessionId: string; turnId: string }): void;
  item(item: TurnItem): void;
  /** What the turn has used so far; a later report replaces an earlier one. */
  usage(report: RunUsage): void;
  /** `cab_ask_question`: records the question and returns the tool's result text. */
  ask(args: unknown): { text: string; success: boolean };
  /** `cab_set_deadline`: moves or clears a deadline and returns the tool's result text. */
  setDeadline(args: unknown): { text: string; success: boolean };
  /** `cab_create_task`: starts a task in a new thread and returns the tool's result text. */
  createTask(args: unknown): { text: string; success: boolean };
  /** `cab_offer_next_steps`: stores the run's next steps and returns the tool's result text. */
  offerNextSteps(args: unknown): { text: string; success: boolean };
  /** `cab_file_finding`: files a watch run's finding and returns the tool's result text. */
  fileFinding(args: unknown): { text: string; success: boolean };
  /** `cab_report_check_failed`: records that a watch run's check failed and returns the tool's result text. */
  reportCheckFailed(args: unknown): { text: string; success: boolean };
  /** `cab_ask_standing_instruction`: asks the operator to give one and returns the tool's result text. */
  askStandingInstruction(args: unknown): { text: string; success: boolean };
  /** `cab_list_standing_instructions`: the active standing instructions as the tool's result text. */
  listStandingInstructions(args: unknown): { text: string; success: boolean };
  /**
   * A native runtime question (Codex `request_user_input`), identified by its item: a
   * retransmitted request is the same question. Resolves with the operator's answer; rejects,
   * supplying no answer, once the question is dismissed or can no longer be answered.
   */
  native(request: {
    itemId: string;
    questions: StructuredQuestionSet;
  }): Promise<StructuredQuestionAnswers>;
  /** The runtime resolved a native request itself, so its question is withdrawn. */
  nativeResolved(itemId: string): void;
  /**
   * After `signal` aborts: whether the agent's work ended. `unconfirmed` may be followed by
   * `ended`, and either may come after `runTurn` returned. Never reported without an abort.
   */
  halted(result: "ended" | "unconfirmed"): void;
}

export type TurnOutcome = "completed" | "failed";

/** A runtime that runs one agent turn at a time per session, to its end. */
export interface Runtime {
  runTurn(input: TurnInput, hooks: TurnHooks): Promise<TurnOutcome>;
  /** Ends every turn in flight; a stopped runtime starts no more. */
  stop(): Promise<void>;
}

/** The cab tool every turn offers: a durable question for the operator. */
export const askQuestionTool = {
  name: "cab_ask_question",
  description:
    'Create a durable question for operator attention. Write for a person: state the decision in one plain sentence (at most 120 characters, one line, no IDs, SHAs or failure codes) and put background in `description` or plain `context`. For any decision with known alternatives pass `form` (version 1): one question per decision, kind single-choice or multiple-choice, concrete options whose labels are at most 80 characters, each with a description saying what choosing it causes, and a `recommended` option id; never bundle several decisions into one plain question. Pass what you checked as `evidence`, not as prose only, so the operator decides on evidence rather than your confidence: up to 8 items, each a fact (`label`, `value`, `status` ok, warn or fail, and `checkedAt` as ISO 8601 with a UTC offset) or a source (`label`, an http or https `url`, and a short `quote`). Word each option label as the action ("Merge it", "Hold until Thursday"), not "Yes" or "Option A". Pass plain `question` only for open-ended input with no fixed choices. The answer arrives in a later message; end your turn when you have nothing else to do. Rule-breaking questions are refused with the field to fix. When the decision is time-sensitive, pass `deadline` (ISO 8601 with a UTC offset) and `preparationMinutes` (how long the operator needs before it to act); cab alerts the operator only when they would otherwise miss it. Omit both for routine questions. When the question stops mattering at a known moment, pass `expiresAt` (ISO 8601 with a UTC offset, later than now and no earlier than any `deadline`): from then it is withdrawn unanswered and leaves Today. The result names the decision\'s id, for `cab_set_deadline`. To offer optional follow-ups with a finished reply, use `cab_offer_next_steps`, not a question.',
} as const;

/** The cab tool that moves or clears the deadline or expiry of a decision the task asked. */
export const setDeadlineTool = {
  name: "cab_set_deadline",
  description:
    "Move or clear the deadline or expiry of an open decision this task asked with `cab_ask_question`. Pass its `decisionId` and at least one of: the new `deadline` (ISO 8601 with a UTC offset) or null to clear it, with optionally `preparationMinutes` (how long the operator needs before the deadline; kept when omitted, 0 when cleared); the new `expiresAt` (ISO 8601 with a UTC offset, later than now and no earlier than the deadline) or null to clear it. An omitted one is kept. Decisions of other tasks, and answered, dismissed, withdrawn or expired ones, are refused.",
} as const;

/** The cab tool that offers the operator up to three next steps with a reply. */
export const offerNextStepsTool = {
  name: "cab_offer_next_steps",
  description:
    'Offer the operator up to three next steps with your reply, when the task is complete without their choice and they might want one of them done next. Pass `steps`, each with a `label` (one plain line of at most 80 characters, worded as the action, such as "Open a pull request", with no IDs, SHAs or failure codes) and a `prompt` (at most 4000 characters): if the operator chooses a step, its prompt is sent to you as written, in this task and workspace, with a statement that you wrote it. Steps are equal: don\'t mark one as recommended. Offering none is the default; offer only what you would otherwise wait to be asked. A later call in the same turn replaces the offer, and `steps: []` withdraws it. When you cannot finish without the operator, ask with `cab_ask_question` instead. Next steps never alert the operator and hide when anything newer arrives. A watch run cannot offer them: it files a finding or asks a decision instead. Secrets are refused.',
} as const;

/** The cab tool that starts a task in a new top-level thread. */
export const createTaskTool = {
  name: "cab_create_task",
  description:
    "Start a separate task in a new top-level thread of the operator's Inbox, run by its own agent. Pass a `key` unique to this task within your turn (a repeated call with the same key returns the same task), a `title` (one plain line of at most 120 characters, no IDs, SHAs or failure codes) and a `brief`: everything the new task needs, since it can't read this thread and nothing from it reaches you. Secrets are refused. Use it only for work that should stand on its own.",
} as const;

/** The cab tool a watch's run files a finding with; cab decides which thread it goes to. */
export const fileFindingTool = {
  name: "cab_file_finding",
  description:
    "From a watch's run only: file something the watch found as a task the operator sees, run by its own agent. cab picks the thread. Pass `subjects`: the links or identifiers of what it is about (an account, a booking, a policy), as exact strings; a finding goes to the one thread where this watch filed findings sharing any of them, otherwise to a new thread. Pass `event`, an identifier of the one occurrence (a notice, a sign-in), and `change`, an identifier of one source version of the event (a version or message ID, not a status that can recur): different for every revision, and the same when that version is reported again. The same event and change again changes nothing, and a new change replaces the event's earlier version, withdrawing its open decisions; cab takes a new `change` as the newest version in the order filings arrive, so file only a version newer than what this run has already seen. Pass a `title` (one plain line of at most 120 characters, no IDs, SHAs or failure codes) and a `brief`: everything the task needs, since cab passes it the brief, not this run's context. Secrets are refused. Ask the operator from the finding's task, not here.",
} as const;

/** The cab tool a watch's run reports that its check could not be made with. */
export const reportCheckFailedTool = {
  name: "cab_report_check_failed",
  description:
    "From a watch's run only: the check could not be made (a source errored or returned something unexpected). Pass `reason`, one plain line of at most 200 characters. This occurrence settles failed, not quiet; cab summarises repeated failures. Then end your turn; don't ask a decision about it. Secrets are refused.",
} as const;

/** The cab tool that asks the operator to give a standing instruction. */
export const askStandingInstructionTool = {
  name: "cab_ask_standing_instruction",
  description:
    'Ask the operator to give a standing instruction: a rule you would follow on every later task, such as "Always book aisle seats". Pass `text`, the instruction as the operator would give it (at most 2000 characters). cab shows it to the operator as a decision; only the operator can give it, and nothing is recorded unless they do. Their answer arrives in a later message. cab records standing instructions but doesn\'t enforce them: read them with `cab_list_standing_instructions` before acting. Secrets are withheld.',
} as const;

/** The cab tool that lists the active standing instructions. */
export const listStandingInstructionsTool = {
  name: "cab_list_standing_instructions",
  description:
    "List the operator's active standing instructions, each with who gave it and when. Read them before acting and follow them yourself: cab records them but doesn't enforce them. Takes no arguments.",
} as const;
