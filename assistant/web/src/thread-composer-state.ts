import { z } from "zod";

/** New thread's draft; a thread's follow-up draft is under `<key>:<threadId>`. */
export const threadComposerStorageKey = "cab.assistant.thread-composer.v1";

/**
 * The composer's text, and the request in flight once one is sent. A sent request keeps its
 * command id and text until the service answers, so a retry after an unknown outcome
 * replays exactly what was sent and can never start a second thread.
 */
const draftSchema = z
  .object({
    version: z.literal(1),
    text: z.string(),
    sent: z
      .object({ commandId: z.string().uuid(), text: z.string() })
      .strict()
      .optional(),
  })
  .strict();
export type ThreadDraft = z.infer<typeof draftSchema>;

export interface DraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function loadDraft(
  storage: DraftStorage,
  key = threadComposerStorageKey,
): ThreadDraft {
  try {
    const raw = storage.getItem(key);
    const parsed =
      raw === null ? undefined : draftSchema.safeParse(JSON.parse(raw));
    if (parsed?.success) return parsed.data;
  } catch {
    // Unreadable storage starts empty.
  }
  return { version: 1, text: "" };
}

/** Writes the draft and reads it back; false when this browser could not keep it. */
export function saveDraft(
  storage: DraftStorage,
  draft: ThreadDraft,
  key = threadComposerStorageKey,
): boolean {
  try {
    if (!draft.text && !draft.sent) {
      storage.removeItem(key);
      return storage.getItem(key) === null;
    }
    const bytes = JSON.stringify(draft);
    storage.setItem(key, bytes);
    return storage.getItem(key) === bytes;
  } catch {
    return false;
  }
}

/** What to send: the request already in flight, or a new one for the current text. */
export function nextRequest(draft: ThreadDraft, newId: () => string) {
  return draft.sent ?? { commandId: newId(), text: draft.text };
}

/**
 * Refusals the service gives before it writes, which alone prove no thread was started. Any
 * other answer, sign-in and forbidden included, may follow a commit: the session is checked
 * again after the thread is written, and a thread written but not shown is outcome-unknown.
 */
const noCommitCodes = new Set([
  "invalid-input",
  "body-too-large",
  "unsupported-media",
  "conflict",
]);

/**
 * The draft after the service answers a request. Recorded clears it; a refusal that proves
 * nothing was written keeps the text for a fresh command; anything else keeps the request,
 * so a retry replays it and can never start a second thread.
 */
export function settleDraft(
  sent: { commandId: string; text: string },
  result: "recorded" | { code: string },
): ThreadDraft {
  if (result === "recorded") return { version: 1, text: "" };
  return noCommitCodes.has(result.code)
    ? { version: 1, text: sent.text }
    : { version: 1, text: sent.text, sent };
}
