import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { GitBranch, Globe, MessagesSquare } from "lucide-react";
import {
  canSupplyCustomText,
  type Evidence,
  type QuestionAnswers,
  type QuestionForm,
} from "../../server/questions.js";
import type {
  AssistantDecision,
  AssistantTodayResponse,
} from "../../server/contracts.js";
import type { Session } from "../../server/contracts.js";
import { ClientError } from "./api.js";
import type { AssistantClient } from "./assistant-api.js";
import { randomUUID } from "./browser-crypto.js";
import { Button, ResourceStatus, StatusBadge } from "./components.js";
import {
  cardCount,
  cardFrame,
  cardNoun,
  cardTitle,
  closedAnnouncement,
  closureNote,
  contextLine,
  decisionChip,
  collapsedFacts,
  draftClearedNote,
  evidenceStatusLabels,
  type Fact,
  groupDecisions,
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
  statusLabel,
  statusLabels,
  undoCancelledNote,
  watchNote,
  webLink,
} from "./decision-presentation.js";
import { NextSteps } from "./next-steps.js";
import { onIos } from "./platform.js";
import { answerSummary } from "./question-response-state.js";
import { useResource } from "./resource.js";
import { ThreadComposer } from "./thread-composer.js";
import { ThreadPeek } from "./thread-peek.js";
import { Alert } from "./ui/alert.js";
import { Badge } from "./ui/badge.js";
import { Textarea } from "./ui/textarea.js";
import { UndoNotice, useUndoWindow } from "./undo-window.js";
import { useChanges } from "./changes.js";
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

type Settled = "answered" | "dismissed";

// By position: an agent's question and option ids never shape DOM ids.
const questionDomId = (decisionId: string, index: number) =>
  `decision-${decisionId}-q${index}`;
const ownWordsId = (questionId: string) => `${questionId}-other-text`;

// The Badge variant for each state chip tone (design/DESIGN.md "Today cards").
const chipVariants = {
  attn: "attention",
  idle: "secondary",
  risk: "destructive",
} as const;

const shownTime = (at: number) => new Date(at).toLocaleString();
const shownDay = (at: number) =>
  new Date(at).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
  });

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
  return (
    <details ref={menu} className="snooze-menu">
      <summary className="snooze-summary" aria-label={label}>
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

/**
 * What the agent checked: its first four facts as a label and value table, then every other
 * item. React text only, with a link just for an http(s) source.
 */
function EvidenceList({ evidence }: { evidence: Evidence }) {
  const { facts, rest } = collapsedFacts(evidence);
  return (
    <>
      <FactsTable facts={facts} />
      <OtherEvidence rest={rest} />
    </>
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
  keys,
  peeking,
  onPeek,
  discussing,
  onDiscuss,
  expanded,
  onExpand,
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
  /** J and K move between this card and its neighbours (Today's list handles them). */
  keys?: boolean;
  /** Whether the card shows its thread's peek. */
  peeking?: boolean;
  /** Opens or closes the peek; without it the card offers none. */
  onPeek?: (open: boolean) => void;
  /** Whether the card shows its "Discuss in thread" composer. */
  discussing?: boolean;
  /** Opens or closes that composer; without it the card offers none. */
  onDiscuss?: (open: boolean) => void;
  /** Whether Today's card shows everything below its body. */
  expanded?: boolean;
  /**
   * Opens or closes the card: given only in Today, whose card has cab's frame and opens in
   * place (design/DESIGN.md "Today cards"); without it the card shows everything.
   */
  onExpand?: (open: boolean) => void;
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
  const chip = decisionChip(decision, Date.now(), null);
  const preparation = preparationNote(decision);
  const [answers, setAnswers] = useState<QuestionAnswers>(() =>
    decision.form ? initialAnswers(decision.form) : {},
  );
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
  } | null>(null);
  // A failed answer's alert comes into view, even from the top of a tall open card.
  const noticeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (notice) noticeRef.current?.scrollIntoView({ block: "nearest" });
  }, [notice]);
  // A follow-up sent from this card; the decision stays open.
  const [discussed, setDiscussed] = useState(false);
  // The whole request whose outcome is unknown: only its own retry is offered, and it resends
  // exactly this, whatever the decision now shows.
  const [unconfirmed, setUnconfirmed] = useState<{
    action: Settled;
    commandId: string;
    expectedRevision: number;
    answers: QuestionAnswers;
  } | null>(null);
  // Kept across an update, so an open card stays open; a new revision starts from its own form.
  const [revision, setRevision] = useState(decision.revision);
  const [initial, setInitial] = useState(answers);
  if (revision !== decision.revision) {
    const fresh = decision.form ? initialAnswers(decision.form) : {};
    const entered =
      cleared !== null ||
      Object.entries(answers).some(
        ([id, { optionIds, text }]) =>
          text !== initial[id]?.text ||
          optionIds.join() !== initial[id]?.optionIds.join(),
      );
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
  const status = statusLabels[decision.status];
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
  const answerRecommended = () => {
    if (!onRecommended || settling) return;
    answerWithin(recommended.label, answers);
  };
  const answerKeyed = (digit: number) => {
    const option = keyed?.options[digit - 1];
    // Custom text, even hidden behind the toggle, is never replaced by a key, as with Enter.
    if (
      !keyed ||
      !option ||
      settling ||
      frozen ||
      answers[keyed.questionId]?.text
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
  // Focus returns to the card, never to the page, when the peek holding it goes; without
  // scrolling, so Today stays where it was.
  const closePeek = () => {
    onPeek?.(false);
    card.current?.focus({ preventScroll: true });
  };
  const peekId = `decision-${decision.id}-peek`;
  const discussId = `decision-${decision.id}-discuss`;
  const closeDiscuss = () => {
    onDiscuss?.(false);
    card.current?.focus({ preventScroll: true });
  };
  const discuss = () => {
    // Opening Discuss opens the card; rendered at once, so an open composer can take focus.
    flushSync(() => onExpand?.(true));
    // Already open (asked again from the peek): its field takes focus again.
    if (discussing) document.getElementById(`${discussId}-message`)?.focus();
    setDiscussed(false);
    onDiscuss?.(true);
  };
  // Today's card shows its frame, title, main element, context line and action row; the rest
  // stays mounted but hidden until it opens, so drafts and the form survive.
  const today = onExpand !== undefined;
  const collapsed = today && !expanded;
  const detailsId = `decision-${decision.id}-details`;
  // A thread's card shows a question's description in its form; a Notice has no form.
  const context = today || asksNothing ? contextLine(decision) : null;
  // A decision whose answer needs choosing or typing first opens rather than answers.
  const needsInput =
    open && decision.form !== null && !onRecommended && !retrying;
  const openToAnswer = () => {
    flushSync(() => onExpand?.(true));
    document
      .getElementById(formId)
      ?.querySelector<HTMLElement>("input:not(:disabled), textarea")
      ?.focus();
  };
  const title = cardTitle(decision);
  const threadLinks = (
    <>
      {threadLink && (
        <a href={`/threads/${decision.threadId}?decision=${decision.id}`}>
          Open in thread
        </a>
      )}
      {onPeek && (
        <Button
          type="button"
          variant="secondary"
          aria-expanded={!!peeking}
          aria-controls={peeking ? peekId : undefined}
          onClick={() => (peeking ? closePeek() : onPeek(true))}
        >
          Peek thread
        </Button>
      )}
      {open && onDiscuss && (
        <Button
          type="button"
          variant="secondary"
          aria-expanded={!!discussing}
          aria-controls={discussing ? discussId : undefined}
          onClick={() => (discussing ? closeDiscuss() : discuss())}
        >
          Discuss in thread
        </Button>
      )}
    </>
  );
  const outsideLine = decision.outside && (
    <p className="metadata muted decision-lineage">
      <span>{outsideNote(decision)}</span>
      {/* Today's frame links the source; its expanded card offers Continue. */}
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
  const actions = open && (
    // During the undo window the notice covers the row's buttons, which keep its height.
    <div className="decision-actions" data-undo={undo.pending || undefined}>
      {/* An unconfirmed answer is retried even if its form is now withheld. */}
      {(retrying ? retrying === "answered" : decision.form !== null) &&
        (collapsed && needsInput ? (
          <Button type="button" disabled={settling} onClick={openToAnswer}>
            Answer…
          </Button>
        ) : decision.form ? (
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
      {asksNothing ? (
        dismissButton
      ) : today ? (
        <>
          {snoozeButton}
          {dismissButton}
        </>
      ) : (
        <>
          {dismissButton}
          {snoozeButton}
        </>
      )}
      {customQuestions.length > 0 && !collapsed && (
        <Button
          type="button"
          variant="secondary"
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
  const discussSection = open && discussing && (
    <section
      id={discussId}
      className="decision-discuss"
      aria-label="Discuss in thread"
    >
      <p id={`${discussId}-cue`} className="metadata muted">
        Sending starts a follow-up in the thread; this{" "}
        {cardNoun(decision, "decision")} stays open.
      </p>
      <ThreadComposer
        client={client}
        session={session}
        threadId={decision.threadId}
        id={`${discussId}-message`}
        autoFocus
        describedBy={`${discussId}-cue`}
        onStarted={() => {
          setDiscussed(true);
          closeDiscuss();
        }}
      />
      <p className="decision-discuss-actions metadata">
        <a href={`/threads/${decision.threadId}?discuss=${decision.id}`}>
          Open full thread
        </a>
        <Button type="button" variant="secondary" onClick={closeDiscuss}>
          Close
        </Button>
      </p>
    </section>
  );
  const discussedStatus = (
    <p className="metadata decision-discussed" role="status">
      {open && discussed && (
        <>
          Sent to the thread.{" "}
          <a href={`/threads/${decision.threadId}`}>Open thread</a>
        </>
      )}
    </p>
  );
  const form = decision.form && (
    <form
      id={formId}
      className="decision-form"
      aria-labelledby={headingId}
      onSubmit={(event) => {
        event.preventDefault();
        if (!open || settling || retrying === "dismissed") return;
        if (onRecommended) answerRecommended();
        else void send("answered");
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
  return (
    <article
      ref={card}
      id={`decision-${decision.id}`}
      className="decision"
      tabIndex={-1}
      aria-labelledby={headingId}
      aria-keyshortcuts={
        [
          keys && "J K",
          onPeek && "P",
          (onRecommended || (collapsed && needsInput)) && "Enter",
          keyed?.options.map((_, i) => i + 1).join(" "),
        ]
          .filter(Boolean)
          .join(" ") || undefined
      }
      onKeyDown={(event) => {
        const target = event.target as HTMLElement;
        // Keys typed into a field are text, never a peek shortcut.
        const typing =
          !!target.closest("input, textarea, select") ||
          target.isContentEditable;
        if (event.key === "Escape" && undo.pending) undoAction();
        else if (event.key === "Escape" && peeking && !typing) closePeek();
        else if (
          event.key === "p" &&
          onPeek &&
          !typing &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.metaKey
        ) {
          event.preventDefault();
          if (peeking) closePeek();
          else onPeek(true);
        } else if (
          /^[1-9]$/.test(event.key) &&
          keyed &&
          // A digit on one of the card's options chooses; in a text field, an open menu or the
          // peek it does nothing.
          !target.closest(
            "input:not([type=radio]):not([type=checkbox]), textarea, select, details[open], .thread-peek",
          ) &&
          !target.isContentEditable &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.metaKey
        ) {
          event.preventDefault();
          answerKeyed(Number(event.key));
        } else if (
          event.key === "Enter" &&
          event.target === event.currentTarget &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.metaKey
        ) {
          if (onRecommended) answerRecommended();
          // A collapsed card that needs input opens, keeping focus on the card.
          else if (collapsed && needsInput) onExpand(true);
        }
      }}
      data-status={decision.status}
      data-highlighted={highlighted || undefined}
      data-today={today || undefined}
      data-expanded={(today && expanded) || undefined}
    >
      {today ? (
        <>
          <CardFrame decision={decision} chip={chip} />
          <h3 id={headingId} className="decision-question">
            <button
              type="button"
              className="decision-title"
              aria-expanded={!collapsed}
              aria-controls={detailsId}
              onClick={() => onExpand(collapsed)}
            >
              <span className="decision-title-text">{title}</span>
            </button>
          </h3>
          <FactsTable facts={facts} />
          {context && (
            // Describes the lone question's field, as its description would.
            <p
              id={`${questionDomId(decision.id, 0)}-evidence`}
              className="decision-context"
            >
              {context}
            </p>
          )}
          <div id={detailsId} className="decision-details" hidden={collapsed}>
            <p className="decision-meta metadata">{threadLinks}</p>
            {outsideLine}
            {lineage}
            {notes}
            {discussSection}
            <OtherEvidence rest={rest} />
            {form}
            <ContinueInSource decision={decision} />
          </div>
          {discussedStatus}
          {notices}
          {actions}
        </>
      ) : (
        <>
          <h3 id={headingId} className="decision-question">
            {title}
          </h3>
          <p className="decision-meta metadata">
            <StatusBadge tone={status.tone}>
              {statusLabel(decision)}
            </StatusBadge>
            {decision.disposedAt !== null && (
              <span className="muted">
                {new Date(decision.disposedAt).toLocaleString()}
              </span>
            )}
            {threadLinks}
          </p>
          {outsideLine}
          {lineage}
          {open && chip && (
            <Badge variant={chipVariants[chip.tone]}>{chip.words}</Badge>
          )}
          {notes}
          {context && <p className="decision-context">{context}</p>}
          {actions}
          {notices}
          {discussSection}
          {discussedStatus}
          <EvidenceList evidence={decision.evidence} />
          {form}
        </>
      )}
      {peeking && (
        <ThreadPeek
          id={peekId}
          threadId={decision.threadId}
          decisionId={decision.id}
          client={client}
          scope={session.csrfToken}
          onClose={closePeek}
          onDiscuss={onDiscuss && discuss}
        />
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
  chip: ReturnType<typeof decisionChip>;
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
          <span aria-hidden="true"> ↗</span>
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
      {chip && (
        <Badge className="decision-chip" variant={chipVariants[chip.tone]}>
          {chip.words}
        </Badge>
      )}
    </p>
  );
}

/** "Continue in ‹source› ↗": an expanded Today card's way back to where it was asked. */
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
        Continue in {link.name}
        <span aria-hidden="true"> ↗</span>
      </a>
    </p>
  );
}

function Question({
  id,
  question: q,
  showDescription,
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
      <legend className="body">{q.label}</legend>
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
            <label
              htmlFor={optionId}
              className="body"
              // Its key shows as a badge that is never part of the option's name.
              data-key={showKeys && index < 9 ? index + 1 : undefined}
            >
              {option.label}
              {q.recommended?.includes(option.id) && (
                <span className="metadata muted"> · Recommended</span>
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

/**
 * J and K move focus to the next and previous decision card of the Decisions section. They act
 * only for focus inside it, never in an editable field, dialog or open menu, and with no Ctrl,
 * Alt or Meta held. From inside a card, K first returns to that card.
 */
function moveBetweenDecisions(event: KeyboardEvent<HTMLElement>) {
  const key = event.key.toLowerCase();
  const target = event.target as Element;
  if (
    (key !== "j" && key !== "k") ||
    event.ctrlKey ||
    event.altKey ||
    event.metaKey ||
    target.closest(
      "textarea, select, dialog, [role=dialog], [contenteditable], details[open], input:not([type=radio]):not([type=checkbox]), .thread-peek",
    )
  )
    return;
  const cards = [
    ...event.currentTarget.querySelectorAll<HTMLElement>(
      ".decision-list .decision",
    ),
  ];
  const at = cards.findIndex((card) => card.contains(target));
  const inside = at >= 0 && cards[at] !== target;
  const next =
    key === "j"
      ? cards[at < 0 ? 0 : at + 1]
      : inside
        ? cards[at]
        : cards[at < 0 ? cards.length - 1 : at - 1];
  if (!next) return;
  event.preventDefault();
  next.focus();
}

/** A snoozed Today card: cab's frame with when it wakes, the title, and End snooze for its own snooze. */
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
    <li className="snoozed-decision">
      <article className="decision" data-today aria-labelledby={headingId}>
        {/* A thread's snooze hides it too, until the thread's time. */}
        <CardFrame
          decision={decision}
          chip={decisionChip(
            { ...decision, snoozedUntil: until },
            Date.now(),
            null,
          )}
        />
        <h3 id={headingId} className="decision-question">
          <a
            className="decision-title"
            href={`/threads/${decision.threadId}?decision=${decision.id}`}
          >
            {cardTitle(decision)}
          </a>
        </h3>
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
    </li>
  );
}

/**
 * A settled decision whose reply failed, as a Today card until marked done: the recorded answer
 * and why it failed, with Copy reply to send it by hand and Done; the frame links to the source.
 */
function UndeliveredReply({
  decision,
  client,
  session,
  command,
  onDone,
  onLeave,
}: {
  decision: AssistantDecision;
  client: AssistantClient;
  session: Session;
  command: CommandHandle;
  /** Done was recorded; the card leaves on the next read. */
  onDone: () => void;
  /** The card is leaving while it holds focus, however it left (Done, Retry, another session). */
  onLeave: (id: string) => void;
}) {
  const [copied, setCopied] = useState<string | null>(null);
  const text = decision.reply?.text ?? null;
  const card = useRef<HTMLLIElement>(null);
  // Runs while the card is still in the document, so focus inside it can still be seen.
  const id = decision.id;
  useLayoutEffect(() => {
    const li = card.current;
    return () => {
      if (li?.contains(document.activeElement)) onLeave(id);
    };
  }, [onLeave, id]);
  const headingId = `undelivered-${id}-title`;
  return (
    <li ref={card} className="snoozed-decision" id={`undelivered-${id}`}>
      <article className="decision" data-today aria-labelledby={headingId}>
        <CardFrame
          decision={decision}
          chip={decisionChip(decision, Date.now(), null)}
        />
        <h3 id={headingId} className="decision-question">
          <a
            className="decision-title"
            href={`/threads/${decision.threadId}?decision=${decision.id}`}
          >
            {cardTitle(decision)}
          </a>
        </h3>
        <p className="body decision-recorded">{recordedAnswer(decision)}</p>
        <p className="decision-context decision-failure">
          {replyNote(decision)}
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
    </li>
  );
}

/**
 * Today: every open decision across threads no snooze hides (and any at risk despite one),
 * each answered, dismissed or snoozed on its own; the snoozed ones, each with when it wakes;
 * the settled ones whose reply to their asker failed; and a separate reading list of each thread's latest reply. When a decision leaves, focus
 * moves to the next one, else the previous, else the Decisions heading, and a status line says
 * why.
 */
export function Today({
  client,
  session,
}: {
  client: AssistantClient;
  session: Session;
}) {
  const loader = useCallback(
    (signal: AbortSignal) => client.readToday(signal),
    [client],
  );
  const {
    state,
    refresh: read,
    poll,
  } = useResource<AssistantTodayResponse>(session.csrfToken, loader);
  // A newer refresh aborts the read before it, yet that read still resolves; waiters follow the latest.
  const latest = useRef<Promise<void>>(Promise.resolve());
  const refresh = useCallback(() => (latest.current = read()), [read]);
  const [announcement, setAnnouncement] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  // The decision holding focus, and the order shown, so a departure knows where focus goes.
  const focused = useRef<string | null>(null);
  const shown = useRef<AssistantDecision[]>([]);
  // What this page recorded for one decision, announced only if that decision leaves.
  const settledNote = useRef<{ id: string; text: string | null } | null>(null);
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
  // The decision whose thread is peeked at; one at a time.
  const [peek, setPeek] = useState<string | null>(null);
  // The decision whose "Discuss in thread" composer is open; one at a time.
  const [discussing, setDiscussing] = useState<string | null>(null);
  // The decision whose card is open; opening one closes any other.
  const [expanded, setExpanded] = useState<string | null>(null);
  useEffect(() => {
    const timer = setInterval(() => void poll(), pollMs);
    return () => clearInterval(timer);
  }, [poll]);
  useChanges(poll);
  useEffect(() => {
    const track = (event: FocusEvent) => {
      const card = (event.target as Element | null)?.closest?.(".decision");
      focused.current = card?.id.replace(/^decision-/, "") ?? null;
    };
    document.addEventListener("focusin", track);
    return () => document.removeEventListener("focusin", track);
  }, []);
  const today = state.data;
  // A reply card that left holding focus, and the replies shown before it left.
  const leftReply = useRef<string | null>(null);
  const replies = useRef<string[]>([]);
  const leaveReply = useCallback((id: string) => {
    leftReply.current = id;
  }, []);
  // Focus from a leaving reply moves to the next reply still shown, else the previous, else the
  // Decisions heading, as it does when a decision leaves. Read from this render's list, after the
  // card is gone, so a poll or another session changing the list meanwhile is taken into account.
  useLayoutEffect(() => {
    const ids = today?.undelivered.map((d) => d.id) ?? [];
    const left = leftReply.current;
    leftReply.current = null;
    const prior = replies.current;
    replies.current = ids;
    if (!left) return;
    const at = prior.indexOf(left);
    const target = [
      ...prior.slice(at + 1),
      ...prior.slice(0, at).reverse(),
    ].find((id) => ids.includes(id));
    (target
      ? document.querySelector<HTMLElement>(
          `#undelivered-${target} .decision-title`,
        )
      : heading.current
    )?.focus();
  });
  const listed = useMemo(
    () =>
      today && {
        decisions: today.decisions.filter((d) => !closed.has(d.id)),
        snoozed: today.snoozed.filter(
          ({ decision }) => !closed.has(decision.id),
        ),
      },
    [today, closed],
  );
  const groups = useMemo(
    () => listed && groupDecisions(listed.decisions),
    [listed],
  );
  useEffect(() => {
    if (!listed || !groups) return;
    const before = shown.current;
    shown.current = groups.flatMap((g) => g.decisions);
    const after = shown.current.map((d) => d.id);
    const left = focused.current;
    const gone = before.find((d) => d.id === left);
    if (!left || after.includes(left) || !gone) return;
    const next = focusAfterLeaving(
      before.map((d) => d.id),
      after,
      left,
    );
    focused.current = next;
    (next
      ? document.getElementById(`decision-${next}`)
      : heading.current
    )?.focus();
    // Why it left comes from where it is now, never from another decision's note.
    const note = settledNote.current;
    const why = listed.snoozed.some(({ decision }) => decision.id === left)
      ? `${cardNoun(gone)} snoozed.`
      : (note?.id === left && note.text) || closedAnnouncement(gone);
    setAnnouncement(
      `${why} ${next ? "Moved to the next decision." : "No decisions left."}`,
    );
  }, [listed, groups]);

  return (
    <div className="today">
      <p className="sr-only" role="status">
        {announcement}
      </p>
      <section
        aria-labelledby="today-decisions"
        onKeyDown={moveBetweenDecisions}
      >
        <h2
          id="today-decisions"
          ref={heading}
          tabIndex={-1}
          className="today-heading"
        >
          Decisions
        </h2>
        {listed && listed.decisions.length > 0 && (
          <>
            <p className="body today-batch">{cardCount(listed.decisions)}</p>
            <p className="metadata muted today-keys">
              J and K move between decisions; P peeks at a decision's thread;
              Enter answers with the recommended option or opens a card that
              needs more, 1 to 9 with that option.
            </p>
          </>
        )}
        {!today && (
          <ResourceStatus
            state={state}
            retry={() => void refresh()}
            label="Decisions"
          />
        )}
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
        {today && listed && listed.decisions.length === 0 && (
          <p className="body muted">
            {closureNote(today.nextCheckInAt, Date.now())}
          </p>
        )}
        {today && groups && groups.length > 0 && (
          <ul className="decision-list">
            {groups.map(({ threadId, decisions }) => {
              // Every thread keeps one wrapper, so a group forming or unwrapping never remounts
              // its cards; only two or more decisions earn the header.
              const grouped = decisions.length > 1;
              const headerId = `decision-thread-${threadId}`;
              return (
                <li
                  key={threadId}
                  className="decision-thread"
                  role={grouped ? "group" : undefined}
                  aria-labelledby={grouped ? headerId : undefined}
                  data-grouped={grouped || undefined}
                >
                  {grouped && (
                    <p className="decision-thread-header metadata">
                      <span
                        id={headerId}
                        className="body decision-thread-title"
                      >
                        {today.threadTitles[threadId] ?? "Untitled thread"}
                      </span>
                      <span className="muted">{cardCount(decisions)}</span>
                      <a href={`/threads/${threadId}`}>Open thread</a>
                    </p>
                  )}
                  <ul className="decision-thread-list">
                    {decisions.map((decision) => (
                      // By id: an update keeps the card, so it stays open and focused.
                      <li key={decision.id}>
                        <DecisionCard
                          decision={decision}
                          client={client}
                          session={session}
                          threadLink
                          keys
                          peeking={peek === decision.id}
                          onPeek={(open) => setPeek(open ? decision.id : null)}
                          discussing={discussing === decision.id}
                          onDiscuss={(open) =>
                            setDiscussing(open ? decision.id : null)
                          }
                          expanded={expanded === decision.id}
                          onExpand={(open) =>
                            setExpanded((prior) =>
                              open
                                ? decision.id
                                : prior === decision.id
                                  ? null
                                  : prior,
                            )
                          }
                          onSnoozed={() => void refresh()}
                          snoozing={snoozes(decision.id)}
                          onSettled={async (settled, action) => {
                            settledNote.current =
                              action === "conflict"
                                ? null
                                : {
                                    id: settled.id,
                                    text: settledAnnouncement(settled),
                                  };
                            if (action === "conflict") {
                              const current = (
                                await client
                                  .readThread(settled.threadId)
                                  .catch(() => null)
                              )?.thread.decisions.find(
                                (d) => d.id === settled.id,
                              );
                              if (current && current.status !== "open") {
                                settledNote.current = {
                                  id: current.id,
                                  text: settledElsewhereNote(current),
                                };
                                setElsewhere(current);
                                setClosed((ids) =>
                                  new Set(ids).add(current.id),
                                );
                              }
                            }
                            void refresh();
                          }}
                        />
                      </li>
                    ))}
                  </ul>
                </li>
              );
            })}
          </ul>
        )}
      </section>
      {listed && listed.snoozed.length > 0 && (
        <section aria-labelledby="today-snoozed">
          <h2 id="today-snoozed" className="today-heading">
            Snoozed
          </h2>
          <ul className="snoozed-list">
            {listed.snoozed.map(({ decision, until }) => (
              <SnoozedDecision
                key={`${decision.id}:${decision.snoozedUntil}`}
                decision={decision}
                until={until}
                client={client}
                session={session}
                command={snoozes(decision.id)}
              />
            ))}
          </ul>
        </section>
      )}
      {today && today.undelivered.length > 0 && (
        <section aria-labelledby="today-undelivered">
          <h2 id="today-undelivered" className="today-heading">
            Replies not delivered
          </h2>
          <ul className="snoozed-list">
            {today.undelivered.map((decision) => (
              <UndeliveredReply
                key={decision.id}
                decision={decision}
                client={client}
                session={session}
                command={snoozes(decision.id)}
                onLeave={leaveReply}
                onDone={() => {
                  const ids = today.undelivered.map((d) => d.id);
                  const at = ids.indexOf(decision.id);
                  const next = ids[at + 1] ?? ids[at - 1];
                  setAnnouncement(
                    `Reply marked done. ${next ? "Moved to the next reply." : "No replies left."}`,
                  );
                }}
              />
            ))}
          </ul>
        </section>
      )}
      <section aria-labelledby="today-reading">
        <h2 id="today-reading" className="today-heading">
          Reading
        </h2>
        {today &&
          (today.reading.length === 0 ? (
            <p className="body muted">Nothing new to read.</p>
          ) : (
            <ul className="reading-list">
              {today.reading.map((item) => (
                <li key={item.messageId} className="reading-item">
                  <a className="body" href={`/threads/${item.threadId}`}>
                    {item.title}
                  </a>
                  <p className="body thread-message-text">{item.text}</p>
                  {item.nextSteps && (
                    <NextSteps
                      steps={item.nextSteps}
                      threadId={item.threadId}
                      client={client}
                      session={session}
                      onChosen={refresh}
                    />
                  )}
                </li>
              ))}
            </ul>
          ))}
      </section>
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
