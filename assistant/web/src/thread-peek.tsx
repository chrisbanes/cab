import { useCallback } from "react";
import type { AssistantThreadResponse } from "../../server/contracts.js";
import type { AssistantClient } from "./assistant-api.js";
import { Button, ResourceStatus } from "./components.js";
import { statusLabel, threadEntries } from "./decision-presentation.js";
import { answerSummary } from "./question-response-state.js";
import { useResource } from "./resource.js";

/** How many of the thread's latest messages and decisions the peek shows. */
const shownEntries = 20;

/**
 * A read-only look at a decision's thread without leaving Today: its latest messages and
 * decisions in thread order, read when it opens, with a link to the full thread. A side drawer
 * on wide screens and a bottom sheet over a dimmed page on narrow ones (assistant.css).
 */
export function ThreadPeek({
  id,
  threadId,
  decisionId,
  client,
  scope,
  onClose,
  onDiscuss,
}: {
  id: string;
  threadId: string;
  /** The decision the peek opened from; the full thread opens on it. */
  decisionId: string;
  client: AssistantClient;
  /** The session's token: a new session reads again. */
  scope: string;
  onClose: () => void;
  /** Opens the decision's own "Discuss in thread" composer. */
  onDiscuss?: (() => void) | undefined;
}) {
  const loader = useCallback(
    (signal: AbortSignal) => client.readThread(threadId, signal),
    [client, threadId],
  );
  const { state, refresh } = useResource<AssistantThreadResponse>(
    scope,
    loader,
  );
  const thread = state.data?.thread;
  const entries = thread
    ? threadEntries(thread.messages, thread.decisions)
    : [];
  const shown = entries.slice(-shownEntries);
  const headingId = `${id}-heading`;
  return (
    <>
      <div
        className="thread-peek-backdrop"
        aria-hidden="true"
        onClick={onClose}
      />
      <section id={id} className="thread-peek" aria-labelledby={headingId}>
        <div className="thread-peek-header">
          <h4 id={headingId} className="body thread-peek-title">
            {thread?.title ?? "Thread"}
          </h4>
          <Button type="button" variant="secondary" onClick={onClose}>
            Close
          </Button>
        </div>
        {!thread && (
          <ResourceStatus
            state={state}
            retry={() => void refresh()}
            label="Thread messages"
          />
        )}
        {thread && (
          <>
            {entries.length > shown.length && (
              <p className="metadata muted">
                The latest {shown.length} of {entries.length}.
              </p>
            )}
            <ol className="thread-peek-entries">
              {shown.map((entry) =>
                "message" in entry ? (
                  <li
                    key={entry.message.id}
                    className="thread-peek-entry"
                    data-author={entry.message.author}
                  >
                    <p className="metadata muted">
                      {entry.message.author === "operator" ? "You" : "Agent"}
                    </p>
                    <p className="body thread-message-text">
                      {entry.message.text ??
                        "Withheld: cab can't show this message safely."}
                    </p>
                  </li>
                ) : (
                  <li key={entry.decision.id} className="thread-peek-entry">
                    <p className="metadata muted">
                      Decision · {statusLabel(entry.decision)}
                    </p>
                    <p className="body">
                      {entry.decision.question ??
                        "Question withheld: cab can't show it safely."}
                    </p>
                    {entry.decision.form && entry.decision.answers && (
                      <p className="metadata thread-message-text">
                        Recorded answer:{" "}
                        {answerSummary(
                          entry.decision.form,
                          entry.decision.answers,
                        ).lines.join("; ")}
                      </p>
                    )}
                  </li>
                ),
              )}
            </ol>
          </>
        )}
        <div className="thread-peek-actions">
          {onDiscuss && (
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                // The sheet would cover the composer it opens in the card.
                if (window.matchMedia("(max-width: 720px)").matches) onClose();
                onDiscuss();
              }}
            >
              Discuss in thread
            </Button>
          )}
          <a
            className="body"
            href={`/threads/${threadId}?decision=${decisionId}`}
          >
            Open full thread
          </a>
        </div>
      </section>
    </>
  );
}
