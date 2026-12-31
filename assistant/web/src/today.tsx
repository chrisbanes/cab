import {
  type ButtonHTMLAttributes,
  createContext,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal, flushSync } from "react-dom";
import {
  AlarmClock,
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleHelp,
  CircleX,
  Ellipsis,
  List,
  type LucideIcon,
  MessagesSquare,
  SquareKanban,
  TriangleAlert,
  X,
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
import { AgentAvatar } from "./agent-glyphs.js";
import type { AssistantClient } from "./assistant-api.js";
import { randomUUID } from "./browser-crypto.js";
import { Button, InlineText, ResourceStatus, When } from "./components.js";
import { plainText } from "./inline-markdown.js";
import { shortDate } from "./date-presentation.js";
import {
  aboutTask,
  admittedIds,
  answeredNote,
  answeringLabel,
  arrivalsWaitingNote,
  blankAnswerLabel,
  cardCount,
  cardFrame,
  cardNoun,
  cardTitle,
  closedAnnouncement,
  closureNote,
  contextLine,
  decisionChip,
  type DecisionChip,
  dismissingLabel,
  notConfirmedChip,
  collapsedFacts,
  draftClearedNote,
  earlierNote,
  evidenceStatusLabels,
  filteredOutNote,
  type Fact,
  itemRepository,
  moreEvidenceLabel,
  newArrivalsLabel,
  foldedSections,
  leftAnnouncement,
  type TodayItem,
  type TodaySectionKey,
  todaySections,
  waitingCount,
  keyedOptions,
  lineageNote,
  preparationNote,
  recommendedAnswer,
  recordedAnswer,
  replyNote,
  sourceLink,
  settledElsewhereNote,
  snoozeChoices,
  snoozingLabel,
  settledNote,
  textBoundsNote,
  watchNote,
  webLink,
} from "./decision-presentation.js";
import { NextSteps } from "./next-steps.js";
import {
  draftKey,
  PendingActionsProvider,
  type PendingStart,
  refusalCopy,
  UnconfirmedNotice,
  usePendingActions,
} from "./pending-actions.js";
import { onIos } from "./platform.js";
import { answerSummary } from "./question-response-state.js";
import {
  LeadNotes,
  TaskDetail,
  StartTask,
  TaskRow,
} from "./repository-tasks.js";
import {
  boardColumns,
  repositoryLabel,
  type TodayLayout,
  todayLayout,
  type TodayView,
  viewAddress,
} from "./repository-presentation.js";
import { useResource } from "./resource.js";
import { store, stored } from "./safe-storage.js";
import { Alert } from "./ui/alert.js";
import { buttonVariants } from "./ui/button.js";
import { Textarea } from "./ui/textarea.js";
import { cn } from "./lib/utils.js";
import { useChanges } from "./changes.js";
import cabSign from "./assets/cab-sign.svg";
import cabSignUnlit from "./assets/cab-sign-unlit.svg";
import "./assistant.css";
import { macMode } from "./mac-app.js";

const pollMs = 5000;
/** One poll runs at a time, so a read that never settles would end polling and the Mac alerts. */
const readTimeoutMs = 10_000;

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

/** The form with plain option labels, for the Undo bar, which shows the operator's words as typed. */
const plainLabels = (form: QuestionForm): QuestionForm => ({
  ...form,
  questions: form.questions.map((q) =>
    q.kind === "free-text"
      ? q
      : {
          ...q,
          options: q.options.map((o) => ({ ...o, label: plainText(o.label) })),
        },
  ),
});

/** What the operator typed in an answer, which shows as typed wherever it is repeated. */
const typedWords = (answers: QuestionAnswers | null | undefined) =>
  Object.values(answers ?? {}).map(({ text }) => text);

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
  "input:not([type=radio]):not([type=checkbox]), textarea, select, [contenteditable], dialog, [role=dialog], .action-menu[open], .shell-menu[data-open]";

const shownTime = (at: number) => new Date(at).toLocaleString();
const shownDay = (at: number) => shortDate(at, Date.now());

/** A narrow window: one pane of Today shows at a time. */
const narrow = () => window.matchMedia("(max-width: 719px)").matches;

/**
 * Runs `change` as a movement (design/DESIGN.md "Today"): `next` when an item leaves and the next
 * comes in, `push` and `pop` when a phone opens a question from the list and goes back. Without
 * view transitions it just happens; reduced motion turns slides into short fades in the CSS.
 * A promise from `change` holds the new view until it resolves.
 */
export function moving(
  kind: "next" | "push" | "pop",
  change: () => void | Promise<void>,
) {
  const root = document.documentElement;
  if (!document.startViewTransition) {
    void change();
    return;
  }
  root.dataset.move = kind;
  const transition = document.startViewTransition(async () => {
    const changed: (void | Promise<void>)[] = [];
    flushSync(() => {
      changed.push(change());
    });
    await changed[0];
    // What the change sets off, such as opening the next question, renders before the new view is taken.
    await new Promise((resolve) => setTimeout(resolve));
  });
  void transition.finished.finally(() => {
    if (root.dataset.move === kind) delete root.dataset.move;
  });
}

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

/**
 * A menu behind one button: a popover from 720px, a sheet from the bottom on a phone, with a
 * scrim a tap closes (design/DESIGN.md "Today"). Opening focuses its first item; the arrow keys
 * move between items; Escape and a click outside close it. `look`: an outlined button, a toolbar
 * button, or an icon in the phone's ink header.
 */
export function ActionMenu({
  label,
  heading,
  summary,
  look = "button",
  children,
}: {
  label: string;
  heading: string;
  summary: ReactNode;
  look?: "button" | "tool" | "header";
  children: ReactNode;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  const close = (refocus: boolean) => {
    if (!menu.current) return;
    menu.current.open = false;
    if (refocus) menu.current.querySelector("summary")?.focus();
  };
  useEffect(() => {
    if (!open) return;
    menu.current
      ?.querySelector<HTMLElement>("[role=menuitem]:not(:disabled)")
      ?.focus();
    // A click outside closes it, as Escape does.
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
      className="action-menu"
      data-look={look}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      onKeyDown={(event) => {
        if (!menu.current?.open) return;
        if (event.key === "Escape") {
          // Escape closes the menu alone, never an Undo window or a message bar as well.
          event.preventDefault();
          event.stopPropagation();
          event.nativeEvent.stopImmediatePropagation();
          close(true);
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          const items = [
            ...menu.current.querySelectorAll<HTMLElement>(
              "[role=menuitem]:not(:disabled)",
            ),
          ];
          if (!items.length) return;
          event.preventDefault();
          const at = items.indexOf(document.activeElement as HTMLElement);
          const step = event.key === "ArrowDown" ? 1 : -1;
          items[(at + step + items.length) % items.length]?.focus();
        }
      }}
    >
      <summary
        className={
          look === "button"
            ? cn(buttonVariants({ variant: "outline" }), "control")
            : "tool"
        }
        aria-label={label}
        aria-haspopup="menu"
      >
        {summary}
      </summary>
      {open && (
        <div
          className="menu-scrim"
          aria-hidden="true"
          onClick={() => close(false)}
        />
      )}
      <div className="menu-panel">
        <p className="menu-heading metadata" aria-hidden="true">
          {heading}
        </p>
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: an item's own click or Enter chose it; this only closes the menu after. */}
        <div
          role="menu"
          aria-label={heading}
          onClick={(event) => {
            if ((event.target as Element).closest("[role=menuitem]"))
              close(false);
          }}
        >
          {children}
        </div>
      </div>
    </details>
  );
}

/** One of a menu's items, with an optional icon before its words. */
export function MenuItem({
  icon: Icon,
  children,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { icon?: LucideIcon }) {
  return (
    <button type="button" role="menuitem" className="menu-item" {...props}>
      {Icon && <Icon aria-hidden="true" size={18} />}
      <span>{children}</span>
    </button>
  );
}

/** A menu item that opens another address, in a new tab when `newTab`. */
function MenuLink({
  href,
  newTab = false,
  icon: Icon,
  children,
}: {
  href: string;
  newTab?: boolean;
  icon: LucideIcon;
  children: ReactNode;
}) {
  return (
    <a
      role="menuitem"
      className="menu-item"
      href={href}
      {...(newTab ? { target: "_blank", rel: "noopener noreferrer" } : {})}
    >
      <Icon aria-hidden="true" size={18} />
      <span>{children}</span>
    </a>
  );
}

/** Snooze choices behind one Snooze menu; `label` names what is snoozed. */
export function SnoozeMenu({
  label,
  disabled,
  onSnooze,
  look = "button",
}: {
  label: string;
  disabled: boolean;
  onSnooze: (until: number) => void;
  look?: "button" | "tool" | "header";
}) {
  return (
    <ActionMenu
      label={label}
      heading="Snooze until"
      look={look}
      summary={
        <>
          <AlarmClock aria-hidden="true" size={18} />
          <span className="tool-label">Snooze</span>
        </>
      }
    >
      {snoozeChoices.map((choice) => (
        <MenuItem
          key={choice.label}
          disabled={disabled}
          // From the time of the click: the page may have been open a while.
          onClick={() => onSnooze(choice.until(new Date()))}
        >
          {choice.label}
        </MenuItem>
      ))}
    </ActionMenu>
  );
}

/** Today's keys, which the "?" button beside the Today heading shows. */
function KeyList({ view }: { view: TodayView }) {
  return (
    <dl className="key-list metadata">
      <dt>
        <kbd>J</kbd> <kbd>K</kbd>
      </dt>
      <dd>Next, previous</dd>
      {view === "today" && (
        <>
          <dt>
            <kbd>1</kbd>–<kbd>9</kbd>
          </dt>
          <dd>Answer with that option</dd>
          <dt>
            <kbd>Enter</kbd>
          </dt>
          <dd>Answer with the recommended option</dd>
          {macMode === "window" && (
            <>
              <dt>
                <kbd>S</kbd> <kbd>D</kbd>
              </dt>
              <dd>Snooze, dismiss</dd>
            </>
          )}
        </>
      )}
      <dt>
        <kbd>Esc</kbd>
      </dt>
      <dd>
        Close a menu, leave the message bar, close an open section, then Undo
      </dd>
    </dl>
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
            <dd>
              <InlineText text={stopped} />
            </dd>
          </div>
        )}
        {holdsUp && (
          <div>
            <dt>Holds up</dt>
            {holdsUp.map((item, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list of text the agent may repeat.
              <dd key={index}>
                <InlineText text={item} />
              </dd>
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
              <th scope="row">
                <InlineText text={item.label} />
              </th>
              <td>
                <InlineText text={item.value} />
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
                <span className="decision-check-label">
                  <InlineText text={item.label} />
                </span>{" "}
                <span>
                  <InlineText text={item.value} />
                </span>
                <FactStatus item={item} />
              </li>
            );
          const href = webLink(item.url);
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list of text the agent may repeat.
            <li key={index}>
              {href ? (
                <a href={href} target="_blank" rel="noopener noreferrer">
                  <InlineText text={item.label} />
                </a>
              ) : (
                <span className="decision-check-label">
                  <InlineText text={item.label} />
                </span>
              )}
              {item.quote && (
                <blockquote>
                  <InlineText text={item.quote} />
                </blockquote>
              )}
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
 * One decision: a toolbar with its asker, source, Snooze and Dismiss, then its question, evidence
 * and options while it is open, or its recorded disposition once it is not (design/DESIGN.md
 * "Today"). A lone single-choice question answers in one tap; own words go in the message bar;
 * several questions or a multiple choice keep their selections and one Answer button. Every
 * answer, dismissal and snooze starts an app-level pending action (pending-actions.tsx), so it
 * survives the card leaving; a Retry after an unknown outcome resends the same command.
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
  headerSlot = null,
  popover = false,
}: {
  decision: AssistantDecision;
  client: AssistantClient;
  session: Session;
  /** The service recorded an answer or dismissal, or refused one as changed (`conflict`); the caller rereads it. */
  onSettled?: (
    decision: AssistantDecision,
    action: Settled | "conflict",
  ) => void;
  /** The decision's snooze changed; the caller rereads it. */
  onSnoozed: () => void;
  /** End snooze commands kept by the caller, when the card may unmount while one is unconfirmed. */
  snoozing?: CommandHandle;
  /** Today links each decision to its place in the thread. */
  threadLink?: boolean;
  /** The decision a link opened, marked until the page is left. */
  highlighted?: boolean;
  /** Today's question pane: cab's frame, then the agent's body (design/DESIGN.md "Today"). */
  today?: boolean;
  /**
   * The question open in Today: shown, and keys pressed outside any card reach it. Today keeps
   * every other one mounted but hidden, so its draft goes on while another is open.
   */
  active?: boolean;
  /** Where a phone's ink header takes the open question's Snooze and "⋯" menu. */
  headerSlot?: HTMLElement | null;
  /** In the Mac app's popover, where another question replaces it without a transition. */
  popover?: boolean;
}) {
  // The Mac app's menus snooze and dismiss, so its pages have a key for each.
  const letters = popover || (macMode === "window" && today);
  const pending = usePendingActions();
  const action = pending.of(decision.id);
  const unconfirmed = action?.phase === "unconfirmed" ? action : null;
  // Its window runs or it is being sent: the question waits, unchanged, until it ends.
  const acting = action !== undefined && unconfirmed === null;
  const note = pending.note(decision.id);
  const own = useCommand(onSnoozed);
  const card = useRef<HTMLElement>(null);
  const snooze = snoozing ?? own;
  const endSnooze = () => {
    pending.clearNote(decision.id);
    snooze.run(
      (commandId) =>
        client.snoozeDecision(
          decision.id,
          {
            commandId,
            until: null,
            expectedSnoozeRevision: decision.snoozeRevision,
          },
          session.csrfToken,
        ),
      "Couldn't end the snooze.",
    );
  };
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
  // The option a tap chose, shown chosen as the question leaves.
  const [chosen, setChosen] = useState<string | null>(null);
  useEffect(() => {
    if (!action) setChosen(null);
  }, [action]);
  const [notice, setNotice] = useState<{
    text: string;
    variant: "default" | "warning" | "destructive";
  } | null>(
    kept?.stale ? { text: draftClearedNote, variant: "default" } : null,
  );
  // A failed or unconfirmed answer's alert comes into view, even from the top of a tall card,
  // and again when Today opens the card.
  const noticeRef = useRef<HTMLDivElement>(null);
  const unconfirmedId =
    action?.phase === "unconfirmed" ? action.commandId : null;
  useEffect(() => {
    if ((notice || note || unconfirmedId) && (!today || active))
      noticeRef.current?.scrollIntoView({ block: "nearest" });
  }, [notice, note, unconfirmedId, today, active]);
  // Kept across an update, so an open card stays open; a new revision starts from its own form.
  const [revision, setRevision] = useState(decision.revision);
  if (revision !== decision.revision) {
    const fresh = decision.form ? initialAnswers(decision.form) : {};
    const entered = !sameAnswers(answers, initial);
    setRevision(decision.revision);
    setAnswers(fresh);
    setInitial(fresh);
    // Only an update leaves a decision open at a new revision; settling it is no lost draft. An
    // action's window it ends says so itself.
    if (!acting && entered && decision.status === "open")
      setNotice({ text: draftClearedNote, variant: "default" });
  }
  // An update or settling during the window ends it, before its timer can run: nothing is sent.
  useLayoutEffect(() => {
    if (
      action?.phase === "window" &&
      (action.revision !== decision.revision || decision.status !== "open")
    )
      pending.cancel(decision);
  }, [action, decision, pending]);
  // The service's outcome, which reaches this card wherever the action was started.
  const latest = useRef({ decision, onSettled, onSnoozed });
  latest.current = { decision, onSettled, onSnoozed };
  useEffect(
    () =>
      pending.subscribe({
        settled: ({ action, decision: settled, refused }) => {
          const { decision, onSettled, onSnoozed } = latest.current;
          if (action.decisionId !== decision.id) return;
          if (action.kind === "snooze") onSnoozed();
          else if (settled)
            onSettled?.(
              settled,
              action.kind === "answer" ? "answered" : "dismissed",
            );
          else if (refused === "conflict") onSettled?.(decision, "conflict");
        },
      }),
    [pending],
  );
  const about = useAboutTask(decision);
  const asksNothing = decision.kind === "notice";
  const headingId = `decision-${decision.id}-question`;
  const formId = `decision-${decision.id}-form`;
  const open = decision.status === "open";
  const form = decision.form;
  const questions = form?.questions ?? [];
  const lone = questions.length === 1 ? questions[0]! : null;
  // A settled decision shows what was recorded, never the form's preselection or a draft; an
  // unconfirmed answer shows what it sent.
  const shownAnswers =
    unconfirmed?.answers ?? (open ? answers : (decision.answers ?? {}));
  // Waiting on an action or its Retry, nothing changes under it.
  const frozen = acting || unconfirmed !== null;
  // A snooze in flight or unconfirmed may move the card away, so no answer starts meanwhile.
  const settling = frozen || snooze.busy;
  // Keys 1 to 9 and a tap answer a lone single-choice question with that option.
  const keyed = open && !unconfirmed ? keyedOptions(form) : null;
  const tap = keyed !== null && lone?.kind === "single-choice" ? lone : null;
  const recommended = tap ? recommendedAnswer(form) : null;
  // A lone question's own words, or a lone free-text question's answer, go in the message bar.
  const barQuestion =
    open &&
    !unconfirmed &&
    lone &&
    (lone.kind === "free-text" ||
      (lone.kind === "single-choice" && canSupplyCustomText(lone)))
      ? lone
      : null;
  // Several questions, or a lone multiple choice, keep their selections and one Answer button.
  const selecting = open && !!form && !tap && !barQuestion;
  const begin = (
    start: Omit<
      PendingStart,
      "decisionId" | "threadId" | "revision" | "snoozeRevision" | "notice"
    >,
  ) => {
    if (settling) return false;
    // A key pressed from outside the card still acts on it: focus follows to the next question.
    if (today && !card.current?.contains(document.activeElement))
      card.current?.focus();
    const started = pending.start(
      {
        ...start,
        decisionId: decision.id,
        threadId: decision.threadId,
        revision: decision.revision,
        snoozeRevision: decision.snoozeRevision,
        notice: asksNothing,
      },
      today && !popover ? (commit) => moving("next", commit) : undefined,
    );
    if (started) {
      setNotice(null);
      // The thread page keeps the card, whose controls disable; keep focus on it rather than lose it.
      if (!today) card.current?.focus();
    }
    return started;
  };
  const answerWith = (answer: QuestionAnswers, words: string, label?: string) =>
    begin({
      kind: "answer",
      answers: answer,
      label: label ?? answeringLabel(words),
    });
  const answerOption = (optionId: string) => {
    const option = tap?.options.find((o) => o.id === optionId);
    if (!tap || !option || settling) return;
    flushSync(() => setChosen(optionId));
    if (
      !answerWith(
        { ...answers, [tap.id]: { optionIds: [optionId], text: "" } },
        plainText(option.label),
      )
    )
      setChosen(null);
  };
  // An optional question may be sent blank; required ones need words.
  const sendOwnWords = () => {
    if (!barQuestion || settling) return;
    const typed = answers[barQuestion.id]?.text ?? "";
    const text = typed.trim() ? typed : "";
    if (!text && barQuestion.required) return;
    // Checked here as the service checks it, so the words stay to fix rather than come back.
    const bounds = textBoundsNote(
      text.length,
      barQuestion.minLength,
      barQuestion.maxLength,
    );
    if (bounds) {
      setNotice({ text: bounds, variant: "destructive" });
      return;
    }
    answerWith(
      { ...answers, [barQuestion.id]: { optionIds: [], text } },
      text,
      text ? undefined : blankAnswerLabel,
    );
  };
  const answerBlank = () => {
    if (!tap || tap.required || settling) return;
    answerWith(
      { ...answers, [tap.id]: { optionIds: [], text: "" } },
      "",
      blankAnswerLabel,
    );
  };
  const answerSelected = () => {
    if (!form || settling) return;
    const { lines, missing } = answerSummary(plainLabels(form), answers);
    if (missing.length > 0) {
      setNotice({
        text: refusalCopy["invalid-input"]!,
        variant: "destructive",
      });
      return;
    }
    answerWith(answers, lines.join("; "));
  };
  const title = cardTitle(decision);
  const dismiss = () =>
    begin({ kind: "dismiss", label: dismissingLabel(plainText(title)) });
  const snoozeFor = (until: number) =>
    begin({
      kind: "snooze",
      until,
      label: snoozingLabel(shownTime(until)),
    });
  // Whether an option is on screen: its middle inside the scrolling pane, or the window.
  const onScreen = (index: number) => {
    const shown = document.getElementById(
      `${questionDomId(decision.id, 0)}-option${index}`,
    );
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
    // Pinned answers taller than their share of the pane scroll by themselves.
    const answers = shown.closest(".decision-answers");
    const clip =
      answers && answers.scrollHeight > answers.clientHeight
        ? answers.getBoundingClientRect()
        : null;
    return (
      box.height > 0 &&
      middle > Math.max(top, clip?.top ?? top) &&
      middle < Math.min(bottom, clip?.bottom ?? bottom)
    );
  };
  const answerKeyed = (digit: number) => {
    const option = keyed?.options[digit - 1];
    // Own words in the message bar are never replaced by a key, as with Enter.
    if (
      !tap ||
      !option ||
      settling ||
      answers[tap.id]?.text ||
      !onScreen(digit - 1)
    )
      return;
    answerOption(option.id);
  };
  // A thread's card shows a question's description in its form; a Notice has no form.
  const context = today || asksNothing ? contextLine(decision) : null;
  // Enter on a decision whose answer needs choosing or typing goes to its first field.
  const needsInput = open && form !== null && !recommended && !unconfirmed;
  const toFirstField = () =>
    card.current
      ?.querySelector<HTMLElement>(
        ".decision-form :is(button, input, textarea):not(:disabled), .message-bar textarea:not(:disabled)",
      )
      ?.focus();
  /**
   * 1 to 9 answer with that option; Enter answers with the recommended option, or goes to the
   * first field. Escape is the app's: it closes, leaves the message bar, then undoes. `onCard`:
   * pressed inside the card, else outside any card while it is Today's open question.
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
    if (
      /^[1-9]$/.test(event.key) &&
      keyed &&
      plain &&
      // A digit on one of the card's options answers; in a text field or an open menu it does nothing.
      !target.closest(keysIgnoredIn)
    ) {
      event.preventDefault();
      answerKeyed(Number(event.key));
    } else if (
      event.key === "Enter" &&
      plain &&
      (onCard ? target === card.current : target === document.body)
    ) {
      // Own words in the message bar are never replaced by a key.
      if (recommended && !(tap && answers[tap.id]?.text)) {
        event.preventDefault();
        answerOption(recommended.optionId);
      } else if (today && needsInput) {
        event.preventDefault();
        toFirstField();
      }
    } else if (letters && open && plain && !target.closest(keysIgnoredIn)) {
      const key = event.key.toLowerCase();
      if (key === "d") {
        event.preventDefault();
        dismiss();
      } else if (key === "s" && canSnooze) {
        event.preventDefault();
        // The Snooze menu, or End snooze. The menu takes focus at once, as its own does only after
        // it has opened: a quick Enter must not answer the question behind it.
        const control = card.current?.querySelector("[data-snooze]");
        control
          ?.querySelector<HTMLElement>(":scope > button, summary")
          ?.click();
        control?.querySelector<HTMLElement>("[open] [role=menuitem]")?.focus();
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
  const threadHref = `/threads/${decision.threadId}?decision=${decision.id}`;
  const source = sourceLink(decision, onIos());
  const sourceHref = source?.href ? { ...source, href: source.href } : null;
  const canSnooze = open && !asksNothing;
  const snoozeControl = (look: "tool" | "header") =>
    decision.snoozedUntil === null ? (
      <SnoozeMenu
        label="Snooze decision"
        look={look}
        disabled={settling}
        onSnooze={snoozeFor}
      />
    ) : (
      <button
        type="button"
        className="tool"
        aria-label="End snooze"
        disabled={snooze.busy || frozen}
        onClick={endSnooze}
      >
        <AlarmClock aria-hidden="true" size={18} />
        <span className="tool-label">End snooze</span>
      </button>
    );
  // A settled decision's deadline or snooze no longer applies; only a failed reply still asks.
  const chip = unconfirmed
    ? notConfirmedChip
    : open || decision.reply?.status === "failed"
      ? decisionChip(decision, Date.now(), null)
      : null;
  // Snooze, Dismiss and the source in one bar above the question; a phone's open Today question
  // has them in the ink header instead.
  const toolbar = (
    <div className="decision-toolbar">
      <CardFrame
        decision={decision}
        chip={chip?.tone === "attn" ? null : chip}
      />
      <span className="decision-tools">
        {sourceHref && (
          <a
            className="tool"
            href={sourceHref.href}
            aria-label={`Open in ${sourceHref.name}`}
            {...(sourceHref.newTab
              ? { target: "_blank", rel: "noopener noreferrer" }
              : {})}
          >
            <ArrowUpRight aria-hidden="true" size={18} />
            <span className="tool-label">Open in {sourceHref.name}</span>
          </a>
        )}
        {threadLink && (
          <a className="tool" href={threadHref} aria-label="Open in thread">
            <MessagesSquare aria-hidden="true" size={18} />
            <span className="tool-label">Open in thread</span>
          </a>
        )}
        {canSnooze && <span data-snooze>{snoozeControl("tool")}</span>}
        {open && (
          <button
            type="button"
            className="tool"
            aria-label="Dismiss"
            disabled={settling}
            onClick={dismiss}
          >
            <X aria-hidden="true" size={18} />
            <span className="tool-label">Dismiss</span>
          </button>
        )}
      </span>
    </div>
  );
  const headerTools =
    today &&
    active &&
    headerSlot &&
    createPortal(
      <span className="question-tools">
        {canSnooze && snoozeControl("header")}
        <ActionMenu
          label="More"
          heading="More"
          look="header"
          summary={<Ellipsis aria-hidden="true" size={22} />}
        >
          {open && (
            <MenuItem icon={X} disabled={settling} onClick={dismiss}>
              Dismiss
            </MenuItem>
          )}
          {sourceHref && (
            <MenuLink
              href={sourceHref.href}
              newTab={sourceHref.newTab}
              icon={ArrowUpRight}
            >
              Open in {sourceHref.name}
            </MenuLink>
          )}
          {threadLink && (
            <MenuLink href={threadHref} icon={MessagesSquare}>
              Open in thread
            </MenuLink>
          )}
        </ActionMenu>
      </span>,
      headerSlot,
    );
  const lineage = (decision.follows ||
    decision.watch ||
    decision.reply ||
    decision.repositoryTask) && (
    <div className="decision-details">
      {decision.repositoryTask && (
        <a
          className="decision-row-link metadata"
          href={viewAddress("tasks", decision.repositoryTask.id, null)}
        >
          {about && <InlineText text={about} />}
          <ChevronRight aria-hidden="true" size={16} />
        </a>
      )}
      {decision.follows && (
        <a
          className="decision-row-link metadata"
          href={`/threads/${decision.follows.threadId}?decision=${decision.follows.decisionId}`}
        >
          <InlineText
            text={lineageNote(decision, shownDay) ?? ""}
            typed={typedWords(decision.follows.answers)}
          />
          <ChevronRight aria-hidden="true" size={16} />
        </a>
      )}
      {decision.watch && (
        <a
          className="decision-row-link metadata muted"
          href={`/automations/${decision.watch.id}`}
        >
          {watchNote(decision)}
          <ChevronRight aria-hidden="true" size={16} />
        </a>
      )}
      {decision.reply && (
        <p className="metadata muted">{replyNote(decision)}</p>
      )}
    </div>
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
  const notices = (
    <div ref={noticeRef} className="decision-notices">
      <UnconfirmedNotice decisionId={decision.id} />
      {note && (
        <Alert variant={note.variant} role="alert">
          {note.text}
        </Alert>
      )}
      {notice && (
        <Alert variant={notice.variant} role="alert">
          {notice.text}
        </Alert>
      )}
      {snooze.notice}
    </div>
  );
  const recorded =
    form && decision.answers ? answerSummary(form, decision.answers).lines : [];
  const formView = form && (
    <form
      id={formId}
      className="decision-form"
      aria-labelledby={headingId}
      onSubmit={(event) => {
        event.preventDefault();
        if (selecting) answerSelected();
      }}
      onKeyDown={(event) => {
        // Enter on a radio button or checkbox only selects; Answer sends.
        const target = event.target as HTMLInputElement;
        if (
          event.key === "Enter" &&
          (target.type === "radio" || target.type === "checkbox")
        )
          event.preventDefault();
      }}
    >
      {questions.map((q, index) => {
        // Own properties only: an id such as `constructor` is not an answer.
        const answer = Object.hasOwn(shownAnswers, q.id)
          ? shownAnswers[q.id]!
          : { optionIds: [], text: "" };
        // The message bar holds a lone free-text question's answer.
        if (q === barQuestion && q.kind === "free-text") return null;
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
            labelHidden={questions.length === 1 && q.label === title}
            describedByContext={!!context && index === 0}
            answer={answer}
            showKeys={keyed !== null}
            approves={decision.approvesMerge}
            tap={q === tap}
            chosen={chosen}
            onTap={answerOption}
            // A settled card shows the text it recorded; an open one asks for own words in its
            // field, unless the message bar takes them.
            ownWords={
              q.kind !== "free-text" &&
              (open
                ? !unconfirmed && q !== barQuestion && canSupplyCustomText(q)
                : answer.text !== "") &&
              q !== tap
            }
            disabled={!open || frozen}
            onChange={(next) =>
              setAnswers((prior) => ({ ...prior, [q.id]: next }))
            }
          />
        );
      })}
      {recorded.length > 0 && (
        <p className="body decision-recorded">
          Recorded answer:{" "}
          <InlineText
            text={recorded.join("; ")}
            typed={typedWords(decision.answers)}
          />
        </p>
      )}
    </form>
  );
  const barAnswer = barQuestion
    ? (answers[barQuestion.id] ?? { optionIds: [], text: "" })
    : null;
  // A lone optional question answered by a tap can also be answered with no choice; with a
  // message bar, its Send does that.
  const blankTap = open && tap && !tap.required && !barQuestion ? tap : null;
  const bottom =
    open && (barQuestion || selecting || blankTap) ? (
      <BottomBar measured={today && active}>
        {blankTap ? (
          <Button
            type="button"
            variant="secondary"
            disabled={settling}
            onClick={answerBlank}
          >
            Answer without choosing
          </Button>
        ) : barQuestion && barAnswer ? (
          <MessageBar
            id={
              barQuestion.kind === "free-text"
                ? questionDomId(decision.id, 0)
                : ownWordsId(questionDomId(decision.id, 0))
            }
            label={
              barQuestion.kind === "free-text"
                ? plainText(barQuestion.label)
                : "Your own words"
            }
            placeholder={
              barQuestion.kind === "free-text"
                ? "Write your answer"
                : "Answer in your own words"
            }
            value={barAnswer.text}
            maxLength={barQuestion.maxLength}
            allowEmpty={!barQuestion.required}
            disabled={frozen}
            card={card}
            onChange={(text) =>
              setAnswers((prior) => ({
                ...prior,
                // Own words and an option exclude each other, as on the task page.
                [barQuestion.id]: { optionIds: [], text },
              }))
            }
            onSend={sendOwnWords}
          />
        ) : (
          <Button type="submit" form={formId} disabled={settling}>
            Answer
          </Button>
        )}
      </BottomBar>
    ) : null;
  const { facts, rest } = collapsedFacts(decision.evidence);
  // Unpinned, the answers have no box of their own, and measure 0.
  const answersBox = useRef<HTMLDivElement>(null);
  useMeasuredHeight(answersBox, "--answers-height", today && active);
  // The same question view in Today and on the thread page, under its page's heading level.
  const Heading = today ? "h2" : "h3";
  const questionView = (
    <>
      {toolbar}
      {headerTools}
      <Heading id={headingId} className="decision-question decision-title">
        <InlineText text={title} />
      </Heading>
      {decision.earlier && (
        <a
          className="decision-row-link decision-earlier metadata"
          href={`/threads/${decision.threadId}?decision=${decision.earlier.decisionId}`}
        >
          <span>
            <InlineText
              text={earlierNote(decision.earlier)}
              typed={typedWords(decision.earlier.answers)}
            />{" "}
            <span className="decision-earlier-day">
              {shownDay(decision.earlier.disposedAt)}
            </span>
          </span>
          <ChevronRight aria-hidden="true" size={16} />
        </a>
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
          <InlineText text={context} />
        </p>
      )}
      <FactsTable facts={facts} />
      {rest.length > 0 && (
        <details className="fold decision-more">
          <summary>
            <ChevronRight aria-hidden="true" size={16} />
            {moreEvidenceLabel(rest.length)}
          </summary>
          <div>
            <OtherEvidence rest={rest} />
          </div>
        </details>
      )}
      {lineage}
      {/* A tap's options stay at the pane's bottom, where there is room, while the rest scrolls. */}
      <div
        ref={answersBox}
        className="decision-answers"
        data-tap={tap ? "" : undefined}
      >
        {formView}
        {notices}
        {bottom}
      </div>
    </>
  );
  return (
    <article
      ref={card}
      id={`decision-${decision.id}`}
      className="decision"
      tabIndex={-1}
      aria-labelledby={headingId}
      aria-busy={acting || undefined}
      hidden={today && !active}
      aria-keyshortcuts={
        [
          today && "J K",
          (recommended || (today && needsInput)) && "Enter",
          keyed?.options.map((_, i) => i + 1).join(" "),
          letters && open && (canSnooze ? "S D" : "D"),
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
        <details
          className="fold decision-settled"
          open={highlighted || undefined}
        >
          <summary className="metadata">
            <InlineText
              text={settledNote(decision)}
              typed={typedWords(decision.answers)}
            />{" "}
            {decision.disposedAt !== null && <When at={decision.disposedAt} />}
          </summary>
          <div>{questionView}</div>
        </details>
      )}
    </article>
  );
}

/** Today's frame: the asker's avatar and name, when it was asked or last updated, and the one state chip. */
function CardFrame({
  decision,
  chip,
}: {
  decision: AssistantDecision;
  chip: DecisionChip | null;
}) {
  const frame = cardFrame(decision, Date.now());
  return (
    <p className="decision-frame metadata">
      <AgentAvatar frame={frame} />
      <span className="decision-asker">{frame.name}</span>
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

/** Keeps `property` on the document at the element's height while `measured`. */
function useMeasuredHeight(
  box: RefObject<HTMLElement | null>,
  property: string,
  measured: boolean,
) {
  useLayoutEffect(() => {
    const element = box.current;
    if (!measured || !element) return;
    const root = document.documentElement;
    const observer = new ResizeObserver(() =>
      root.style.setProperty(property, `${element.offsetHeight}px`),
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
      root.style.removeProperty(property);
    };
  }, [box, property, measured]);
}

/**
 * The question's bottom: its message bar or Answer button, kept in view at the bottom of the
 * pane, and above a phone's on-screen keyboard. `measured`: its height lifts the Undo bar clear.
 */
function BottomBar({
  measured,
  children,
}: {
  measured: boolean;
  children: ReactNode;
}) {
  const bar = useRef<HTMLDivElement>(null);
  useMeasuredHeight(bar, "--message-bar-height", measured);
  return (
    <div ref={bar} className="decision-bottom">
      {children}
    </div>
  );
}

/**
 * One growing text field with a send button. On a desktop Enter sends and Shift+Enter adds a
 * line, but Enter in an empty bar does nothing (Send is how an optional question is answered
 * blank); on touch Return adds a line. Escape leaves it for its card.
 */
function MessageBar({
  id,
  label,
  placeholder,
  value,
  maxLength,
  allowEmpty,
  disabled,
  card,
  onChange,
  onSend,
}: {
  id: string;
  label: string;
  placeholder: string;
  value: string;
  maxLength: number | undefined;
  /** An optional question: Send sends it blank. */
  allowEmpty: boolean;
  disabled: boolean;
  card: { current: HTMLElement | null };
  onChange: (text: string) => void;
  onSend: () => void;
}) {
  return (
    <div className="message-bar">
      <Textarea
        id={id}
        autoGrow
        rows={1}
        minAutoGrowHeight={0}
        maxAutoGrowHeight={150}
        aria-label={label}
        placeholder={placeholder}
        value={value}
        maxLength={maxLength}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            card.current?.focus();
          } else if (
            event.key === "Enter" &&
            !event.shiftKey &&
            !event.nativeEvent.isComposing &&
            !window.matchMedia("(pointer: coarse)").matches
          ) {
            event.preventDefault();
            if (value.trim()) onSend();
          }
        }}
      />
      <button
        type="button"
        className="message-send"
        aria-label="Send"
        disabled={disabled || (!allowEmpty && !value.trim())}
        onClick={onSend}
      >
        <ArrowUp aria-hidden="true" size={20} />
      </button>
    </div>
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
  approves,
  tap,
  chosen,
  onTap,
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
  /** The option that approves the task's merge; undefined when none does. */
  approves: string | undefined;
  /** Its options are buttons, and a tap answers with one. */
  tap: boolean;
  /** The option a tap chose, shown chosen as the question leaves. */
  chosen: string | null;
  onTap: (optionId: string) => void;
  /** Whether Today's context line shows its description, under the same id. */
  describedByContext?: boolean;
  /** Whether its custom text field shows. */
  ownWords: boolean;
  disabled: boolean;
  onChange: (answer: QuestionAnswers[string]) => void;
}) {
  const description = showDescription && q.description && (
    <p id={`${id}-evidence`} className="body decision-evidence">
      <InlineText text={q.description} />
    </p>
  );
  const describedBy =
    description || describedByContext ? `${id}-evidence` : undefined;
  if (q.kind === "free-text")
    return (
      <div className="decision-field">
        <label className="field body" htmlFor={id}>
          <InlineText text={q.label} />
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
  const label = (option: (typeof q.options)[number], optionId: string) => (
    <>
      {/* On desktop the key is the marker; it is never part of the option's name. */}
      {showKeys && q.options.indexOf(option) < 9 && (
        <span className="decision-key" aria-hidden="true">
          {q.options.indexOf(option) + 1}
        </span>
      )}
      <span id={`${optionId}-label`} className="body decision-option-label">
        <InlineText text={option.label} />
        {q.recommended?.includes(option.id) && (
          <span className="decision-recommended"> Recommended</span>
        )}
        {approves === option.id && (
          <span className="decision-approves"> · Approves the merge</span>
        )}
      </span>
      {option.description && (
        <span
          id={`${optionId}-consequence`}
          className="metadata muted decision-consequence"
        >
          <InlineText text={option.description} />
        </span>
      )}
    </>
  );
  return (
    <fieldset className="decision-field" aria-describedby={describedBy}>
      <legend className="body" data-hidden={labelHidden || undefined}>
        <InlineText text={q.label} />
      </legend>
      {description}
      {q.options.map((option, index) => {
        const optionId = `${id}-option${index}`;
        const consequence = option.description
          ? `${optionId}-consequence`
          : undefined;
        if (tap)
          return (
            <button
              key={option.id}
              id={optionId}
              type="button"
              className="decision-option"
              data-tap=""
              data-recommended={q.recommended?.includes(option.id) || undefined}
              data-chosen={chosen === option.id || undefined}
              disabled={disabled}
              aria-labelledby={`${optionId}-label`}
              aria-describedby={consequence}
              onClick={() => onTap(option.id)}
            >
              {label(option, optionId)}
            </button>
          );
        return (
          <div key={option.id} className="decision-option">
            <input
              id={optionId}
              type={multiple ? "checkbox" : "radio"}
              name={id}
              checked={answer.optionIds.includes(option.id)}
              disabled={disabled}
              aria-labelledby={`${optionId}-label`}
              aria-describedby={consequence}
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
            <label htmlFor={optionId} className="decision-option-text">
              {label(option, optionId)}
            </label>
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
  // A snooze refused or cancelled because another won leaves its question here.
  const pending = usePendingActions();
  const note = pending.note(decision.id);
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
        <InlineText text={cardTitle(decision)} />
      </h2>
      {contextLine(decision) && (
        <p className="decision-context">
          <InlineText text={contextLine(decision)!} />
        </p>
      )}
      <p className="metadata">
        <a href={`/threads/${decision.threadId}?decision=${decision.id}`}>
          Open in thread
        </a>
      </p>
      <UnconfirmedNotice decisionId={decision.id} />
      {note && (
        <Alert variant={note.variant} role="alert">
          {note.text}
        </Alert>
      )}
      {command.notice}
      <div className="decision-actions">
        {decision.snoozedUntil === null ? (
          <span className="metadata muted">Snoozed with its thread</span>
        ) : (
          <Button
            type="button"
            variant="secondary"
            disabled={command.busy}
            onClick={() => {
              pending.clearNote(decision.id);
              command.run(
                (commandId) =>
                  client.snoozeDecision(
                    decision.id,
                    {
                      commandId,
                      until: null,
                      expectedSnoozeRevision: decision.snoozeRevision,
                    },
                    session.csrfToken,
                  ),
                "Couldn't end the snooze.",
              );
            }}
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
 * recorded answer and why it failed, with Copy reply to send it by hand and Done, and links to
 * its source and thread.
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
  const source = sourceLink(decision, onIos());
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
        <InlineText text={cardTitle(decision)} />
      </h2>
      <p className="body decision-recorded">
        <InlineText
          text={recordedAnswer(decision)}
          typed={typedWords(decision.answers)}
        />
      </p>
      <p className="decision-context decision-failure">{replyNote(decision)}</p>
      <p className="metadata decision-links">
        {source?.href && (
          <a
            href={source.href}
            {...(source.newTab
              ? { target: "_blank", rel: "noopener noreferrer" }
              : {})}
          >
            Open in {source.name}
          </a>
        )}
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
const paneId = (item: Pick<Item, "kind" | "id">) =>
  `${item.kind === "sent" ? "decision" : item.kind}-${item.id}`;

/** A row of Today's list: who asked, when, one state chip and the title; it opens the item. */
export function TodayRow({
  item,
  href,
  current,
  unconfirmed,
  onFollow,
}: {
  item: Exclude<Item, { kind: "task" }>;
  href: string;
  current: boolean;
  /** Its answer or dismissal awaits Retry or Discard. */
  unconfirmed: boolean;
  onFollow: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const now = Date.now();
  const frame = cardFrame(
    item.kind === "reading"
      ? { createdAt: item.reading.createdAt }
      : item.decision,
    now,
  );
  // Reading and Answered rows ask nothing: quieter, with no chip.
  const quiet = item.kind === "reading" || item.kind === "sent";
  const about = useAboutTask(item.kind === "reading" ? {} : item.decision);
  const chip = quiet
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
        href={href}
        aria-current={current || undefined}
        data-quiet={quiet || undefined}
        onClick={onFollow}
      >
        <span className="today-row-frame metadata">
          <AgentAvatar frame={frame} />
          <span className="decision-asker">{frame.name}</span>
          {chip && <StateChip chip={chip} />}
          <span className="decision-asked">{frame.asked}</span>
        </span>
        <span className="today-row-title">
          {item.kind === "reading" ? (
            item.reading.title
          ) : (
            <InlineText text={cardTitle(item.decision)} />
          )}
        </span>
        {item.kind === "reading" && (
          <span className="today-row-excerpt metadata muted">
            <InlineText text={item.reading.text} />
          </span>
        )}
        {item.kind === "sent" && (
          <span className="today-row-answer">
            <AnsweredLine decision={item.decision} />
          </span>
        )}
        {about && (
          <span className="today-row-excerpt metadata muted">
            <InlineText text={about} />
          </span>
        )}
      </a>
    </li>
  );
}

/** An Answered row and pane's line: a tick, the answer and its time, or why there is no tick. */
function AnsweredLine({ decision }: { decision: AssistantDecision }) {
  const { ticked, words, delivered, at } = answeredNote(
    decision,
    refusedHere.has(decision.id),
  );
  return (
    <>
      {ticked && <Check aria-hidden="true" size={14} />}
      <span className="answered-words">
        <InlineText text={words} typed={typedWords(decision.answers)} />
      </span>
      {at !== null && (
        <span className="answered-time">
          {delivered ? " · delivered " : " · "}
          <When at={at} />
        </span>
      )}
    </>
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
      <p className="body thread-message-text">
        <InlineText text={item.text} />
      </p>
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
export const useTodayRead = () => {
  const read = useContext(TodayRead);
  if (!read) throw new Error("Today's read needs a TodayReadProvider.");
  return read;
};

/** What a question says of the task it is about, titled from Today's own read of the tasks. */
const useAboutTask = (decision: Pick<AssistantDecision, "repositoryTask">) =>
  aboutTask(decision, useTodayRead().state.data?.repositories);

/**
 * One read of Today, for the page and the navigation's sign: on sign-in, on each change
 * (including when the change stream reconnects) and when the tab is shown. Only an open Today
 * also polls it on a timer. Every read renews the sign-in, so an open page on any screen stays
 * signed in while changes arrive. The app's pending actions live here too, beside the read their
 * windows hide items from and whose updates end them.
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
    (signal: AbortSignal) =>
      client.readToday(
        AbortSignal.any([signal, AbortSignal.timeout(readTimeoutMs)]),
      ),
    [client],
  );
  const resource = useResource<AssistantTodayResponse>(scope, loader);
  const { poll, refresh: reload } = resource;
  // A newer refresh aborts the read before it, yet that read still resolves; a sent action
  // waits for the latest, so a superseded read never shows its question again.
  const latest = useRef<Promise<void>>(Promise.resolve());
  const refresh = useCallback(() => (latest.current = reload()), [reload]);
  const read = { ...resource, refresh };
  const refreshed = useCallback(async () => {
    void refresh();
    for (let seen: Promise<void> | undefined; seen !== latest.current; ) {
      seen = latest.current;
      await seen;
    }
  }, [refresh]);
  useChanges(poll);
  useEffect(() => {
    const shown = () => {
      if (document.visibilityState === "visible") void poll();
    };
    document.addEventListener("visibilitychange", shown);
    return () => document.removeEventListener("visibilitychange", shown);
  }, [poll]);
  return (
    <TodayRead value={read}>
      <PendingActionsProvider
        client={client}
        scope={scope}
        today={read.state.data}
        refresh={refreshed}
      >
        {children}
      </PendingActionsProvider>
    </TodayRead>
  );
}

const foldedKey = "cab.assistant.today.folded.v1";
const noneFolded: ReadonlySet<TodaySectionKey> = new Set();
const layoutKey = "cab.assistant.today.layout.v1";
const layouts = [
  ["list", "List", List],
  ["board", "Board", SquareKanban],
] as const;

// Where the phone's list was scrolled when a row opened, so Back returns there.
let listScroll = 0;
// Answered decisions this tab's own answer or dismissal lost to, which their Answered rows say.
// shortcut: in-tab only; persist alongside pending actions if the operator asks.
const refusedHere = new Set<string>();

/** The waiting count, where a decision whose action's window runs is gone until Undo or a failure. */
const waitingLeft = (
  state: TodayResource["state"],
  hidden: ReadonlySet<string>,
) =>
  waitingCount({
    ...state,
    data: state.data && {
      decisions: state.data.decisions.filter((d) => !hidden.has(d.id)),
    },
  });

/** Why an address opened nothing, or its item closed. */
const goneNote = (view: TodayView) =>
  view === "tasks"
    ? "That task is no longer in Tasks."
    : "That question is no longer in Today.";

/** An unmodified primary click; other clicks keep the browser's own link behaviour. */
const isPlainClick = (event: MouseEvent) =>
  event.button === 0 &&
  !event.ctrlKey &&
  !event.metaKey &&
  !event.shiftKey &&
  !event.altKey;

/** Goes back a history entry, resolving once the page has moved (or soon, if it never does). */
const backInHistory = () =>
  new Promise<void>((resolve) => {
    const done = () => setTimeout(resolve);
    window.addEventListener("popstate", done, { once: true });
    setTimeout(resolve, 300);
    window.history.back();
  });

/** Keeps the message bar above a phone's on-screen keyboard, which the layout viewport ignores. */
function useKeyboardInset() {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;
    const fit = () =>
      root.style.setProperty(
        "--keyboard-inset",
        `${Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop)}px`,
      );
    viewport.addEventListener("resize", fit);
    viewport.addEventListener("scroll", fit);
    return () => {
      viewport.removeEventListener("resize", fit);
      viewport.removeEventListener("scroll", fit);
      root.style.removeProperty("--keyboard-inset");
    };
  }, []);
}

/**
 * Today: a list of every open decision no snooze hides (and any at risk despite one), the
 * replies not delivered, the Notices, the snoozed, the recent answers and each thread's latest reply, in sections,
 * beside the one item open at `/today/<id>` (design/DESIGN.md "Today"). Plain `/today` opens the
 * first decision beside the list, and on a phone shows the list alone. J and K move between
 * items from anywhere on the page. When the open decision leaves, the next one opens, else the
 * previous, else none; focus follows it from the question pane, and a status line says why.
 * Decisions that arrive while the list is open wait behind its "N new" button. A section folds to
 * its heading, remembered in this browser; J, K and what opens by itself skip its items, and an
 * address unfolds it.
 *
 * As the Tasks `view` it lists the repositories' tasks instead, as rows or as a board of columns,
 * beside the task open at `/tasks/<id>`; plain `/tasks` opens none. It is one component, so a
 * question's draft, or a Next step's Undo, waits while the operator looks at tasks.
 */
export function Today({
  client,
  session,
  view,
  addressed,
  repository,
  navigate,
}: {
  client: AssistantClient;
  session: Session;
  view: TodayView;
  /** The item the address opens, or null for the view alone. */
  addressed: string | null;
  /** The repository the address keeps the view to; null for every one. */
  repository: string | null;
  /** Goes to an address; `replace` keeps the history entry. */
  navigate: (href: string, replace?: boolean) => void;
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
  const pending = usePendingActions();
  const { hidden } = pending;
  useKeyboardInset();
  // A phone's ink header takes Back and the open question's tools in place of the menu.
  const [headerSlot, setHeaderSlot] = useState<HTMLElement | null>(null);
  useEffect(() => setHeaderSlot(document.getElementById("shell-question")), []);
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
  // The list holds still: once its first read shows, arrivals wait behind a button (admittedIds).
  const [opening, setOpening] = useState(true);
  const [shownIds, setShownIds] = useState<ReadonlySet<string>>(new Set());
  const listed = useMemo(
    () =>
      today?.decisions.filter((d) => !closed.has(d.id) && !hidden.has(d.id)) ??
      [],
    [today, closed, hidden],
  );
  const admitted = today
    ? admittedIds(
        shownIds,
        today.decisions.map((d) => d.id),
        {
          listed: listed.map((d) => d.id),
          addressed,
          // No question's row can move while Tasks is open.
          all: opening || view === "tasks",
        },
      )
    : shownIds;
  if (admitted !== shownIds) setShownIds(admitted);
  if (opening && today && (state.fetchedAt ?? 0) >= mountedAt.current)
    setOpening(false);
  const repositories = today?.repositories;
  const day = new Date().toDateString();
  const everything = useMemo(
    () =>
      today
        ? todaySections({
            // An action's window hides its decision; Undo or a failure brings it back.
            decisions: listed.filter((d) => admitted.has(d.id)),
            snoozed: today.snoozed.filter(
              ({ decision }) =>
                !closed.has(decision.id) && !hidden.has(decision.id),
            ),
            undelivered: today.undelivered,
            sent: today.sent,
            reading: today.reading,
            repositories: today.repositories,
            day,
          })
        : [],
    [today, closed, hidden, listed, admitted, day],
  );
  // One repository's items alone, unless the address opens another one's; every item while null.
  const filter =
    repositories?.some(({ name }) => name === repository) &&
    !everything.some(({ items }) =>
      items.some((i) => i.id === addressed && itemRepository(i) !== repository),
    )
      ? repository
      : null;
  const inFilter = (d: AssistantDecision) =>
    filter === null || d.repositoryTask?.repository === filter;
  const held = listed.filter((d) => !admitted.has(d.id) && inFilter(d));
  const outside = listed.filter((d) => d.kind !== "notice" && !inFilter(d));
  /** Opens an item, or the list alone for null; `replace` keeps the history entry. */
  const onSelect = useCallback(
    (id: string | null, replace: boolean) =>
      navigate(viewAddress(view, id, filter), replace),
    [navigate, view, filter],
  );
  // The address stops naming a repository its own item isn't in.
  const misfiled =
    addressed !== null && today && repository !== null && filter === null;
  useEffect(() => {
    if (misfiled) onSelect(addressed, true);
  }, [misfiled, onSelect, addressed]);
  const [layout, setLayout] = useState<TodayLayout>(() =>
    todayLayout(
      stored(() => localStorage, layoutKey),
      narrow(),
    ),
  );
  const pickLayout = (next: TodayLayout) => {
    setLayout(next);
    store(() => localStorage, layoutKey, next);
  };
  const board =
    view === "tasks" && layout === "board" && !!repositories?.length;
  // Both views' sections: a question's card stays mounted, with its draft, behind the tasks.
  const mounted = useMemo(() => {
    const kept =
      filter === null
        ? everything
        : everything
            .map((section) => ({
              ...section,
              items: section.items.filter((i) => itemRepository(i) === filter),
            }))
            .filter((section) => section.items.length > 0);
    // The board's columns are worked out here alone: what is drawn, and the reading order that J, K
    // and what opens next follow.
    return kept.map((section) => {
      if (!board || section.key !== "tasks")
        return { ...section, columns: null };
      const columns = boardColumns(
        section.items.filter((i) => i.kind === "task"),
      );
      return {
        ...section,
        columns,
        items: columns.flatMap((column) => column.items),
      };
    });
  }, [everything, filter, board]);
  const sections = useMemo(
    () => mounted.filter(({ key }) => (key === "tasks") === (view === "tasks")),
    [mounted, view],
  );
  const items = useMemo(() => sections.flatMap((s) => s.items), [sections]);
  const [remembered, setFolded] = useState<ReadonlySet<TodaySectionKey>>(() =>
    foldedSections(stored(() => localStorage, foldedKey)),
  );
  // Tasks is one section under the page's own heading, with nothing to fold it.
  const folded = view === "tasks" ? noneFolded : remembered;
  const fold = (keys: readonly TodaySectionKey[], value: boolean) => {
    const next = new Set(folded);
    for (const key of keys)
      if (value) next.add(key);
      else next.delete(key);
    setFolded(next);
    store(() => localStorage, foldedKey, JSON.stringify([...next]));
  };
  // What J, K and opening by itself reach; `items` still holds the folded ones, so an address,
  // a draft and the open question keep working.
  const unfolded = useMemo(
    () => sections.flatMap((s) => (folded.has(s.key) ? [] : s.items)),
    [sections, folded],
  );
  // An address unfolds its item's section once, so the operator can fold it again around the item.
  // While rendering, so a page loaded at the address draws it open rather than opening it.
  const [revealed, setRevealed] = useState<string | null>(null);
  const home = sections.find((s) => s.items.some((i) => i.id === addressed));
  const found = home ? addressed : null;
  if (revealed !== found) {
    setRevealed(found);
    if (home && folded.has(home.key)) fold([home.key], false);
  }
  const kept = mounted.flatMap((s) => s.items);
  const decisions = kept.flatMap((i) =>
    i.kind === "decision" ? [i.decision] : [],
  );
  // Plain `/today` keeps the decision it opened while that stays open, else the first; after a
  // gone address ("") it opens nothing until the operator picks one.
  const [auto, setAuto] = useState<string | null>(null);
  // Another list, not an item leaving this one: nothing is announced and focus stays.
  const list = viewAddress(view, null, filter);
  const [lastList, setLastList] = useState(list);
  if (list !== lastList) {
    setLastList(list);
    setAuto(null);
    setAnnouncement("");
  }
  // A question can link to a task no section lists any more, as one finished before today.
  const linked = useMemo<Item | null>(() => {
    for (const repository of repositories ?? [])
      for (const task of repository.tasks)
        if (task.id === addressed)
          return {
            kind: "task",
            id: task.id,
            task,
            repository: repository.name,
            label: repositoryLabel(repository),
          };
    return null;
  }, [repositories, addressed]);
  // Tasks were once at `/today/<id>`: a link kept from then opens the task where it is now.
  useLayoutEffect(() => {
    if (view === "today" && linked)
      navigate(viewAddress("tasks", linked.id, filter), true);
  }, [view, linked, filter, navigate]);
  // An address shows only its own item, never a stand-in the keys could answer.
  const selected =
    addressed !== null
      ? (items.find((i) => i.id === addressed) ?? linked)
      : auto === ""
        ? null
        : (items.find((i) => i.id === auto && i.kind === "decision") ??
          unfolded.find((i) => i.kind === "decision") ??
          null);
  useEffect(() => {
    // While an address is open, plain `/today` forgets a decision since folded away.
    if (addressed !== null && !unfolded.some((i) => i.id === auto))
      setAuto(null);
    else if (addressed === null && auto === null && selected)
      setAuto(selected.id);
  }, [addressed, auto, selected, unfolded]);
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
  // "Show all" goes as it is followed: the page's heading takes the focus that went with it.
  const wasFilter = useRef(filter);
  useLayoutEffect(() => {
    const cleared = wasFilter.current !== null && filter === null;
    wasFilter.current = filter;
    if (cleared && document.activeElement === document.body)
      heading.current?.focus({ preventScroll: true });
  }, [filter]);
  // A row followed on a phone remembers where the list was; Back returns there.
  const cameFromList = useRef(false);
  const prior = useRef({ view, addressed });
  useLayoutEffect(() => {
    const { view: was, addressed: left } = prior.current;
    prior.current = { view, addressed };
    if (was !== view || left === null || addressed !== null) return;
    if (narrow()) window.scrollTo(0, listScroll);
    // A closed task gives focus back to its row or card, unless the operator has put it elsewhere.
    const row = document.getElementById(`today-row-${left}`);
    const active = document.activeElement;
    if (
      row?.classList.contains("task-row") &&
      (!active ||
        active === document.body ||
        detail.current?.contains(active) === true)
    ) {
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [view, addressed]);
  // The pane opening narrows the board, so the open task's card is brought back into view.
  const openCard = board && selected?.kind === "task" ? selected.id : null;
  useLayoutEffect(() => {
    if (openCard)
      document
        .getElementById(`today-row-${openCard}`)
        ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [openCard]);
  // A card that changes column remounts, which would drop focus to the body. React sends no blur
  // for a node its own commit removes, so this still names it.
  const focusedCard = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (
      board &&
      focusedCard.current &&
      document.activeElement === document.body
    )
      document
        .getElementById(focusedCard.current)
        ?.focus({ preventScroll: true });
  });
  const open = (item: Item | undefined, replace: boolean) => {
    if (!item) return;
    focusNext.current = paneId(item);
    onSelect(item.id, replace);
  };
  // Undo reopens the question it took back, focused, with its typed text; a conflict that finds
  // the decision settled elsewhere shows it once, with its accepted answer.
  const isInFilter = (id: string) =>
    today?.decisions.some((d) => d.id === id && inFilter(d)) ?? false;
  const latestSelect = useRef({ view, addressed, filter, isInFilter });
  latestSelect.current = { view, addressed, filter, isInFilter };
  useEffect(
    () =>
      pending.subscribe({
        reopened: (id) => {
          const { view, addressed, filter, isInFilter } = latestSelect.current;
          const listed = view === "today" && isInFilter(id);
          focusNext.current = `decision-${id}`;
          setAnnouncement("");
          if (listed && addressed === null && !narrow()) setAuto(id);
          else
            navigate(
              viewAddress("today", id, isInFilter(id) ? filter : null),
              view === "today" && addressed !== null,
            );
        },
        settled: async ({ action, refused }) => {
          if (refused !== "conflict" || action.kind === "snooze") return;
          const current = (
            await client.readThread(action.threadId).catch(() => null)
          )?.thread.decisions.find((d) => d.id === action.decisionId);
          if (current && current.status !== "open") {
            if (current.status === "answered") refusedHere.add(current.id);
            leftNote.current = {
              id: current.id,
              text: plainText(
                settledElsewhereNote(current),
                typedWords(current.answers),
              ),
            };
            setElsewhere(current);
            setClosed((ids) => new Set(ids).add(current.id));
          }
          void refresh();
        },
      }),
    [pending, client, refresh, navigate],
  );
  // J and K open the next and previous item from anywhere on the page, but never in an editable
  // field, dialog or open menu, or with Ctrl, Alt or Meta held.
  const latestOpen = useRef({ sections, items, unfolded, selected, open });
  latestOpen.current = { sections, items, unfolded, selected, open };
  const showHeld = () => {
    const ids = new Set(held.map((d) => d.id));
    flushSync(() => setShownIds(new Set([...admitted, ...ids])));
    const { sections, items } = latestOpen.current;
    const homes = sections.filter((s) => s.items.some((i) => ids.has(i.id)));
    if (homes.some((s) => folded.has(s.key)))
      flushSync(() =>
        fold(
          homes.map((s) => s.key),
          false,
        ),
      );
    const first = items.find((i) => ids.has(i.id));
    const row = first && document.getElementById(`today-row-${first.id}`);
    row?.focus();
    // A section still unfolding may be too short to scroll to its row: go again once it is open.
    void Promise.allSettled(
      row
        ?.closest(".fold")
        ?.getAnimations()
        .map((a) => a.finished) ?? [],
    ).then(() => row?.scrollIntoView({ block: "nearest" }));
  };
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
      const { items, unfolded, selected, open } = latestOpen.current;
      // On a phone's list nothing is open yet: J opens the first item.
      const at =
        selected && detail.current?.checkVisibility()
          ? items.indexOf(selected)
          : -1;
      // The open item may be in a folded section: its neighbours are the nearest that show.
      const next =
        key === "j"
          ? items.slice(at + 1).find((i) => unfolded.includes(i))
          : items
              .slice(0, at < 0 ? items.length : at)
              .findLast((i) => unfolded.includes(i));
      if (!next) return;
      event.preventDefault();
      open(next, true);
    };
    document.addEventListener("keydown", pressed);
    return () => document.removeEventListener("keydown", pressed);
  }, []);
  // When the open decision leaves (or the open reply is marked done), the next opens, else the
  // previous, else none; focus follows from the question pane, and the status line says why.
  const shown = useRef<{ list: string; selected: Item | null; items: Item[] }>({
    list,
    selected: null,
    items: [],
  });
  useEffect(() => {
    if (!today) return;
    const before =
      shown.current.list === list
        ? shown.current
        : { selected: null, items: [] };
    shown.current = { list, selected, items };
    // An address whose item is no longer listed, unless it just left from here.
    if (
      addressed !== null &&
      (state.fetchedAt ?? 0) >= mountedAt.current &&
      selected === null &&
      before.selected?.id !== addressed
    ) {
      setAnnouncement(goneNote(view));
      setAuto("");
      onSelect(null, true);
      return;
    }
    const gone = before.selected;
    if (!gone) return;
    const now =
      selected?.id === gone.id ? selected : items.find((i) => i.id === gone.id);
    // An item stays open as it changes, except a decision that leaves the open ones.
    if (now && (gone.kind !== "decision" || now.kind === "decision")) return;
    // A reply, answer or task that left stays where it was, without opening a neighbour.
    if (
      gone.kind === "reading" ||
      gone.kind === "sent" ||
      gone.kind === "task"
    ) {
      if (addressed === gone.id) {
        setAnnouncement(goneNote(view));
        setAuto("");
        onSelect(null, true);
      }
      return;
    }
    const peers = (list: Item[]) =>
      list.filter((i) => i.kind === gone.kind).map((i) => i.id);
    const left = peers(unfolded).filter((id) => id !== gone.id);
    // Only unfolded items can be next. Held ones come in once no question is listed, folded ones
    // included; the first of them is then next.
    const next =
      focusAfterLeaving(peers(before.items), left, gone.id) ?? left[0];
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
    const moved = leftAnnouncement(
      gone.kind === "undelivered" ? "reply" : "decision",
      nextItem
        ? "next"
        : peers(items).some((id) => id !== gone.id)
          ? "folded"
          : "none",
    );
    // An action the operator started says what it does in the Undo bar.
    const why = hidden.has(gone.id)
      ? null
      : now?.kind === "snoozed"
        ? `${cardNoun(gone.decision)} snoozed.`
        : (note?.id === gone.id && note.text) ||
          closedAnnouncement(gone.decision);
    setAnnouncement(why ? `${why} ${moved}` : moved);
  }, [
    today,
    items,
    unfolded,
    selected,
    addressed,
    onSelect,
    state.fetchedAt,
    hidden,
    view,
    list,
  ]);

  const controlsFor = (name: string) => ({
    client,
    session,
    tasks: repositories?.find((r) => r.name === name)?.tasks ?? [],
    onChanged: () => void refresh(),
  });

  const pane = (item: Item) =>
    item.kind === "task" ? (
      <TaskDetail
        key={item.id}
        task={item.task}
        repository={item.repository}
        label={item.label}
        questions={listed.filter((d) => d.repositoryTask?.id === item.id)}
        controls={controlsFor(item.repository)}
      />
    ) : item.kind === "snoozed" ? (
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
    ) : item.kind === "sent" ? (
      // Settled, the card is read-only: no answer, snooze or dismiss.
      <div key={item.id} className="decision-sent">
        <p className="body">
          <AnsweredLine decision={item.decision} />
        </p>
        <DecisionCard
          key={`${item.id}:${item.decision.revision}`}
          decision={item.decision}
          client={client}
          session={session}
          threadLink
          today
          active
          headerSlot={headerSlot}
          onSnoozed={() => void refresh()}
        />
      </div>
    ) : null;

  const row = (item: Item) => {
    // A phone's list alone has nothing open beside it.
    const current = item === selected && !(addressed === null && narrow());
    const follow = (event: MouseEvent<HTMLAnchorElement>) => {
      listScroll = window.scrollY;
      cameFromList.current = addressed === null;
      focusNext.current = paneId(item);
      // A phone slides the question in from the list; a desktop pick doesn't move.
      if (!narrow() || !isPlainClick(event)) return;
      event.preventDefault();
      moving("push", () => onSelect(item.id, false));
    };
    return item.kind === "task" ? (
      <TaskRow
        key={item.id}
        task={item.task}
        href={viewAddress(view, item.id, filter)}
        label={item.label}
        needsYou={listed.some((d) => d.repositoryTask?.id === item.id)}
        controls={controlsFor(item.repository)}
        current={current}
        onFollow={follow}
        onFocus={(event) => {
          focusedCard.current = event.currentTarget.id;
        }}
        onBlur={(event) => {
          // Leaving the window blurs a card that is still the active element.
          if (event.currentTarget !== document.activeElement)
            focusedCard.current = null;
        }}
      />
    ) : (
      <TodayRow
        key={item.id}
        item={item}
        href={viewAddress(view, item.id, filter)}
        current={current}
        unconfirmed={pending.of(item.id)?.phase === "unconfirmed"}
        onFollow={follow}
      />
    );
  };

  const viewTitle = view === "tasks" ? "Tasks" : "Today";
  return (
    <div
      className="today"
      data-view={view}
      data-open={addressed !== null || undefined}
      data-layout={board ? "board" : undefined}
      // Whether the pane has anything to show: a board without it takes the whole width.
      data-detail={
        selected || (elsewhere && view === "today") ? true : undefined
      }
    >
      {/* What last left the list and where focus went: shown, and read out. */}
      <p className="today-status body" role="status">
        {announcement}
      </p>
      {/* Apart from the line above, so neither cuts the other off. */}
      <p className="sr-only" role="status">
        {view === "today" && held.length > 0 && arrivalsWaitingNote}
      </p>
      <div className="today-list">
        <div className="today-titlebar">
          <h1
            id="today-heading"
            ref={heading}
            tabIndex={-1}
            className="page-heading today-heading"
          >
            {viewTitle}
          </h1>
          {view === "tasks" && repositories && repositories.length > 0 && (
            <>
              <fieldset className="today-layout" aria-label="Layout">
                {layouts.map(([value, label, Icon]) => (
                  <Button
                    key={value}
                    type="button"
                    variant="secondary"
                    aria-label={label}
                    title={label}
                    aria-pressed={layout === value}
                    onClick={() => pickLayout(value)}
                  >
                    <Icon aria-hidden="true" />
                  </Button>
                ))}
              </fieldset>
              <StartTask
                repositories={repositories}
                chosen={filter}
                client={client}
                session={session}
                onChanged={() => void refresh()}
              />
            </>
          )}
          <details className="key-help">
            <summary className="tool" aria-label="Keyboard shortcuts">
              <CircleHelp aria-hidden="true" size={18} />
            </summary>
            <KeyList view={view} />
          </details>
        </div>
        {filter !== null && (
          <p className="today-scope body">
            <strong>
              {repositories
                ?.filter(({ name }) => name === filter)
                .map(repositoryLabel)}
            </strong>
            <a href={viewAddress(view, null, null)}>Show all repositories</a>
            {/* Questions the filter leaves out are never silently hidden. */}
            {view === "today" && outside.length > 0 && (
              <span className="metadata muted">
                {filteredOutNote(outside.length)}
              </span>
            )}
          </p>
        )}
        {view === "today" && (decisions.length > 0 || held.length > 0) && (
          <div className="today-bar">
            <p className="body today-batch">
              {decisions.length > 0 && cardCount(decisions)}
            </p>
            {held.length > 0 && (
              <Button type="button" className="today-new" onClick={showHeld}>
                <ArrowUp aria-hidden="true" />
                {newArrivalsLabel(held)}
              </Button>
            )}
          </div>
        )}
        {/* A failed refresh says so above what it last fetched. */}
        {(!today || state.error) && (
          <ResourceStatus
            state={state}
            retry={() => void refresh()}
            label={viewTitle}
          />
        )}
        {today?.configWarning && (
          <Alert variant="warning" className="break-words">
            {today.configWarning}
          </Alert>
        )}
        {repositories && (
          <LeadNotes
            repositories={repositories.filter(
              ({ name }) => filter === null || name === filter,
            )}
          />
        )}
        {/* Said only while the count is known: never after a failed refresh. */}
        {view === "today" && today && waitingLeft(state, hidden) === 0 && (
          <div className="today-empty">
            <p className="body">
              {closureNote(today.nextCheckInAt, Date.now())}
            </p>
            <p className="body muted">The light comes on when an agent asks.</p>
          </div>
        )}
        {view === "tasks" && today && sections.length === 0 && (
          <p className="body muted">
            {repositories?.length ? (
              "Nothing under way, up next or finished today."
            ) : (
              <>
                Tasks come from the leads of your repositories. Add one in{" "}
                <a href="/settings">Settings</a>.
              </>
            )}
          </p>
        )}
        {sections.map(({ key, title, items: rows, columns }) => (
          <section
            key={key}
            className="today-section"
            aria-labelledby={key === "tasks" ? "today-heading" : `today-${key}`}
            data-section={key}
          >
            {key !== "tasks" && (
              <h2 id={`today-${key}`} className="today-section-heading">
                <button
                  type="button"
                  className="today-fold"
                  aria-expanded={!folded.has(key)}
                  aria-controls={`today-rows-${key}`}
                  onClick={() => fold([key], !folded.has(key))}
                >
                  <span>
                    {title} <span className="muted">{rows.length}</span>
                  </span>
                  <ChevronDown aria-hidden="true" size={16} />
                </button>
              </h2>
            )}
            <div
              id={`today-rows-${key}`}
              className="fold"
              data-open={!folded.has(key) || undefined}
            >
              <div>
                {columns ? (
                  <div className="today-board">
                    {columns.map((column) => (
                      <div
                        key={column.key}
                        className="today-column"
                        data-column={column.key}
                      >
                        <h3 className="today-column-heading">
                          {column.title}{" "}
                          <span className="muted">{column.items.length}</span>
                        </h3>
                        {column.items.length > 0 ? (
                          <ul className="today-rows">
                            {column.items.map(row)}
                          </ul>
                        ) : (
                          <p className="metadata muted">{column.empty}</p>
                        )}
                      </div>
                    ))}
                  </div>
                ) : (
                  <ul className="today-rows">{rows.map(row)}</ul>
                )}
              </div>
            </div>
          </section>
        ))}
      </div>
      <div className="today-detail" ref={detail}>
        {addressed !== null &&
          headerSlot &&
          createPortal(
            <a
              className="today-back tool"
              href={viewAddress(view, null, filter)}
              onClick={(event) => {
                if (!isPlainClick(event)) return;
                event.preventDefault();
                // Back to the entry the row was followed from, so the browser's Back agrees.
                const fromList = cameFromList.current;
                cameFromList.current = false;
                moving("pop", () =>
                  fromList ? backInHistory() : onSelect(null, false),
                );
              }}
            >
              <ChevronLeft aria-hidden="true" size={22} />
              {viewTitle}
            </a>,
            headerSlot,
          )}
        {/* Its Answered row, when open, shows it already. */}
        {view === "today" && elsewhere && selected?.id !== elsewhere.id && (
          <div className="decision-elsewhere">
            <p className="body">
              <InlineText
                text={settledElsewhereNote(elsewhere)}
                typed={typedWords(elsewhere.answers)}
              />
            </p>
            <DecisionCard
              key={`${elsewhere.id}:${elsewhere.revision}`}
              decision={elsewhere}
              client={client}
              session={session}
              threadLink
              onSnoozed={() => void refresh()}
            />
          </div>
        )}
        {/* Every reply stays mounted too, so a Next step's Undo and Retry wait while another is open. */}
        {kept.map((item) =>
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
        {/* Every listed decision stays mounted, so its draft waits while another is open. */}
        {decisions.map((decision) => (
          <DecisionCard
            key={decision.id}
            decision={decision}
            client={client}
            session={session}
            threadLink
            today
            active={selected?.id === decision.id}
            headerSlot={headerSlot}
            onSnoozed={() => void refresh()}
            snoozing={snoozes(decision.id)}
          />
        ))}
        {selected && pane(selected)}
      </div>
    </div>
  );
}

/** The questions waiting as last read, less those an action's window hides, and the repositories. */
export function useWaiting() {
  const { data } = useTodayRead().state;
  const { hidden } = usePendingActions();
  return {
    questions: (data?.decisions ?? []).filter(
      (d) => d.kind !== "notice" && !hidden.has(d.id),
    ),
    repositories: data?.repositories ?? [],
  };
}

/**
 * How many questions wait, where the roof sign goes: lit while any does, and keeping its last
 * state while the count is unknown. The count is always written, so the light is never the only cue.
 */
export function WaitingSign() {
  const { state } = useTodayRead();
  const count = waitingLeft(state, usePendingActions().hidden);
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
