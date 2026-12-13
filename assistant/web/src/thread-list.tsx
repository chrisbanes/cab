import { Pin, PinOff } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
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
  selected,
  visit,
  heading,
  onOpen,
}: {
  client: AssistantClient;
  session: Session;
  selected: string | null;
  /** Changes with each navigation, which rereads the list. */
  visit: number;
  heading: "h1" | "h2";
  onOpen: (threadId: string) => void;
}) {
  const loader = useCallback(
    (signal: AbortSignal) => client.readInbox(signal),
    [client],
  );
  // Kept across a new sign-in, so the list stays as it was while it rereads.
  const { state, refresh, poll } = useResource<AssistantInboxResponse>(
    "inbox",
    loader,
  );
  // `searches` reruns the active query: on each poll, after a pin and on Try again.
  const [searches, setSearches] = useState(0);
  const reread = useCallback(() => {
    void poll();
    setSearches((n) => n + 1);
  }, [poll]);
  useEffect(() => {
    const timer = setInterval(reread, pollMs);
    return () => clearInterval(timer);
  }, [reread]);
  const firstVisit = useRef(visit);
  useEffect(() => {
    if (visit !== firstVisit.current) reread();
  }, [visit, reread]);

  const [query, setQuery] = useState("");
  const q = query.trim();
  const tooLong = Array.from(q).length > assistantSearchQueryLimit;
  // Results name the query they answer; only those for the query in the field are shown.
  const [found, setFound] = useState<{
    q: string;
    results: Result[] | null;
  } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `searches` reruns the query.
  useEffect(() => {
    if (!q || tooLong) return;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      client.search(q, abort.signal).then(
        (response) => {
          if (!abort.signal.aborted) setFound({ q, results: response.results });
        },
        () => {
          if (!abort.signal.aborted) setFound({ q, results: null });
        },
      );
    }, searchDelayMs);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [client, q, tooLong, searches]);
  const shown = found?.q === q ? found : null;

  // Each thread's pin is pending from its request until the reread that shows its outcome.
  const [pinning, setPinning] = useState<ReadonlySet<string>>(new Set());
  const [pinError, setPinError] = useState<string | null>(null);
  const togglePin = async (row: ListRow["row"]) => {
    const pin = row.pinnedAt === null;
    setPinning((current) => new Set(current).add(row.threadId));
    setPinError(null);
    try {
      await client.setPin(row.threadId, pin, session.csrfToken);
    } catch (error) {
      // An unknown outcome may have applied; the reread shows whether it did.
      if (
        !(error instanceof ClientError) ||
        error.code !== "command-outcome-unknown"
      )
        setPinError(`Couldn't ${pin ? "pin" : "unpin"} “${row.title}”.`);
    }
    setSearches((n) => n + 1);
    await refresh();
    setPinning((current) => {
      const next = new Set(current);
      next.delete(row.threadId);
      return next;
    });
  };

  const nav = useRef<HTMLElement>(null);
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
        !search.current?.checkVisibility()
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
    const pinned = row.pinnedAt !== null;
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
        <Button
          type="button"
          variant="secondary"
          className="thread-pin"
          aria-pressed={pinned}
          aria-label={`${pinned ? "Unpin" : "Pin"} ${row.title}`}
          title={pinned ? "Unpin" : "Pin"}
          disabled={pinning.has(row.threadId)}
          onClick={() => void togglePin(row)}
        >
          {pinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
        </Button>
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
  let body: ReactNode;
  if (tooLong)
    body = (
      <p className="body muted">
        Search with at most {assistantSearchQueryLimit} characters.
      </p>
    );
  else if (q)
    body = !shown ? (
      <p className="body muted" role="status">
        Searching…
      </p>
    ) : !shown.results ? (
      <Alert variant="destructive" role="alert">
        <p className="body">Couldn't search.</p>
        <Button
          type="button"
          variant="secondary"
          onClick={() => setSearches((n) => n + 1)}
        >
          Try again
        </Button>
      </Alert>
    ) : shown.results.length === 0 ? (
      <p className="body muted" role="status">
        No threads match.
      </p>
    ) : (
      section("Results", shown.results.map(flat))
    );
  else if (!state.data)
    body = (
      <ResourceStatus
        state={state}
        retry={() => void refresh()}
        label="Threads"
      />
    );
  else if (state.data.rows.length === 0)
    body = (
      <p className="body muted">
        No threads here. Start one with <a href="/threads/new">New thread</a>.
      </p>
    );
  else {
    const rows = state.data.rows;
    body = (
      <>
        {section(
          "Pinned",
          rows
            .filter((row) => row.pinnedAt !== null)
            .sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0))
            .map((row) => flat(row)),
        )}
        {section(
          "Recent",
          rows.filter((row) => row.pinnedAt === null).map((row) => flat(row)),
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
      <Heading className="page-heading">Threads</Heading>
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
          {pinError}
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
