import { purgeProposalRecovery } from "./instruction-proposal-model.js";
import { randomUUID } from "./browser-crypto.js";
import { visibleProjects } from "./project-lifecycle-model.js";
import { Inbox, InboxState, loadInbox, type InboxHeader } from "./inbox.js";
import { InboxTaskTab } from "./inbox-home.js";
import { inboxTabOf, legacyHomeUrl } from "./inbox-tabs.js";
import { inboxSummaryOf } from "./request-presentation.js";
import { useMediaQuery } from "./use-media-query.js";
import { CommandSends, CommandSendsContext } from "./command-send.js";
import { QuestionResponseStates } from "./question-response-state.js";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useId,
  useMemo,
  useReducer,
  useState,
  useRef,
  type ReactNode,
} from "react";
import {
  CalendarCheck,
  Check,
  CirclePause,
  Folder,
  InboxIcon,
  ListChecks,
  LogOut,
  MessageSquarePlus,
  MessagesSquare,
  Plus,
  Search as SearchIcon,
  Settings,
} from "lucide-react";
import {
  workspaceSchema,
  type Session,
  type TaskListSummary,
  type Workspace,
} from "../../src/operator/contracts.js";
import {
  projectLabel,
  workspaceLabels,
} from "../../src/operator/project-labels.js";
import { ClientError, OperatorClient } from "./api.js";
import { useOperatorResource, type ResourceState } from "./resource.js";
import {
  ActionLink,
  Button,
  ResourceStatus,
  MobileNavigation,
  BrandMark,
  NavigationRow,
  PageHeader,
  ProjectName,
  TopBar,
} from "./components.js";
import { ActionOutcome } from "./action-feedback.js";
import { notificationOpenPath } from "./notifications-model.js";
import { migrateLegacyPush } from "./notifications.js";
import { Alert } from "./ui/alert.js";
import {
  filterTasks,
  isActiveColumn,
  loadTaskList,
  taskColumn,
  taskFiltersForPath,
  taskRouteSubtitle,
} from "./tasks.js";
import { useDraftReleases } from "./composer-drafting.js";
import { TaskComposer } from "./task-composer.js";
import { AssistantClient } from "./assistant-api.js";
import { ThreadComposer } from "./thread-composer.js";
import { ThreadInbox } from "./thread-inbox.js";
import { ThreadView } from "./thread-view.js";
import { Today } from "./today.js";
import { AssignmentRecovery } from "./recovery.js";
import { unavailableAlert } from "./execution-runtime.js";
import { ConfigurationDrafts } from "./settings-state.js";
import { purgeSessionStates } from "./settings.js";
import { ProjectSetup, type SetupHeader } from "./project-setup.js";
import { SettingsLayout, SettingsSectionPage } from "./settings-index.js";
import {
  isSettingsRoute,
  landingTargetId,
  legacySettingsUrl,
  readerInput,
  sectionForPath,
  settingsLanding,
  settingsSectionHref,
} from "./settings-sections.js";
import { ProfileConfiguration, ProfileCreate } from "./profile-config.js";
import { ProjectConfiguration } from "./project-config.js";
import { settingsHeader } from "./settings-view.js";
import { Search, SearchState } from "./search.js";
import { TaskWorkspace } from "./task-workspace.js";
import { TaskHeaderActions, type TaskHeaderReport } from "./task-header.js";
import { TaskWorkspaceStates } from "./task-workspace-state.js";
import { TaskViews } from "./task-views.js";
import { Login, SignInBootstrap } from "./sign-in.js";
import { NotFound, notFoundSubtitle } from "./not-found.js";
import { AccountMenu, OPERATOR_LABEL, THEME_OPTIONS } from "./account-menu.js";
import { setTheme, THEME_CHOICES, useTheme } from "./theme.js";
import {
  configureGettingStarted,
  GETTING_STARTED_DRAFT,
  GettingStarted,
} from "./getting-started.js";
function RouteLink({
  href,
  current,
  navigate,
  icon,
  row,
  trailing,
  className,
  describedBy,
  title,
  children,
}: {
  href: string;
  /** `true` marks the current page; `"true"` marks a related current item (project settings). */
  current: boolean | "true";
  navigate: (path: string) => void;
  icon: ReactNode;
  row: boolean;
  trailing?: ReactNode;
  className?: string;
  describedBy?: string;
  title?: string | undefined;
  children: ReactNode;
}) {
  return (
    <a
      className={`nav-link${row ? " nav-row" : ""}${className ? ` ${className}` : ""}`}
      href={href}
      aria-current={current === true ? "page" : current || undefined}
      aria-describedby={describedBy}
      title={title}
      onClick={(e) => {
        if (
          e.button === 0 &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.shiftKey &&
          !e.altKey
        ) {
          e.preventDefault();
          navigate(href);
        }
      }}
    >
      {row ? (
        <NavigationRow icon={icon} title={children} trailing={trailing} />
      ) : (
        <>
          {icon}
          <span className="nav-label">
            <span>{children}</span>
          </span>
          {trailing}
        </>
      )}
    </a>
  );
}
const navIcon = { "aria-hidden": true, className: "nav-icon" } as const;
function ProjectNavigation({
  workspace,
  path,
  navigate,
  inboxCount,
  tasks,
  row,
}: {
  workspace: Workspace | null;
  path: string;
  navigate: (path: string) => void;
  inboxCount: number | null;
  tasks: TaskListSummary[] | undefined;
  row: boolean;
}) {
  const countId = useId();
  const labels = workspaceLabels(workspace);
  const pathname = path.split(/[?#]/)[0] ?? "";
  const link = (
    href: string,
    current: boolean | "true",
    icon: ReactNode,
    label: ReactNode,
    extra: {
      trailing?: ReactNode;
      className?: string;
      describedBy?: string;
      title?: string | undefined;
    } = {},
  ) => (
    <RouteLink
      href={href}
      current={current}
      navigate={navigate}
      icon={icon}
      row={row}
      {...extra}
    >
      {label}
    </RouteLink>
  );
  return (
    <nav aria-label="Operator navigation">
      {link(
        "/inbox",
        pathname === "/inbox",
        <InboxIcon {...navIcon} />,
        "Inbox",
        inboxCount === null
          ? {}
          : {
              describedBy: countId,
              trailing: (
                <>
                  <span className="nav-count metadata" aria-hidden="true">
                    {inboxCount}
                  </span>
                  <span id={countId} hidden>
                    {inboxCount} unresolved
                  </span>
                </>
              ),
            },
      )}
      {link(
        "/today",
        pathname === "/today",
        <CalendarCheck {...navIcon} />,
        "Today",
      )}
      {link(
        "/threads",
        pathname === "/threads",
        <MessagesSquare {...navIcon} />,
        "Threads",
      )}
      {link(
        "/threads/new",
        pathname === "/threads/new",
        <MessageSquarePlus {...navIcon} />,
        "New thread",
      )}
      {/* The sidebar's Search work field is the desktop entry; the drawer hides it, so it keeps this row. */}
      {row &&
        link(
          "/search",
          pathname === "/search",
          <SearchIcon {...navIcon} />,
          "Search",
        )}
      <h2 className="nav-heading">Projects</h2>
      {visibleProjects(workspace?.data.projects ?? []).map((p) =>
        link(
          `/projects/${p.id}`,
          pathname === `/projects/${p.id}` ||
            (pathname === `/projects/${p.id}/settings` && "true"),
          <Folder {...navIcon} />,
          <ProjectName label={projectLabel(labels, p.id, p.name)} id={p.id} />,
          {
            className: "nav-project",
            title: projectLabel(labels, p.id, p.name).name ?? undefined,
            trailing: p.paused ? (
              <span className="nav-count metadata">
                <CirclePause aria-hidden="true" className="nav-icon" />
                Paused
              </span>
            ) : tasks ? (
              <span className="nav-count metadata">
                {
                  tasks.filter(
                    (t) =>
                      t.project.id === p.id && isActiveColumn(taskColumn(t)),
                  ).length
                }{" "}
                active
              </span>
            ) : undefined,
          },
        ),
      )}
      {link(
        "/settings/projects/new",
        pathname === "/settings/projects/new",
        <Plus {...navIcon} />,
        "New project",
      )}
    </nav>
  );
}
/** Sidebar Search work field: opens the retained-record search; ⌘K / Ctrl+K focuses it (or Search's field). */
function SearchWorkField({
  navigate,
  current,
}: {
  navigate: (path: string) => void;
  current: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const go = useRef(navigate);
  go.current = navigate;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "k") return;
      e.preventDefault();
      // The drawer layouts hide this field, so the shortcut opens the Search page's field instead.
      if (input.current?.checkVisibility()) return input.current.focus();
      if (location.pathname !== "/search") go.current("/search");
      requestAnimationFrame(() =>
        document.getElementById("retained-query")?.focus(),
      );
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);
  return (
    <search>
      <form
        className="search-work"
        data-current={current || undefined}
        aria-current={current ? "page" : undefined}
        onSubmit={(e) => {
          e.preventDefault();
          const query = input.current?.value.trim();
          navigate(
            query ? `/search?query=${encodeURIComponent(query)}` : "/search",
          );
        }}
      >
        <SearchIcon {...navIcon} />
        <input
          ref={input}
          type="search"
          name="query"
          aria-label="Search work"
          aria-keyshortcuts="Meta+K Control+K"
          placeholder="Search work"
          maxLength={256}
          className="body"
        />
        <span className="kbd identifier" aria-hidden="true">
          ⌘K
        </span>
      </form>
    </search>
  );
}
/**
 * Sidebar capacity meter. shortcut: reads global turn usage from the task list (every summary
 * carries the same global figures), so it is absent with no tasks; read the runtime capacity
 * directly if the shell needs it on an empty installation.
 */
function CapacityMeter({ tasks }: { tasks: TaskListSummary[] | undefined }) {
  const capacity = tasks?.[0]?.capacity;
  if (!capacity) return null;
  const { globalUsage: used, globalLimit: limit } = capacity;
  return (
    <div className="capacity-meter">
      <p className="metadata">
        <span className="muted">Running turns</span>{" "}
        <span className="identifier">
          {used}/{limit}
        </span>
      </p>
      <meter
        min={0}
        max={Math.max(limit, 1)}
        value={Math.min(used, limit)}
        aria-label={`Running turns: ${used} of ${limit}`}
      />
    </div>
  );
}
/** Connection status from the shell's workspace read: delayed keeps the last data, disconnected has none. */
function connectionOf(state: ResourceState<unknown>) {
  if (state.status === "error")
    return { tone: "error", label: "Disconnected" } as const;
  if (state.status === "stale" && state.error)
    return { tone: "warning", label: "Updates delayed" } as const;
  // Only a completed read claims a connection; before the first one, show nothing.
  return state.data ? ({ tone: "success", label: "Connected" } as const) : null;
}
/** Phone drawer account group: always visible rows, since no popup is nested in the Sheet. */
function AccountRows({
  path,
  navigate,
  pending,
  onSignOut,
  gettingStartedDismissed,
  onShowGettingStarted,
}: {
  path: string;
  navigate: (path: string) => void;
  pending: boolean;
  onSignOut: () => void;
  gettingStartedDismissed: boolean | null;
  onShowGettingStarted: () => void;
}) {
  const pathname = path.split(/[?#]/)[0];
  const theme = useTheme();
  return (
    <section className="account-rows" aria-label="Account">
      <p className="metadata muted">Signed in as {OPERATOR_LABEL}</p>
      <RouteLink
        href="/settings"
        current={isSettingsRoute(pathname ?? "") && "true"}
        navigate={navigate}
        icon={<Settings {...navIcon} />}
        row
      >
        Settings
      </RouteLink>
      {gettingStartedDismissed === false && (
        <RouteLink
          href="/getting-started"
          current={pathname === "/getting-started"}
          navigate={navigate}
          icon={<ListChecks {...navIcon} />}
          row
        >
          Getting started
        </RouteLink>
      )}
      {gettingStartedDismissed && (
        <Button variant="secondary" onClick={onShowGettingStarted}>
          <ListChecks aria-hidden="true" />
          Show getting started
        </Button>
      )}
      {/* biome-ignore lint/a11y/useSemanticElements: a plain group of pressed buttons, like the List/Board toggle. */}
      <div role="group" aria-label="Theme" className="account-theme">
        {THEME_CHOICES.map((choice) => {
          const { label, icon: Icon } = THEME_OPTIONS[choice];
          return (
            <Button
              key={choice}
              variant="secondary"
              aria-pressed={theme === choice}
              onClick={(event) => {
                // The drawer body closes on any click; keep it open so the result shows.
                event.stopPropagation();
                setTheme(choice);
              }}
            >
              <Icon aria-hidden="true" />
              {label}
              {theme === choice && (
                <Check aria-hidden="true" className="ml-auto" />
              )}
            </Button>
          );
        })}
      </div>
      <Button variant="secondary" disabled={pending} onClick={onSignOut}>
        <LogOut aria-hidden="true" />
        {pending ? "Signing out…" : "Sign out"}
      </Button>
    </section>
  );
}
/** Static parent of a nested route, for the phone Back link. Top-level routes have none. */
function parentRoute(
  pathname: string,
  search: string,
  workspace: Workspace | null,
): { href: string; label: string } | null {
  if (pathname === "/tasks/new") {
    const id = new URLSearchParams(search).get("project");
    return id
      ? {
          href: `/projects/${encodeURIComponent(id)}`,
          label:
            workspace?.data.projects.find((p) => p.id === id)?.name ??
            "Project",
        }
      : { href: "/inbox", label: "Inbox" };
  }
  if (/^\/(?:tasks|threads)\/[^/]+$/.test(pathname))
    return { href: "/inbox", label: "Inbox" };
  if (/^\/assignments\/[^/]+\/recovery$/.test(pathname))
    return { href: settingsSectionHref("runtime"), label: "Runtime" };
  if (
    pathname === "/settings/projects/new" ||
    /^\/projects\/[^/]+\/settings$/.test(pathname)
  )
    return { href: settingsSectionHref("projects"), label: "Projects" };
  if (
    pathname === "/settings/profiles/new" ||
    /^\/profiles\/[^/]+\/settings$/.test(pathname)
  )
    return { href: settingsSectionHref("profiles"), label: "Agents" };
  if (sectionForPath(pathname)) return { href: "/settings", label: "Settings" };
  return null;
}
/** A same-origin root path the client router handles: not another origin, the API or its assets. */
function isInAppHref(href: string | null | undefined): href is string {
  return (
    href?.startsWith("/") === true &&
    !href.startsWith("//") &&
    !/^\/(?:api|assets)(?:[/?#]|$)/.test(href)
  );
}
/**
 * Whether an address matches a client route; mirrors the view chosen in `App` and the
 * service's `shell()` routes. Task ids are not checked here: the task workspace owns its own
 * not-found state for a malformed id.
 */
function knownRoute(pathname: string) {
  const id = "[a-f0-9-]{36}";
  return (
    [
      "/tasks/new",
      "/threads/new",
      "/threads",
      "/today",
      "/inbox",
      "/search",
      "/getting-started",
      "/settings",
      "/settings/projects/new",
      "/settings/profiles/new",
    ].includes(pathname) ||
    sectionForPath(pathname) !== null ||
    /^\/tasks\/[^/]+$/.test(pathname) ||
    new RegExp(`^/projects/${id}$`).test(pathname) ||
    new RegExp(`^/threads/${id}$`).test(pathname) ||
    new RegExp(`^/assignments/${id}/recovery$`).test(pathname) ||
    new RegExp(`^/(?:projects|profiles)/${id}/settings$`).test(pathname)
  );
}
/**
 * Each entry the shell makes or adopts carries the URL it was made for in its own state
 * (`entryUrl`). Browsers may copy `history.state` into a new entry made by a native
 * fragment change, so a saved scroll position in the state proves nothing by itself: only
 * an entry reached at the URL stamped in its state is a traversal to the same entry. The
 * stamp lives in the entry, so there is no in-memory registry to go stale.
 */
const absoluteUrl = (href: string) => new URL(href, location.href).href;
const ownsState = () => {
  const stamp = (history.state as { entryUrl?: unknown } | null)?.entryUrl;
  return typeof stamp === "string" && stamp === location.href;
};
/**
 * The address an in-app link or entry opens: a legacy `/settings#…` address becomes its
 * section page, and the former home and task list become the Inbox, before anything is
 * recorded or mounted for it.
 */
function canonicalHref(href: string) {
  const url = new URL(href, location.href);
  return (
    legacySettingsUrl(url.pathname, url.search, url.hash) ??
    legacyHomeUrl(url.pathname, url.search) ??
    href
  );
}
/** Rewrites the current legacy address in place; true when it did. */
function rewriteLegacyEntry() {
  const next =
    legacySettingsUrl(location.pathname, location.search, location.hash) ??
    legacyHomeUrl(location.pathname, location.search);
  if (next) history.replaceState(history.state, "", next);
  return next !== null;
}
/** Ends a pending Settings restoration; replaced while one is running. */
let stopRestore = () => {};
/** How long a remounted Settings page may take to grow back to its saved position. */
const RESTORE_MS = 5000;
/**
 * Restores a saved position on a Settings section page, which remounts and reads again
 * on Back/Forward: while its content is still loading the page is too short and the
 * position clamps, so it is retried as the page grows, until reached, the reader acts,
 * another navigation starts or `RESTORE_MS` passes.
 */
function restoreAsPageGrows(y: number) {
  stopRestore();
  const observer = new ResizeObserver(() => attempt());
  const timer = setTimeout(() => stop(), RESTORE_MS);
  const stop = () => {
    observer.disconnect();
    clearTimeout(timer);
    for (const e of readerInput)
      removeEventListener(e, stop, { capture: true });
    stopRestore = () => {};
  };
  const attempt = () => {
    scrollTo(0, y);
    if (Math.abs(scrollY - y) < 1) stop();
  };
  stopRestore = stop;
  for (const e of readerInput)
    addEventListener(e, stop, { capture: true, passive: true });
  // Observe `main`, whose content grows as the page's reads arrive.
  observer.observe(document.querySelector("main") ?? document.body);
  attempt();
}
/** Records a new entry for `href` and returns the address it was recorded at. */
function pushAppEntry(href: string, navigationScope: string) {
  stopRestore();
  href = canonicalHref(href);
  const fromSearch = location.pathname === "/search";
  history.pushState(
    {
      origin: location.pathname + location.search,
      workspaceOrigin: fromSearch
        ? history.state?.workspaceOrigin
        : location.pathname + location.search,
      navigationScope,
      navKey: randomUUID(),
      entryUrl: absoluteUrl(href),
      entryIndex: (history.state?.entryIndex ?? 0) + 1,
      workspaceIndex: fromSearch
        ? (history.state?.workspaceIndex ?? 0)
        : (history.state?.entryIndex ?? 0),
    },
    "",
    href,
  );
  return href;
}
/** Names the tab and history entry by route; task and project names stay out of the title. */
function DocumentTitle({ title }: { title: string }) {
  useEffect(() => {
    document.title = `${title} · cab`;
  }, [title]);
  return null;
}

export function App() {
  const drafts = useRef(new ConfigurationDrafts());
  // Re-renders the shell, so the open page re-binds a draft the shell started.
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const acceptedIdentity = useRef<string | null>(null);
  const navigationScope = useRef(randomUUID());
  const clearPrivateNavigation = () => {
    // The fragment names a section on the page, not private state, so it stays.
    const next =
      location.pathname === "/search"
        ? "/search"
        : location.pathname + location.search + location.hash;
    history.replaceState(
      {
        navigationScope: navigationScope.current,
        navKey: randomUUID(),
        entryUrl: absoluteUrl(next),
      },
      "",
      next,
    );
    setPath(next);
  };
  const clientRef = useRef<OperatorClient | null>(null);
  const [session, setSession] = useState<Session | null>(null),
    [bootstrapError, setBootstrapError] = useState(false),
    [bootstrap, setBootstrap] = useState(0),
    // A legacy Settings address is rewritten before any page mounts for it.
    [path, setPath] = useState(() => {
      rewriteLegacyEntry();
      return location.pathname + location.search;
    }),
    [navigationVersion, setNavigationVersion] = useState(0),
    [drawer, setDrawer] = useState(false),
    [logoutPending, setLogoutPending] = useState(false),
    [stillSignedIn, setStillSignedIn] = useState(false),
    [expiredNotice, setExpiredNotice] = useState(false),
    [refreshNonce, setRefreshNonce] = useState(0);
  // Set when a sign-out could not be confirmed; the session re-read that follows settles it.
  const unconfirmedSignOut = useRef(false);
  const searchState = useRef(new Map<string, SearchState>());
  const taskStates = useRef(new TaskWorkspaceStates());
  const commandSends = useRef(new CommandSends());
  const questionStates = useRef(
    new QuestionResponseStates(commandSends.current),
  );
  const inboxState = useRef(new InboxState());
  // biome-ignore lint/correctness/useExhaustiveDependencies: navigation purge uses current browser entry and stable scope ref.
  const expired = useCallback(() => {
    navigationScope.current = randomUUID();
    clearPrivateNavigation();
    clientRef.current?.invalidateAuthentication();
    acceptedIdentity.current = null;
    setLogoutPending(false);
    purgeProposalRecovery();
    drafts.current.purge();
    purgeSessionStates();
    taskStates.current.purge();
    questionStates.current.purge();
    commandSends.current.purge();
    inboxState.current.clear();
    searchState.current.clear();
    setSession(null);
    setExpiredNotice(true);
    setBootstrap((v) => v + 1);
    setDrawer(false);
  }, []);
  const client = useMemo(() => new OperatorClient(fetch, expired), [expired]);
  const assistantClient = useMemo(
    () =>
      new AssistantClient(fetch, expired, () =>
        client.captureAuthenticationScope(),
      ),
    [client, expired],
  );
  const [threadTitle, setThreadTitle] = useState<string | null>(null);
  clientRef.current = client;
  const releaseDraft = useDraftReleases(
    client,
    session?.authenticated ? session.csrfToken : null,
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: browser-entry purge is needed only when accepting this exact current authentication scope.
  const acceptSession = useCallback(
    (next: Session) => {
      const identity = next.authenticated ? next.csrfToken : null;
      if (
        !identity ||
        (acceptedIdentity.current && identity !== acceptedIdentity.current)
      )
        purgeProposalRecovery();
      if (identity !== acceptedIdentity.current) {
        if (!identity && acceptedIdentity.current) {
          navigationScope.current = randomUUID();
          clearPrivateNavigation();
        }
        client.invalidateAuthentication();
        drafts.current.purge();
        purgeSessionStates();
        taskStates.current.purge();
        questionStates.current.purge();
        commandSends.current.purge();
        inboxState.current.clear();
        searchState.current.clear();
        if (
          identity &&
          history.state?.navigationScope &&
          history.state.navigationScope !== navigationScope.current
        )
          clearPrivateNavigation();
        if (identity)
          history.replaceState(
            {
              // Only a state made for this load is adopted; any other starts clean.
              ...(history.state?.navigationScope === navigationScope.current
                ? history.state
                : null),
              navigationScope: navigationScope.current,
              navKey: history.state?.navKey ?? randomUUID(),
              entryUrl: location.href,
            },
            "",
          );
        acceptedIdentity.current = identity;
        setLogoutPending(false);
        setStillSignedIn(false);
      }
      // Signed out is the outcome; only a session that survived needs a word.
      if (unconfirmedSignOut.current) {
        unconfirmedSignOut.current = false;
        setStillSignedIn(next.authenticated);
      }
      if (next.authenticated) setExpiredNotice(false);
      setSession(next);
    },
    [client],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: bootstrap explicitly refreshes the server session after expiry or retry.
  useEffect(() => {
    let active = true;
    setBootstrapError(false);
    const isCurrentScope = client.captureAuthenticationScope();
    client.session().then(
      (s) => {
        if (active && isCurrentScope()) acceptSession(s);
      },
      () => {
        if (active && isCurrentScope()) setBootstrapError(true);
      },
    );
    return () => {
      active = false;
    };
  }, [client, bootstrap, acceptSession]);
  const restoreFocus = useRef<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: current scope ref guards browser Back/Forward entries across authentication expiry.
  useEffect(() => {
    const pop = () => {
      stopRestore();
      rewriteLegacyEntry();
      // An entry reached at a URL it was not recorded for (a fragment changed natively,
      // with the state copied or dropped) is a new entry: it starts clean, so no saved
      // position or focus of another entry can be mistaken for its own.
      const copied = !ownsState();
      if (
        history.state?.navigationScope !== navigationScope.current ||
        copied
      ) {
        clearPrivateNavigation();
        restoreFocus.current = null;
      } else restoreFocus.current = history.state?.focusedHref ?? null;
      setDrawer(false);
      setPath(location.pathname + location.search);
      setNavigationVersion((n) => n + 1);
      const state = history.state as { scrollY?: number } | null;
      const { pathname, hash } = location;
      // Once the page has rendered: a saved position is restored, otherwise the entry
      // starts at the top unless its page lands on a target.
      const navKey = history.state?.navKey;
      requestAnimationFrame(() => {
        // A later navigation in the same frame owns the scroll now.
        if (history.state?.navKey !== navKey) return;
        if (typeof state?.scrollY !== "number") {
          if (!landingTargetId(pathname, hash)) scrollTo(0, 0);
        } else if (sectionForPath(pathname)) restoreAsPageGrows(state.scrollY);
        else scrollTo(0, state.scrollY);
      });
    };
    // A fragment set without a history traversal still gets its section page.
    const hashchange = () => {
      if (rewriteLegacyEntry()) setPath(location.pathname + location.search);
    };
    addEventListener("popstate", pop);
    addEventListener("hashchange", hashchange);
    return () => {
      removeEventListener("popstate", pop);
      removeEventListener("hashchange", hashchange);
    };
  }, []);
  const loader = useCallback(
    (signal: AbortSignal) =>
      client.read("/api/operator/workspace", workspaceSchema, signal),
    [client],
  );
  const workspace = useOperatorResource(
    session?.authenticated ? session.csrfToken : null,
    loader,
  );
  const taskLoader = useCallback(
    (signal: AbortSignal) => loadTaskList(client, signal),
    [client],
  );
  const tasks = useOperatorResource(
    session?.authenticated ? session.csrfToken : null,
    taskLoader,
  );
  const inboxLoader = useCallback(
    (signal: AbortSignal) => loadInbox(client, signal),
    [client],
  );
  // The Inbox route polls its own full read and reports its total, so the shell reads only elsewhere.
  const onInboxRoute = path.split(/[?#]/)[0] === "/inbox",
    // Needs you is the getting-started card until a task starts a turn, unless something
    // already needs the operator or a request is linked; nothing shows before the reads.
    homeReady =
      workspace.state.data?.data.gettingStarted.turnStarted === true ||
      Boolean(
        workspace.state.data &&
          (new URLSearchParams(path.split(/[?#]/)[1] ?? "").has("request") ||
            tasks.state.data?.tasks.some((t) => t.inboxTab === "needs-you")),
      ),
    inboxTab = inboxTabOf(path),
    // Needs you is the request queue, which reads, counts and heads itself.
    inboxQueue = onInboxRoute && homeReady && inboxTab === "needs-you";
  // At the sidebar shell the Inbox queue header owns the heading, summary and Refresh.
  const inboxOwnsHeader = useMediaQuery("(min-width: 1121px)") && inboxQueue;
  // On a phone the header keeps menu, title and count; Refresh moves into the queue's filter row.
  const phoneWidth = useMediaQuery("(max-width: 760px)"),
    inboxPhone = phoneWidth && inboxQueue;
  const [inboxRouteSummary, setInboxRouteSummary] =
    useState<ReturnType<typeof inboxSummaryOf>>(null);
  const [inboxHeader, setInboxHeader] = useState<InboxHeader | null>(null);
  // Project setup reports its latched first-run state and whether the project was created.
  const [setupHeader, setSetupHeader] = useState<SetupHeader | null>(null);
  const [taskHeader, setTaskHeader] = useState<TaskHeaderReport | null>(null);
  const inboxSummary = useOperatorResource(
    session?.authenticated ? session.csrfToken : null,
    inboxLoader,
    !inboxQueue,
  );
  const taskRefresh = useRef(tasks.poll);
  taskRefresh.current = tasks.poll;
  const workspaceRefresh = useRef(workspace.poll);
  workspaceRefresh.current = workspace.poll;
  const inboxScope =
    session?.authenticated && path.split("?")[0] === "/inbox"
      ? session.csrfToken
      : null;
  useEffect(() => {
    if (!inboxScope) return;
    taskRefresh.current();
    const timer = setInterval(() => {
      taskRefresh.current();
      workspaceRefresh.current();
    }, 15000);
    return () => clearInterval(timer);
  }, [inboxScope]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: restore the previous entry focus after its route and asynchronous task content render.
  useEffect(() => {
    const href = restoreFocus.current;
    if (!href) return;
    // Focus already placed, by the page or by the reader, is not taken back.
    if (document.activeElement && document.activeElement !== document.body) {
      restoreFocus.current = null;
      return;
    }
    const target = [
      ...document.querySelectorAll<HTMLAnchorElement>("a[href]"),
    ].find((a) => a.getAttribute("href") === href);
    if (target) {
      target.focus({ preventScroll: true });
      restoreFocus.current = null;
    }
  }, [path, navigationVersion, tasks.state.data, workspace.state.data]);
  useEffect(() => {
    const click = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      const target = e.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest("a"),
        href = anchor?.getAttribute("href");
      if (
        isInAppHref(href) &&
        // A link that asks for a new tab keeps this page as it is.
        anchor?.target !== "_blank" &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey &&
        !e.altKey &&
        e.button === 0
      ) {
        e.preventDefault();
        history.replaceState(
          { ...history.state, scrollY, focusedHref: href },
          "",
        );
        setPath(pushAppEntry(href, navigationScope.current));
        focusHeading.current = true;
        setNavigationVersion((n) => n + 1);
        setDrawer(false);
      }
    };
    document.addEventListener("click", click);
    return () => document.removeEventListener("click", click);
  }, []);
  const addressPath = path.split(/[?#]/)[0] ?? "/inbox";
  // A signed-in visit to /login lands on the Inbox, like the legacy server's redirect.
  const pathname =
    addressPath === "/login" && session?.authenticated ? "/inbox" : addressPath;
  useEffect(() => {
    if (pathname !== addressPath) {
      history.replaceState(
        { ...history.state, entryUrl: absoluteUrl("/inbox") },
        "",
        "/inbox",
      );
      setPath("/inbox");
    }
  }, [pathname, addressPath]);
  // `/settings` is a landing, not a page: once the workspace read answers, the entry is
  // replaced by Readiness before the first turn and Projects otherwise.
  const turnStarted = workspace.state.data?.data.gettingStarted.turnStarted;
  const landingKnown = workspace.state.data !== null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: navigate is recreated each render.
  useEffect(() => {
    if (pathname !== "/settings" || !landingKnown) return;
    navigate(
      `${settingsSectionHref(settingsLanding(turnStarted))}${location.search}`,
      { replace: true },
    );
  }, [pathname, landingKnown, turnStarted]);
  // New navigation to a section page starts at its top with the page heading focused;
  // Back and Forward keep their own restoration.
  const focusHeading = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once the pushed entry renders.
  useEffect(() => {
    if (!focusHeading.current) return;
    focusHeading.current = false;
    if (!sectionForPath(location.pathname)) return;
    const heading = document.querySelector<HTMLElement>("main h1");
    if (!heading) return;
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
    scrollTo(0, 0);
  }, [path, navigationVersion]);
  // Until a task starts a turn the Inbox shows only the getting-started card, so a turn started
  // elsewhere (task page, CLI, another session) is picked up when the Inbox is entered again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-read on entering Home, not on every refresh of the reads it inspects.
  useEffect(() => {
    if (
      pathname === "/inbox" &&
      workspace.state.fetchedAt !== null &&
      workspace.state.data?.data.gettingStarted.turnStarted === false
    ) {
      workspaceRefresh.current();
      taskRefresh.current();
    }
  }, [pathname, navigationVersion]);
  const navigate = (next: string, options?: { replace?: boolean }) => {
    if (options?.replace) {
      // The entry keeps its identity: only its URL, and the stamp that claims it, change.
      history.replaceState(
        { ...history.state, entryUrl: absoluteUrl(next) },
        "",
        next,
      );
      setPath(next);
      return;
    }
    history.replaceState({ ...history.state, scrollY }, "");
    setPath(pushAppEntry(next, navigationScope.current));
    focusHeading.current = true;
    setNavigationVersion((n) => n + 1);
    setDrawer(false);
  };
  const signedIn = session?.authenticated ? session.csrfToken : null;
  // A browser set up before the app moved to the root moves its notifications on sign-in.
  // A layout effect starts the move before a directly opened Notifications page reads
  // this browser's state, so that read waits for it.
  useLayoutEffect(() => {
    if (signedIn) void migrateLegacyPush(client, signedIn);
  }, [client, signedIn]);
  // Registered before the sign-in early returns, so a signed-out tab routes in place too.
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      const path = notificationOpenPath(event, location.origin);
      if (!path) return;
      navigateRef.current(path);
      // Confirms to the worker that this tab routed; without it the worker opens a window.
      event.ports[0]?.postMessage("routed");
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () =>
      navigator.serviceWorker.removeEventListener("message", onMessage);
  }, []);
  if (!session)
    return (
      <SignInBootstrap
        unavailable={bootstrapError}
        retry={() => setBootstrap((v) => v + 1)}
      />
    );
  if (!session.authenticated)
    return (
      <Login
        key={session.csrfToken}
        client={client}
        session={session}
        expired={expiredNotice}
        onSignedIn={(next) => {
          if (pathname === "/login") {
            history.replaceState(null, "", "/inbox");
            setPath("/inbox");
          }
          acceptSession(next);
        }}
      />
    );
  const entryKey = history.state?.navKey ?? path;
  let activeSearch = searchState.current.get(entryKey);
  if (!activeSearch) {
    activeSearch = new SearchState();
    searchState.current.set(entryKey, activeSearch);
  }
  const projectId = pathname.match(/^\/projects\/([a-f0-9-]{36})$/)?.[1];
  const project = workspace.state.data?.data.projects.find(
    (p) => p.id === projectId,
  );
  const unknownRoute = !knownRoute(pathname);
  // A fragment (#source-readiness) is not part of the query.
  const search = path.split("#")[0] ?? "",
    query = search.includes("?") ? search.slice(search.indexOf("?")) : "";
  const settingsPage = unknownRoute
    ? null
    : settingsHeader(
        pathname,
        query,
        workspace.state.data,
        setupHeader?.firstRun,
      );
  const title = settingsPage
    ? settingsPage.title
    : unknownRoute
      ? "Page not found"
      : pathname === "/search"
        ? "Search"
        : pathname === "/getting-started"
          ? "Getting started"
          : pathname === "/threads/new"
            ? "New thread"
            : pathname === "/threads"
              ? "Threads"
              : pathname === "/today"
                ? "Today"
                : /^\/threads\/[^/]+$/.test(pathname)
                  ? (threadTitle ?? "Thread")
                  : /^\/tasks\/[^/]+$/.test(pathname) &&
                      pathname !== "/tasks/new"
                    ? "Item"
                    : pathname === "/tasks/new"
                      ? "Create an item"
                      : pathname === "/inbox"
                        ? "Inbox"
                        : (project?.name ?? "Project");
  const inboxCount =
    (inboxQueue ? inboxRouteSummary : inboxSummaryOf(inboxSummary.state))
      ?.count ?? null;
  // The project page puts its intro and the one primary action in the page header.
  const taskRoute = Boolean(projectId);
  const newTaskHref = `/tasks/new${projectId ? `?project=${encodeURIComponent(projectId)}` : ""}`;
  const taskHeaderFilters = taskFiltersForPath(
    path,
    Boolean(
      history.state?.taskDefaults && history.state.entryUrl === location.href,
    ),
  );
  const headerTasks = tasks.state.data
    ? filterTasks(tasks.state.data.tasks, taskHeaderFilters, projectId)
    : undefined;
  const headerSubtitle = unknownRoute
    ? notFoundSubtitle
    : taskRoute
      ? taskRouteSubtitle(
          headerTasks,
          workspace.state.data?.data ?? null,
          projectId,
        )
      : pathname === "/tasks/new"
        ? "Describe the result you want. The project lead stays accountable."
        : pathname === "/settings/projects/new"
          ? setupHeader?.created
            ? undefined
            : (setupHeader?.firstRun ??
                workspace.state.data?.data.projects.some((p) => !p.builtIn) ===
                  false)
              ? "No projects yet. A project groups items with a lead, instructions and explicit repository access."
              : "Three short steps. Saving creates a paused project; nothing runs until you resume it."
          : settingsPage?.subtitle;
  // The Inbox route refreshes its own list (and so the count) when the workspace read changes.
  const refreshAll = () => {
    workspace.refresh();
    if (!inboxQueue) inboxSummary.refresh();
    if (settingsPage || projectId) setRefreshNonce((n) => n + 1);
  };
  // These pages own a refresh that already re-reads their data, or are create forms with nothing to refresh.
  const ownsRefresh =
    unknownRoute ||
    pathname === "/tasks/new" ||
    pathname === "/settings/projects/new" ||
    pathname === "/settings/profiles/new" ||
    Boolean(projectId) ||
    /^\/(?:tasks|threads)\/[^/]+$/.test(pathname) ||
    (pathname === "/search" &&
      Boolean(new URLSearchParams(query).get("query")));
  const parent = unknownRoute
    ? null
    : parentRoute(pathname, query, workspace.state.data);
  // The Inbox reports its own subtitle, and on a phone its request-detail header.
  const { detail: inboxDetail, subtitle: inboxSubtitle } =
    (inboxQueue && inboxHeader) || {};
  const inboxHeaderProps = inboxDetail
    ? {
        title: inboxDetail.title,
        subtitle: inboxDetail.subtitle,
        back: inboxDetail.back,
        menu: undefined,
        badge: undefined,
        action: inboxDetail.action,
      }
    : inboxSubtitle
      ? { subtitle: inboxSubtitle }
      : {};
  // The task page reports its title, status line, Back and Stop once its read lands.
  const taskReport =
    taskHeader && pathname === `/tasks/${taskHeader.taskId}`
      ? taskHeader
      : null;
  const taskHeaderProps = taskReport
    ? {
        title: taskReport.title,
        subtitle: taskReport.subtitle,
        shortSubtitle: taskReport.subtitle,
        back: taskReport.back,
        desktopBack: true,
        action: (
          <TaskHeaderActions
            report={taskReport}
            client={client}
            session={session}
          />
        ),
      }
    : {};
  async function logout() {
    navigationScope.current = randomUUID();
    clearPrivateNavigation();
    client.invalidateAuthentication();
    acceptedIdentity.current = null;
    const isCurrentScope = client.captureAuthenticationScope();
    purgeProposalRecovery();
    drafts.current.purge();
    purgeSessionStates();
    taskStates.current.purge();
    questionStates.current.purge();
    commandSends.current.purge();
    inboxState.current.clear();
    searchState.current.clear();
    setLogoutPending(true);
    setStillSignedIn(false);
    try {
      await client.logout(session?.csrfToken ?? "");
    } catch (error) {
      if (
        isCurrentScope() &&
        error instanceof ClientError &&
        error.status !== 401
      )
        unconfirmedSignOut.current = true;
    } finally {
      if (isCurrentScope()) {
        setSession(null);
        setDrawer(false);
        setLogoutPending(false);
        setBootstrap((v) => v + 1);
      }
    }
  }
  const gettingStartedMenu = {
    gettingStartedDismissed:
      workspace.state.data?.data.gettingStarted.dismissed ?? null,
    onShowGettingStarted: () => {
      navigate("/getting-started");
      void configureGettingStarted(
        drafts.current.get(GETTING_STARTED_DRAFT, rerender),
        { client, session, onChanged: workspace.refresh },
        false,
      );
    },
  };
  const waitProps = {
    client,
    session,
    drafts: drafts.current,
    workspace: workspace.state.data,
    onChanged: refreshAll,
  };
  const navigation = (row: boolean) => (
    <>
      <ProjectNavigation
        workspace={workspace.state.data}
        path={path}
        navigate={navigate}
        inboxCount={inboxCount}
        tasks={tasks.state.data?.tasks}
        row={row}
      />
      {row ? (
        <AccountRows
          path={path}
          navigate={navigate}
          pending={logoutPending}
          onSignOut={() => void logout()}
          {...gettingStartedMenu}
        />
      ) : (
        <div className="account-footer">
          <CapacityMeter tasks={tasks.state.data?.tasks} />
          <AccountMenu
            key={navigationVersion}
            path={path}
            navigate={navigate}
            pending={logoutPending}
            onSignOut={() => void logout()}
            {...gettingStartedMenu}
          />
        </div>
      )}
    </>
  );
  return (
    <CommandSendsContext.Provider value={commandSends.current}>
      <div className="shell">
        <aside className="sidebar">
          <div className="workspace-header">
            <BrandMark />
            <div>
              <p className="body">cab</p>
              <p className="metadata muted">Personal workspace</p>
            </div>
          </div>
          <SearchWorkField
            navigate={navigate}
            current={pathname === "/search"}
          />
          {navigation(false)}
        </aside>
        <div className="workspace">
          <TopBar
            // Not found marks no current page.
            trail={
              unknownRoute
                ? []
                : settingsPage?.trail.length
                  ? settingsPage.trail
                  : [
                      // The page header's Back links the parent; the crumb only names it.
                      ...(parent ? [{ label: parent.label }] : []),
                      { label: taskReport?.title ?? title },
                    ]
            }
            connection={connectionOf(workspace.state)}
            action={
              unknownRoute ? undefined : (
                <ActionLink variant="primary" href={newTaskHref}>
                  New item
                </ActionLink>
              )
            }
          />
          <DocumentTitle
            title={
              settingsPage?.documentTitle ??
              (project
                ? "Project"
                : /^\/threads\/[0-9a-f-]{36}$/.test(pathname)
                  ? "Thread"
                  : title)
            }
          />
          <main className={inboxQueue ? "page page-inbox" : "page"}>
            {!inboxOwnsHeader && (
              <PageHeader
                title={title}
                subtitle={headerSubtitle}
                plain={unknownRoute || Boolean(settingsPage)}
                {...(settingsPage
                  ? { shortTitle: settingsPage.shortTitle }
                  : {})}
                {...(pathname === "/tasks/new"
                  ? { shortTitle: "New item", compactPhone: true }
                  : {})}
                badge={
                  onInboxRoute && inboxCount !== null
                    ? `${inboxCount} unresolved`
                    : undefined
                }
                {...(parent ? { back: parent } : {})}
                // A Settings section's parent resolves to a section again, so its pages
                // keep the global drawer beside Back.
                {...(!parent || sectionForPath(pathname)
                  ? {
                      menu: (
                        <MobileNavigation
                          open={drawer}
                          onOpenChange={setDrawer}
                        >
                          {navigation(true)}
                        </MobileNavigation>
                      ),
                    }
                  : {})}
                action={
                  // On a phone the home page has no top bar, so its header carries New item.
                  taskRoute || (onInboxRoute && phoneWidth) ? (
                    // The top bar carries New item on desktop; this one serves the drawer shell.
                    <ActionLink
                      variant="primary"
                      href={newTaskHref}
                      className="page-header-new-task"
                    >
                      New item
                    </ActionLink>
                  ) : ownsRefresh || inboxPhone ? undefined : (
                    <Button
                      variant="secondary"
                      onClick={() => {
                        refreshAll();
                        if (pathname === "/inbox") tasks.refresh();
                      }}
                      disabled={workspace.state.pending}
                    >
                      Refresh
                    </Button>
                  )
                }
                {...inboxHeaderProps}
                {...taskHeaderProps}
              />
            )}
            {stillSignedIn && (
              <ActionOutcome
                tone="warning"
                message="We couldn't sign you out. You're still signed in."
              />
            )}
            {workspace.state.data?.data.harnesses
              .filter((h) => h.state === "unavailable")
              .map((h) => (
                <Alert key={h.harness} variant="destructive" role="alert">
                  {unavailableAlert(h)}
                </Alert>
              ))}
            {workspace.state.status !== "fresh" && (
              <ResourceStatus
                state={workspace.state}
                retry={workspace.refresh}
              />
            )}
            {unknownRoute ? (
              <NotFound />
            ) : sectionForPath(pathname) ? (
              <SettingsSectionPage
                key={pathname}
                section={sectionForPath(pathname) ?? "projects"}
                workspaceFailed={workspace.state.status === "error"}
                client={client}
                session={session}
                drafts={drafts.current}
                workspace={workspace.state.data}
                refresh={workspace.refresh}
                refreshNonce={refreshNonce}
              />
            ) : /^\/assignments\/[^/]+\/recovery$/.test(pathname) ? (
              <AssignmentRecovery
                client={client}
                session={session}
                drafts={drafts.current}
                workspace={workspace.state.data}
                refresh={workspace.refresh}
                refreshNonce={refreshNonce}
                assignmentId={pathname.split("/")[2] ?? ""}
              />
            ) : pathname === "/settings" ? (
              // The landing resolves once the workspace answers; a failed read keeps its
              // Retry above and the section links here.
              <SettingsLayout current={null}>
                {workspace.state.status !== "error" && (
                  <p className="body muted" role="status">
                    Loading settings…
                  </p>
                )}
              </SettingsLayout>
            ) : pathname === "/settings/projects/new" ? (
              <ProjectSetup
                // Choosing New project again remounts, so a recorded create starts clean.
                key={navigationVersion}
                client={client}
                session={session}
                drafts={drafts.current}
                workspace={workspace.state.data}
                refresh={workspace.refresh}
                navigate={navigate}
                onHeader={setSetupHeader}
              />
            ) : pathname === "/settings/profiles/new" ? (
              <ProfileCreate
                client={client}
                session={session}
                drafts={drafts.current}
                workspace={workspace.state.data}
                refresh={workspace.refresh}
              />
            ) : /^\/profiles\/[^/]+\/settings$/.test(pathname) ? (
              <ProfileConfiguration
                key={pathname}
                client={client}
                session={session}
                drafts={drafts.current}
                workspace={workspace.state.data}
                refresh={workspace.refresh}
                refreshNonce={refreshNonce}
                profileId={pathname.split("/")[2] ?? ""}
              />
            ) : /^\/projects\/[^/]+\/settings$/.test(pathname) ? (
              <ProjectConfiguration
                key={pathname}
                client={client}
                session={session}
                drafts={drafts.current}
                workspace={workspace.state.data}
                refresh={workspace.refresh}
                refreshNonce={refreshNonce}
                projectId={pathname.split("/")[2] ?? ""}
                query={query}
              />
            ) : pathname === "/tasks/new" ? (
              <TaskComposer
                key={session.csrfToken}
                client={client}
                session={session}
                workspace={workspace.state.data}
                initialProject={
                  new URLSearchParams(path.split("?")[1] ?? "").get(
                    "project",
                  ) ?? ""
                }
                onRecorded={tasks.refresh}
                drafts={drafts.current}
                refresh={workspace.refresh}
                releaseDraft={releaseDraft}
              />
            ) : pathname === "/threads/new" ? (
              <ThreadComposer
                key={session.csrfToken}
                client={assistantClient}
                session={session}
                onStarted={(thread) => navigate(`/threads/${thread.id}`)}
              />
            ) : pathname === "/threads" ? (
              <ThreadInbox client={assistantClient} session={session} />
            ) : pathname === "/today" ? (
              <Today client={assistantClient} session={session} />
            ) : /^\/threads\/[^/]+$/.test(pathname) ? (
              <ThreadView
                key={`${session.csrfToken}:${pathname}${query}`}
                client={assistantClient}
                session={session}
                threadId={pathname.split("/")[2] ?? ""}
                decision={new URLSearchParams(query).get("decision")}
                onTitle={setThreadTitle}
              />
            ) : pathname === "/inbox" && !inboxQueue ? (
              <InboxTaskTab
                tab={inboxTab}
                client={client}
                session={session}
                tasks={tasks.state}
                problems={inboxSummary.state.data?.items ?? []}
                navigate={navigate}
                refresh={tasks.refresh}
                firstRun={<GettingStarted mode="home" {...waitProps} />}
                notices={
                  homeReady && <GettingStarted mode="home" {...waitProps} />
                }
              />
            ) : pathname === "/inbox" ? (
              <Inbox
                tasks={tasks.state.data?.tasks}
                onTasksChanged={tasks.refresh}
                notices={<GettingStarted mode="home" {...waitProps} />}
                client={client}
                session={session}
                path={path}
                navigate={navigate}
                state={inboxState.current}
                questions={questionStates.current}
                observation={workspace.state.data}
                onSummary={setInboxRouteSummary}
                onHeader={setInboxHeader}
                queueRefresh={
                  inboxPhone
                    ? {
                        onRefresh: () => {
                          refreshAll();
                          tasks.refresh();
                        },
                        refreshing: workspace.state.pending,
                      }
                    : undefined
                }
                chrome={
                  inboxOwnsHeader
                    ? {
                        onRefresh: () => {
                          refreshAll();
                          tasks.refresh();
                        },
                        refreshing: workspace.state.pending,
                      }
                    : undefined
                }
              />
            ) : pathname === "/search" ? (
              <Search
                key={`${session.csrfToken}:${entryKey}`}
                client={client}
                session={session}
                workspace={workspace.state.data}
                path={path}
                navigate={navigate}
                onRefresh={refreshAll}
                state={activeSearch}
              />
            ) : /^\/tasks\/[^/]+$/.test(pathname) ? (
              <TaskWorkspace
                key={`${session.csrfToken}:${entryKey}`}
                client={client}
                session={session}
                drafts={drafts.current}
                taskId={pathname.split("/")[2] ?? ""}
                path={path}
                // The task shows its own refresh status; a shell notice above it would move the conversation.
                onRefresh={() => {
                  workspace.poll({ supersede: true });
                  inboxSummary.refresh();
                }}
                workspace={workspace.state.data}
                onHeader={setTaskHeader}
                releaseDraft={releaseDraft}
                questionStates={questionStates.current}
                reviewDrafts={inboxState.current.reviewDrafts}
                state={taskStates.current.forTask(
                  pathname.split("/")[2] ?? "",
                  entryKey,
                )}
              />
            ) : pathname === "/getting-started" ? (
              <GettingStarted mode="page" {...waitProps} />
            ) : (
              <TaskViews
                state={tasks.state}
                requests={inboxSummary.state}
                refresh={() => {
                  tasks.refresh();
                  refreshAll();
                }}
                workspace={workspace.state.data}
                path={path}
                navigate={navigate}
                projectId={projectId ?? ""}
                resume={{
                  ...waitProps,
                  onChanged: () => {
                    tasks.refresh();
                    refreshAll();
                  },
                }}
              />
            )}
          </main>
        </div>
      </div>
    </CommandSendsContext.Provider>
  );
}
