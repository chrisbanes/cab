import { LogOut, Menu } from "lucide-react";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { type Session, sessionSchema } from "../../server/contracts.js";
import { Changes } from "./changes.js";
import { AssistantClient } from "./assistant-api.js";
import { lenient } from "../../server/lenient.js";
import { Automations, WatchCreate, WatchDetail } from "./automations.js";
import { Button } from "./components.js";
import { Navigation, TabBar } from "./navigation.js";
import { Notifications } from "./notifications.js";
import { signOutBlockedNote } from "./decision-presentation.js";
import {
  actionPrefix,
  storedActions,
  usePendingActions,
} from "./pending-actions.js";
import { useLooks } from "./looks.js";
import { keepMacMode, macMode, onMac, tellMac } from "./mac-app.js";
import { MacCommands } from "./mac-commands.js";
import { Popover, PopoverFrame } from "./mac-popover.js";
import { Settings } from "./settings.js";
import { ThreadComposer } from "./thread-composer.js";
import { ThreadInbox } from "./thread-inbox.js";
import { ThreadWorkspace } from "./thread-workspace.js";
import { Today, TodayReadProvider, WaitingSign } from "./today.js";
import { Alert } from "./ui/alert.js";
import cabSign from "./assets/cab-sign.svg";

const threadPath = /^\/threads\/([0-9a-f-]{36})$/;
const viewPath = /^\/(today|tasks)(?:\/([0-9a-f-]{36}))?$/;
const watchPath = /^\/automations\/([0-9a-f-]{36})$/;

/** An unmodified primary click; other clicks keep the browser's own link behaviour. */
const isPlainClick = (event: MouseEvent) =>
  event.button === 0 &&
  !event.ctrlKey &&
  !event.metaKey &&
  !event.shiftKey &&
  !event.altKey;

/** How long a session read, sign-in or sign-out may take before the app gives up on it. */
const sessionRequestTimeoutMs = 10_000;

/**
 * Runs `request` with a signal aborted once the session request timeout passes, so a request
 * that never settles, body included, still fails. A timer, so a test's clock can drive it.
 */
async function bounded<T>(
  request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), sessionRequestTimeoutMs);
  try {
    return await request(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

function readSession(): Promise<Session> {
  return bounded(async (signal) => {
    const response = await fetch("/api/session", {
      credentials: "same-origin",
      signal,
    });
    if (!response.ok) throw new Error("Session unavailable");
    return lenient(sessionSchema).parse(await response.json());
  });
}

/**
 * The current address, kept in step with history; links within the app navigate in place.
 * `visit` counts navigations, so following a link to the current address is seen too.
 */
function useLocation() {
  const [location, setLocation] = useState(() => ({
    pathname: window.location.pathname,
    search: window.location.search,
    visit: 0,
  }));
  /** `replace` keeps the history entry and the scroll position: the page itself moved on. */
  const navigate = useCallback((href: string, replace = false) => {
    window.history[replace ? "replaceState" : "pushState"](null, "", href);
    setLocation((current) => ({
      pathname: window.location.pathname,
      search: window.location.search,
      visit: current.visit + 1,
    }));
    if (!replace) window.scrollTo(0, 0);
  }, []);
  useEffect(() => {
    const popped = () =>
      setLocation((current) => ({
        pathname: window.location.pathname,
        search: window.location.search,
        visit: current.visit + 1,
      }));
    const clicked = (event: MouseEvent) => {
      const link = (event.target as Element | null)?.closest?.("a[href]");
      if (
        !(link instanceof HTMLAnchorElement) ||
        !isPlainClick(event) ||
        event.defaultPrevented ||
        link.target ||
        link.origin !== window.location.origin
      )
        return;
      event.preventDefault();
      navigate(link.pathname + link.search);
    };
    window.addEventListener("popstate", popped);
    document.addEventListener("click", clicked);
    return () => {
      window.removeEventListener("popstate", popped);
      document.removeEventListener("click", clicked);
    };
  }, [navigate]);
  return { ...location, navigate };
}

function DocumentTitle({ title }: { title: string }) {
  useEffect(() => {
    document.title = `${title} · cab`;
  }, [title]);
  return null;
}

function SignIn({
  session,
  expired,
  onSignedIn,
  onRefused,
}: {
  session: Session;
  expired: boolean;
  onSignedIn: (session: Session) => void;
  /** Re-reads the session; undefined when it could not be read. */
  onRefused: () => Promise<Session | undefined>;
}) {
  const [password, setPassword] = useState(""),
    [pending, setPending] = useState(false),
    [error, setError] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const errorId = useId();
  useEffect(() => {
    if (error && !pending) input.current?.focus();
  }, [error, pending]);
  /** Whether the password signed in. */
  async function send(csrfToken: string, resend: boolean): Promise<boolean> {
    let forbidden = false;
    try {
      const signedIn = await bounded(async (signal) => {
        const response = await fetch("/api/login", {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
          },
          body: JSON.stringify({ password }),
          signal,
        });
        forbidden = response.status === 403;
        if (!response.ok) throw new Error("Sign-in refused");
        return lenient(sessionSchema).parse(await response.json());
      });
      onSignedIn(signedIn);
      return true;
    } catch {
      // The refusal may mean another tab changed the session: re-read it, and stay pending until
      // then so a quick retry cannot send the stale CSRF token. Only now is the sign-in failed.
      // A sign-in that timed out is refused too; the re-read finds it if the server accepted it.
      const next = await onRefused();
      // Another page replaced the session, and the service refused the old token before it read the
      // password: this one refusal says nothing of the password, so it is sent once more.
      return resend &&
        forbidden &&
        next?.authenticated === false &&
        next.csrfToken !== csrfToken
        ? send(next.csrfToken, false)
        : false;
    }
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    setPending(true);
    setError(false);
    try {
      // One message for every failure: it must not reveal account or lockout detail.
      if (!(await send(session.csrfToken, true))) setError(true);
    } finally {
      setPassword("");
      setPending(false);
    }
  }
  return (
    <main className="login">
      <DocumentTitle title="Sign in" />
      <div className="login-content">
        <img className="brand-sign" src={cabSign} alt="cab" />
        <h1 className="page-heading">Sign in</h1>
        <p className="introduction muted">Your assistant.</p>
        {expired && (
          <Alert className="login-notice">
            <p className="body">Your session ended. Sign in to continue.</p>
          </Alert>
        )}
        <form onSubmit={submit}>
          <label className="field" htmlFor="password">
            <span className="label">Password</span>
            <input
              ref={input}
              id="password"
              type="password"
              autoComplete="current-password"
              value={password}
              disabled={pending}
              aria-invalid={error || undefined}
              aria-describedby={error ? errorId : undefined}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </label>
          {error && (
            <p id={errorId} role="alert" className="body">
              Sign-in failed. Check the password and try again.
            </p>
          )}
          <Button type="submit" disabled={pending}>
            Sign in
          </Button>
        </form>
      </div>
    </main>
  );
}

/**
 * An explicit sign-out forgets every unsent draft and kept request the tab stores; expiry keeps
 * them. `keepActions` keeps pending answers, dismissals and snoozes, for a sign-out abandoned
 * earlier that takes effect later, after new ones were taken.
 */
function forgetDrafts(keepActions = false) {
  try {
    if (!keepActions) {
      sessionStorage.clear();
      return keepMacMode();
    }
    for (const key of Object.keys(sessionStorage))
      if (!key.startsWith(actionPrefix)) sessionStorage.removeItem(key);
  } catch {
    // Storage can be unavailable; there is nothing to forget then.
  }
}

/**
 * Sign out, which first sends every pending answer, dismissal and snooze and waits for each
 * outcome; one that can't be confirmed stops it, saying so, with nothing forgotten.
 */
function SignOut({
  disabled,
  onSignOut,
}: {
  disabled: boolean;
  onSignOut: () => Promise<void>;
}) {
  const pending = usePendingActions();
  const [sending, setSending] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(0);
  const signOut = async () => {
    if (disabled || sending) return;
    setSending(true);
    setUnconfirmed(0);
    try {
      const left = await pending.flush();
      setSending(false);
      if (left > 0) {
        setUnconfirmed(left);
        return;
      }
      await onSignOut();
    } finally {
      setSending(false);
      pending.reopen();
    }
  };
  // The Mac app's menu holds its Sign Out.
  const latest = useRef(signOut);
  latest.current = signOut;
  useEffect(
    () =>
      onMac((message) => {
        if (message.type === "signOut") void latest.current();
      }),
    [],
  );
  return (
    <>
      {macMode !== "window" && (
        <button
          type="button"
          className="nav-link"
          disabled={disabled || sending}
          onClick={signOut}
        >
          <LogOut aria-hidden="true" size={16} />
          Sign out
        </button>
      )}
      {unconfirmed > 0 && (
        <p role="alert" className="body">
          {signOutBlockedNote(unconfirmed)}
        </p>
      )}
    </>
  );
}

/** The assistant web app: sign-in, then Today, Tasks, Threads, New thread, each thread, Automations and Settings. */
export function App() {
  const { pathname, search, visit, navigate } = useLocation();
  const [session, setSession] = useState<Session | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [expired, setExpired] = useState(false);
  // One sign-out at a time: an overlapping one's reply would be taken for a newer sign-in's.
  const [signingOut, setSigningOut] = useState(false);
  const [signOutIncomplete, setSignOutIncomplete] = useState(false);
  const [threadTitle, setThreadTitle] = useState<string | null>(null);
  // Below 1100px the navigation, alerts setup and Sign out sit in the header's menu.
  const [menuOpen, setMenuOpen] = useState(false);
  const menu = useRef<HTMLElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: closes on each navigation.
  useEffect(() => setMenuOpen(false), [pathname, visit]);
  useEffect(() => {
    if (!menuOpen) return;
    const outside = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [menuOpen]);
  // Each sign-in starts a new generation: a 401 from an earlier one must not end the current,
  // and reads of an earlier one are discarded.
  const generation = useRef(0);
  const [signedInGeneration, setSignedInGeneration] = useState(0);
  // The generation whose expiry was handled, so it is handled once.
  const expiredGeneration = useRef<number | null>(null);
  // The generation a sign-out did not complete for: if it ends later, the abandoned sign-out
  // took effect, so the workspace goes as for a completed one.
  const abandonedGeneration = useRef<number | null>(null);
  // The session the app was last signed in with, kept while signed out so the thread workspace
  // stays as it was under the sign-in form; signing out discards it.
  const [kept, setKept] = useState<Session | null>(null);
  const refocus = useRef<Element | null>(null);
  /** Every path to a session goes through here; an authenticated one starts a generation. */
  const signedIn = useCallback((next: Session) => {
    if (next.authenticated) {
      generation.current++;
      setSignedInGeneration(generation.current);
      setExpired(false);
      setSignOutIncomplete(false);
      setKept(next);
    }
    setSession(next);
  }, []);
  useEffect(() => {
    if (!session?.authenticated) return;
    const element = refocus.current;
    refocus.current = null;
    if (!element) return;
    // The element that had focus, or the thread's heading when it is gone.
    const target =
      element instanceof HTMLElement && element.isConnected
        ? element
        : document.querySelector<HTMLElement>(".thread-workspace h1");
    target?.focus({ preventScroll: true });
  }, [session]);
  /** Whether the sign-in generation seen now is still the current one. */
  const scope = useCallback(() => {
    const captured = generation.current;
    return () => captured === generation.current;
  }, []);
  // The tail of the session reads. One at a time: a read still in flight when the sign-in form
  // shows could land after the sign-in, and its cookie would replace the one the sign-in set.
  const reads = useRef<Promise<unknown>>(Promise.resolve());
  /** Reads the session after any read in flight; a read from an earlier generation is dropped. */
  const reload = useCallback(() => {
    const current = scope();
    const read = reads.current.then(readSession).then(
      (next) => {
        if (!current()) return undefined;
        signedIn(next);
        return next;
      },
      () => {
        if (current()) setUnavailable(true);
        return undefined;
      },
    );
    reads.current = read;
    return read;
  }, [scope, signedIn]);
  const load = useCallback(() => {
    setUnavailable(false);
    reload();
  }, [reload]);
  useEffect(load, [load]);
  const client = useMemo(
    () =>
      new AssistantClient(
        fetch,
        () => {
          if (expiredGeneration.current === generation.current) return;
          expiredGeneration.current = generation.current;
          if (abandonedGeneration.current === generation.current) {
            generation.current++;
            forgetDrafts(true);
            setKept(null);
            setSession(null);
            load();
            return;
          }
          refocus.current = document.activeElement;
          setExpired(true);
          setSession(null);
          setUnavailable(false);
          reload();
        },
        scope,
      ),
    [load, reload, scope],
  );
  // The Mac app's window and popover share one session: what one learns of it, the other checks.
  const signedOut = !session?.authenticated;
  useEffect(
    () =>
      onMac(({ type }) => {
        if (type === "signedOut") {
          generation.current++;
          forgetDrafts();
          setKept(null);
          setSession(null);
          load();
        } else if (signedOut && (type === "shown" || type === "session")) {
          load();
          if (type === "shown") document.getElementById("password")?.focus();
        }
      }),
    [signedOut, load],
  );
  const known = session?.authenticated ?? null;
  useEffect(() => {
    if (known !== null) tellMac({ type: "session", signedIn: known });
  }, [known]);
  // Nobody may be looking at the Mac app to press Try again.
  useEffect(() => {
    if (!macMode || !unavailable) return;
    const timer = setTimeout(load, 5000);
    return () => clearTimeout(timer);
  }, [unavailable, load]);
  useLooks(
    client,
    session?.authenticated ? session.csrfToken : null,
    pathname,
    visit,
  );
  const gate = !session ? (
    <main className="login">
      <div className="login-content">
        {unavailable ? (
          <>
            <p role="alert" className="body">
              Sign-in service unavailable.
            </p>
            <Button onClick={load}>Try again</Button>
          </>
        ) : (
          <p role="status" className="body">
            Loading sign-in…
          </p>
        )}
      </div>
    </main>
  ) : !session.authenticated ? (
    <SignIn
      session={session}
      expired={expired}
      // The address when the sign-in settles, not when it was sent: the operator may have moved.
      onSignedIn={(next) => {
        signedIn(next);
        if (window.location.pathname === "/login") navigate("/today");
      }}
      onRefused={async () => {
        const next = await reload();
        if (next?.authenticated && window.location.pathname === "/login")
          navigate("/today");
        return next;
      }}
    />
  ) : null;
  const active = session?.authenticated ? session : kept;
  // Before a sign-in nothing here can send, but this tab may hold what a reload left unconfirmed.
  const holding = !active;
  useEffect(
    () =>
      holding
        ? onMac(({ type }) => {
            if (type === "settle")
              tellMac({ type: "settled", sent: storedActions().length === 0 });
          })
        : undefined,
    [holding],
  );
  if (macMode === "popover")
    return (
      <PopoverFrame>
        <DocumentTitle title="Questions" />
        {active ? (
          <Changes session={gate ? null : active.csrfToken}>
            <TodayReadProvider
              client={client}
              scope={gate ? null : active.csrfToken}
            >
              <MacCommands
                client={client}
                navigate={navigate}
                path={null}
                title="Questions"
              />
              {gate ?? <Popover client={client} session={active} />}
            </TodayReadProvider>
          </Changes>
        ) : (
          gate
        )}
      </PopoverFrame>
    );
  if (!active) return gate;
  const thread = threadPath.exec(pathname)?.[1];
  const watch = watchPath.exec(pathname)?.[1];
  const [, view, addressed = null] = viewPath.exec(pathname) ?? [];
  const repository = new URLSearchParams(search).get("repository");
  const page =
    pathname === "/" || pathname === "/login"
      ? "today"
      : view === "today" || view === "tasks"
        ? view
        : pathname === "/threads"
          ? "threads"
          : pathname === "/threads/archived"
            ? "archived"
            : pathname === "/threads/snoozed"
              ? "snoozed"
              : pathname === "/threads/new"
                ? "new"
                : thread
                  ? "thread"
                  : pathname === "/automations"
                    ? "automations"
                    : pathname === "/automations/new"
                      ? "watch-new"
                      : watch
                        ? "watch"
                        : pathname === "/settings"
                          ? "settings"
                          : "missing";
  const title =
    page === "today"
      ? "Today"
      : page === "tasks"
        ? "Tasks"
        : page === "threads"
          ? "Threads"
          : page === "archived"
            ? "Archived threads"
            : page === "snoozed"
              ? "Snoozed threads"
              : page === "new"
                ? "New thread"
                : page === "thread"
                  ? (threadTitle ?? "Thread")
                  : page === "automations"
                    ? "Automations"
                    : page === "watch-new"
                      ? "New watch"
                      : page === "watch"
                        ? "Watch"
                        : page === "settings"
                          ? "Settings"
                          : "Page not found";
  const todayView = page === "today" || page === "tasks" ? page : null;
  const signOutControl = (
    <>
      <SignOut
        disabled={signingOut}
        onSignOut={async () => {
          const current = scope();
          setSigningOut(true);
          setSignOutIncomplete(false);
          try {
            const ok = await bounded((signal) =>
              fetch("/api/logout", {
                method: "POST",
                credentials: "same-origin",
                headers: {
                  "content-type": "application/json",
                  "x-csrf-token": active.csrfToken,
                },
                body: "{}",
                signal,
              }),
            ).then(
              (response) => response.ok,
              () => false,
            );
            // A sign-in made while the sign-out was pending is newer: it stays.
            if (!current()) return;
            // Only a read can say whether an unconfirmed sign-out took effect, but not
            // while an ended session's form is showing: a sign-in there could lose its
            // cookie to the read.
            if (!ok && expiredGeneration.current !== generation.current) {
              // A 401 meanwhile must not queue a second read: every exit below moves the
              // generation, so the mark cannot outlive it.
              expiredGeneration.current = generation.current;
              const next = await reload();
              if (next?.authenticated) {
                abandonedGeneration.current = generation.current;
                setSignOutIncomplete(true);
                return;
              }
              // Signed out, or unreadable: as for a completed sign-out.
              if (!current()) return;
              generation.current++;
              forgetDrafts();
              tellMac({ type: "signedOut" });
              setKept(null);
              if (!next) setSession(null);
              return;
            }
            generation.current++;
            forgetDrafts();
            tellMac({ type: "signedOut" });
            setKept(null);
            setSession(null);
            load();
          } finally {
            // Held until the re-read settles, so a second sign-out cannot overlap it.
            setSigningOut(false);
          }
        }}
      />
      {signOutIncomplete && (
        <p role="alert" className="body">
          Couldn't sign out. You're still signed in. Try again.
        </p>
      )}
    </>
  );
  return (
    <Changes session={session?.authenticated ? session.csrfToken : null}>
      <TodayReadProvider
        client={client}
        scope={session?.authenticated ? session.csrfToken : null}
      >
        {gate && <div className="signed-out">{gate}</div>}
        <div
          className="shell"
          inert={!!gate}
          data-signed-out={gate ? "" : undefined}
          data-mac={macMode ? "" : undefined}
        >
          {/* The tab names a thread page without its message. */}
          {!gate && (
            <DocumentTitle title={page === "thread" ? "Thread" : title} />
          )}
          {/* Signed out, only the thread workspace stays, at the same place in the tree. */}
          {!gate && macMode && (
            <div className="mac-notice">{signOutControl}</div>
          )}
          {/* Stays under the sign-in form: an action the ended session refused is still held. */}
          {macMode && (
            <MacCommands
              client={client}
              navigate={navigate}
              path={pathname + search}
              title={title}
            />
          )}
          {!gate && !macMode && (
            <nav
              ref={menu}
              className="shell-nav"
              aria-label="Main"
              onKeyDown={(event) => {
                if (
                  event.key !== "Escape" ||
                  event.defaultPrevented ||
                  !menuOpen
                )
                  return;
                // Closing the menu is all Escape does: no Undo as well.
                event.preventDefault();
                setMenuOpen(false);
                menu.current
                  ?.querySelector<HTMLElement>(".shell-menu-button")
                  ?.focus();
              }}
            >
              <WaitingSign />
              {/* Settings shows its own alerts controls: one per page. */}
              {page !== "settings" && (
                <Notifications client={client} session={active} bell />
              )}
              {/* A phone's open Today question puts Back, Snooze and "⋯" here in place of the menu. */}
              <div id="shell-question" className="shell-question" />
              <Button
                type="button"
                variant="secondary"
                className="shell-menu-button"
                aria-expanded={menuOpen}
                aria-controls="shell-menu"
                onClick={() => setMenuOpen(!menuOpen)}
              >
                <Menu aria-hidden="true" size={18} />
                Menu
              </Button>
              <div
                id="shell-menu"
                className="shell-menu"
                data-open={menuOpen || undefined}
              >
                <Navigation
                  pathname={pathname}
                  view={todayView}
                  repository={repository}
                >
                  {signOutControl}
                </Navigation>
              </div>
            </nav>
          )}
          {page === "threads" || page === "thread" ? (
            <ThreadWorkspace
              client={client}
              session={active}
              generation={signedInGeneration}
              signedIn={!gate}
              threadId={thread ?? null}
              search={search}
              visit={visit}
              title={threadTitle}
              onTitle={setThreadTitle}
            />
          ) : gate ? null : (
            <main className={todayView ? "page today-page" : "page"}>
              {/* Today's and Tasks' headings top their lists. */}
              {!todayView && <h1 className="page-heading">{title}</h1>}
              {todayView ? (
                <Today
                  client={client}
                  session={active}
                  view={todayView}
                  addressed={addressed}
                  repository={repository}
                  navigate={navigate}
                />
              ) : page === "archived" || page === "snoozed" ? (
                <ThreadInbox client={client} session={active} view={page} />
              ) : page === "new" ? (
                <ThreadComposer
                  key={active.csrfToken}
                  client={client}
                  session={active}
                  onStarted={(started) => navigate(`/threads/${started.id}`)}
                />
              ) : page === "automations" ? (
                <Automations
                  client={client}
                  session={active}
                  onImported={(id) => navigate(`/automations/${id}`)}
                />
              ) : page === "watch-new" ? (
                <WatchCreate
                  key={`${active.csrfToken}:${search}`}
                  client={client}
                  session={active}
                  threadId={new URLSearchParams(search).get("thread")}
                  onCreated={(id) => navigate(`/automations/${id}`)}
                />
              ) : page === "watch" && watch ? (
                <WatchDetail
                  key={`${active.csrfToken}:${watch}`}
                  client={client}
                  session={active}
                  watchId={watch}
                />
              ) : page === "settings" ? (
                <Settings client={client} session={active} />
              ) : (
                <p className="body">
                  Nothing is at this address. Go to <a href="/today">Today</a>.
                </p>
              )}
            </main>
          )}
          {!gate && !macMode && (
            <TabBar
              pathname={pathname}
              view={todayView}
              inThread={page === "thread"}
            />
          )}
        </div>
      </TodayReadProvider>
    </Changes>
  );
}
