import { useCallback, useRef, useState } from "react";
import type {
  AssistantTaskMove,
  AssistantThread,
  AssistantThreadResponse,
  Session,
} from "../../server/contracts.js";
import { ClientError } from "./api.js";
import type { AssistantClient } from "./assistant-api.js";
import { randomUUID } from "./browser-crypto.js";
import { Button, ResourceStatus } from "./components.js";
import { useResource } from "./resource.js";

const refusalCopy: Record<string, string> = {
  conflict:
    "This thread or task changed, or its run is in progress. Check it and try again.",
  "not-found": "That thread no longer exists.",
  "invalid-input": "Choose another thread.",
};

const newThread = "new";

/**
 * "Move to…" for one task: picks another thread or a new one and moves the task there, with
 * its messages. A move whose outcome is unknown can be retried as the same command.
 */
export function TaskMove({
  client,
  session,
  thread,
  taskId,
  taskName,
  disabled,
  send,
  onMoved,
}: {
  client: AssistantClient;
  session: Session;
  thread: AssistantThread;
  taskId: string;
  taskName: string;
  /** A run queued or running: it can't move until the run ends. */
  disabled: boolean;
  send: (request: AssistantTaskMove) => Promise<AssistantThreadResponse>;
  /** After a confirmed move, or a refusal that needs a fresh read; the source thread when confirmed. */
  onMoved: (thread?: AssistantThread) => void;
}) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState("");
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [unconfirmed, setUnconfirmed] = useState<AssistantTaskMove | null>(
    null,
  );
  const toggle = useRef<HTMLButtonElement>(null);
  const loader = useCallback(
    (signal: AbortSignal) => client.readInbox(signal),
    [client],
  );
  const { state: inbox, refresh } = useResource(
    open ? `${session.csrfToken}:move:${taskId}` : null,
    loader,
  );
  const choices = (inbox.data?.rows ?? []).filter(
    (row) => row.threadId !== thread.id,
  );

  const move = async (request: AssistantTaskMove) => {
    setSending(true);
    if (request !== unconfirmed) setNotice(null);
    try {
      const { thread: confirmed } = await send(request);
      setUnconfirmed(null);
      setNotice(null);
      onMoved(confirmed);
    } catch (error) {
      const code =
        error instanceof ClientError ? error.code : "command-outcome-unknown";
      if (code === "command-outcome-unknown") {
        setUnconfirmed(request);
        setNotice(
          "We couldn't confirm this move. Retry sends the same move and never applies it twice.",
        );
      } else if (code !== "unauthenticated") {
        setUnconfirmed(null);
        setNotice(refusalCopy[code] ?? "Not moved. Try again.");
        onMoved();
      }
    } finally {
      setSending(false);
    }
  };
  const frozen = sending || unconfirmed !== null;
  const picker = `task-move-${taskId}`;

  return (
    <div className="task-move">
      <Button
        ref={toggle}
        type="button"
        variant="secondary"
        disabled={disabled}
        aria-expanded={open}
        aria-controls={`${picker}-form`}
        aria-label={`Move ${taskName} to…`}
        onClick={() => setOpen((shown) => !shown)}
      >
        Move to…
      </Button>
      {disabled && (
        <span className="metadata muted">
          It can move once its run finishes.
        </span>
      )}
      {open && (
        <form
          id={`${picker}-form`}
          className="context-add"
          onSubmit={(event) => {
            event.preventDefault();
            if (frozen || !target) return;
            void move({
              commandId: randomUUID(),
              revision: thread.context.revision,
              to:
                target === newThread
                  ? { newThread: true }
                  : { threadId: target },
            });
          }}
        >
          <label className="field body" htmlFor={picker}>
            Move {taskName} to
            <select
              id={picker}
              data-slot="native-select"
              value={target}
              disabled={frozen}
              onChange={(event) => {
                setNotice(null);
                setTarget(event.target.value);
              }}
            >
              <option value="">Choose a thread</option>
              <option value={newThread}>New thread</option>
              {choices.map((row) => (
                <option key={row.threadId} value={row.threadId}>
                  {row.title}
                </option>
              ))}
            </select>
          </label>
          <div className="decision-actions">
            <Button type="submit" disabled={frozen || !target}>
              Move
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={sending}
              onClick={() => {
                setOpen(false);
                setTarget("");
                setNotice(null);
                // A move left unconfirmed may have applied: read again to see.
                if (unconfirmed) onMoved();
                setUnconfirmed(null);
                toggle.current?.focus();
              }}
            >
              Cancel
            </Button>
          </div>
          {inbox.error && (
            <ResourceStatus
              state={inbox}
              retry={() => void refresh()}
              label="Threads to move to"
            />
          )}
        </form>
      )}
      {/* Always mounted, so each new status is announced. */}
      <p className="body" role="status">
        {notice}
      </p>
      {unconfirmed && (
        <div className="decision-actions">
          <Button disabled={sending} onClick={() => void move(unconfirmed)}>
            Retry
          </Button>
        </div>
      )}
    </div>
  );
}
