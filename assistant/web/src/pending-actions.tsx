import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { z } from "zod";
import type {
  AssistantDecision,
  AssistantTodayResponse,
} from "../../server/contracts.js";
import { questionAnswersSchema } from "../../server/questions.js";
import { ClientError } from "./api.js";
import type { AssistantClient } from "./assistant-api.js";
import { randomUUID } from "./browser-crypto.js";
import { Button } from "./components.js";
import {
  notQueuedNote,
  retryLabel,
  unconfirmedNote,
  undoCancelledNote,
  undoneNote,
} from "./decision-presentation.js";
import { store } from "./safe-storage.js";
import { Alert } from "./ui/alert.js";

/** How long an answer, dismissal or snooze waits for Undo before it is sent. */
const undoMs = 5000;
// A second tap this soon after an action starts is ignored, so a double tap can't act on the next question.
const doubleTapMs = 500;
// How long a sent action stays hidden waiting for Today's refresh, so its question never flashes back.
const settleMs = 5000;
// How long a send may take, response included, before its outcome counts as unknown.
const deliveryMs = 15_000;

// An answer typed or chosen but not sent, kept in this tab per decision until it is settled.
export const draftKey = (decisionId: string) =>
  `cab.assistant.decision-draft.v1:${decisionId}`;

// One key per action, so a reload or reopened tab finds every action not yet confirmed.
export const actionPrefix = "cab.assistant.pending-action.v1:";

export const refusalCopy: Record<string, string> = {
  conflict:
    "This decision changed or was already settled. Showing the latest; choose again to send a new answer.",
  "invalid-input": "Answer every required question.",
  forbidden: "cab can't show this question safely, so it can't be answered.",
};

const noticeConflictCopy =
  "This Notice changed or was already settled. Showing the latest.";

/** What an action sends, recorded before its window starts and resent unchanged by every replay. */
const actionSchema = z.object({
  commandId: z.string(),
  decisionId: z.string(),
  /** Its thread, which a conflict rereads to see whether it was settled elsewhere. */
  threadId: z.string(),
  kind: z.enum(["answer", "dismiss", "snooze"]),
  /** The decision's revision when the action started: an answer or dismissal's expected revision. */
  revision: z.number(),
  /**
   * The decision's snooze revision when the action started: a snooze's expected one. Absent on
   * records stored before it existed, which send none.
   */
  snoozeRevision: z.number().optional(),
  /** The decision is a Notice, which a conflict names. */
  notice: z.boolean(),
  answers: questionAnswersSchema.optional(),
  until: z.number().optional(),
  /** What the Undo bar says: "Answering “Hold off”". */
  label: z.string(),
  startedAt: z.number(),
});
type ActionRecord = z.infer<typeof actionSchema>;

/**
 * An action and where it stands: `window` while Undo can take it back, `sending`, `done` while
 * Today's refresh catches up, or `unconfirmed` when its outcome is unknown, awaiting Retry or
 * Discard.
 */
export interface PendingAction extends ActionRecord {
  phase: "window" | "sending" | "done" | "unconfirmed";
  /** Sent again by Retry, which keeps its question in view until it is confirmed. */
  retried?: boolean;
  /** Sent before, or replayed from storage: an earlier attempt may have been recorded. */
  resent?: boolean;
}

export type PendingStart = Omit<ActionRecord, "commandId" | "startedAt">;

/** A line a decision's question shows about its last action: refused, or cancelled by an update. */
interface PendingNote {
  text: string;
  variant: "default" | "destructive";
}

/** How a sent action ended: the decision the service returned, or the code it was refused with. */
interface PendingOutcome {
  action: PendingAction;
  decision: AssistantDecision | null;
  refused: string | null;
}

interface Listener {
  /** Undo took back the latest action on this decision. */
  reopened?: (decisionId: string) => void;
  settled?: (outcome: PendingOutcome) => void;
}

interface PendingActions {
  /**
   * Starts an action's window, recording it first. False when ignored: a second tap within half
   * a second, the decision already has an action, sign-out is running, or the tab couldn't store
   * it (its question then says so). `defer` runs the re-render that shows it, such as inside a
   * view transition.
   */
  start: (start: PendingStart, defer?: (commit: () => void) => void) => boolean;
  of: (decisionId: string) => PendingAction | undefined;
  /**
   * Decisions Today lists and counts as gone: an action's window runs, or it is being sent, unless
   * by Retry, or Today's refresh is catching up with it.
   */
  hidden: ReadonlySet<string>;
  note: (decisionId: string) => PendingNote | undefined;
  clearNote: (decisionId: string) => void;
  /** Resends an unconfirmed action as it was, under its own command id. */
  retry: (decisionId: string) => void;
  /** Lets an unconfirmed action go, sending nothing more. */
  discard: (decisionId: string) => void;
  /** Takes back the latest action whose window runs; false when none does. */
  undo: () => boolean;
  /** The decision was updated or settled during its window: nothing is sent, and it says why. */
  cancel: (decision: Pick<AssistantDecision, "id" | "status" | "kind">) => void;
  /**
   * For sign-out: refuses new actions, sends every action now and waits for each outcome;
   * resolves to how many stay unconfirmed. `reopen` accepts actions again.
   */
  flush: () => Promise<number>;
  reopen: () => void;
  subscribe: (listener: Listener) => () => void;
}

const Pending = createContext<PendingActions | null>(null);

export function usePendingActions(): PendingActions {
  const pending = useContext(Pending);
  if (!pending)
    throw new Error("Pending actions need a PendingActionsProvider.");
  return pending;
}

/** Every action a reload or reopened tab finds stored, oldest first; a malformed one is skipped. */
export function storedActions(): ActionRecord[] {
  let keys: string[];
  try {
    keys = Object.keys(sessionStorage).filter((key) =>
      key.startsWith(actionPrefix),
    );
  } catch {
    return [];
  }
  return keys
    .flatMap((key) => {
      try {
        const action = actionSchema.parse(
          JSON.parse(sessionStorage.getItem(key) ?? ""),
        );
        return key === actionPrefix + action.commandId ? [action] : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.startedAt - b.startedAt);
}

const editable =
  "input:not([type=radio]):not([type=checkbox]), textarea, select, [contenteditable], dialog, [role=dialog]";

/** Closes the open disclosure around `target`, if any, and puts focus back on its summary. */
export function closeDisclosure(target: EventTarget | null) {
  const open = (target as Element | null)?.closest?.<HTMLDetailsElement>(
    "details[open]",
  );
  if (!open) return false;
  open.open = false;
  open.querySelector("summary")?.focus();
  return true;
}

/**
 * Answers, dismissals and snoozes started anywhere in the app (design/DESIGN.md "Today"). Each
 * is recorded in this tab's storage, then waits five seconds for Undo while the operator carries
 * on, on any page; Undo and Escape take back the latest first. No action is lost by leaving: a
 * hidden or closing page sends every waiting action at once with `keepalive`, a reload replays
 * each stored one under its own command id, and sign-out waits for `flush`. An unknown outcome
 * keeps the action for Retry or Discard; a refusal or an update during the window brings the
 * question back with a line saying why.
 */
export function PendingActionsProvider({
  client,
  scope,
  today,
  refresh,
  children,
}: {
  client: AssistantClient;
  /** The signed-in session's CSRF token; null while signed out. */
  scope: string | null;
  /** Today's latest read, whose revisions end a window on a decision updated meanwhile. */
  today: AssistantTodayResponse | null;
  refresh: () => Promise<void>;
  children: ReactNode;
}) {
  const [version, bump] = useReducer((n: number) => n + 1, 0);
  const [notes, setNotes] = useState<ReadonlyMap<string, PendingNote>>(
    () => new Map(),
  );
  // What the Undo bar last said once no window runs, such as "Undone.", for assistive technology.
  const [said, setSaid] = useState("");
  const latest = useRef({ client, scope, refresh });
  latest.current = { client, scope, refresh };
  const api = useMemo(() => {
    // By command id, in the order they started.
    const actions = new Map<string, PendingAction>();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const inFlight = new Map<string, Promise<void>>();
    const listeners = new Set<Listener>();
    let lastStart = -Infinity;
    let closed = false;
    let gone = false;
    const ofDecision = (decisionId: string) =>
      [...actions.values()].find((a) => a.decisionId === decisionId);
    const setNote = (decisionId: string, note: PendingNote | null) =>
      setNotes((prior) => {
        if (!note && !prior.has(decisionId)) return prior;
        const next = new Map(prior);
        if (note) next.set(decisionId, note);
        else next.delete(decisionId);
        return next;
      });
    const put = (action: PendingAction) =>
      actions.set(action.commandId, action);
    const remove = (commandId: string) => {
      clearTimeout(timers.get(commandId));
      timers.delete(commandId);
      actions.delete(commandId);
      if (!gone) store(() => sessionStorage, actionPrefix + commandId, null);
      bump();
    };
    const refusal = (action: PendingAction, code: string) =>
      action.kind === "snooze"
        ? code === "conflict"
          ? "Couldn't snooze. It changed meanwhile; showing the latest."
          : "Couldn't snooze. Try again."
        : code === "conflict" && action.notice
          ? noticeConflictCopy
          : (refusalCopy[code] ?? "Not recorded. Try again.");
    const deliver = async (action: PendingAction, keepalive: boolean) => {
      const { client, scope } = latest.current;
      const { commandId, decisionId, revision } = action;
      // A stalled send must not hold sign-out or Retry: past the deadline its outcome is unknown.
      const deadline = new AbortController();
      const timeout = setTimeout(() => deadline.abort(), deliveryMs);
      const sending = { keepalive, signal: deadline.signal };
      try {
        if (!scope) throw new ClientError("unauthenticated", 401);
        const { decision } =
          action.kind === "answer"
            ? await client.answerDecision(
                decisionId,
                {
                  commandId,
                  expectedRevision: revision,
                  answers: action.answers ?? {},
                },
                scope,
                sending,
              )
            : action.kind === "dismiss"
              ? await client.dismissDecision(
                  decisionId,
                  { commandId, expectedRevision: revision },
                  scope,
                  sending,
                )
              : await client.snoozeDecision(
                  decisionId,
                  {
                    commandId,
                    until: action.until ?? null,
                    ...(action.snoozeRevision === undefined
                      ? {}
                      : { expectedSnoozeRevision: action.snoozeRevision }),
                  },
                  scope,
                  sending,
                );
        clearTimeout(timeout);
        if (gone) return;
        put({ ...action, phase: "done" });
        bump();
        if (action.kind !== "snooze")
          store(() => sessionStorage, draftKey(decisionId), null);
        for (const l of listeners)
          l.settled?.({ action, decision, refused: null });
        // Hidden until Today's refresh lands, but never past a poll: a hung refresh must let go.
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          latest.current.refresh(),
          new Promise((resolve) => (timer = setTimeout(resolve, settleMs))),
        ]);
        clearTimeout(timer);
        remove(commandId);
      } catch (error) {
        clearTimeout(timeout);
        // Still counted by a sign-out already draining, which would otherwise clear its record.
        if (gone) {
          put({ ...action, phase: "unconfirmed" });
          return;
        }
        const code =
          error instanceof ClientError ? error.code : "command-outcome-unknown";
        // Not known to be refused: kept, stored, for Retry under the same command id or Discard.
        // A resend refused for its session or token (signed in again meanwhile) says nothing
        // about an earlier attempt, which may have been recorded.
        if (
          code === "command-outcome-unknown" ||
          code === "unauthenticated" ||
          (action.resent &&
            error instanceof ClientError &&
            error.status === 403)
        ) {
          put({ ...action, phase: "unconfirmed" });
          bump();
          return;
        }
        remove(commandId);
        setNote(decisionId, {
          text: refusal(action, code),
          variant: "destructive",
        });
        for (const l of listeners)
          l.settled?.({ action, decision: null, refused: code });
        void latest.current.refresh();
      }
    };
    /** Sends a stored action once; a send already in flight for it is joined, never repeated. */
    const send = (commandId: string, keepalive = false): Promise<void> => {
      const running = inFlight.get(commandId);
      if (running) return running;
      const action = actions.get(commandId);
      if (!action || gone) return Promise.resolve();
      clearTimeout(timers.get(commandId));
      timers.delete(commandId);
      put({ ...action, phase: "sending" });
      bump();
      const sending = deliver(action, keepalive).finally(() => {
        inFlight.delete(commandId);
        // Every later send of it may follow a recorded attempt.
        const sent = actions.get(commandId);
        if (sent) put({ ...sent, resent: true });
      });
      inFlight.set(commandId, sending);
      return sending;
    };
    const inPhase = (phase: PendingAction["phase"]) =>
      [...actions.values()].filter((a) => a.phase === phase);
    const waiting = () => inPhase("window");
    /**
     * Resends each unconfirmed action under its own command id: one the service did record
     * returns that record, so nothing records twice. Its question stays shown meanwhile.
     */
    const resend = (keepalive = false) => {
      for (const action of inPhase("unconfirmed")) {
        put({ ...action, retried: true });
        void send(action.commandId, keepalive);
      }
    };
    /** Sends every action still in its window at once, and resends each unconfirmed one. */
    const sendAll = (keepalive = false) => {
      for (const action of waiting()) void send(action.commandId, keepalive);
      resend(keepalive);
    };
    const cancel = (
      decision: Pick<AssistantDecision, "id" | "status" | "kind">,
    ) => {
      const action = ofDecision(decision.id);
      if (action?.phase !== "window") return;
      remove(action.commandId);
      setNote(decision.id, {
        text: undoCancelledNote(decision),
        variant: "default",
      });
    };
    return {
      actions,
      ofDecision,
      waiting,
      send,
      cancel,
      setNote,
      start: (
        start: PendingStart,
        defer: (commit: () => void) => void = (commit) => commit(),
      ) => {
        const now = performance.now();
        if (
          gone ||
          closed ||
          now - lastStart < doubleTapMs ||
          ofDecision(start.decisionId)
        )
          return false;
        lastStart = now;
        const action: PendingAction = {
          ...start,
          commandId: randomUUID(),
          startedAt: Date.now(),
          phase: "window",
        };
        const { phase: _, ...record } = action;
        // Recorded before the window starts, so a reload finds it whatever happens next; one the
        // tab can't store isn't taken at all, and its question says so.
        try {
          sessionStorage.setItem(
            actionPrefix + action.commandId,
            JSON.stringify(record),
          );
        } catch {
          setNote(start.decisionId, {
            text: notQueuedNote,
            variant: "destructive",
          });
          return false;
        }
        put(action);
        timers.set(
          action.commandId,
          setTimeout(() => void send(action.commandId), undoMs),
        );
        defer(() => {
          setNote(start.decisionId, null);
          setSaid("");
          bump();
        });
        return true;
      },
      undo: () => {
        const last = waiting().at(-1);
        if (!last) return false;
        remove(last.commandId);
        lastStart = -Infinity;
        setSaid(undoneNote);
        for (const l of listeners) l.reopened?.(last.decisionId);
        return true;
      },
      retry: (decisionId: string) => {
        const action = ofDecision(decisionId);
        if (action?.phase !== "unconfirmed") return;
        put({ ...action, retried: true });
        void send(action.commandId);
      },
      discard: (decisionId: string) => {
        const action = ofDecision(decisionId);
        if (action?.phase !== "unconfirmed") return;
        remove(action.commandId);
      },
      sendAll,
      resend,
      // A late sign-out unmounts the provider: its stored actions are the next provider's to send.
      mount: () => {
        gone = false;
        return () => {
          gone = true;
          for (const timer of timers.values()) clearTimeout(timer);
        };
      },
      flush: async () => {
        // Sign-out clears storage, so nothing may start between here and its end.
        closed = true;
        sendAll();
        while (inFlight.size) await Promise.allSettled(inFlight.values());
        return inPhase("unconfirmed").length;
      },
      reopen: () => {
        closed = false;
      },
      replay: () => {
        for (const record of storedActions()) {
          if (actions.has(record.commandId)) continue;
          put({ ...record, phase: "sending", resent: true });
          void send(record.commandId);
        }
      },
      subscribe: (listener: Listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    };
  }, []);

  useEffect(() => api.mount(), [api]);

  // A reload or reopened tab replays every stored action once signed in; a replay that the
  // service already recorded returns that record, so nothing records twice.
  const replayed = useRef(false);
  useEffect(() => {
    if (!scope || replayed.current) return;
    replayed.current = true;
    api.replay();
  }, [scope, api]);

  // Timers don't run in a hidden or frozen page: leaving sends every waiting action at once.
  useEffect(() => {
    const leave = () => api.sendAll(true);
    // Shown again, an action whose send was cut off (a send at hiding that lost its answer) is
    // resent under its own command id.
    const hidden = () => {
      if (document.visibilityState === "hidden") leave();
      else if (latest.current.scope) api.resend();
    };
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", leave);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", leave);
    };
  }, [api]);

  // An update to a decision during its window sends nothing; the question comes back saying why.
  useEffect(() => {
    if (!today) return;
    const listed = new Map(
      [...today.decisions, ...today.snoozed.map((s) => s.decision)].map((d) => [
        d.id,
        d,
      ]),
    );
    for (const action of api.waiting()) {
      const decision = listed.get(action.decisionId);
      if (
        decision &&
        (decision.revision !== action.revision ||
          (action.kind === "snooze" &&
            action.snoozeRevision !== undefined &&
            decision.snoozeRevision !== action.snoozeRevision))
      )
        api.cancel(decision);
    }
  }, [today, api]);

  // Escape undoes once nothing nearer handled it: an open menu, then a text field, then an open
  // disclosure, come first.
  useEffect(() => {
    const pressed = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if ((event.target as Element | null)?.closest?.(editable)) return;
      if (closeDisclosure(event.target) || api.undo()) event.preventDefault();
    };
    document.addEventListener("keydown", pressed);
    return () => document.removeEventListener("keydown", pressed);
  }, [api]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` marks each change to the actions.
  const value = useMemo<PendingActions>(() => {
    const hidden = new Set<string>();
    for (const action of api.actions.values())
      if (
        action.phase === "window" ||
        action.phase === "done" ||
        (action.phase === "sending" && !action.retried)
      )
        hidden.add(action.decisionId);
    return {
      start: api.start,
      of: api.ofDecision,
      hidden,
      note: (decisionId) => notes.get(decisionId),
      clearNote: (decisionId) => api.setNote(decisionId, null),
      retry: api.retry,
      discard: api.discard,
      undo: api.undo,
      cancel: api.cancel,
      flush: api.flush,
      reopen: api.reopen,
      subscribe: api.subscribe,
    };
  }, [api, notes, version]);
  const shown = scope ? api.waiting().at(-1) : undefined;
  // An unconfirmed action whose question Today no longer lists keeps its Retry and Discard here.
  const listed = new Set(
    [
      ...(today?.decisions ?? []),
      ...(today?.snoozed.map((s) => s.decision) ?? []),
    ].map((d) => d.id),
  );
  const orphan =
    scope && today && !shown
      ? [...api.actions.values()].find(
          (a) => a.phase === "unconfirmed" && !listed.has(a.decisionId),
        )
      : undefined;
  return (
    <Pending value={value}>
      {children}
      <UndoBar
        action={shown ?? null}
        orphan={orphan ?? null}
        said={said}
        onUndo={api.undo}
        onRetry={api.retry}
        onDiscard={api.discard}
      />
    </Pending>
  );
}

/**
 * The latest action's bar: what it does, Undo and a line that runs down its time left. Its polite
 * live region is always rendered, so the action and an Undo are announced; with no window
 * running it is hidden from sight, unless it holds an unconfirmed action Today no longer lists,
 * with its Retry and Discard.
 */
function UndoBar({
  action,
  orphan,
  said,
  onUndo,
  onRetry,
  onDiscard,
}: {
  action: PendingAction | null;
  orphan: PendingAction | null;
  said: string;
  onUndo: () => void;
  onRetry: (decisionId: string) => void;
  onDiscard: (decisionId: string) => void;
}) {
  return (
    <div className="undo-bar" data-shown={action || orphan ? "" : undefined}>
      <p role="status" className="undo-bar-text body">
        {action ? action.label : orphan ? unconfirmedNote(orphan.label) : said}
      </p>
      {!action && orphan && (
        <>
          <Button type="button" onClick={() => onRetry(orphan.decisionId)}>
            {retryLabel(orphan.kind)}
          </Button>
          <Button
            type="button"
            variant="secondary"
            onClick={() => onDiscard(orphan.decisionId)}
          >
            Discard
          </Button>
        </>
      )}
      {action && (
        <>
          <Button type="button" variant="secondary" onClick={onUndo}>
            Undo
          </Button>
          <span
            key={action.commandId}
            className="undo-bar-time"
            aria-hidden="true"
            style={{
              animationDuration: `${undoMs}ms`,
              animationDelay: `${action.startedAt - Date.now()}ms`,
            }}
          />
        </>
      )}
    </div>
  );
}

/**
 * A decision's unconfirmed action, if any: what it was, Retry, which resends exactly it under the
 * same command id and never records it twice, and Discard.
 */
export function UnconfirmedNotice({ decisionId }: { decisionId: string }) {
  const pending = usePendingActions();
  const action = pending.of(decisionId);
  if (action?.phase !== "unconfirmed") return null;
  return (
    <Alert variant="warning" role="alert">
      {unconfirmedNote(action.label)}
      <span className="command-retry">
        <Button type="button" onClick={() => pending.retry(decisionId)}>
          {retryLabel(action.kind)}
        </Button>
        <Button
          type="button"
          variant="secondary"
          onClick={() => pending.discard(decisionId)}
        >
          Discard
        </Button>
      </span>
    </Alert>
  );
}
