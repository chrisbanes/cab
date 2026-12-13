import { useState } from "react";
import {
  assistantMessageLimit,
  type AssistantThreadResponse,
} from "../../src/operator/assistant-contracts.js";
import type { Session } from "../../src/operator/contracts.js";
import { ClientError } from "./api.js";
import type { AssistantClient } from "./assistant-api.js";
import { randomUUID } from "./browser-crypto.js";
import { Button } from "./components.js";
import {
  loadDraft,
  nextRequest,
  outcomeUnknown,
  saveDraft,
  settleDraft,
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

const refusalCopy: Record<string, string> = {
  "invalid-input": "Enter a message of at most 16,000 characters.",
  conflict:
    "This request was already used for a different message. Send again to start a new thread.",
  "body-too-large": "The message is too large to send.",
};

/** Starts a subject thread: no project or agent to choose; the built-in project takes the work. */
export function ThreadComposer({
  client,
  session,
  onStarted,
}: {
  client: AssistantClient;
  session: Session;
  onStarted: (thread: AssistantThreadResponse["thread"]) => void;
}) {
  const [draft, setDraft] = useState<ThreadDraft>(() => loadDraft(storage));
  const [sending, setSending] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const update = (next: ThreadDraft) => {
    saveDraft(storage, next);
    setDraft(next);
  };
  const unknown = draft.sent !== undefined;

  const send = async () => {
    const request = nextRequest(draft, randomUUID);
    // Recorded before sending, so a reload or retry replays this exact request.
    update({ version: 1, text: request.text, sent: request });
    setSending(true);
    setRefusal(null);
    try {
      const { thread } = await client.startThread(request, session.csrfToken);
      update(settleDraft(request, "recorded"));
      onStarted(thread);
    } catch (error) {
      const code =
        error instanceof ClientError ? error.code : "command-outcome-unknown";
      if (outcomeUnknown(code)) update(settleDraft(request, "unknown"));
      else {
        update(settleDraft(request, "refused"));
        if (code !== "unauthenticated")
          setRefusal(
            refusalCopy[code] ?? "The message was not sent. Try again.",
          );
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <form
      className="thread-composer"
      onSubmit={(event) => {
        event.preventDefault();
        if (!sending && (unknown || draft.text.trim())) void send();
      }}
    >
      <label className="field body" htmlFor="thread-message">
        Message
        <Textarea
          id="thread-message"
          autoGrow
          value={unknown ? draft.sent?.text : draft.text}
          readOnly={unknown || sending}
          maxLength={assistantMessageLimit}
          aria-describedby={unknown ? "thread-unknown" : undefined}
          onChange={(event) => update({ version: 1, text: event.target.value })}
        />
      </label>
      {unknown && !sending && (
        <Alert variant="warning" id="thread-unknown">
          We couldn't confirm the message was received. Retry sends the same
          message and never starts a second thread.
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
      </div>
    </form>
  );
}
