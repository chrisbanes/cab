import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import {
  AlarmClock,
  ArrowUpRight,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleX,
  GitBranch,
  Globe,
  MessagesSquare,
  TriangleAlert,
} from "lucide-react";
import {
  canSupplyCustomText,
  type Evidence,
  type QuestionAnswers,
  type QuestionForm,
  questionAnswersSchema,
} from "../../server/questions.js";
import type {
  AssistantDecision,
  AssistantTodayResponse,
} from "../../server/contracts.js";
import type { Session } from "../../server/contracts.js";
import { ClientError } from "./api.js";
import type { AssistantClient } from "./assistant-api.js";
import { randomUUID } from "./browser-crypto.js";
import { Button, ResourceStatus, When } from "./components.js";
import { shortDate } from "./date-presentation.js";
import {
  cardCount,
  cardFrame,
  cardNoun,
  cardTitle,
  closedAnnouncement,
  closureNote,
  contextLine,
  decisionChip,
  type DecisionChip,
  notConfirmedChip,
  collapsedFacts,
  draftClearedNote,
  earlierNote,
  evidenceStatusLabels,
  type Fact,
  moreEvidenceLabel,
  type TodayItem,
  todaySections,
  waitingCount,
  keyedOptions,
  lineageNote,
  outsideNote,
  preparationNote,
  recommendedAnswer,
  recordedAnswer,
  replyNote,
  sourceLink,
  settledAnnouncement,
  settledElsewhereNote,
  snoozeChoices,
  settledNote,
  undoCancelledNote,
  watchNote,
  webLink,
} from "./decision-presentation.js";
import { NextSteps } from "./next-steps.js";
import { onIos } from "./platform.js";
import { answerSummary } from "./question-response-state.js";
import { useResource } from "./resource.js";
import { store, stored } from "./safe-storage.js";
import { Alert } from "./ui/alert.js";
import { buttonVariants } from "./ui/button.js";
import { Textarea } from "./ui/textarea.js";
import { UndoNotice, useUndoWindow } from "./undo-window.js";
import { cn } from "./lib/utils.js";
import { useChanges } from "./changes.js";
import cabSign from "./assets/cab-sign.svg";
import cabSignUnlit from "./assets/cab-sign-unlit.svg";
import "./assistant.css";

const pollMs = 5000;

const refusalCopy: Record<string, string> = {
  conflict:
    "This decision changed or was already settled. Showing the latest; choose again to send a new answer.",
  "invalid-input": "Answer every required question.",
  forbidden: "cab can't show this question safely, so it can't be answered.",
};

const noticeConflictCopy =
  "This Notice changed or was already settled. Showing the latest.";

/**
 * Answers that start as the form preselects: chosen options, prefilled text. A form with a
 * recommended answer starts on it; that is not an answer until it is sent.
 */
function initialAnswers(form: QuestionForm): QuestionAnswers {
  const recommended = recommendedAnswer(form);
  return Object.fromEntries(
    form.questions.map((q) => [
      q.id,
      q.kind === "free-text"
        ? { optionIds: [], text: q.preselected ?? "" }
        : {
            optionIds: recommended
              ? [recommended.optionId]
              : (q.preselected ?? []),
            text: "",
          },
    ]),
  );
}

const sameAnswers = (a: QuestionAnswers, b: QuestionAnswers) =>
  Object.entries(a).every(
    ([id, { optionIds, text }]) =>
      text === b[id]?.text && optionIds.join() === b[id]?.optionIds.join(),
  );

// An answer typed or chosen but not sent, kept in this tab per decision until it is settled.
const draftKey = (decisionId: string) =>
  `cab.assistant.decision-draft.v1:${decisionId}`;

/** The unsent answer kept for a decision; `stale` when the decision was updated since. */
function keptDraft(
  decision: AssistantDecision,
): { answers: QuestionAnswers; stale: boolean } | null {
  const raw = stored(() => sessionStorage, draftKey(decision.id));
  if (!raw || !decision.form || decision.status !== "open") return null;
  try {
    const { revision, answers } = JSON.parse(raw);
    return {
      answers: questionAnswersSchema.parse(answers),
      stale: revision !== decision.revision,
    };
  } catch {
    return null;
  }
}

type Settled = "answered" | "dismissed";

// By position: an agent's question and option ids never shape DOM ids.
const questionDomId = (decisionId: string, index: number) =>
  `decision-${decisionId}-q${index}`;
const ownWordsId = (questionId: string) => `${questionId}-other-text`;

const chipIcons = {
  "at-risk": TriangleAlert,
  "not-confirmed": CircleAlert,
  "not-delivered": CircleX,
  snoozed: AlarmClock,
} as const;

/** A state's words with its icon beside them; at risk and not confirmed are solid amber. */
function StateChip({
  chip,
  className,
}: {
  chip: DecisionChip;
  className?: string;
}) {
  const Icon = chip.icon && chipIcons[chip.icon];
  return (
    <span className={cn("decision-chip", className)} data-tone={chip.tone}>
      {Icon && <Icon aria-hidden="true" size={14} />}
      {chip.words}
    </span>
  );
}

/** Where Today's keys do nothing: text fields, dialogs and open menus (design/DESIGN.md "Today keys"). */
const keysIgnoredIn =
  "input:not([type=radio]):not([type=checkbox]), textarea, select, [contenteditable], dialog, [role=dialog], .snooze-menu[open], .shell-menu[data-open]";

const shownTime = (at: number) => new Date(at).toLocaleString();
const shownDay = (at: number) => shortDate(at, Date.now());

/** A keyed snooze, archive or restore request: `send` puts its fixed body under `commandId`. */
interface Command {
  send: (commandId: string) => Promise<unknown>;
  commandId: string;
  failure: string;
}

interface CommandState {
  pending: boolean;
  failed: string | null;
  unconfirmed: Command | null;
}

const idle: CommandState = { pending: false, failed: null, unconfirmed: null };

/** One subject's commands: `run` sends one, `busy` holds others, `notice` shows the outcome. */
export interface CommandHandle {
  run: (send: Command["send"], failure: string) => void;
  busy: boolean;
  notice: ReactNode;
}

/**
 * Runs snooze, archive or restore requests, one at a time for each subject key. After an
 * unknown outcome it keeps the request and offers Retry, which resends exactly it under the same
 * command id (so a replay changes nothing more), or Discard; that subject's other actions wait
 * meanwhile. Kept above the lists that show a subject, so it survives a move between them.
 */
export function useCommands(
  onDone: (key: string) => void | Promise<void>,
): (key: string) => CommandHandle {
  const [states, setStates] = useState<ReadonlyMap<string, CommandState>>(
    () => new Map(),
  );
  const update = (key: string, change: Partial<CommandState>) =>
    setStates((prior) =>
      new Map(prior).set(key, { ...(prior.get(key) ?? idle), ...change }),
    );
  // Hold busy until the caller's refresh settles, but never past a poll: a hung refresh must unlock.
  const settle = async (key: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      onDone(key),
      new Promise((resolve) => (timer = setTimeout(resolve, pollMs))),
    ]);
    clearTimeout(timer);
  };
  const send = async (key: string, command: Command) => {
    update(key, { pending: true, failed: null });
    try {
      await command.send(command.commandId);
      update(key, { unconfirmed: null });
      await settle(key);
    } catch (error) {
      const code =
        error instanceof ClientError ? error.code : "command-outcome-unknown";
      if (code === "command-outcome-unknown") {
        update(key, {
          unconfirmed: command,
          failed:
            "We couldn't confirm this was recorded. Retry sends the same request.",
        });
        return;
      }
      update(key, {
        unconfirmed: null,
        failed:
          code === "unauthenticated"
            ? null
            : code === "conflict"
              ? `${command.failure} It changed meanwhile; showing the latest.`
              : `${command.failure} Try again.`,
      });
      if (code === "conflict") await settle(key);
    } finally {
      update(key, { pending: false });
    }
  };
  return (key) => {
    const { pending, failed, unconfirmed } = states.get(key) ?? idle;
    return {
      run: (command, failure) =>
        void send(key, { send: command, commandId: randomUUID(), failure }),
      busy: pending || unconfirmed !== null,
      notice: failed && (
        <Alert variant={unconfirmed ? "warning" : "destructive"} role="alert">
          {failed}
          {unconfirmed && (
            <span className="command-retry">
              <Button
                type="button"
                disabled={pending}
                onClick={() => void send(key, unconfirmed)}
              >
                Retry
              </Button>
              <Button
                type="button"
                variant="secondary"
                disabled={pending}
                onClick={() => {
                  update(key, { unconfirmed: null, failed: null });
                  onDone(key);
                }}
              >
                Discard
              </Button>
            </span>
          )}
        </Alert>
      ),
    };
  };
}

/** Commands for one subject, kept with the component that calls it. */
export function useCommand(onDone: () => void): CommandHandle {
  return useCommands(onDone)("");
}

/** Snooze choices behind one Snooze disclosure; `label` names what is snoozed. */
export function SnoozeMenu({
  label,
  disabled,
  onSnooze,
}: {
  label: string;
  disabled: boolean;
  onSnooze: (until: number) => void;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  // A click outside closes it, as Escape does.
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (menu.current && !menu.current.contains(event.target as Node))
        menu.current.open = false;
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  return (
    <details
      ref={menu}
      className="snooze-menu"
      onToggle={(event) => setOpen(event.currentTarget.open)}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !menu.current?.open) return;
        // Escape closes the menu alone, never an Undo window as well.
        event.stopPropagation();
        event.nativeEvent.stopImmediatePropagation();
        menu.current.open = false;
        menu.current.querySelector("summary")?.focus();
      }}
    >
      <summary
        className={cn(
          buttonVariants({ variant: "outline" }),
          "control snooze-summary",
        )}
        aria-label={label}
      >
        Snooze
      </summary>
      <div className="snooze-choices">
        {snoozeChoices.map((choice) => (
          <Button
            key={choice.label}
            type="button"
            variant="secondary"
            disabled={disabled}
            onClick={() => {
              if (menu.current) menu.current.open = false;
              // From the time of the click: the page may have been open a while.
              onSnooze(choice.until(new Date()));
            }}
          >
            {choice.label}
          </Button>
        ))}
      </div>
    </details>
  );
}

/** What the asker says its question blocks, in its own words; cab cannot check them. */
function Blocks({
  decision: { stopped, holdsUp },
}: {
  decision: AssistantDecision;
}) {
  return (
    (stopped || holdsUp) && (
      <dl className="body decision-blocks">
        {stopped && (
          <div>
            <dt>Stopped</dt>
            <dd>{stopped}</dd>
          </div>
        )}
        {holdsUp && (
          <div>
            <dt>Holds up</dt>
            {holdsUp.map((item, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list of text the agent may repeat.
              <dd key={index}>{item}</dd>
            ))}
          </div>
        )}
      </dl>
    )
  );
}

/** A card's main element: up to four facts as a label and value table. */
function FactsTable({ facts }: { facts: Fact[] }) {
  return (
    facts.length > 0 && (
      <table className="decision-facts" aria-label="Facts">
        <tbody>
          {facts.map((item, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list of text the agent may repeat.
            <tr key={index} data-status={item.status}>
              <th scope="row">{item.label}</th>
              <td>
                {item.value}
                <FactStatus item={item} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    )
  );
}

/** Every evidence item the facts table does not show, in order. */
function OtherEvidence({ rest }: { rest: Evidence }) {
  return (
    rest.length > 0 && (
      <ul className="decision-checks" aria-label="Evidence">
        {rest.map((item, index) => {
          if (item.kind === "fact")
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list of text the agent may repeat.
              <li key={index} data-status={item.status}>
                <span className="decision-check-label">{item.label}</span>{" "}
                <span>{item.value}</span>
                <FactStatus item={item} />
              </li>
            );
          const href = webLink(item.url);
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list of text the agent may repeat.
            <li key={index}>
              {href ? (
                <a href={href} target="_blank" rel="noopener noreferrer">
                  {item.label}
                </a>
              ) : (
                <span className="decision-check-label">{item.label}</span>
              )}
              {item.quote && <blockquote>{item.quote}</blockquote>}
            </li>
          );
        })}
      </ul>
    )
  );
}

/** A fact's status word, which its colour only repeats, and when it was checked. */
function FactStatus({ item }: { item: Fact }) {
  return (
    <>
      {item.status && (
        <>
          {" "}
          <strong className="decision-check-status">
            {evidenceStatusLabels[item.status]}
          </strong>
        </>
      )}
      {item.checkedAt && (
        <>
          {" "}
          <time className="muted" dateTime={item.checkedAt}>
            checked {shownTime(Date.parse(item.checkedAt))}
          </time>
        </>
      )}
    </>
  );
}

/**
 * One decision: its question, evidence and each option's consequence, with Answer and
 * Dismiss while it is open, or its recorded disposition once it is not. A Notice, which asks
 * nothing, has Dismiss alone. A retry after an unconfirmed send reuses the same command id, so it
 * can never record twice.
 */
export function DecisionCard({
  decision,
  client,
  session,
  onSettled,
  onSnoozed,
  snoozing,
  threadLink,
  highlighted,
  today = false,
  active = false,
  onUnconfirmed,
}: {
  decision: AssistantDecision;
  client: AssistantClient;
  session: Session;
  /** `conflict`: refused as changed or already settled; the caller rereads it. */
  onSettled: (
    decision: AssistantDecision,
    action: Settled | "conflict",
  ) => void;
  /** The decision's snooze changed; the caller rereads it. */
  onSnoozed: () => void;
  /** Snooze commands kept by the caller, when the card may unmount while one is unconfirmed. */
  snoozing?: CommandHandle;
  /** Today links each decision to its place in the thread. */
  threadLink?: boolean;
  /** The decision a link opened, marked until the page is left. */
  highlighted?: boolean;
  /** Today's question pane: cab's frame, then the agent's body (design/DESIGN.md "Today"). */
  today?: boolean;
  /**
   * The question open in Today: shown, and keys pressed outside any card reach it. Today keeps
   * every other one mounted but hidden, so its draft, Retry and any Undo window running on it go
   * on while another is open.
   */
  active?: boolean;
  /** Whether an answer or dismissal's outcome is unknown, awaiting Retry or Discard. */
  onUnconfirmed?: (unconfirmed: boolean) => void;
}) {
  const own = useCommand(onSnoozed);
  const undo = useUndoWindow();
  const card = useRef<HTMLElement>(null);
  const snooze = snoozing ?? own;
  const snoozeUntil = (until: number | null) =>
    snooze.run(
      (commandId) =>
        client.snoozeDecision(
          decision.id,
          { commandId, until },
          session.csrfToken,
        ),
      until === null ? "Couldn't end the snooze." : "Couldn't snooze.",
    );
  const preparation = preparationNote(decision);
  const [kept] = useState(() => keptDraft(decision));
  // What the form starts on; kept across an update until the new revision's own.
  const [initial, setInitial] = useState<QuestionAnswers>(() =>
    decision.form ? initialAnswers(decision.form) : {},
  );
  const [answers, setAnswers] = useState(
    kept && !kept.stale ? kept.answers : initial,
  );
  useEffect(() => {
    if (decision.status !== "open" || !decision.form) return;
    store(
      () => sessionStorage,
      draftKey(decision.id),
      sameAnswers(answers, initial)
        ? null
        : JSON.stringify({ revision: decision.revision, answers }),
    );
  }, [decision, answers, initial]);
  // "Answer in your own words": hides the custom text fields, never their text.
  const customQuestions = (decision.form?.questions ?? []).flatMap(
    (q, index) =>
      q.kind !== "free-text" && canSupplyCustomText(q)
        ? [{ q, field: ownWordsId(questionDomId(decision.id, index)) }]
        : [],
  );
  const heldDraft = customQuestions.some(({ q }) => answers[q.id]?.text);
  const [ownWords, setOwnWords] = useState(() => heldDraft);
  // Own words a chosen option cleared while the field was hidden, until restored.
  const [cleared, setCleared] = useState<{
    questionId: string;
    text: string;
  } | null>(null);
  const toggleId = `decision-${decision.id}-own-words`;
  const restoreOwnWords = () => {
    if (!cleared) return;
    flushSync(() => {
      setAnswers((prior) => ({
        ...prior,
        [cleared.questionId]: { optionIds: [], text: cleared.text },
      }));
      setCleared(null);
    });
    document.getElementById(toggleId)?.focus();
  };
  // What the undo window will do: "Answering Hold off…", "Snoozing until …" or "Dismissing…".
  const [undoing, setUndoing] = useState("");
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<{
    text: string;
    variant: "default" | "warning" | "destructive";
  } | null>(
    kept?.stale ? { text: draftClearedNote, variant: "default" } : null,
  );
  // A failed answer's alert comes into view, even from the top of a tall open card.
  const noticeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (notice) noticeRef.current?.scrollIntoView({ block: "nearest" });
  }, [notice]);
  // The whole request whose outcome is unknown: only its own retry is offered, and it resends
  // exactly this, whatever the decision now shows.
  const [unconfirmed, setUnconfirmed] = useState<{
    action: Settled;
    commandId: string;
    expectedRevision: number;
    answers: QuestionAnswers;
  } | null>(null);
  // Kept across an update, so an open card stays open; a new revision starts from its own form.
  const chip = unconfirmed
    ? notConfirmedChip
    : decisionChip(decision, Date.now(), null);
  // Today's list marks the row too.
  const unsettled = unconfirmed !== null;
  useEffect(() => onUnconfirmed?.(unsettled), [onUnconfirmed, unsettled]);
  // Kept across an update, so an open card stays open; a new revision starts from its own form.
  const [revision, setRevision] = useState(decision.revision);
  if (revision !== decision.revision) {
    const fresh = decision.form ? initialAnswers(decision.form) : {};
    const entered = cleared !== null || !sameAnswers(answers, initial);
    setRevision(decision.revision);
    setAnswers(fresh);
    setInitial(fresh);
    setOwnWords(customQuestions.some(({ q }) => fresh[q.id]?.text));
    setCleared(null);
    if (undo.pending)
      setNotice({
        text: undoCancelledNote(decision),
        variant: "default",
      });
    // Only an update leaves a decision open at a new revision; settling it is no lost draft.
    else if (entered && decision.status === "open")
      setNotice({ text: draftClearedNote, variant: "default" });
    // An unconfirmed command's Retry notice goes with it; a conflict's notice still applies.
    else if (unconfirmed) setNotice(null);
    setUnconfirmed(null);
  }
  // An update ends the undo window, before its timer can run again: nothing is sent meanwhile.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs for each new revision.
  useLayoutEffect(() => undo.cancel, [decision.revision, undo.cancel]);
  const asksNothing = decision.kind === "notice";
  const headingId = `decision-${decision.id}-question`;
  const formId = `decision-${decision.id}-form`;
  const open = decision.status === "open";
  // A settled decision shows what was recorded, never the form's preselection or a draft.
  const shownAnswers = open ? answers : (decision.answers ?? {});

  const send = async (action: Settled, chosen = answers) => {
    const command = unconfirmed ?? {
      action,
      commandId: randomUUID(),
      expectedRevision: decision.revision,
      answers: chosen,
    };
    setSending(true);
    setNotice(null);
    try {
      const { decision: settled } =
        command.action === "answered"
          ? await client.answerDecision(
              decision.id,
              {
                commandId: command.commandId,
                expectedRevision: command.expectedRevision,
                answers: command.answers,
              },
              session.csrfToken,
            )
          : await client.dismissDecision(
              decision.id,
              {
                commandId: command.commandId,
                expectedRevision: command.expectedRevision,
              },
              session.csrfToken,
            );
      setUnconfirmed(null);
      store(() => sessionStorage, draftKey(decision.id), null);
      onSettled(settled, command.action);
    } catch (error) {
      const code =
        error instanceof ClientError ? error.code : "command-outcome-unknown";
      if (code === "command-outcome-unknown") {
        setUnconfirmed(command);
        setNotice({
          text: "We couldn't confirm this was recorded. Retry sends the same choice and never records it twice.",
          variant: "warning",
        });
      } else if (code !== "unauthenticated") {
        setUnconfirmed(null);
        setNotice({
          text:
            asksNothing && code === "conflict"
              ? noticeConflictCopy
              : (refusalCopy[code] ?? "Not recorded. Try again."),
          variant: "destructive",
        });
        if (code === "conflict") onSettled(decision, "conflict");
      }
    } finally {
      setSending(false);
    }
  };

  const recorded =
    decision.form && decision.answers
      ? answerSummary(decision.form, decision.answers).lines
      : [];
  // The undo window freezes the card like a send, so nothing changes under it.
  const frozen = sending || unconfirmed !== null || undo.pending;
  // A snooze in flight or unconfirmed may move the card away, so no answer starts meanwhile.
  const settling = sending || snooze.busy || undo.pending;
  const retrying = unconfirmed?.action;
  // Only an untouched recommended choice is answered in one step, after the undo window.
  const recommended = open ? recommendedAnswer(decision.form) : null;
  const onRecommended =
    recommended !== null &&
    !retrying &&
    answers[recommended.questionId]?.text === "" &&
    answers[recommended.questionId]?.optionIds.join() === recommended.optionId;
  // Keys 1 to 9 answer a lone single-choice question with that option, after the undo window.
  const keyed = open ? keyedOptions(decision.form) : null;
  const within = (text: string, commit: () => void) => {
    // The row's buttons give way to the notice; keep focus on the card rather than lose it.
    card.current?.focus();
    setNotice(null);
    setUndoing(text);
    undo.start(commit);
  };
  const answerWithin = (label: string, chosen: QuestionAnswers) =>
    within(`Answering ${label}…`, () => void send("answered", chosen));
  // Any other answer waits out the same window, once it is complete enough to send.
  const answerEntered = () => {
    if (!decision.form) return;
    if (answerSummary(decision.form, answers).missing.length > 0) {
      setNotice({
        text: refusalCopy["invalid-input"]!,
        variant: "destructive",
      });
      return;
    }
    const answer = keyed && answers[keyed.questionId];
    const option =
      answer?.text === "" &&
      keyed?.options.find((o) => o.id === answer.optionIds[0]);
    if (option) answerWithin(option.label, answers);
    else within("Sending your answer…", () => void send("answered"));
  };
  const answerRecommended = () => {
    if (!onRecommended || settling) return;
    answerWithin(recommended.label, answers);
  };
  // Whether an option's card is on screen: its middle inside the scrolling pane, or the window.
  const onScreen = (index: number) => {
    const shown = document
      .getElementById(`${questionDomId(decision.id, 0)}-option${index}`)
      ?.closest(".decision-option");
    if (!shown || !card.current?.checkVisibility()) return false;
    const pane = card.current.closest(".today-detail");
    const { top, bottom } =
      pane && pane.scrollHeight > pane.clientHeight
        ? pane.getBoundingClientRect()
        : {
            // Below the pinned header, whose height is the document's scroll padding.
            top:
              parseFloat(
                getComputedStyle(document.documentElement).scrollPaddingTop,
              ) || 0,
            bottom: window.innerHeight,
          };
    const box = shown.getBoundingClientRect();
    const middle = (box.top + box.bottom) / 2;
    return box.height > 0 && middle > top && middle < bottom;
  };
  const answerKeyed = (digit: number) => {
    const option = keyed?.options[digit - 1];
    // Custom text, even hidden behind the toggle, is never replaced by a key, as with Enter.
    if (
      !keyed ||
      !option ||
      settling ||
      frozen ||
      answers[keyed.questionId]?.text ||
      !onScreen(digit - 1)
    )
      return;
    const chosen = {
      ...answers,
      [keyed.questionId]: { optionIds: [option.id], text: "" },
    };
    setAnswers(chosen);
    answerWithin(option.label, chosen);
  };
  const toggleOwnWords = () => {
    // Rendered at once, so opening can focus the first field.
    flushSync(() => setOwnWords(!ownWords));
    if (!ownWords)
      document.getElementById(customQuestions[0]?.field ?? "")?.focus();
  };
  const undoAction = () => {
    undo.cancel();
    card.current?.focus();
  };
  // A thread's card shows a question's description in its form; a Notice has no form.
  const context = today || asksNothing ? contextLine(decision) : null;
  // Enter on a decision whose answer needs choosing or typing goes to its first field.
  const needsInput =
    open && decision.form !== null && !onRecommended && !retrying;
  const toFirstField = () =>
    document
      .getElementById(formId)
      ?.querySelector<HTMLElement>("input:not(:disabled), textarea")
      ?.focus();
  /**
   * Escape ends an Undo window; 1 to 9 answer with that option; Enter answers with the recommended
   * option, or goes to the first field. `onCard`: pressed inside the card, else outside any card
   * while it is Today's open question.
   */
  const onKey = (
    event: Pick<
      globalThis.KeyboardEvent,
      "key" | "target" | "ctrlKey" | "altKey" | "metaKey" | "preventDefault"
    >,
    onCard: boolean,
  ) => {
    const target = event.target as HTMLElement;
    const plain = !event.ctrlKey && !event.altKey && !event.metaKey;
    if (event.key === "Escape" && undo.pending) undoAction();
    else if (
      /^[1-9]$/.test(event.key) &&
      keyed &&
      plain &&
      // A digit on one of the card's options chooses; in a text field or an open menu it
      // does nothing.
      !target.closest(keysIgnoredIn)
    ) {
      event.preventDefault();
      answerKeyed(Number(event.key));
    } else if (
      event.key === "Enter" &&
      plain &&
      (onCard ? target === card.current : target === document.body)
    ) {
      if (onRecommended) answerRecommended();
      else if (today && needsInput) {
        event.preventDefault();
        toFirstField();
      }
    }
  };
  const latestKey = useRef(onKey);
  latestKey.current = onKey;
  // Today's open question takes keys pressed outside any card, from page load.
  useEffect(() => {
    if (!active) return;
    const pressed = (event: globalThis.KeyboardEvent) => {
      const target = event.target as Element | null;
      if (
        event.defaultPrevented ||
        target?.closest?.(".decision") ||
        !card.current?.checkVisibility()
      )
        return;
      latestKey.current(event, false);
    };
    document.addEventListener("keydown", pressed);
    return () => document.removeEventListener("keydown", pressed);
  }, [active]);
  const title = cardTitle(decision);
  const threadLinks = threadLink && (
    <a href={`/threads/${decision.threadId}?decision=${decision.id}`}>
      Open in thread
    </a>
  );
  const outsideLine = decision.outside && (
    <p className="metadata muted decision-lineage">
      <span>{outsideNote(decision)}</span>
      {/* Today's frame links the source, and its question offers Continue. */}
      {!today && decision.source && <SourceOpen decision={decision} />}
      {decision.reply && <span>{replyNote(decision)}</span>}
    </p>
  );
  const lineage = (decision.follows || decision.watch) && (
    <p className="metadata decision-lineage">
      {decision.follows && (
        <a
          href={`/threads/${decision.follows.threadId}?decision=${decision.follows.decisionId}`}
        >
          {lineageNote(decision, shownDay)}
        </a>
      )}
      {decision.watch && (
        <a className="muted" href={`/automations/${decision.watch.id}`}>
          {watchNote(decision)}
        </a>
      )}
    </p>
  );
  const notes = (
    <>
      {open && preparation && (
        <p className="body decision-preparation">{preparation}</p>
      )}
      {open && decision.snoozedUntil !== null && (
        <p className="metadata muted">
          Snoozed until {shownTime(decision.snoozedUntil)}
        </p>
      )}
    </>
  );
  const dismissButton = retrying !== "answered" && (
    <Button
      type="button"
      variant="secondary"
      disabled={settling}
      // A retry resends the unconfirmed dismissal at once; a first dismissal waits for Undo.
      onClick={() =>
        retrying
          ? void send("dismissed")
          : within("Dismissing…", () => void send("dismissed"))
      }
    >
      {retrying ? "Retry dismiss" : "Dismiss"}
    </Button>
  );
  const snoozeButton =
    decision.snoozedUntil === null ? (
      <SnoozeMenu
        label="Snooze decision"
        // An answer or dismissal in flight or unconfirmed keeps its card in place.
        disabled={snooze.busy || frozen}
        onSnooze={(until) =>
          within(`Snoozing until ${shownTime(until)}…`, () =>
            snoozeUntil(until),
          )
        }
      />
    ) : (
      <Button
        type="button"
        variant="secondary"
        disabled={snooze.busy || frozen}
        onClick={() => snoozeUntil(null)}
      >
        End snooze
      </Button>
    );
  const ownWordsToggle = customQuestions.length > 0 && (
    <Button
      type="button"
      variant="secondary"
      className="decision-other"
      id={toggleId}
      disabled={frozen}
      aria-expanded={ownWords}
      aria-controls={
        ownWords
          ? customQuestions.map(({ field }) => field).join(" ")
          : undefined
      }
      onClick={toggleOwnWords}
    >
      Answer in your own words
      {!ownWords && heldDraft && (
        <span className="metadata muted"> · draft kept</span>
      )}
    </Button>
  );
  const actions = open && (
    // During the undo window the notice covers the row's buttons, which keep its height.
    <div className="decision-actions" data-undo={undo.pending || undefined}>
      {/* An unconfirmed answer is retried even if its form is now withheld. */}
      {(retrying ? retrying === "answered" : decision.form !== null) &&
        (decision.form ? (
          <Button
            type="submit"
            form={formId}
            disabled={settling}
            aria-label={
              onRecommended ? `Answer with ${recommended.label}` : undefined
            }
          >
            {retrying
              ? "Retry answer"
              : onRecommended
                ? recommended.label
                : "Answer"}
          </Button>
        ) : (
          <Button
            type="button"
            disabled={settling}
            onClick={() => void send("answered")}
          >
            Retry answer
          </Button>
        ))}
      {retrying ? (
        // An unknown outcome is retried or let go; nothing else starts until then.
        <>
          {dismissButton}
          <Button
            type="button"
            variant="secondary"
            disabled={sending}
            onClick={() => {
              setUnconfirmed(null);
              setNotice(null);
            }}
          >
            Discard
          </Button>
        </>
      ) : asksNothing ? (
        dismissButton
      ) : (
        <>
          {snoozeButton}
          {dismissButton}
        </>
      )}
      <UndoNotice text={undo.pending ? undoing : null} onUndo={undoAction} />
    </div>
  );
  const notices = (
    <>
      {notice && (
        <Alert ref={noticeRef} variant={notice.variant} role="alert">
          {notice.text}
        </Alert>
      )}
      {snooze.notice}
    </>
  );
  const form = decision.form && (
    <form
      id={formId}
      className="decision-form"
      aria-labelledby={headingId}
      onSubmit={(event) => {
        event.preventDefault();
        if (!open || settling || retrying === "dismissed") return;
        if (retrying) void send("answered");
        else if (onRecommended) answerRecommended();
        else answerEntered();
      }}
      onKeyDown={(event) => {
        // Enter on an option must not answer by implicit submission; only a recommended
        // choice goes on, through its undo window.
        const target = event.target as HTMLInputElement;
        if (
          event.key === "Enter" &&
          (target.type === "radio" || target.type === "checkbox")
        ) {
          event.preventDefault();
          answerRecommended();
        }
      }}
    >
      {decision.form.questions.map((q, index) => {
        // Own properties only: an id such as `constructor` is not an answer.
        const answer = Object.hasOwn(shownAnswers, q.id)
          ? shownAnswers[q.id]!
          : { optionIds: [], text: "" };
        return (
          <Question
            key={q.id}
            id={questionDomId(decision.id, index)}
            question={q}
            // A plain question's only description is the question already shown above, and
            // Today's context line already shows a lone question's.
            showDescription={
              (decision.kind !== "plain" ||
                q.description !== decision.question) &&
              !(context && index === 0)
            }
            labelHidden={
              decision.form?.questions.length === 1 && q.label === title
            }
            describedByContext={!!context && index === 0}
            answer={answer}
            showKeys={keyed !== null}
            // A settled card shows the text it recorded, with no toggle.
            ownWords={
              customQuestions.some((custom) => custom.q === q) &&
              (open ? ownWords : answer.text !== "")
            }
            disabled={!open || frozen}
            onChange={(next) => {
              // A chosen option replaces text the hidden field still held: say so, and offer it back.
              const draft = answers[q.id]?.text ?? "";
              if (
                !ownWords &&
                next.optionIds.length > 0 &&
                draft !== "" &&
                next.text === ""
              )
                setCleared({ questionId: q.id, text: draft });
              else if (next.text !== "" && cleared?.questionId === q.id)
                setCleared(null);
              setAnswers((prior) => ({ ...prior, [q.id]: next }));
            }}
          />
        );
      })}
      {/* The Other choice, after the options. */}
      {open && ownWordsToggle}
      <div className="body decision-cleared" role="status">
        {open && cleared && (
          <>
            Your own words were cleared.{" "}
            <Button
              type="button"
              variant="secondary"
              disabled={frozen}
              onClick={restoreOwnWords}
            >
              Restore
            </Button>
          </>
        )}
      </div>
      {recorded.length > 0 && (
        <p className="body decision-recorded">
          Recorded answer: {recorded.join("; ")}
        </p>
      )}
    </form>
  );
  const { facts, rest } = collapsedFacts(decision.evidence);
  // The same question view in Today and on the thread page, under its page's heading level.
  const Heading = today ? "h2" : "h3";
  const questionView = (
    <>
      <CardFrame
        decision={decision}
        chip={chip?.tone === "attn" ? null : chip}
      />
      <Heading id={headingId} className="decision-question decision-title">
        {title}
      </Heading>
      {decision.earlier && (
        <p className="metadata decision-earlier">
          <a
            href={`/threads/${decision.threadId}?decision=${decision.earlier.decisionId}`}
          >
            {earlierNote(decision.earlier)}{" "}
            <span className="decision-earlier-day">
              {shownDay(decision.earlier.disposedAt)}
            </span>
          </a>
        </p>
      )}
      {chip?.tone === "attn" && (
        <StateChip chip={chip} className="decision-why" />
      )}
      {notes}
      <Blocks decision={decision} />
      {context && (
        // Describes the lone question's field, as its description would.
        <p
          id={`${questionDomId(decision.id, 0)}-evidence`}
          className="decision-context"
        >
          {context}
        </p>
      )}
      <FactsTable facts={facts} />
      {rest.length > 0 && (
        <details className="decision-more">
          <summary>
            <ChevronRight aria-hidden="true" size={16} />
            {moreEvidenceLabel(rest.length)}
          </summary>
          <OtherEvidence rest={rest} />
        </details>
      )}
      {(threadLinks || outsideLine || lineage) && (
        <div className="decision-details">
          <p className="decision-meta metadata">{threadLinks}</p>
          {outsideLine}
          {lineage}
        </div>
      )}
      {form}
      <ContinueInSource decision={decision} />
      {notices}
      {actions}
    </>
  );
  return (
    <article
      ref={card}
      id={`decision-${decision.id}`}
      className="decision"
      tabIndex={-1}
      aria-labelledby={headingId}
      hidden={today && !active}
      aria-keyshortcuts={
        [
          today && "J K",
          (onRecommended || (today && needsInput)) && "Enter",
          keyed?.options.map((_, i) => i + 1).join(" "),
        ]
          .filter(Boolean)
          .join(" ") || undefined
      }
      onKeyDown={(event) => onKey(event, true)}
      data-status={decision.status}
      data-highlighted={highlighted || undefined}
      data-today={today || undefined}
    >
      {open || today ? (
        questionView
      ) : (
        // Settled, it is one line until opened; a link to it opens it.
        <details className="decision-settled" open={highlighted || undefined}>
          <summary className="metadata">
            {settledNote(decision)}{" "}
            {decision.disposedAt !== null && <When at={decision.disposedAt} />}
          </summary>
          {questionView}
        </details>
      )}
    </article>
  );
}

/**
 * Today's frame row: the asker's avatar and name, linked to the source or "no link here", when
 * it was asked or last updated, and the one state chip.
 */
function CardFrame({
  decision,
  chip,
}: {
  decision: AssistantDecision;
  chip: DecisionChip | null;
}) {
  const frame = cardFrame(decision, onIos(), Date.now());
  return (
    <p className="decision-frame metadata">
      <span className="decision-avatar" data-hue={frame.hue} aria-hidden="true">
        {frame.initials}
      </span>
      {frame.link ? (
        <a
          className="decision-asker"
          href={frame.link.href}
          {...(frame.link.newTab
            ? { target: "_blank", rel: "noopener noreferrer" }
            : {})}
        >
          {frame.name}
          <ArrowUpRight aria-hidden="true" size={12} />
        </a>
      ) : (
        <span className="decision-asker">{frame.name}</span>
      )}
      {frame.note && (
        <span className="muted decision-asker-note">{frame.note}</span>
      )}
      <time
        className="decision-asked"
        dateTime={new Date(
          decision.updatedAt ?? decision.createdAt,
        ).toISOString()}
      >
        {frame.asked}
      </time>
      {chip && <StateChip chip={chip} />}
    </p>
  );
}

/** "Continue in ‹source›", with an opens-elsewhere icon: the way back to where it was asked. */
function ContinueInSource({ decision }: { decision: AssistantDecision }) {
  const link = sourceLink(decision, onIos());
  if (!link?.href) return null;
  return (
    <p className="metadata">
      <a
        href={link.href}
        {...(link.newTab
          ? { target: "_blank", rel: "noopener noreferrer" }
          : {})}
      >
        {/* One child, so the link keeps its spaces where touch makes it a flex box. */}
        <span>
          Continue in{" "}
          <span className="opens-elsewhere">
            {link.name}
            <ArrowUpRight aria-hidden="true" size={12} />
          </span>
        </span>
      </a>
    </p>
  );
}

function Question({
  id,
  question: q,
  showDescription,
  labelHidden = false,
  describedByContext,
  answer,
  showKeys,
  ownWords,
  disabled,
  onChange,
}: {
  id: string;
  question: QuestionForm["questions"][number];
  showDescription: boolean;
  /** Whether its label only repeats the title above, so it is kept for assistive technology alone. */
  labelHidden?: boolean;
  answer: QuestionAnswers[string];
  /** Keys 1 to 9 choose its options, so each shows its key. */
  showKeys: boolean;
  /** Whether Today's context line shows its description, under the same id. */
  describedByContext?: boolean;
  /** Whether its custom text field shows. */
  ownWords: boolean;
  disabled: boolean;
  onChange: (answer: QuestionAnswers[string]) => void;
}) {
  const description = showDescription && q.description && (
    <p id={`${id}-evidence`} className="body decision-evidence">
      {q.description}
    </p>
  );
  const describedBy =
    description || describedByContext ? `${id}-evidence` : undefined;
  if (q.kind === "free-text")
    return (
      <div className="decision-field">
        <label className="field body" htmlFor={id}>
          {q.label}
          <Textarea
            id={id}
            autoGrow
            value={answer.text}
            disabled={disabled}
            required={q.required}
            maxLength={q.maxLength}
            aria-describedby={describedBy}
            onChange={(event) =>
              onChange({ optionIds: [], text: event.target.value })
            }
          />
        </label>
        {description}
      </div>
    );
  const multiple = q.kind === "multiple-choice";
  return (
    <fieldset className="decision-field" aria-describedby={describedBy}>
      <legend className="body" data-hidden={labelHidden || undefined}>
        {q.label}
      </legend>
      {description}
      {q.options.map((option, index) => {
        const optionId = `${id}-option${index}`;
        return (
          <div key={option.id} className="decision-option">
            <input
              id={optionId}
              type={multiple ? "checkbox" : "radio"}
              name={id}
              checked={answer.optionIds.includes(option.id)}
              disabled={disabled}
              aria-describedby={
                option.description ? `${optionId}-consequence` : undefined
              }
              // One choice: an option and custom text exclude each other, as on the task page.
              onChange={(event) =>
                onChange(
                  multiple
                    ? {
                        ...answer,
                        optionIds: event.target.checked
                          ? [...answer.optionIds, option.id]
                          : answer.optionIds.filter((x) => x !== option.id),
                      }
                    : { optionIds: [option.id], text: "" },
                )
              }
            />
            {multiple && (
              <Check className="decision-check" aria-hidden="true" size={14} />
            )}
            {/* On desktop the key is the marker; it is never part of the option's name. */}
            {showKeys && index < 9 && (
              <span className="decision-key" aria-hidden="true">
                {index + 1}
              </span>
            )}
            <label
              htmlFor={optionId}
              className="body"
              data-key={showKeys && index < 9 ? index + 1 : undefined}
            >
              {option.label}
              {q.recommended?.includes(option.id) && (
                <span className="decision-recommended"> Recommended</span>
              )}
            </label>
            {option.description && (
              <p
                id={`${optionId}-consequence`}
                className="metadata muted decision-consequence"
              >
                {option.description}
              </p>
            )}
          </div>
        );
      })}
      {ownWords && (
        <label className="field body" htmlFor={ownWordsId(id)}>
          Your own words
          <Textarea
            id={ownWordsId(id)}
            autoGrow
            value={answer.text}
            disabled={disabled}
            maxLength={q.maxLength}
            onChange={(event) =>
              onChange({
                optionIds: multiple ? answer.optionIds : [],
                text: event.target.value,
              })
            }
          />
        </label>
      )}
    </fieldset>
  );
}

/**
 * Where focus goes when a decision leaves a list: the next decision, else the previous, else
 * the list's heading (null).
 */
export function focusAfterLeaving(
  before: readonly string[],
  after: readonly string[],
  left: string,
): string | null {
  const index = before.indexOf(left),
    remaining = new Set(after);
  return (
    before.slice(index + 1).find((id) => remaining.has(id)) ??
    before
      .slice(0, Math.max(index, 0))
      .reverse()
      .find((id) => remaining.has(id)) ??
    null
  );
}

/** A snoozed item in Today's question pane: cab's frame with when it wakes, the title, and End snooze for its own snooze. */
function SnoozedDecision({
  decision,
  until,
  client,
  session,
  command,
}: {
  decision: AssistantDecision;
  until: number;
  client: AssistantClient;
  session: Session;
  command: CommandHandle;
}) {
  const headingId = `snoozed-${decision.id}-title`;
  return (
    <article
      id={`snoozed-${decision.id}`}
      className="decision"
      data-today
      tabIndex={-1}
      aria-labelledby={headingId}
    >
      {/* A thread's snooze hides it too, until the thread's time. */}
      <CardFrame
        decision={decision}
        chip={decisionChip(
          { ...decision, snoozedUntil: until },
          Date.now(),
          null,
        )}
      />
      <h2 id={headingId} className="decision-question decision-title">
        {cardTitle(decision)}
      </h2>
      {contextLine(decision) && (
        <p className="decision-context">{contextLine(decision)}</p>
      )}
      <p className="metadata">
        <a href={`/threads/${decision.threadId}?decision=${decision.id}`}>
          Open in thread
        </a>
      </p>
      {command.notice}
      <div className="decision-actions">
        {decision.snoozedUntil === null ? (
          <span className="metadata muted">Snoozed with its thread</span>
        ) : (
          <Button
            type="button"
            variant="secondary"
            disabled={command.busy}
            onClick={() =>
              command.run(
                (commandId) =>
                  client.snoozeDecision(
                    decision.id,
                    { commandId, until: null },
                    session.csrfToken,
                  ),
                "Couldn't end the snooze.",
              )
            }
          >
            End snooze
          </Button>
        )}
      </div>
    </article>
  );
}

/**
 * A settled decision whose reply failed, in Today's question pane until marked done: the
 * recorded answer and why it failed, with Copy reply to send it by hand and Done; the frame links
 * to the source.
 */
function UndeliveredReply({
  decision,
  client,
  session,
  command,
  onDone,
}: {
  decision: AssistantDecision;
  client: AssistantClient;
  session: Session;
  command: CommandHandle;
  /** Done was recorded; the reply leaves on the next read. */
  onDone: () => void;
}) {
  const [copied, setCopied] = useState<string | null>(null);
  const text = decision.reply?.text ?? null;
  const headingId = `undelivered-${decision.id}-title`;
  return (
    <article
      id={`undelivered-${decision.id}`}
      className="decision"
      data-today
      tabIndex={-1}
      aria-labelledby={headingId}
    >
      <CardFrame
        decision={decision}
        chip={decisionChip(decision, Date.now(), null)}
      />
      <h2 id={headingId} className="decision-question decision-title">
        {cardTitle(decision)}
      </h2>
      <p className="body decision-recorded">{recordedAnswer(decision)}</p>
      <p className="decision-context decision-failure">{replyNote(decision)}</p>
      <p className="metadata">
        <a href={`/threads/${decision.threadId}?decision=${decision.id}`}>
          Open in thread
        </a>
      </p>
      {command.notice}
      <div className="decision-actions">
        {text && (
          <Button
            type="button"
            variant="secondary"
            onClick={() =>
              // Clipboard is missing outside a secure context: that rejects too.
              Promise.resolve()
                .then(() => navigator.clipboard.writeText(text))
                .then(
                  () => setCopied("Reply copied."),
                  () => setCopied("Couldn't copy the reply."),
                )
            }
          >
            Copy reply
          </Button>
        )}
        <Button
          type="button"
          // aria-disabled, not disabled: a disabled button drops focus, which a failure must keep.
          aria-disabled={command.busy}
          onClick={() => {
            if (command.busy) return;
            command.run(async () => {
              const done = await client.acknowledgeReply(
                decision.id,
                session.csrfToken,
              );
              onDone();
              return done;
            }, "Couldn't mark it done.");
          }}
        >
          Done
        </Button>
        <span className="metadata" role="status">
          {copied}
        </span>
      </div>
    </article>
  );
}

type Reading = AssistantTodayResponse["reading"][number];
type Item = TodayItem<AssistantDecision, Reading>;

/** The element of Today's question pane that shows an item, which takes focus when it opens. */
const paneId = (item: Pick<Item, "kind" | "id">) => `${item.kind}-${item.id}`;

/** A row of Today's list: who asked, when, one state chip and the title; it opens the item. */
function TodayRow({
  item,
  current,
  unconfirmed,
  onFollow,
}: {
  item: Item;
  current: boolean;
  /** Its answer or dismissal awaits Retry or Discard. */
  unconfirmed: boolean;
  onFollow: () => void;
}) {
  const now = Date.now();
  const frame = cardFrame(
    item.kind === "reading"
      ? { createdAt: item.reading.createdAt }
      : item.decision,
    onIos(),
    now,
  );
  const chip =
    item.kind === "reading"
      ? null
      : unconfirmed
        ? notConfirmedChip
        : decisionChip(
            item.kind === "snoozed"
              ? { ...item.decision, snoozedUntil: item.until }
              : item.decision,
            now,
            null,
          );
  return (
    <li>
      <a
        id={`today-row-${item.id}`}
        className="today-row"
        href={`/today/${item.id}`}
        aria-current={current || undefined}
        data-quiet={item.kind === "reading" || undefined}
        onClick={onFollow}
      >
        <span className="today-row-frame metadata">
          <span
            className="decision-avatar"
            data-hue={frame.hue}
            aria-hidden="true"
          >
            {frame.initials}
          </span>
          <span className="decision-asker">{frame.name}</span>
          {chip && <StateChip chip={chip} />}
          <span className="decision-asked">{frame.asked}</span>
        </span>
        <span className="today-row-title">
          {item.kind === "reading"
            ? item.reading.title
            : cardTitle(item.decision)}
        </span>
        {item.kind === "reading" && (
          <span className="today-row-excerpt metadata muted">
            {item.reading.text}
          </span>
        )}
      </a>
    </li>
  );
}

/** A thread's latest reply in Today's question pane, with any next steps it offers. */
function ReadingDetail({
  item,
  client,
  session,
  hidden,
  onChosen,
}: {
  item: Reading;
  client: AssistantClient;
  session: Session;
  hidden: boolean;
  onChosen: () => void;
}) {
  const headingId = `reading-${item.messageId}-title`;
  return (
    <article
      id={`reading-${item.messageId}`}
      className="decision reading-item"
      data-today
      hidden={hidden}
      tabIndex={-1}
      aria-labelledby={headingId}
    >
      <h2 id={headingId} className="decision-question decision-title">
        <a href={`/threads/${item.threadId}`}>{item.title}</a>
      </h2>
      <p className="body thread-message-text">{item.text}</p>
      {item.nextSteps && (
        <NextSteps
          steps={item.nextSteps}
          threadId={item.threadId}
          client={client}
          session={session}
          onChosen={onChosen}
        />
      )}
    </article>
  );
}

type TodayResource = ReturnType<typeof useResource<AssistantTodayResponse>>;
const TodayRead = createContext<TodayResource | null>(null);
const useTodayRead = () => {
  const read = useContext(TodayRead);
  if (!read) throw new Error("Today's read needs a TodayReadProvider.");
  return read;
};

/**
 * One read of Today, for the page and the navigation's sign: on sign-in, on each change
 * (including when the change stream reconnects) and when the tab is shown. Only an open Today
 * also polls it on a timer. Every read renews the sign-in, so an open page on any screen stays
 * signed in while changes arrive.
 */
export function TodayReadProvider({
  client,
  scope,
  children,
}: {
  client: AssistantClient;
  /** The signed-in session's CSRF token; null reads nothing. */
  scope: string | null;
  children: ReactNode;
}) {
  const loader = useCallback(
    (signal: AbortSignal) => client.readToday(signal),
    [client],
  );
  const read = useResource<AssistantTodayResponse>(scope, loader);
  const { poll } = read;
  useChanges(poll);
  useEffect(() => {
    const shown = () => {
      if (document.visibilityState === "visible") void poll();
    };
    document.addEventListener("visibilitychange", shown);
    return () => document.removeEventListener("visibilitychange", shown);
  }, [poll]);
  return <TodayRead value={read}>{children}</TodayRead>;
}

// Where the phone's list was scrolled when a row opened, so Back returns there.
let listScroll = 0;

const narrow = () => window.matchMedia("(max-width: 719px)").matches;

/**
 * Today: a list of every open decision no snooze hides (and any at risk despite one), the
 * replies not delivered, the Notices, the snoozed and each thread's latest reply, in sections,
 * beside the one item open at `/today/<id>` (design/DESIGN.md "Today"). Plain `/today` opens the
 * first decision beside the list, and on a phone shows the list alone. J and K move between
 * items from anywhere on the page. When the open decision leaves, the next one opens, else the
 * previous, else none; focus follows it from the question pane, and a status line says why.
 */
export function Today({
  client,
  session,
  addressed,
  onSelect,
}: {
  client: AssistantClient;
  session: Session;
  /** The item the address opens, or null for plain `/today`. */
  addressed: string | null;
  /** Opens an item, or the list alone for null; `replace` keeps the history entry. */
  onSelect: (id: string | null, replace: boolean) => void;
}) {
  const { state, refresh: read, poll } = useTodayRead();
  // A newer refresh aborts the read before it, yet that read still resolves; waiters follow the latest.
  const latest = useRef<Promise<void>>(Promise.resolve());
  const refresh = useCallback(() => (latest.current = read()), [read]);
  const [announcement, setAnnouncement] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const detail = useRef<HTMLDivElement>(null);
  // What this page recorded for one item, announced only if that item leaves.
  const leftNote = useRef<{ id: string; text: string | null } | null>(null);
  // Snoozes and reply acknowledgements by decision id, above the lists: a poll that moves a decision keeps its Retry.
  const snoozes = useCommands(async () => {
    void refresh();
    for (let seen: Promise<void> | undefined; seen !== latest.current; ) {
      seen = latest.current;
      await seen;
    }
  });
  // A decision another client settled first, shown with its accepted answer.
  const [elsewhere, setElsewhere] = useState<AssistantDecision | null>(null);
  // Decisions a conflict reread found no longer open; one never reopens (assistant-api.md, Decisions).
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const [unconfirmedIds, setUnconfirmedIds] = useState<ReadonlySet<string>>(
    new Set(),
  );
  // One stable callback per decision, so a card's effect runs only when its own state changes.
  const unconfirmedCallbacks = useRef(new Map<string, (on: boolean) => void>());
  const unconfirmedOf = (id: string) => {
    let callback = unconfirmedCallbacks.current.get(id);
    if (!callback) {
      callback = (on) =>
        setUnconfirmedIds((ids) => {
          if (ids.has(id) === on) return ids;
          const next = new Set(ids);
          if (on) next.add(id);
          else next.delete(id);
          return next;
        });
      unconfirmedCallbacks.current.set(id, callback);
    }
    return callback;
  };
  // Opening Today rereads it, and only an open Today polls; elsewhere the read follows changes
  // and the tab being shown.
  const mountedAt = useRef(Date.now());
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    const timer = setInterval(() => void poll(), pollMs);
    return () => clearInterval(timer);
  }, [poll]);
  const today = state.data;
  const sections = useMemo(
    () =>
      today
        ? todaySections({
            decisions: today.decisions.filter((d) => !closed.has(d.id)),
            snoozed: today.snoozed.filter(
              ({ decision }) => !closed.has(decision.id),
            ),
            undelivered: today.undelivered,
            reading: today.reading,
          })
        : [],
    [today, closed],
  );
  const items = useMemo(() => sections.flatMap((s) => s.items), [sections]);
  const decisions = items.flatMap((i) =>
    i.kind === "decision" ? [i.decision] : [],
  );
  // Plain `/today` keeps the decision it opened while that stays open, else the first; after a
  // gone address ("") it opens nothing until the operator picks one.
  const [auto, setAuto] = useState<string | null>(null);
  // An address shows only its own item, never a stand-in the keys could answer.
  const selected =
    addressed !== null
      ? (items.find((i) => i.id === addressed) ?? null)
      : auto === ""
        ? null
        : (items.find((i) => i.id === auto && i.kind === "decision") ??
          items.find((i) => i.kind === "decision") ??
          null);
  useEffect(() => {
    if (addressed !== null && auto === "") setAuto(null);
    else if (addressed === null && auto === null && selected)
      setAuto(selected.id);
  }, [addressed, auto, selected]);
  // The item whose pane should take focus once it shows.
  const focusNext = useRef<string | null>(null);
  useLayoutEffect(() => {
    const id = focusNext.current;
    if (!id) return;
    const pane = document.getElementById(id);
    if (pane?.checkVisibility()) {
      focusNext.current = null;
      pane.focus();
    }
  });
  // A row followed on a phone remembers where the list was; Back returns there.
  const cameFromList = useRef(false);
  const prior = useRef(addressed);
  useLayoutEffect(() => {
    if (prior.current !== null && addressed === null && narrow())
      window.scrollTo(0, listScroll);
    prior.current = addressed;
  }, [addressed]);
  const open = (item: Item | undefined, replace: boolean) => {
    if (!item) return;
    focusNext.current = paneId(item);
    onSelect(item.id, replace);
  };
  // J and K open the next and previous item from anywhere on the page, but never in an editable
  // field, dialog or open menu, or with Ctrl, Alt or Meta held.
  const latestOpen = useRef({ items, selected, open });
  latestOpen.current = { items, selected, open };
  useEffect(() => {
    const pressed = (event: globalThis.KeyboardEvent) => {
      const key = event.key.toLowerCase();
      const target = event.target as Element | null;
      if (
        (key !== "j" && key !== "k") ||
        event.defaultPrevented ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        target?.closest?.(keysIgnoredIn)
      )
        return;
      const { items, selected, open } = latestOpen.current;
      // On a phone's list nothing is open yet: J opens the first item.
      const at =
        selected && detail.current?.checkVisibility()
          ? items.indexOf(selected)
          : -1;
      const next =
        key === "j" ? items[at + 1] : items[at < 0 ? items.length - 1 : at - 1];
      if (!next) return;
      event.preventDefault();
      open(next, true);
    };
    document.addEventListener("keydown", pressed);
    return () => document.removeEventListener("keydown", pressed);
  }, []);
  // When the open decision leaves (or the open reply is marked done), the next opens, else the
  // previous, else none; focus follows from the question pane, and the status line says why.
  const shown = useRef<{ selected: Item | null; items: Item[] }>({
    selected: null,
    items: [],
  });
  useEffect(() => {
    if (!today) return;
    const before = shown.current;
    shown.current = { selected, items };
    // An address whose item is no longer listed, unless it just left from here.
    if (
      addressed !== null &&
      (state.fetchedAt ?? 0) >= mountedAt.current &&
      !items.some((i) => i.id === addressed) &&
      before.selected?.id !== addressed
    ) {
      setAnnouncement("That question is no longer in Today.");
      setAuto("");
      onSelect(null, true);
      return;
    }
    const gone = before.selected;
    if (!gone) return;
    const now = items.find((i) => i.id === gone.id);
    // An item stays open as it changes, except a decision that leaves the open ones.
    if (now && (gone.kind !== "decision" || now.kind === "decision")) return;
    if (gone.kind === "reading") return;
    const peers = (list: Item[]) =>
      list.filter((i) => i.kind === gone.kind).map((i) => i.id);
    const next = focusAfterLeaving(
      peers(before.items),
      peers(items).filter((id) => id !== gone.id),
      gone.id,
    );
    const nextItem = items.find((i) => i.id === next);
    const active = document.activeElement;
    const hadFocus =
      !active ||
      active === document.body ||
      detail.current?.contains(active) === true;
    if (nextItem) {
      if (hadFocus) focusNext.current = paneId(nextItem);
      if (addressed !== null) onSelect(nextItem.id, true);
      else setAuto(nextItem.id);
    } else {
      if (hadFocus) heading.current?.focus();
      if (addressed !== null) onSelect(null, true);
      else setAuto(null);
    }
    // Why it left comes from where it is now, never from another item's note.
    const note = leftNote.current;
    const reply = gone.kind === "undelivered";
    const why =
      now?.kind === "snoozed"
        ? `${cardNoun(gone.decision)} snoozed.`
        : (note?.id === gone.id && note.text) ||
          closedAnnouncement(gone.decision);
    setAnnouncement(
      `${why} ${
        nextItem
          ? `Moved to the next ${reply ? "reply" : "decision"}.`
          : `No ${reply ? "replies" : "decisions"} left.`
      }`,
    );
  }, [today, items, selected, addressed, onSelect, state.fetchedAt]);

  const pane = (item: Item) =>
    item.kind === "snoozed" ? (
      <SnoozedDecision
        key={`${item.id}:${item.decision.snoozedUntil}`}
        decision={item.decision}
        until={item.until}
        client={client}
        session={session}
        command={snoozes(item.id)}
      />
    ) : item.kind === "undelivered" ? (
      <UndeliveredReply
        key={item.id}
        decision={item.decision}
        client={client}
        session={session}
        command={snoozes(item.id)}
        onDone={() => {
          leftNote.current = { id: item.id, text: "Reply marked done." };
        }}
      />
    ) : null;

  return (
    <div className="today" data-open={addressed !== null || undefined}>
      {/* What last left the list and where focus went: shown, and read out. */}
      <p className="today-status body" role="status">
        {announcement}
      </p>
      <div className="today-list">
        <h1
          id="today-heading"
          ref={heading}
          tabIndex={-1}
          className="page-heading today-heading"
        >
          Today
        </h1>
        {decisions.length > 0 && (
          <>
            <p className="body today-batch">{cardCount(decisions)}</p>
            <p className="metadata muted today-keys">
              J and K move between items; Enter answers with the recommended
              option, 1 to 9 with that option.
            </p>
          </>
        )}
        {/* A failed refresh says so above what it last fetched. */}
        {(!today || state.error) && (
          <ResourceStatus
            state={state}
            retry={() => void refresh()}
            label="Today"
          />
        )}
        {/* Said only while the count is known: never after a failed refresh. */}
        {today && waitingCount(state) === 0 && (
          <div className="today-empty">
            <p className="body">
              {closureNote(today.nextCheckInAt, Date.now())}
            </p>
            <p className="body muted">The light comes on when an agent asks.</p>
          </div>
        )}
        {sections.map(({ key, title, items: rows }) => (
          <section
            key={key}
            className="today-section"
            aria-labelledby={`today-${key}`}
            data-section={key}
          >
            <h2 id={`today-${key}`} className="today-section-heading">
              {title} <span className="muted">{rows.length}</span>
            </h2>
            <ul className="today-rows">
              {rows.map((item) => (
                <TodayRow
                  key={item.id}
                  item={item}
                  // A phone's list alone has nothing open beside it.
                  current={
                    item === selected && !(addressed === null && narrow())
                  }
                  unconfirmed={unconfirmedIds.has(item.id)}
                  onFollow={() => {
                    listScroll = window.scrollY;
                    cameFromList.current = addressed === null;
                    focusNext.current = paneId(item);
                  }}
                />
              ))}
            </ul>
          </section>
        ))}
      </div>
      <div className="today-detail" ref={detail}>
        <a
          className="today-back"
          href="/today"
          onClick={(event) => {
            // Back to the entry the row was followed from, so the browser's Back agrees.
            if (!cameFromList.current) return;
            event.preventDefault();
            cameFromList.current = false;
            window.history.back();
          }}
        >
          <ChevronLeft aria-hidden="true" size={18} />
          Today
        </a>
        {elsewhere && (
          <div className="decision-elsewhere">
            <p className="body">{settledElsewhereNote(elsewhere)}</p>
            <DecisionCard
              key={`${elsewhere.id}:${elsewhere.revision}`}
              decision={elsewhere}
              client={client}
              session={session}
              threadLink
              onSettled={() => void refresh()}
              onSnoozed={() => void refresh()}
            />
          </div>
        )}
        {/* Every reply stays mounted too, so a Next step's Undo and Retry wait while another is open. */}
        {items.map((item) =>
          item.kind === "reading" ? (
            <ReadingDetail
              key={item.id}
              item={item.reading}
              client={client}
              session={session}
              hidden={item !== selected}
              onChosen={refresh}
            />
          ) : null,
        )}
        {/* Every decision stays mounted, so its draft, Undo and Retry wait while another is open. */}
        {decisions.map((decision) => (
          <DecisionCard
            key={decision.id}
            decision={decision}
            client={client}
            session={session}
            threadLink
            today
            active={selected?.id === decision.id}
            onUnconfirmed={unconfirmedOf(decision.id)}
            onSnoozed={() => void refresh()}
            snoozing={snoozes(decision.id)}
            onSettled={async (settled, action) => {
              leftNote.current =
                action === "conflict"
                  ? null
                  : { id: settled.id, text: settledAnnouncement(settled) };
              if (action === "conflict") {
                const current = (
                  await client.readThread(settled.threadId).catch(() => null)
                )?.thread.decisions.find((d) => d.id === settled.id);
                if (current && current.status !== "open") {
                  leftNote.current = {
                    id: current.id,
                    text: settledElsewhereNote(current),
                  };
                  setElsewhere(current);
                  setClosed((ids) => new Set(ids).add(current.id));
                }
              }
              void refresh();
            }}
          />
        ))}
        {selected && pane(selected)}
      </div>
    </div>
  );
}

const sourceIcons = { t3: MessagesSquare, github: GitBranch, web: Globe };

/** The app an outside decision was asked from, and a link that opens it on this device. */
function SourceOpen({ decision }: { decision: AssistantDecision }) {
  const link = sourceLink(decision, onIos());
  if (!decision.source || !link) return null;
  const Icon = sourceIcons[decision.source.app];
  return (
    <>
      <span className="decision-source">
        <Icon aria-hidden="true" size={14} />
        {link.name}
      </span>
      {link.href ? (
        <a
          href={link.href}
          aria-label={`Open in ${link.name}`}
          {...(link.newTab
            ? { target: "_blank", rel: "noopener noreferrer" }
            : {})}
        >
          Open
        </a>
      ) : (
        <span>{link.note}</span>
      )}
    </>
  );
}

/**
 * How many questions wait, where the roof sign goes: lit while any does, and keeping its last
 * state while the count is unknown. The count is always written, so the light is never the only cue.
 */
export function WaitingSign() {
  const { state } = useTodayRead();
  const count = waitingCount(state);
  const [last, setLast] = useState<number | null>(null);
  if (count !== null && count !== last) setLast(count);
  const shown = count ?? last;
  // The roof sign is lit while a question waits; the count beside it says so in words too.
  return (
    <span className="shell-sign" data-lit={(shown ?? 0) > 0 || undefined}>
      <span className="shell-sign-art">
        <img className="brand-sign" src={cabSignUnlit} alt="cab" />
        <img className="brand-sign shell-sign-lit" src={cabSign} alt="" />
      </span>
      {shown !== null && <span className="metadata">{shown} waiting</span>}
    </span>
  );
}
