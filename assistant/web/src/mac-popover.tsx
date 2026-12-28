import { AppWindow } from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { AssistantDecision, Session } from "../../server/contracts.js";
import type { AssistantClient } from "./assistant-api.js";
import { Button, ResourceStatus } from "./components.js";
import { closureNote, settledElsewhereNote } from "./decision-presentation.js";
import { plainText } from "./inline-markdown.js";
import { onMac, popoverShown, tellMac } from "./mac-app.js";
import {
  afterRead,
  alertCursor,
  alertPath,
  badgeCount,
  isLit,
  noCheckIn,
  popoverOrder,
} from "./mac-presentation.js";
import { draftKey, usePendingActions } from "./pending-actions.js";
import { store, stored } from "./safe-storage.js";
import {
  DecisionCard,
  focusAfterLeaving,
  TodayRow,
  useCommands,
  useTodayRead,
  useWaiting,
  WaitingSign,
} from "./today.js";
import { Alert } from "./ui/alert.js";

const shownPollMs = 5000;
// Hidden, the menu bar light, the badge and alerts need it: changes arrive by themselves, time
// passing doesn't, and the service alerts the app only while it keeps asking.
const hiddenPollMs = 30_000;
/** One poll runs at a time, so a request that never settles would end the alerts. */
const alertRequestMs = 10_000;
/** The last alert the app was given. Local storage is the address's own, and outlives the app. */
const alertCursorKey = "cab.assistant.mac.alerts.v1";

/**
 * After each read of Today, tells the app what to alert. The service counts the app as somewhere
 * to send an alert only while it keeps asking (docs/adr/1019-mac-app-channel.md).
 */
function useMacAlerts(
  client: AssistantClient,
  csrfToken: string,
  read: unknown,
) {
  const cursor = useRef(
    alertCursor(stored(() => localStorage, alertCursorKey)),
  );
  // One poll at a time, so no two are given the same alert; a read meanwhile asks once more.
  const asking = useRef<"no" | "yes" | "again">("no");
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  useEffect(() => {
    if (!read) return;
    if (asking.current !== "no") {
      asking.current = "again";
      return;
    }
    const ask = async () => {
      do {
        asking.current = "yes";
        try {
          const found = await client.appAlerts(
            cursor.current,
            csrfToken,
            AbortSignal.timeout(alertRequestMs),
          );
          if (!here.current) return;
          cursor.current = found.cursor;
          // Before the app hears of them: an alert may be lost, but never repeats.
          store(() => localStorage, alertCursorKey, String(found.cursor));
          for (const { id, title, path } of found.alerts)
            tellMac({ type: "alert", id, title, path: alertPath(path) });
          const { subscriptions } = await client.listPush(
            undefined,
            csrfToken,
            AbortSignal.timeout(alertRequestMs),
          );
          if (!here.current) return;
          tellMac({ type: "otherAlerts", count: subscriptions.length });
        } catch {
          // The next read of Today asks again; an ended session has signed the page out.
        }
      } while ((asking.current as string) === "again");
      asking.current = "no";
    };
    void ask();
  }, [client, csrfToken, read]);
}

/**
 * The page in the Mac app's popover: as tall as its content, which it reports, and closed by
 * Escape from anywhere but an open menu. Links to the rest of the app open outside it.
 */
export function PopoverFrame({ children }: { children: ReactNode }) {
  const frame = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = frame.current;
    if (!element) return;
    let last = 0;
    const measure = () => {
      const height = Math.ceil(element.getBoundingClientRect().height);
      if (height === 0 || height === last) return;
      last = height;
      tellMac({ type: "size", height });
    };
    measure();
    const resized = new ResizeObserver(measure);
    resized.observe(element);
    // A hidden page reports no resize, and the popover must open at its new height.
    const changed = new MutationObserver(measure);
    changed.observe(element, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    return () => {
      resized.disconnect();
      changed.disconnect();
    };
  }, []);
  useEffect(() => {
    // Ahead of Today's own Escape, which would undo the answer just given.
    const pressed = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.isComposing ||
        document.querySelector(".action-menu[open]")
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      tellMac({ type: "close" });
    };
    window.addEventListener("keydown", pressed, true);
    return () => window.removeEventListener("keydown", pressed, true);
  }, []);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: it only redirects its links' own clicks.
    // biome-ignore lint/a11y/useKeyWithClickEvents: Enter on a link is a click.
    <div
      ref={frame}
      className="mac-popover"
      onClick={(event) => {
        const link = (event.target as Element).closest("a");
        if (
          !link ||
          event.defaultPrevented ||
          link.target ||
          link.origin !== window.location.origin
        )
          return;
        event.preventDefault();
        tellMac({ type: "open", path: link.pathname + link.search });
      }}
    >
      {children}
    </div>
  );
}

/** One question with its answers, then the others waiting (design/DESIGN.md "Today keys"). */
export function Popover({
  client,
  session,
}: {
  client: AssistantClient;
  session: Session;
}) {
  const { state, refresh, poll } = useTodayRead();
  const pending = usePendingActions();
  const questions = popoverOrder(useWaiting().questions);
  const ids = questions.map((q) => q.id);
  const [picked, setPicked] = useState<string | null>(null);
  const [shown, setShown] = useState(popoverShown);
  // An answer the service refused because another was recorded first.
  const [lost, setLost] = useState<string | null>(null);
  // Kept here: another question replaces the card while its End snooze may be unconfirmed.
  const snoozes = useCommands(refresh);
  const page = useRef<HTMLElement>(null);
  const before = useRef<string[]>([]);
  // The picked question stays while it waits, whatever arrives; when it leaves, the next opens.
  const next =
    picked === null || ids.includes(picked)
      ? picked
      : focusAfterLeaving(before.current, ids, picked);
  const current = questions.find((q) => q.id === next) ?? questions[0] ?? null;
  const currentId = current?.id ?? null;
  useLayoutEffect(() => {
    before.current = ids;
    if (currentId !== picked) setPicked(currentId);
  });

  // The question takes the keyboard; one that only asks for words starts in its field.
  const focusQuestion = useRef(() => {});
  focusQuestion.current = () => {
    const card = currentId && document.getElementById(`decision-${currentId}`);
    const words = current?.form?.questions;
    const field =
      card && words?.length === 1 && words[0]?.kind === "free-text"
        ? card.querySelector<HTMLElement>(".message-bar textarea")
        : null;
    (field ?? (card || page.current))?.focus({ preventScroll: true });
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: another question, or none, takes focus.
  useEffect(() => {
    focusQuestion.current();
    window.scrollTo(0, 0);
  }, [currentId]);
  const latest = useRef({ picked, ids });
  latest.current = { picked, ids };
  useEffect(
    () =>
      onMac((message) => {
        if (message.type !== "shown" && message.type !== "hidden") return;
        setShown(message.type === "shown");
        if (message.type === "hidden") return;
        void poll();
        // It opens on the most urgent question, unless an answer was being written.
        const { picked } = latest.current;
        if (picked && !stored(() => sessionStorage, draftKey(picked)))
          setPicked(latest.current.ids[0] ?? null);
        focusQuestion.current();
      }),
    [poll],
  );
  useEffect(() => {
    const timer = setInterval(
      () => void poll(),
      shown ? shownPollMs : hiddenPollMs,
    );
    return () => clearInterval(timer);
  }, [poll, shown]);

  useMacAlerts(client, session.csrfToken, state.data);
  const badge = state.data ? badgeCount(questions) : 0;
  useEffect(() => tellMac({ type: "badge", count: badge }), [badge]);
  // Signed out, nothing is known to be at risk.
  useEffect(() => () => tellMac({ type: "badge", count: 0 }), []);

  const checkIn = useRef(noCheckIn);
  const lit = useRef<boolean | null>(null);
  useEffect(() => {
    if (!state.data) return;
    checkIn.current = afterRead(checkIn.current, {
      waiting: questions.length,
      nextCheckInAt: state.data.nextCheckInAt,
      now: Date.now(),
      shown,
    });
    // Open, the popover itself shows what the light would say.
    const now = !shown && isLit(questions, checkIn.current);
    if (now === lit.current) return;
    lit.current = now;
    tellMac({ type: "lit", lit: now });
  });
  // Signed out, nothing is known to wait.
  useEffect(() => () => tellMac({ type: "lit", lit: false }), []);

  useEffect(
    () =>
      pending.subscribe({
        reopened: setPicked,
        settled: async ({ action, refused }) => {
          if (refused !== "conflict" || action.kind === "snooze") return;
          const settled = (
            await client.readThread(action.threadId).catch(() => null)
          )?.thread.decisions.find((d) => d.id === action.decisionId);
          // Still open, its card comes back and says so itself.
          if (settled && settled.status !== "open") setLost(lostNote(settled));
        },
      }),
    [pending, client],
  );

  const keys = useRef((_: KeyboardEvent) => {});
  keys.current = (event) => {
    const target = event.target as Element | null;
    const field = target?.closest?.<HTMLInputElement | HTMLTextAreaElement>(
      "input:not([type=radio]):not([type=checkbox]), textarea",
    );
    if (event.defaultPrevented || event.ctrlKey || event.altKey) return;
    if (target?.closest?.(".action-menu[open]")) return;
    const key = event.key.toLowerCase();
    if (key === "z" && !event.shiftKey) {
      // Z alone, or ⌘Z where the field has no typing of its own to undo.
      if (event.metaKey ? field?.value : field) return;
      if (pending.undo()) event.preventDefault();
      return;
    }
    if (event.metaKey || field) return;
    const step =
      key === "j"
        ? 1
        : key === "k"
          ? -1
          : target?.closest?.("input")
            ? 0
            : key === "arrowdown"
              ? 1
              : key === "arrowup"
                ? -1
                : 0;
    if (!step || ids.length < 2) return;
    event.preventDefault();
    const at = currentId ? ids.indexOf(currentId) : 0;
    setPicked(ids[(at + step + ids.length) % ids.length] ?? null);
  };
  useEffect(() => {
    const pressed = (event: KeyboardEvent) => keys.current(event);
    document.addEventListener("keydown", pressed);
    return () => document.removeEventListener("keydown", pressed);
  }, []);

  const others = questions.filter((q) => q.id !== currentId);
  return (
    <main ref={page} className="popover-page" tabIndex={-1}>
      <header className="popover-header">
        <WaitingSign />
        <a className="tool" href="/today" aria-label="Open cab">
          <AppWindow aria-hidden="true" size={16} />
        </a>
      </header>
      {lost && (
        <Alert variant="warning" role="alert">
          {lost}
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              setLost(null);
              focusQuestion.current();
            }}
          >
            OK
          </Button>
        </Alert>
      )}
      {(!state.data || state.error) && (
        <ResourceStatus
          state={state}
          retry={() => void refresh()}
          label="Questions"
        />
      )}
      {current ? (
        <DecisionCard
          key={current.id}
          decision={current}
          client={client}
          session={session}
          onSnoozed={() => void refresh()}
          snoozing={snoozes(current.id)}
          threadLink
          today
          active
          popover
        />
      ) : (
        state.data &&
        !state.error && (
          <div className="today-empty">
            <p className="body">
              {closureNote(state.data.nextCheckInAt, Date.now())}
            </p>
          </div>
        )
      )}
      {others.length > 0 && (
        <section className="popover-others" aria-label="Also waiting">
          <ul className="today-rows">
            {others.map((decision) => (
              <TodayRow
                key={decision.id}
                item={{ kind: "decision", id: decision.id, decision }}
                href={`/today/${decision.id}`}
                current={false}
                unconfirmed={pending.of(decision.id)?.phase === "unconfirmed"}
                onFollow={(event) => {
                  event.preventDefault();
                  setPicked(decision.id);
                }}
              />
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}

const lostNote = (decision: AssistantDecision) =>
  plainText(
    settledElsewhereNote(decision),
    Object.values(decision.answers ?? {}).map(({ text }) => text),
  );
