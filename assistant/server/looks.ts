import { randomUUID } from "node:crypto";
import { receipted } from "./assistant.js";
import {
  assistantApiVersion,
  assistantLookResponseSchema,
  assistantLookSchema,
  assistantLooksSchema,
  type AssistantLookResponse,
  type AssistantLooks,
} from "./contracts.js";
import type { Database } from "./db.js";

/** A look within this long of the previous one merges into it, so the window slides. */
const mergeMs = 5 * 60_000;

/**
 * Records that the operator looked at Today, or at a thread opened from an alert: it extends
 * the latest look when that one was last seen within five minutes, and otherwise starts one.
 * A replay of the same `commandId` records nothing more.
 */
export function recordLook(
  db: Database,
  now: () => number,
  input: unknown,
  authorized: () => void,
): AssistantLookResponse {
  const look = assistantLookSchema.parse(input);
  const { result } = receipted(
    db,
    now,
    look.commandId,
    look,
    authorized,
    () => {
      const at = now();
      const latest = db
        .prepare("SELECT id, lastAt FROM looks ORDER BY lastAt DESC LIMIT 1")
        .get() as { id: string; lastAt: number } | undefined;
      if (latest && latest.lastAt >= at - mergeMs) {
        db.prepare(
          "UPDATE looks SET lastAt = MAX(lastAt, ?), alert = MAX(alert, ?) WHERE id = ?",
        ).run(at, look.alert ? 1 : 0, latest.id);
        return { lookId: latest.id };
      }
      const lookId = randomUUID();
      db.prepare(
        "INSERT INTO looks (id, firstAt, lastAt, page, alert) VALUES (?, ?, ?, ?, ?)",
      ).run(lookId, at, at, look.page, look.alert ? 1 : 0);
      return { lookId };
    },
  );
  return assistantLookResponseSchema.parse({
    apiVersion: assistantApiVersion,
    lookId: result.lookId,
  });
}

/** Looks and alert looks per server-local day of their first moment, over the last 30 days. */
export function readLooks(db: Database, now: () => number): AssistantLooks {
  const days = db
    .prepare(
      `SELECT date(firstAt / 1000, 'unixepoch', 'localtime') AS day,
              COUNT(*) AS looks, SUM(alert) AS alertLooks
       FROM looks
       WHERE day BETWEEN date(:now / 1000, 'unixepoch', 'localtime', '-29 days')
                     AND date(:now / 1000, 'unixepoch', 'localtime')
       GROUP BY day ORDER BY day DESC`,
    )
    .all({ now: now() });
  return assistantLooksSchema.parse({ apiVersion: assistantApiVersion, days });
}
