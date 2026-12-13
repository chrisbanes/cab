import { z } from "zod";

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

export function saveDraft(storage: DraftStorage, draft: ThreadDraft): void {
  try {
    if (!draft.text && !draft.sent)
      storage.removeItem(threadComposerStorageKey);
    else storage.setItem(threadComposerStorageKey, JSON.stringify(draft));
  } catch {
    // Storage full or unavailable: the draft lives only in the page.
  }
}

/** What to send: the request already in flight, or a new one for the current text. */
export function nextRequest(draft: ThreadDraft, newId: () => string) {
  return draft.sent ?? { commandId: newId(), text: draft.text };
}

/**
 * The draft after the service answers a request. Recorded clears it; a definite refusal
 * keeps the text for editing under a fresh command; an unknown outcome keeps the request.
 */
export function settleDraft(
  sent: { commandId: string; text: string },
  outcome: "recorded" | "refused" | "unknown",
): ThreadDraft {
  if (outcome === "recorded") return { version: 1, text: "" };
  if (outcome === "refused") return { version: 1, text: sent.text };
  return { version: 1, text: sent.text, sent };
}

/** Whether a failed request might still have taken effect. */
export const outcomeUnknown = (code: string) =>
  code === "command-outcome-unknown" || code === "unavailable";
