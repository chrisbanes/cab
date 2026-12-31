import { Pin, PinOff } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import {
  type AssistantInboxResponse,
  type AssistantSearchResponse,
  assistantSearchQueryLimit,
  type Session,
} from "../../server/contracts.js";
import { ClientError } from "./api.js";
import type { AssistantClient } from "./assistant-api.js";
import { Button, ResourceStatus } from "./components.js";
import { useResource } from "./resource.js";
import { InboxRow } from "./thread-inbox.js";
import { Alert } from "./ui/alert.js";
import { Button as IconButton } from "./ui/button.js";
import { useChanges } from "./changes.js";
import "./assistant.css";

const pollMs = 5000;
/** How long typing pauses before the query is sent. */
const searchDelayMs = 150;

type Result = AssistantSearchResponse["results"][number];

/**
 * A row as the list shows it. Flat today: `parentId` is always null and `expandable` always
 * false, which leaves room for nested threads (#1964).
 */
interface ListRow {
  row: AssistantInboxResponse["rows"][number];
  parentId: string | null;
  expandable: boolean;
  excerpt: string | null;
  parentPath: Result["parentPath"];
}

const flat = (row: ListRow["row"] | Result): ListRow => ({
  row,
  parentId: null,
  expandable: false,
  excerpt: "excerpt" in row ? row.excerpt : null,
  parentPath: "parentPath" in row ? row.parentPath : [],
});

/** Whether `/` would type into the focused element rather than open search. */
const typing = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || !!target.closest("input, textarea, select"));

/**
 * The thread list: a search field, then the pinned Inbox threads, most recently pinned first,
 * and the rest of the Inbox, newest activity first; a query replaces both with its results.
 * Each row links to its thread and pins or unpins it. `/` focuses search, the arrow keys move
 * between rows and Escape clears search and returns to the selected row. `onOpen` hears which
 * row's link was followed, before the app navigates.
 */
export function ThreadList({
  client,
  session,
  generation,
  signedIn,
  selected,
  visit,
  heading,
  onOpen,
}: {
  client: AssistantClient;
  session: Session;
  /** The sign-in its reads belong to: a new one discards them and reads again. */
  generation: number;
  /** Signed out, it reads nothing until signed in again. */
  signedIn: boolean;
  selected: string | null;
  /** Changes with each navigation, which rereads the list. */
  visit: number;
  heading: "h1" | "h2";
  onOpen: (threadId: string) => void;
}) {
  // Each read notes when it started, so a pin answered after it can stand over what it shows.
  const loader = useCallback(
    async (signal: AbortSignal) => {
      const startedAt = Date.now();
      return { startedAt, ...(await client.readInbox(signal)) };
    },
    [client],
  );

  const [query, setQuery] = useState("");
  const q = query.trim();
  const tooLong = Array.from(q).length > assistantSearchQueryLimit;
  // The query is sent once typing pauses; results belong to the query and sign-in they answer.
  const [sent, setSent] = useState("");
  // Signed out, what is typed waits to be sent until signed in again.
  useEffect(() => {
    if (!signedIn) return;
    const timer = setTimeout(() => setSent(tooLong ? "" : q), searchDelayMs);
    return () => clearTimeout(timer);
  }, [q, tooLong, signedIn]);
  const searchLoader = useCallback(
    async (signal: AbortSignal) => {
      const startedAt = Date.now();
      return { startedAt, ...(await client.search(sent, signal)) };
    },
    [client, sent],
  );
  // Signed out, the scopes are held, so nothing new is read until signed in again.
  const held = useRef<{ inbox: string | null; search: string | null }>({
    inbox: null,
    search: null,
  });
  if (signedIn)
    held.current = {
      inbox: `${generation}:inbox`,
      search: sent ? `${generation}:search:${sent}` : null,
    };
  const inbox = useResource(held.current.inbox, loader);
  const found = useResource(held.current.search, searchLoader);
  const searching = q === sent ? found : null;

  // A poll skips a read still in flight, so polling never cancels a slow search; only the read
  // limit ends it.
  const { poll: pollInbox } = inbox;
  const { poll: pollSearch } = found;
  const searchable = !!sent;
  const reread = useCallback(() => {
    void pollInbox();
    if (searchable) void pollSearch();
  }, [pollInbox, pollSearch, searchable]);
  useEffect(() => {
    if (!signedIn) return;
    const timer = setInterval(reread, pollMs);
    return () => clearInterval(timer);
  }, [reread, signedIn]);
  useChanges(reread);
  // What an answer that arrives later reads: the scope shown then, never the one it started in.
  const current = {
    reread,
    refreshInbox: inbox.refresh,
    refreshSearch: found.refresh,
    searchable,
    signedIn,
  };
  const latest = useRef(current);
  latest.current = current;
  const lastVisit = useRef(visit);
  useEffect(() => {
    if (visit === lastVisit.current) return;
    lastVisit.current = visit;
    if (latest.current.signedIn) latest.current.reread();
  }, [visit]);

  // A pin's answer stands over any read that started before it, in the Inbox and in results.
  const [receipts, setReceipts] = useState<
    ReadonlyMap<string, { pinnedAt: number | null; at: number }>
  >(new Map());
  const pinned = <T extends ListRow["row"]>(rows: T[], startedAt: number) =>
    rows.map((row) => {
      const receipt = receipts.get(row.threadId);
      return receipt && receipt.at > startedAt
        ? { ...row, pinnedAt: receipt.pinnedAt }
        : row;
    });
  // Each thread's pin is pending from its request until the reread that shows its outcome.
  const [pinning, setPinning] = useState<ReadonlySet<string>>(new Set());
  // The failed pin's thread, not its title: a later sign-in may withhold the title.
  const [pinError, setPinError] = useState<{
    threadId: string;
    pin: boolean;
    unknown: boolean;
  } | null>(null);
  const togglePin = async (row: ListRow["row"]) => {
    const pin = row.pinnedAt === null;
    setPinning((current) => new Set(current).add(row.threadId));
    setPinError(null);
    let signedOut = false;
    try {
      const { pinnedAt } = await client.setPin(
        row.threadId,
        pin,
        session.csrfToken,
      );
      setReceipts((current) =>
        new Map(current).set(row.threadId, { pinnedAt, at: Date.now() }),
      );
    } catch (error) {
      const code = error instanceof ClientError ? error.code : null;
      // Refused for sign-in, it is found signed out before any render can say so.
      signedOut = code === "unauthenticated";
      // One refused for sign-in is unconfirmed: the new sign-in reads whether it applied.
      if (code !== "unauthenticated")
        setPinError({
          threadId: row.threadId,
          pin,
          unknown: code === "command-outcome-unknown",
        });
    }
    // Signed out, the new sign-in reads again.
    const now = latest.current;
    if (!signedOut && now.signedIn)
      await Promise.all([
        now.refreshInbox(),
        now.searchable && now.refreshSearch(),
      ]);
    setPinning((current) => {
      const next = new Set(current);
      next.delete(row.threadId);
      return next;
    });
  };

  const nav = useRef<HTMLElement>(null);
  // The latest pin activation, from any input, keeps focus on its thread's pin as the row moves.
  const refocusPin = useRef<string | null>(null);
  useLayoutEffect(() => {
    const threadId = refocusPin.current;
    if (!threadId || pinning.has(threadId)) return;
    refocusPin.current = null;
    const button = nav.current
      ?.querySelector(`a[data-thread-row="${threadId}"]`)
      ?.closest("li")
      ?.querySelector<HTMLElement>(".thread-pin");
    const active = document.activeElement;
    // Only when focus was lost with the old button, never taken from where it went since.
    if (button && (!active || active === document.body || active === button))
      button.focus();
  });
  const search = useRef<HTMLInputElement>(null);
  const rowLinks = () => [
    ...(nav.current?.querySelectorAll<HTMLAnchorElement>(
      "a[data-thread-row]",
    ) ?? []),
  ];
  useEffect(() => {
    const slash = (event: globalThis.KeyboardEvent) => {
      if (
        event.key !== "/" ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.defaultPrevented ||
        typing(event.target) ||
        !search.current?.checkVisibility({ visibilityProperty: true })
      )
        return;
      event.preventDefault();
      search.current.focus();
    };
    document.addEventListener("keydown", slash);
    return () => document.removeEventListener("keydown", slash);
  }, []);
  const moveBetweenRows = (event: KeyboardEvent<HTMLElement>) => {
    const down = event.key === "ArrowDown";
    if (!down && event.key !== "ArrowUp") return;
    const links = rowLinks();
    const fromSearch = event.target === search.current;
    const at = fromSearch
      ? -1
      : links.indexOf(event.target as HTMLAnchorElement);
    if ((at < 0 && !fromSearch) || (fromSearch && !down)) return;
    const next = links[at + (down ? 1 : -1)];
    if (!next) return;
    event.preventDefault();
    next.focus();
  };
  const clearSearch = () => {
    flushSync(() => setQuery(""));
    const links = rowLinks();
    (
      links.find((link) => link.dataset.threadRow === selected) ?? links[0]
    )?.focus();
  };

  const item = ({ row, excerpt, parentPath }: ListRow) => {
    const isPinned = row.pinnedAt !== null;
    return (
      <InboxRow
        key={row.threadId}
        row={row}
        current={row.threadId === selected}
        before={
          parentPath.length > 0 && (
            <span className="metadata muted">
              {parentPath.map((parent) => `${parent.title} › `).join("")}
            </span>
          )
        }
      >
        {excerpt && (
          <p className="metadata muted thread-row-excerpt">{excerpt}</p>
        )}
        <IconButton
          type="button"
          variant="ghost"
          size="icon"
          className="thread-pin"
          aria-pressed={isPinned}
          aria-label={`${isPinned ? "Unpin" : "Pin"} ${row.title}`}
          title={isPinned ? "Unpin" : "Pin"}
          disabled={pinning.has(row.threadId)}
          onClick={() => {
            // Assistive tech sends pointer-style clicks, so every activation counts; the latest wins.
            refocusPin.current = row.threadId;
            void togglePin(row);
          }}
        >
          {isPinned ? (
            <PinOff aria-hidden="true" />
          ) : (
            <Pin aria-hidden="true" />
          )}
        </IconButton>
      </InboxRow>
    );
  };
  const section = (label: string, rows: ListRow[]) =>
    rows.length > 0 && (
      <div className="thread-list-section">
        <h3 className="label muted">{label}</h3>
        <ul className="thread-rows" aria-label={label}>
          {rows.map(item)}
        </ul>
      </div>
    );

  const Heading = heading;
  // The title as now shown; a thread no longer listed is named without it.
  const failed =
    pinError &&
    [
      ...(inbox.state.data?.rows ?? []),
      ...(found.state.data?.results ?? []),
    ].find((row) => row.threadId === pinError.threadId);
  const failedName = failed ? ` “${failed.title}”` : " the thread";
  let body: ReactNode;
  if (tooLong)
    body = (
      <p className="body muted">
        Search with at most {assistantSearchQueryLimit} characters.
      </p>
    );
  else if (q) {
    const results = searching?.state.data;
    body = results ? (
      results.results.length === 0 ? (
        <p className="body muted" role="status">
          No threads match.
        </p>
      ) : (
        section("Results", pinned(results.results, results.startedAt).map(flat))
      )
    ) : searching?.state.status === "error" ? (
      <Alert variant="destructive" role="alert">
        <p className="body">Couldn't search.</p>
        <Button
          type="button"
          variant="secondary"
          onClick={() => void found.refresh()}
        >
          Try again
        </Button>
      </Alert>
    ) : (
      <p className="body muted" role="status">
        Searching…
      </p>
    );
  } else if (!inbox.state.data)
    body = (
      <ResourceStatus
        state={inbox.state}
        retry={() => void inbox.refresh()}
        label="Threads"
      />
    );
  else if (inbox.state.data.rows.length === 0)
    body = (
      <p className="body muted">
        No threads here. Start one with <a href="/threads/new">New thread</a>.
      </p>
    );
  else {
    const rows = pinned(inbox.state.data.rows, inbox.state.data.startedAt);
    body = (
      <>
        {section(
          "Pinned",
          rows
            .filter((row) => row.pinnedAt !== null)
            .sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0))
            .map(flat),
        )}
        {section(
          "Recent",
          rows.filter((row) => row.pinnedAt === null).map(flat),
        )}
      </>
    );
  }

  return (
    <nav
      ref={nav}
      className="thread-list"
      aria-label="Threads"
      onKeyDown={moveBetweenRows}
      onClick={(event) => {
        const link = (event.target as Element).closest<HTMLAnchorElement>(
          "a[data-thread-row]",
        );
        if (link?.dataset.threadRow) onOpen(link.dataset.threadRow);
      }}
    >
      <Heading className="page-heading" tabIndex={-1}>
        Threads
      </Heading>
      <input
        ref={search}
        type="search"
        className="thread-search"
        aria-label="Search threads"
        placeholder="Search threads"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          clearSearch();
        }}
      />
      {pinError && (
        <Alert variant="destructive" role="alert">
          {pinError.unknown
            ? `Couldn't confirm whether${failedName} was ${pinError.pin ? "pinned" : "unpinned"}.`
            : `Couldn't ${pinError.pin ? "pin" : "unpin"}${failedName}.`}
        </Alert>
      )}
      {body}
      <p className="body thread-views">
        <a href="/threads/snoozed">Snoozed</a>
        <a href="/threads/archived">Archived</a>
      </p>
    </nav>
  );
}
