import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";
import {
  CREDENTIAL_TOKEN_PATTERN,
  type CredentialDelivery,
  credentialDeliverySchema,
  credentialIssueRequestSchema,
  type OutsideApp,
  outsideAppSchema,
} from "./contracts.js";
import { type Database, transaction } from "./db.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const LAST_USED_INTERVAL_MS = 60_000;

const rowSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    scope: z.enum(["read", "read-write"]),
    /** The apps its asks may name as their source, as stored JSON. */
    apps: z
      .string()
      .transform((text) => JSON.parse(text) as unknown)
      .pipe(z.array(outsideAppSchema)),
    delivery: credentialDeliverySchema,
    verifier: z.string().regex(/^[a-f0-9]{64}$/),
    createdAt: z.number().int(),
    expiresAt: z.number().int(),
    lastUsedAt: z.number().int().nullable(),
    revokedAt: z.number().int().nullable(),
  })
  .strict();
type Row = z.output<typeof rowSchema>;

export type CredentialScope = Row["scope"];
export interface Interruptions {
  alerted: number;
  answered: number;
  dismissed: number;
  snoozed: number;
}
export interface Credential extends Omit<Row, "verifier"> {
  interruptions: Interruptions;
  state: "active" | "expired" | "revoked";
}

const noInterruptions: Interruptions = {
  alerted: 0,
  answered: 0,
  dismissed: 0,
  snoozed: 0,
};

function digest(secret: string): Buffer {
  return createHash("sha256").update(secret, "utf8").digest();
}

function metadata(
  row: Row,
  now: number,
  interruptions = noInterruptions,
): Credential {
  const { verifier: _verifier, ...rest } = row;
  return {
    ...rest,
    interruptions,
    state:
      row.revokedAt !== null
        ? "revoked"
        : row.expiresAt <= now
          ? "expired"
          : "active",
  };
}

/** Bearer credentials for other clients (a CLI, a phone); persists only a SHA-256 verifier of each secret. */
export class CredentialStore {
  constructor(private readonly db: Database) {}

  issue(input: unknown, now = Date.now()) {
    const request = credentialIssueRequestSchema.parse(input);
    const id = randomUUID();
    const secret = randomBytes(32).toString("base64url");
    this.db
      .prepare(
        "INSERT INTO credentials (id, name, scope, apps, verifier, createdAt, expiresAt, lastUsedAt, revokedAt) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)",
      )
      .run(
        id,
        request.name,
        request.scope,
        JSON.stringify(request.apps),
        digest(secret).toString("hex"),
        now,
        now + (request.expiresInDays ?? 90) * DAY_MS,
      );
    return {
      credential: this.described(this.row(id) as Row, now),
      token: `ens_${id}_${secret}`,
    };
  }

  list(now = Date.now()): Credential[] {
    const counts = this.interruptions();
    return this.db
      .prepare("SELECT * FROM credentials ORDER BY createdAt, rowid")
      .all()
      .map((row) => {
        const parsed = rowSchema.parse({ ...row });
        return metadata(parsed, now, counts.get(parsed.id));
      });
  }

  /**
   * Per credential (only `id` when given): the decisions its asks push-alerted, each once however
   * many alerts it had, and of those how many were answered, dismissed or snoozed.
   */
  private interruptions(id?: string): Map<string, Interruptions> {
    const rows = this.db
      .prepare(
        `SELECT o.credentialId AS id, COUNT(*) AS alerted,
          SUM(q.status = 'answered') AS answered,
          SUM(q.dismissedAt IS NOT NULL) AS dismissed,
          SUM(q.snoozedUntil IS NOT NULL) AS snoozed
        FROM questions q JOIN outside_tasks o ON o.taskId = q.taskId
        WHERE q.id IN (SELECT decisionId FROM alerts) AND (? IS NULL OR o.credentialId = ?)
        GROUP BY o.credentialId`,
      )
      .all(id ?? null, id ?? null) as Record<string, unknown>[];
    return new Map(
      rows.map((row) => [
        String(row.id),
        {
          alerted: Number(row.alerted),
          answered: Number(row.answered),
          dismissed: Number(row.dismissed),
          snoozed: Number(row.snoozed),
        },
      ]),
    );
  }

  /** Credential `id`'s metadata with its interruption counts. */
  private described(row: Row, now: number): Credential {
    return metadata(row, now, this.interruptions(row.id).get(row.id));
  }

  /** Irreversible: recovery is to issue a replacement. */
  revoke(id: string, now = Date.now()): Credential | undefined {
    return transaction(this.db, () => {
      const row = this.row(id);
      if (!row) return undefined;
      if (row.revokedAt === null)
        this.db
          .prepare("UPDATE credentials SET revokedAt = ? WHERE id = ?")
          .run(now, id);
      return this.described(this.row(id) as Row, now);
    });
  }

  /**
   * Sets the apps credential `id`'s asks may name, keeping its token. Undefined for an unknown
   * credential; a revoked or expired one is returned unchanged with its state.
   */
  setApps(
    id: string,
    apps: readonly OutsideApp[],
    now = Date.now(),
  ): Credential | undefined {
    return transaction(this.db, () => {
      const row = this.row(id);
      if (!row) return undefined;
      if (metadata(row, now).state === "active")
        this.db
          .prepare("UPDATE credentials SET apps = ? WHERE id = ?")
          .run(JSON.stringify(apps), id);
      return this.described(this.row(id) as Row, now);
    });
  }

  /**
   * Sets how credential `id`'s at-risk asks reach the operator, keeping its token. Undefined for
   * an unknown credential; a revoked or expired one is returned unchanged with its state.
   */
  setDelivery(
    id: string,
    delivery: CredentialDelivery,
    now = Date.now(),
  ): Credential | undefined {
    return transaction(this.db, () => {
      const row = this.row(id);
      if (!row) return undefined;
      if (metadata(row, now).state === "active")
        this.db
          .prepare("UPDATE credentials SET delivery = ? WHERE id = ?")
          .run(delivery, id);
      return this.described(this.row(id) as Row, now);
    });
  }

  /** Whether credential `id` is still active; unlike `verify`, it records no use. */
  active(id: string, now = Date.now()): boolean {
    const row = this.row(id);
    return row !== undefined && metadata(row, now).state === "active";
  }

  /** Uniformly returns undefined for malformed, unknown, wrong, expired or revoked tokens. */
  verify(
    token: string,
    now = Date.now(),
  ): { id: string; scope: CredentialScope } | undefined {
    const match = CREDENTIAL_TOKEN_PATTERN.exec(token);
    const row = match ? this.row(match[1] ?? "") : undefined;
    const expected = Buffer.from(row?.verifier ?? "0".repeat(64), "hex");
    const valid =
      timingSafeEqual(digest(match?.[2] ?? ""), expected) &&
      row !== undefined &&
      metadata(row, now).state === "active";
    if (!valid || !row) return undefined;
    if (
      row.lastUsedAt === null ||
      now - row.lastUsedAt >= LAST_USED_INTERVAL_MS
    )
      this.db
        .prepare("UPDATE credentials SET lastUsedAt = ? WHERE id = ?")
        .run(now, row.id);
    return { id: row.id, scope: row.scope };
  }

  /** The apps credential `id`'s asks may name as their source; none for an unknown one. */
  apps(id: string): readonly OutsideApp[] {
    return this.row(id)?.apps ?? [];
  }

  private row(id: string): Row | undefined {
    const row = this.db
      .prepare("SELECT * FROM credentials WHERE id = ?")
      .get(id);
    return row ? rowSchema.parse({ ...row }) : undefined;
  }
}
