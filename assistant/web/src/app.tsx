import {
  CalendarCheck,
  MessageSquarePlus,
  MessagesSquare,
  Repeat,
} from "lucide-react";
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
import { AssistantClient } from "./assistant-api.js";
import { Automations, WatchCreate, WatchDetail } from "./automations.js";
import { Button } from "./components.js";
import { Notifications } from "./notifications.js";
import { ThreadComposer } from "./thread-composer.js";
import { ThreadInbox } from "./thread-inbox.js";
import { ThreadWorkspace } from "./thread-workspace.js";
import { Today } from "./today.js";
import { Alert } from "./ui/alert.js";

const threadPath = /^\/threads\/([0-9a-f-]{36})$/;
const watchPath = /^\/automations\/([0-9a-f-]{36})$/;

/** An unmodified primary click; other clicks keep the browser's own link behaviour. */
const isPlainClick = (event: MouseEvent) =>
  event.button === 0 &&
  !event.ctrlKey &&
  !event.metaKey &&
  !event.shiftKey &&
  !event.altKey;

async function readSession(): Promise<Session> {
  const response = await fetch("/api/session", { credentials: "same-origin" });
  if (!response.ok) throw new Error("Session unavailable");
  return sessionSchema.parse(await response.json());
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
  const navigate = useCallback((href: string) => {
    window.history.pushState(null, "", href);
    setLocation((current) => ({
      pathname: window.location.pathname,
      search: window.location.search,
      visit: current.visit + 1,
    }));
    window.scrollTo(0, 0);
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
}: {
  session: Session;
  expired: boolean;
  onSignedIn: (session: Session) => void;
}) {
  const [password, setPassword] = useState(""),
    [pending, setPending] = useState(false),
    [error, setError] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const errorId = useId();
  useEffect(() => {
    if (error && !pending) input.current?.focus();
  }, [error, pending]);
  async function submit(event: FormEvent) {
    event.preventDefault();
    setPending(true);
    setError(false);
    try {
      const response = await fetch("/api/login", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": session.csrfToken,
        },
        body: JSON.stringify({ password }),
      });
      if (!response.ok) throw new Error("Sign-in refused");
      onSignedIn(sessionSchema.parse(await response.json()));
    } catch {
      // One message for every failure: it must not reveal account or lockout detail.
      setError(true);
    } finally {
      setPassword("");
      setPending(false);
    }
  }
  return (
    <main className="login">
      <DocumentTitle title="Sign in" />
      <div className="login-content">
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

/** The assistant web app: sign-in, then Today, Threads, New thread, each thread and Automations. */
export function App() {
  const { pathname, search, visit, navigate } = useLocation();
  const [session, setSession] = useState<Session | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [expired, setExpired] = useState(false);
  const [threadTitle, setThreadTitle] = useState<string | null>(null);
  // Each sign-in starts a new generation; a 401 from an earlier one must not end the current.
  const generation = useRef(0);
  // The session the app was last signed in with. When a session ends, the page stays mounted
  // under the sign-in form, so nothing on it remounts: drafts keep their caret, threads their
  // place. Its reads wait for the new sign-in; focus returns to where it was.
  const [kept, setKept] = useState<Session | null>(null);
  const signedOut = useRef<{
    promise: Promise<void>;
    resolve: () => void;
  } | null>(null);
  const refocus = useRef<Element | null>(null);
  useEffect(() => {
    if (!session?.authenticated) return;
    setKept(session);
    const element = refocus.current;
    refocus.current = null;
    if (element instanceof HTMLElement && element.isConnected)
      element.focus({ preventScroll: true });
  }, [session]);
  const load = useCallback(() => {
    setUnavailable(false);
    readSession().then(setSession, () => setUnavailable(true));
  }, []);
  useEffect(load, [load]);
  const client = useMemo(
    () =>
      new AssistantClient(
        fetch,
        () => {
          if (signedOut.current) return;
          let resolve = () => {};
          const promise = new Promise<void>((settle) => {
            resolve = settle;
          });
          signedOut.current = { promise, resolve };
          refocus.current = document.activeElement;
          setExpired(true);
          setSession(null);
          readSession().then(setSession, () => setUnavailable(true));
        },
        () => {
          const captured = generation.current;
          return () => captured === generation.current;
        },
        (signal) => {
          const waiting = signedOut.current;
          if (!waiting) return Promise.resolve();
          return new Promise<void>((resolve, reject) => {
            if (signal?.aborted) return reject(signal.reason);
            signal?.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
            void waiting.promise.then(resolve);
          });
        },
      ),
    [],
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
      onSignedIn={(signedIn) => {
        generation.current++;
        signedOut.current?.resolve();
        signedOut.current = null;
        setExpired(false);
        setSession(signedIn);
        if (pathname === "/login") navigate("/today");
      }}
    />
  ) : null;
  const active = session?.authenticated ? session : kept;
  if (!active) return gate;
  const thread = threadPath.exec(pathname)?.[1];
  const watch = watchPath.exec(pathname)?.[1];
  const page =
    pathname === "/" || pathname === "/login"
      ? "today"
      : pathname === "/today"
        ? "today"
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
                        : "missing";
  const title =
    page === "today"
      ? "Today"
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
                      : "Page not found";
  const nav = [
    { href: "/today", label: "Today", Icon: CalendarCheck },
    { href: "/threads", label: "Threads", Icon: MessagesSquare },
    { href: "/threads/new", label: "New thread", Icon: MessageSquarePlus },
    { href: "/automations", label: "Automations", Icon: Repeat },
  ];
  return (
    <>
      {gate && <div className="signed-out">{gate}</div>}
      <div
        className="shell"
        inert={!!gate}
        data-signed-out={gate ? "" : undefined}
      >
        {/* The tab names a thread page without its message. */}
        {!gate && (
          <DocumentTitle title={page === "thread" ? "Thread" : title} />
        )}
        <nav className="shell-nav" aria-label="Main">
          <span className="wordmark">cab</span>
          <ul>
            {nav.map(({ href, label, Icon }) => (
              <li key={href}>
                <a
                  className="nav-link"
                  href={href}
                  aria-current={pathname === href ? "page" : undefined}
                >
                  <Icon aria-hidden="true" size={16} />
                  {label}
                </a>
              </li>
            ))}
          </ul>
          <Notifications client={client} session={active} />
          <Button
            variant="secondary"
            onClick={async () => {
              await fetch("/api/logout", {
                method: "POST",
                credentials: "same-origin",
                headers: {
                  "content-type": "application/json",
                  "x-csrf-token": active.csrfToken,
                },
                body: "{}",
              }).catch(() => undefined);
              generation.current++;
              setKept(null);
              setSession(null);
              load();
            }}
          >
            Sign out
          </Button>
        </nav>
        {page === "threads" || page === "thread" ? (
          <ThreadWorkspace
            client={client}
            session={active}
            threadId={thread ?? null}
            search={search}
            visit={visit}
            title={threadTitle}
            onTitle={setThreadTitle}
          />
        ) : (
          <main className="page">
            <h1 className="page-heading">{title}</h1>
            {page === "today" ? (
              <Today client={client} session={active} />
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
              <Automations client={client} session={active} />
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
            ) : (
              <p className="body">
                Nothing is at this address. Go to <a href="/today">Today</a>.
              </p>
            )}
          </main>
        )}
      </div>
    </>
  );
}
