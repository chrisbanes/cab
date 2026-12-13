import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AssistantContextLifetime,
  AssistantThread,
  Session,
} from "../../server/contracts.js";
import { ClientError } from "./api.js";
import type { AssistantClient } from "./assistant-api.js";
import { randomUUID } from "./browser-crypto.js";
import { Button, StatusBadge } from "./components.js";
import {
  addedLink,
  appliesToNextRequest,
  nextRequestTask,
} from "./context-presentation.js";
import { useResource } from "./resource.js";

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

/** A confirmed change's effect on a thread's context: only the link it added or removed. */
export type ContextPatch = (
  context: AssistantThread["context"],
) => AssistantThread["context"];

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
  /** After a confirmed change: its effect on the context, applied at once, then reread. */
  onChanged: (patch?: ContextPatch) => void;
}) {
  const loader = useCallback(
    (signal: AbortSignal) => client.readInbox(signal),
    [client],
  );
  const { state: inbox } = useResource(`${session.csrfToken}:context`, loader);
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
  const { links, wiki } = thread.context;
  // Only links the next request already has hide a thread: another task's request link does not.
  const linked = new Set(
    links
      .filter((link) => appliesToNextRequest(link, thread))
      .map((link) => link.threadId),
  );
  const taskName = (taskId: string | null) =>
    taskId && `Task ${thread.tasks.findIndex((t) => t.id === taskId) + 1}`;
  const choices = (inbox.data?.rows ?? []).filter(
    (row) => row.threadId !== thread.id && !linked.has(row.threadId),
  );
  const next = nextRequestTask(thread);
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
  // A pick dropped while Add had focus: focus goes back to the picker, not the page.
  useEffect(() => {
    if (!target && document.activeElement === add.current)
      picker.current?.focus();
  }, [target]);

  const send = async (command: Command) => {
    setSending(true);
    setNotice(null);
    try {
      const { thread: next } =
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
      if (command.kind === "link") {
        setChosen(null);
        setKeep(false);
      }
      if (command.kind === "revoke")
        onChanged((context) => ({
          ...context,
          links: context.links.filter((l) => l.id !== command.linkId),
        }));
      else {
        const added = addedLink(next.context.links, command);
        onChanged((context) =>
          added && !context.links.some((l) => l.id === added.id)
            ? { ...context, links: [...context.links, added] }
            : context,
        );
      }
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
          onChanged();
        }
      }
    } finally {
      setSending(false);
    }
  };
  const frozen = sending || unconfirmed !== null;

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
        <ul className="context-links" aria-label="Linked threads">
          {links.map((link) => (
            <li key={link.id} className="context-link">
              <a className="body" href={`/threads/${link.threadId}`}>
                {link.title ?? "Title withheld"}
              </a>
              <StatusBadge>{lifetimeLabels[link.lifetime]}</StatusBadge>
              {link.taskId && (
                <span className="metadata muted">{taskName(link.taskId)}</span>
              )}
              {!link.usable && (
                <span className="metadata muted">
                  {withheldCopy[link.reason ?? "redaction-unavailable"]}
                </span>
              )}
              <Button
                variant="secondary"
                disabled={frozen}
                // Links to one thread differ by lifetime and task, so each Remove names its own.
                aria-label={`Remove ${link.title ?? "linked thread"}, ${lifetimeLabels[link.lifetime]}${link.taskId ? ` (${taskName(link.taskId)})` : ""}`}
                onClick={() =>
                  void send({
                    kind: "revoke",
                    commandId: randomUUID(),
                    linkId: link.id,
                  })
                }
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
          if (frozen || !target) return;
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
              : `For ${taskName(next)} only.`}
          </p>
          <Button
            ref={add}
            type="submit"
            // A browser that blurs a button as it is disabled: focus the picker instead.
            onBlur={(event) => {
              if (event.currentTarget.disabled) picker.current?.focus();
            }}
            variant="secondary"
            disabled={frozen || !target}
            aria-describedby="context-recipient"
          >
            Add
          </Button>
        </div>
      </form>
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
              onChanged();
            }}
          >
            Discard
          </Button>
        </div>
      )}
    </section>
  );
}
