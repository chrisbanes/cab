import {
  defaultSandboxLevel,
  type SandboxLevel,
} from "../core/sandbox-level.js";
import { type TaskNoun, taskWords } from "./task-noun.js";

/**
 * The one wording for a project's sandbox level (ADR-1034). The server disclosure, the CLI and
 * the web import it, so every surface that shows the effective policy reads the same. Each line
 * stays within the 300-character policy disclosure cap.
 */

export const sandboxLevelLabels: Record<SandboxLevel, string> = {
  strict: "Strict",
  "escalate-approval": "Escalate with approval",
  "escalate-auto-review": "Escalate with reviewer",
  unsandboxed: "Unsandboxed (dangerous)",
};

/** What the escalate-approval level sends Codex for a task turn. */
export const codexEscalateApprovalLine = (noun: TaskNoun) =>
  `A project at the escalate-approval level keeps its Codex ${taskWords(noun).task} turns sandboxed, with an approval policy that allows only sandbox escalation: a turn can ask to run one command outside the sandbox. Draft, read-only and unbound turns stay strict.`;

/** What the escalate-approval level sends Claude Code for a task turn (#1682 T1, branch B). */
export const claudeEscalateApprovalLine = (noun: TaskNoun) =>
  `A project at the escalate-approval level runs its Claude Code ${taskWords(noun).task} turns sandboxed in auto permission mode: cab's hook holds each Bash call that asks to leave the sandbox for the operator. Claude's classifier can still refuse an approved call. Draft, read-only and unbound turns stay strict.`;

/** Why Claude Code escalate turns run without the subprocess environment scrub (#1682 T4). */
export const claudeEscalateScrubLine = (noun: TaskNoun) =>
  `At the escalate levels, Claude Code ${taskWords(noun).task} turns run without the subprocess environment scrub, because Claude Code does not start in auto mode with it set. Sandboxed Bash can then read the service's environment, from which cab removes only its own and Claude's credential variables.`;

/** Claude Code escalate turns need auto mode, which is never downgraded (ADR-1034, ADR-1040). */
export const claudeAutoModeWaitLine = (noun: TaskNoun) =>
  `At the escalate levels, a Claude Code ${taskWords(noun).task} turn whose model has no auto mode waits with a named reason until the project moves to another level or the agent uses a model with auto mode.`;

/** The Bash timeout ceiling of Claude Code task turns that can leave the sandbox (#1678). */
export const claudeBashTimeoutLine =
  "At the escalate and unsandboxed levels, a Claude Code Bash command can ask for up to 60 minutes. A command that times out is moved to the background and keeps running, so the timeout does not bound it.";

/** How an escalation is decided and what an approved one can do. */
export const escalateApprovalRiskLines = [
  "Each escalation waits in the Inbox with its command, working directory, reason and workspace state. Approve runs that one command; decline refuses it. An escalation left unanswered for 15 minutes is declined, and one whose turn ends is withdrawn.",
  "An approved command runs with the service user's full filesystem, process, network and credential access, and untrusted text, including issue and pull request bodies, can shape the request. Processes it starts can outlive the turn; cab does not clean them up.",
];

/** The escalate-approval level for surfaces that show the level rather than one harness. */
export const escalateApprovalLines = (noun: TaskNoun) => [
  codexEscalateApprovalLine(noun),
  claudeEscalateApprovalLine(noun),
  claudeEscalateScrubLine(noun),
  claudeAutoModeWaitLine(noun),
  claudeBashTimeoutLine,
  ...escalateApprovalRiskLines,
];

/** What the escalate-auto-review level sends Codex for a task turn. */
export const codexEscalateAutoReviewLine = (noun: TaskNoun) =>
  `A project at the escalate-auto-review level keeps its Codex ${taskWords(noun).task} turns sandboxed, with an approval policy that allows only sandbox escalation and granted connector calls, and reviewer auto_review decides each instead of the operator. Draft, read-only and unbound turns stay strict.`;

/** What the escalate-auto-review level sends Claude Code for a task turn. */
export const claudeEscalateAutoReviewLine = (noun: TaskNoun) =>
  `A project at the escalate-auto-review level runs its Claude Code ${taskWords(noun).task} turns sandboxed in auto mode: cab's hook refuses calls outside its tool policy, and Claude's classifier decides each listed connector call and each request to leave the sandbox. Draft, read-only and unbound turns stay strict.`;

/** What cab can observe of Claude's classifier decisions (#1678, #1682 T1). */
export const claudeAutoReviewEvidenceLine =
  "For Claude Code, cab records a classifier approval once a command or connector call ran without asking, and a denial, with Claude Code's reason, when it reports one. Neither has a risk level or overrule. A call left undecided waits in the Inbox. A live denial and an undecided call are untested.";

/** What any review costs and covers, in either harness. */
export const autoReviewCostLine =
  "Each review is an extra model call on the operator's account, and its availability depends on the account and model. It judges only the requested command or connector call: it does not contain agent-written code, and an approved command runs with the service user's full access.";

/** What a reviewer decision costs and covers, and Codex's advisory overrule of a denial. */
export const escalateAutoReviewRiskLines = [
  autoReviewCostLine,
  "Codex records each decision with its risk level and rationale. A Codex denial offers an advisory overrule in the Inbox while its turn runs: the agent is told the exact action is approved, and its retry is reviewed again. The overrule is not yet proven against a live denial.",
  "A request that still reaches cab waits in the Inbox as at the escalate-approval level. Processes an approved command starts can outlive the turn; cab does not clean them up.",
];

/** The escalate-auto-review level for surfaces that show the level rather than one harness. */
export const escalateAutoReviewLines = (noun: TaskNoun) => [
  codexEscalateAutoReviewLine(noun),
  claudeEscalateAutoReviewLine(noun),
  claudeAutoReviewEvidenceLine,
  claudeEscalateScrubLine(noun),
  claudeAutoModeWaitLine(noun),
  claudeBashTimeoutLine,
  ...escalateAutoReviewRiskLines,
];

/** What the unsandboxed level sends Codex for a task turn. */
export const codexUnsandboxedLine = (noun: TaskNoun) =>
  `A project at the unsandboxed level runs its Codex ${taskWords(noun).task} turns with sandbox policy dangerFullAccess; the approval policy stays never. Draft, read-only and unbound turns stay strict.`;

/** What the unsandboxed level sends Claude Code for a task turn. */
export const claudeUnsandboxedLine = (noun: TaskNoun) =>
  `A project at the unsandboxed level runs its Claude Code ${taskWords(noun).task} turns with Claude Code's sandbox disabled. Draft, read-only and unbound turns stay strict.`;

/** The threat model, in two lines so each fits the disclosure cap. */
export const unsandboxedRiskLines = (noun: TaskNoun) => [
  "An unsandboxed turn has the service user's full filesystem, process, network and credential access, and untrusted text, including issue and pull request bodies, can drive it. Claude Code's edit-tool confinement still applies but is not a boundary.",
  `Processes it starts, such as emulators and browsers, can outlive the turn; cab does not clean them up. The Claude subprocess environment scrub and per-${taskWords(noun).task} temporary directory confinement no longer hold, and the Seatbelt self-test does not gate an unsandboxed turn. Only macOS is qualified.`,
];

/** Both harnesses' grants, for surfaces that show the level rather than one harness. */
export const unsandboxedGrantLines = (noun: TaskNoun) => [
  codexUnsandboxedLine(noun),
  claudeUnsandboxedLine(noun),
];

/** The risks as one paragraph, for the CLI and the confirmation dialog. */
export const unsandboxedRisk = (noun: TaskNoun) =>
  unsandboxedRiskLines(noun).join(" ");

/** The level a new project starts at (ADR-1040). */
export const newProjectSandboxLevelLine = `A new project starts at the ${defaultSandboxLevel} sandbox level; existing projects keep theirs.`;

/** Saves apply to later admissions only. */
export const sandboxLevelAppliesNote = (noun: TaskNoun) =>
  `Applies to ${taskWords(noun).task} turns admitted after the change; running turns keep their policy.`;

/** Network access and local listening are covered by the grant while the level is unsandboxed. */
export const unsandboxedSupersededLine =
  "Superseded while the sandbox level is unsandboxed: an unsandboxed command can use the network and listen on ports. The stored value is kept and applies again when the level is strict.";

/** Web only, so it says item (ADR-1039). */
export const projectSandboxLevelLine = (level: SandboxLevel) =>
  level === "strict"
    ? "The sandbox level is strict for this project."
    : `The sandbox level is ${level} for this project's item turns in both harnesses.`;

/** `null` is a turn with no recorded admission: not admitted yet, held before admission, or admitted before the level existed. */
export const turnSandboxLevelLine = (level: SandboxLevel | null) =>
  level === null
    ? "No sandbox level admission recorded; the project's level at admission applies."
    : level === "unsandboxed"
      ? "Admitted at the unsandboxed sandbox level."
      : level === "escalate-approval"
        ? "Admitted at the escalate-approval sandbox level."
        : level === "escalate-auto-review"
          ? "Admitted at the escalate-auto-review sandbox level."
          : "Admitted at the strict sandbox level.";
