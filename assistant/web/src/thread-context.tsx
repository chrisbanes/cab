import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AssistantContextLifetime,
  AssistantThread,
  Session,
} from "../../server/contracts.js";
import { ClientError } from "./api.js";
import type { AssistantClient } from "./assistant-api.js";
import { randomUUID } from "./browser-crypto.js";
import { Button, ResourceStatus, StatusBadge } from "./components.js";
import { appliesToNextRequest } from "./context-presentation.js";
import { useResource } from "./resource.js";
import { focusAfterLeaving } from "./today.js";

const lifetimeLabels: Record<AssistantContextLifetime, string> = {
  request: "This request only",
  thread: "Kept for this thread",
};

const wikiLabels: Record<AssistantThread["context"]["wiki"]["status"], string> =
  {
    "not-configured": "No wiki is configured.",
    available: "The wiki is available to read. The agent never changes it.",
    unavailable: "The wiki can't be read, so the agent doesn't use it.",
  };

const withheldCopy: Record<string, string> = {
  "redaction-unavailable": "Not shared: cab can't redact it safely.",
  "too-large": "Not shared: its latest message is too large to include.",
};

const refusalCopy: Record<string, string> = {
  conflict:
    "This thread's current request has changed, or none is open. Choose again.",
  "not-found": "That thread no longer exists.",
  "invalid-input": "Choose another thread.",
};

type Command =
  | {
      kind: "link";
      commandId: string;
      threadId: string;
      lifetime: AssistantContextLifetime;
      /** The task a request link is meant for; null for a link kept for the thread. */
      taskId: string | null;
    }
  | { kind: "revoke"; commandId: string; linkId: string };

/**
 * What the thread's next run may consult besides the thread itself: the wiki and each linked
 * thread, with how long the link lasts (and, for one request, its task) and a way to remove it. Adding a link picks another
 * thread; it covers this request only unless the operator chooses to keep it.
 */
export function ThreadContext({
  client,
  session,
  thread,
  onChanged,
}: {
  client: AssistantClient;
  session: Session;
  thread: AssistantThread;
  /** After a change: the thread a confirmed one returned, whose context is offered, then reread. */
  onChanged: (thread?: AssistantThread) => void;
}) {
  const loader = useCallback(
    (signal: AbortSignal) => client.readInbox(signal),
    [client],
  );
  const { state: inbox, refresh: refreshInbox } = useResource(
    `${session.csrfToken}:context`,
    loader,
  );
  // A confirmed change, a conflict and a Discard reread the thread and the threads to choose from.
  const changed = (next?: AssistantThread) => {
    onChanged(next);
    void refreshInbox();
  };
  // A pick belongs to the request shown when it was made.
  const [chosen, setChosen] = useState<{
    threadId: string;
    taskId: string | null;
  } | null>(null);
  const [keep, setKeep] = useState(false);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // A change whose outcome is unknown: Retry resends exactly it, under its own commandId.
  const [unconfirmed, setUnconfirmed] = useState<Command | null>(null);
  const { links, wiki, requestTaskId: next } = thread.context;
  // Only links the next request already has hide a thread: another task's request link does not.
  const linked = new Set(
    links
      .filter((link) => appliesToNextRequest(link, thread.context))
      .map((link) => link.threadId),
  );
  // A task the read does not show yet has no number: none is named until it does.
  const taskName = (taskId: string | null) => {
    const at = thread.tasks.findIndex((t) => t.id === taskId);
    return at < 0 ? null : `Task ${at + 1}`;
  };
  const choices = (inbox.data?.rows ?? []).filter(
    (row) => row.threadId !== thread.id && !linked.has(row.threadId),
  );
  // A pick made for an earlier request, or linked since from elsewhere, is no longer a choice:
  // nothing is selected or sent.
  const moved = chosen !== null && chosen.taskId !== next;
  const target =
    chosen && !moved && choices.some((row) => row.threadId === chosen.threadId)
      ? chosen.threadId
      : "";
  // A kept change's explanation stays while Retry and Discard do; a new request supersedes
  // any earlier refusal.
  const status =
    unconfirmed || !moved ? notice : "A new request started. Choose again.";
  const picker = useRef<HTMLSelectElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const removes = useRef(new Map<string, HTMLButtonElement>());
  // The rows as shown when Remove was clicked, so a Retry finds the removed row's neighbours
  // even after a poll dropped it.
  const removedFrom = useRef<string[]>([]);
  // After a confirmed Remove, focus goes to the next row's Remove, else the previous row's,
  // else the picker.
  const [removed, setRemoved] = useState<string | null>(null);
  // A pick dropped while Add had focus: focus goes back to the picker, not the page.
  useEffect(() => {
    if (!target && document.activeElement === add.current)
      picker.current?.focus();
  }, [target]);

  const send = async (command: Command) => {
    setSending(true);
    // Retrying keeps the explanation of the unconfirmed change until it is confirmed.
    if (command !== unconfirmed) setNotice(null);
    try {
      const { thread: confirmed } =
        command.kind === "link"
          ? await client.linkContext(
              thread.id,
              {
                commandId: command.commandId,
                threadId: command.threadId,
                lifetime: command.lifetime,
                ...(command.taskId ? { taskId: command.taskId } : {}),
              },
              session.csrfToken,
            )
          : await client.revokeContext(
              thread.id,
              command.linkId,
              { commandId: command.commandId },
              session.csrfToken,
            );
      setUnconfirmed(null);
      setNotice(null);
      if (command.kind === "link") {
        setChosen(null);
        setKeep(false);
      } else setRemoved(command.linkId);
      changed(confirmed);
    } catch (error) {
      const code =
        error instanceof ClientError ? error.code : "command-outcome-unknown";
      if (code === "command-outcome-unknown") {
        setUnconfirmed(command);
        setNotice(
          "We couldn't confirm this change. Retry sends the same change and never applies it twice.",
        );
      } else if (code !== "unauthenticated") {
        setUnconfirmed(null);
        setNotice(refusalCopy[code] ?? "Not changed. Try again.");
        // The request it was for has changed: reread, as Discard does, and pick again.
        if (code === "conflict") {
          setChosen(null);
          changed();
        }
      }
    } finally {
      setSending(false);
    }
  };
  const frozen = sending || unconfirmed !== null;
  const shownIds = links.map((l) => l.id).join(" ");
  useEffect(() => {
    if (!removed || frozen) return;
    setRemoved(null);
    // Focus moves only when it was lost with the row (on the removed row, detached or on the
    // page), never from wherever else the operator went meanwhile, another row included.
    const active = document.activeElement;
    const row = removes.current.get(removed)?.closest("li");
    if (
      active &&
      active !== document.body &&
      active.isConnected &&
      !row?.contains(active)
    )
      return;
    const next = focusAfterLeaving(
      removedFrom.current,
      shownIds.split(" "),
      removed,
    );
    ((next && removes.current.get(next)) || picker.current)?.focus();
  }, [removed, frozen, shownIds]);

  return (
    <section className="thread-context" aria-labelledby="thread-context">
      <h2 id="thread-context">Context</h2>
      <p className="body muted">
        {links.length
          ? "The agent uses this thread and the threads below."
          : "The agent uses only this thread."}{" "}
        {wikiLabels[wiki.status]}
      </p>
      {links.length > 0 && (
        <ul ref={list} className="context-links" aria-label="Linked threads">
          {links.map((link) => (
            <li key={link.id} className="context-link">
              <a className="body" href={`/threads/${link.threadId}`}>
                {link.title ?? "Title withheld"}
              </a>
              <StatusBadge>{lifetimeLabels[link.lifetime]}</StatusBadge>
              {taskName(link.taskId) && (
                <span className="metadata muted">{taskName(link.taskId)}</span>
              )}
              {!link.usable && (
                <span className="metadata muted">
                  {withheldCopy[link.reason ?? "redaction-unavailable"]}
                </span>
              )}
              <Button
                ref={(button) => {
                  if (button) removes.current.set(link.id, button);
                  else removes.current.delete(link.id);
                }}
                variant="secondary"
                disabled={frozen}
                // Links to one thread differ by lifetime and task, so each Remove names its own.
                aria-label={`Remove ${link.title ?? "linked thread"}, ${lifetimeLabels[link.lifetime]}${taskName(link.taskId) ? ` (${taskName(link.taskId)})` : ""}`}
                onClick={() => {
                  removedFrom.current = links.map((l) => l.id);
                  void send({
                    kind: "revoke",
                    commandId: randomUUID(),
                    linkId: link.id,
                  });
                }}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="context-add"
        onSubmit={(event) => {
          event.preventDefault();
          if (frozen || !target || (!keep && !next)) return;
          void send({
            kind: "link",
            commandId: randomUUID(),
            threadId: target,
            lifetime: keep ? "thread" : "request",
            // Sent with the request, so a retry never binds it to a later task.
            taskId: keep ? null : next,
          });
        }}
      >
        <label className="field body" htmlFor="context-thread">
          Add a thread
          <select
            id="context-thread"
            data-slot="native-select"
            value={target}
            disabled={frozen}
            ref={picker}
            onChange={(event) => {
              // A fresh pick clears a refusal it supersedes.
              setNotice(null);
              setChosen(
                event.target.value
                  ? { threadId: event.target.value, taskId: next }
                  : null,
              );
            }}
          >
            <option value="">Choose a thread</option>
            {choices.map((row) => (
              <option key={row.threadId} value={row.threadId}>
                {row.title}
              </option>
            ))}
          </select>
        </label>
        <div className="context-keep">
          <input
            id="context-keep"
            type="checkbox"
            checked={keep}
            disabled={frozen}
            onChange={(event) => setKeep(event.target.checked)}
          />
          <label htmlFor="context-keep" className="body">
            Keep for this thread
          </label>
        </div>
        <div className="decision-actions">
          <p id="context-recipient" className="metadata muted">
            {keep
              ? "For every request in this thread, until removed."
              : next
                ? `For ${taskName(next) ?? "this request"} only.`
                : "No request is open. Keep it for the thread instead."}
          </p>
          <Button
            ref={add}
            type="submit"
            // A browser that blurs a button as it is disabled: focus the picker instead.
            onBlur={(event) => {
              if (event.currentTarget.disabled) picker.current?.focus();
            }}
            variant="secondary"
            disabled={frozen || !target || (!keep && !next)}
            aria-describedby="context-recipient"
          >
            Add
          </Button>
        </div>
      </form>
      {inbox.error && (
        <ResourceStatus
          state={inbox}
          retry={() => void refreshInbox()}
          label="Threads to add"
        />
      )}
      {/* Always mounted, so each new status is announced. */}
      <p className="body" role="status">
        {status}
      </p>
      {unconfirmed && (
        <div className="decision-actions">
          <Button disabled={sending} onClick={() => void send(unconfirmed)}>
            Retry
          </Button>
          <Button
            variant="secondary"
            disabled={sending}
            onClick={() => {
              setUnconfirmed(null);
              setNotice(null);
              changed();
            }}
          >
            Discard
          </Button>
        </div>
      )}
    </section>
  );
}
