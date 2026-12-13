import { z } from "zod";
import type { CommandState } from "./api.js";
import { isDefiniteRefusal } from "./command-lifecycle.js";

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

export function loadDraft(storage: DraftStorage): ThreadDraft {
  try {
    const raw = storage.getItem(threadComposerStorageKey);
    const parsed =
      raw === null ? undefined : draftSchema.safeParse(JSON.parse(raw));
    if (parsed?.success) return parsed.data;
  } catch {
    // Unreadable storage starts empty.
  }
  return { version: 1, text: "" };
}

/** Writes the draft and reads it back; false when this browser could not keep it. */
export function saveDraft(storage: DraftStorage, draft: ThreadDraft): boolean {
  try {
    if (!draft.text && !draft.sent) {
      storage.removeItem(threadComposerStorageKey);
      return storage.getItem(threadComposerStorageKey) === null;
    }
    const bytes = JSON.stringify(draft);
    storage.setItem(threadComposerStorageKey, bytes);
    return storage.getItem(threadComposerStorageKey) === bytes;
  } catch {
    return false;
  }
}

/** What to send: the request already in flight, or a new one for the current text. */
export function nextRequest(draft: ThreadDraft, newId: () => string) {
  return draft.sent ?? { commandId: newId(), text: draft.text };
}

/**
 * The draft after the service answers a request. Recorded clears it. A refusal of a first
 * attempt keeps the text for a fresh command. Once an attempt's outcome was unknown, only a
 * definite refusal releases its command, as `CommandLifecycle` settles: a sign-in or other
 * refusal of a replay says nothing about the first attempt.
 */
export function settleDraft(
  sent: { commandId: string; text: string },
  wasUnknown: boolean,
  result: "recorded" | { status: number; code: string },
): ThreadDraft {
  if (result === "recorded") return { version: 1, text: "" };
  const unknown =
    result.code === "command-outcome-unknown" || result.code === "unavailable";
  // isDefiniteRefusal reads only the state and the code.
  const definite = isDefiniteRefusal({
    state: result.status === 409 ? "conflict" : "rejected",
    code: result.code,
  } as CommandState);
  return unknown || (wasUnknown && !definite)
    ? { version: 1, text: sent.text, sent }
    : { version: 1, text: sent.text };
}
