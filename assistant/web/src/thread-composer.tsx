import { useEffect, useRef, useState } from "react";
import {
  assistantMessageLimit,
  type AssistantThreadResponse,
} from "../../server/contracts.js";
import type { Session } from "../../server/contracts.js";
import { ClientError } from "./api.js";
import type { AssistantClient } from "./assistant-api.js";
import { randomUUID } from "./browser-crypto.js";
import { Button } from "./components.js";
import {
  loadDraft,
  nextRequest,
  saveDraft,
  settleDraft,
  threadComposerStorageKey,
  type ThreadDraft,
} from "./thread-composer-state.js";
import { Alert } from "./ui/alert.js";
import { Textarea } from "./ui/textarea.js";
import "./assistant.css";

const storage = {
  getItem: (key: string) => sessionStorage.getItem(key),
  setItem: (key: string, value: string) => sessionStorage.setItem(key, value),
  removeItem: (key: string) => sessionStorage.removeItem(key),
};

const refusalCopy = (followUp: boolean): Record<string, string> => ({
  "invalid-input": "Enter a message of at most 16,000 characters.",
  conflict: `This request was already used for a different message. Send again to ${followUp ? "add it to this thread" : "start a new thread"}.`,
  "body-too-large": "The message is too large to send.",
});

/**
 * Starts a subject thread: no project or agent to choose; the built-in project takes the work.
 * Given `threadId`, it adds a message to that thread instead, kept under the thread's own key,
 * so every composer for one thread shares its draft.
 */
export function ThreadComposer({
  client,
  session,
  threadId,
  onStarted,
  id = "thread-message",
  autoFocus,
  describedBy,
}: {
  client: AssistantClient;
  session: Session;
  threadId?: string;
  onStarted: (thread: AssistantThreadResponse["thread"]) => void;
  /** The message field's id, unique on the page. */
  id?: string;
  /** Focuses the message field once shown, leaving its draft as it is. */
  autoFocus?: boolean;
  /** The id of a note that describes what sending does here. */
  describedBy?: string | undefined;
}) {
  const followUp = threadId !== undefined;
  const key = followUp
    ? `${threadComposerStorageKey}:${threadId}`
    : threadComposerStorageKey;
  const [draft, setDraft] = useState<ThreadDraft>(() =>
    loadDraft(storage, key),
  );
  const [sending, setSending] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  // Focus only: the draft stays exactly as saved.
  useEffect(() => {
    if (autoFocus) document.getElementById(id)?.focus();
  }, [autoFocus, id]);
  const update = (next: ThreadDraft) => {
    saveDraft(storage, next, key);
    setDraft(next);
  };
  const unknown = draft.sent !== undefined;

  const send = async () => {
    const request = nextRequest(draft, randomUUID);
    // Kept before sending, so a reload or retry replays this exact request; never sent unkept.
    if (
      !saveDraft(
        storage,
        { version: 1, text: request.text, sent: request },
        key,
      )
    ) {
      setRefusal(
        "This browser couldn't keep a copy of the message, so it wasn't sent.",
      );
      return;
    }
    setDraft({ version: 1, text: request.text, sent: request });
    setSending(true);
    setRefusal(null);
    let result: Parameters<typeof settleDraft>[1];
    let thread: AssistantThreadResponse["thread"] | undefined;
    try {
      thread = (
        followUp
          ? await client.sendMessage(threadId, request, session.csrfToken)
          : await client.startThread(request, session.csrfToken)
      ).thread;
      result = "recorded";
    } catch (error) {
      result =
        error instanceof ClientError
          ? { code: error.code }
          : { code: "command-outcome-unknown" };
    }
    // Left before the answer: the request stays stored, so returning offers Retry, which
    // replays it and opens its thread.
    if (!mounted.current) return;
    setSending(false);
    // An answer settles only its own request.
    if (loadDraft(storage, key).sent?.commandId !== request.commandId) return;
    const next = settleDraft(request, result);
    saveDraft(storage, next, key);
    setDraft(next);
    if (thread) onStarted(thread);
    else if (
      !next.sent &&
      result !== "recorded" &&
      result.code !== "unauthenticated"
    )
      setRefusal(
        refusalCopy(followUp)[result.code] ??
          "The message was not sent. Try again.",
      );
  };

  return (
    <form
      className="thread-composer"
      onSubmit={(event) => {
        event.preventDefault();
        if (!sending && (unknown || draft.text.trim())) void send();
      }}
    >
      <label className="field body" htmlFor={id}>
        Message
        <Textarea
          id={id}
          autoGrow
          value={unknown ? draft.sent?.text : draft.text}
          readOnly={unknown || sending}
          maxLength={assistantMessageLimit}
          aria-describedby={
            [describedBy, unknown && `${id}-unknown`]
              .filter(Boolean)
              .join(" ") || undefined
          }
          onChange={(event) => update({ version: 1, text: event.target.value })}
        />
      </label>
      {unknown && !sending && (
        <Alert variant="warning" id={`${id}-unknown`}>
          {followUp
            ? "We couldn't confirm the message was received. Retry sends the same message and never adds it twice. Discard lets you edit it, but it may already have been sent: check this thread before sending it again."
            : "We couldn't confirm the message was received. Retry sends the same message and never starts a second thread. Discard lets you edit it, but it may already have been sent: check the Inbox before sending it again."}
        </Alert>
      )}
      {refusal && (
        <Alert variant="destructive" role="alert">
          {refusal}
        </Alert>
      )}
      <div className="thread-composer-actions">
        <Button
          type="submit"
          disabled={sending || (!unknown && !draft.text.trim())}
        >
          {sending ? "Sending…" : unknown ? "Retry" : "Send"}
        </Button>
        {unknown && !sending && draft.sent && (
          <Button
            type="button"
            variant="secondary"
            // The text stays; a later send is a new request with a new command id.
            onClick={() =>
              update({ version: 1, text: draft.sent?.text ?? draft.text })
            }
          >
            Discard
          </Button>
        )}
      </div>
    </form>
  );
}
