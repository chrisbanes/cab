import { z } from "zod";
import { materialDigest } from "./delivery.js";
import type { Database } from "./store.js";
const id = z.string().uuid();
const text = z.string().min(1).max(512);
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const unstackPhases = [
  "prepared",
  "unstack-attempting",
  "unstack-confirmed",
  "retarget-attempting",
  "retarget-confirmed",
  "confirmed",
  "failed",
] as const;
export const unstackCommandSchema = z
  .object({
    key: id,
    taskId: id,
    expectedVersion: z.number().int().positive(),
    materialHash: digest,
  })
  .strict();
export type UnstackCommand = z.output<typeof unstackCommandSchema>;
export const unstackIdentitySchema = z
  .object({
    projectId: id,
    taskId: id,
    projectVersion: z.number().int().positive(),
    taskVersion: z.number().int().positive(),
    policyVersion: z.number().int().positive(),
    deliveryRevision: z.number().int().positive(),
    authorityDigest: digest,
    repositoryId: text,
    // A GitHub repository, or a GitLab project by numeric ID.
    repositoryPath: z
      .string()
      .regex(/^(?:\/repos\/[^/?#]+\/[^/?#]+|\/projects\/[1-9][0-9]{0,18})$/),
    pr: z
      .object({
        nodeId: text,
        number: z.number().int().positive(),
        headRef: text,
        headSha: sha,
        baseRef: text,
      })
      .strict(),
    targetBaseRef: text,
    edge: z
      .object({
        blockerTaskId: id,
        repositoryId: text,
        parentHead: sha,
        settledHead: sha.nullable(),
        restack: z.enum(["current", "pending"]),
        restackFromSha: sha.nullable(),
        restackSeq: z.number().int().nonnegative(),
        recordedAt: z.number().int().nonnegative(),
        seq: z.number().int().positive(),
      })
      .strict(),
    stack: z
      .object({
        // GitLab has no stack object, so no stack ID or number.
        id: z.number().int().positive().nullable(),
        number: z.number().int().positive().nullable(),
        baseRef: text,
        members: z
          .array(
            z
              .object({
                nodeId: text,
                number: z.number().int().positive(),
                headRef: text,
                headSha: sha,
                state: z.enum(["OPEN", "CLOSED", "MERGED"]),
              })
              .strict(),
          )
          .min(2)
          .max(128),
      })
      .strict(),
  })
  .strict()
  .superRefine((i, c) => {
    const members = i.stack.members;
    const gitlab = i.repositoryPath.startsWith("/projects/");
    if (
      i.edge.repositoryId !== i.repositoryId ||
      // GitLab: no stack object, and the stack is the blocker's merge request then this one.
      (gitlab
        ? i.stack.id !== null ||
          i.stack.number !== null ||
          members.length !== 2 ||
          members[1]?.nodeId !== i.pr.nodeId
        : i.stack.id === null || i.stack.number === null) ||
      new Set(members.map((m) => m.nodeId)).size !== members.length ||
      new Set(members.map((m) => m.number)).size !== members.length ||
      !members.some(
        (m) =>
          m.nodeId === i.pr.nodeId &&
          m.number === i.pr.number &&
          m.headRef === i.pr.headRef &&
          m.headSha === i.pr.headSha &&
          m.state === "OPEN",
      )
    )
      c.addIssue({
        code: "custom",
        message: "Unstack material is inconsistent",
      });
  });
export type UnstackIdentity = z.output<typeof unstackIdentitySchema>;
export const unstackRecordSchema = z
  .object({
    operationId: id,
    command: unstackCommandSchema,
    identity: unstackIdentitySchema,
    phase: z.enum(unstackPhases),
    revision: z.number().int().positive(),
    reason: z.enum([
      "pending",
      "readback-required",
      "readback-unavailable",
      "authority-changed",
      "identity-changed",
      "unstack-refused",
      "retarget-refused",
      "confirmed",
    ]),
    removed: z.boolean(),
    retargetRejected: z.boolean(),
    newBaseSha: sha.nullable(),
    noEffect: z.enum(["prepared-authority-refused", "unstack-422"]).nullable(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((r, c) => {
    if (
      r.operationId !== r.command.key ||
      r.command.taskId !== r.identity.taskId ||
      r.command.expectedVersion !== r.identity.taskVersion ||
      r.command.materialHash !== materialDigest(r.identity) ||
      ([
        "unstack-confirmed",
        "retarget-attempting",
        "retarget-confirmed",
        "confirmed",
      ].includes(r.phase) &&
        !r.removed) ||
      (["retarget-confirmed", "confirmed"].includes(r.phase) &&
        !r.newBaseSha) ||
      (["prepared", "unstack-attempting", "failed"].includes(r.phase) &&
        r.removed) ||
      (!["retarget-confirmed", "confirmed"].includes(r.phase) &&
        r.newBaseSha !== null) ||
      (!["retarget-attempting", "retarget-confirmed", "confirmed"].includes(
        r.phase,
      ) &&
        r.retargetRejected) ||
      (r.phase === "failed") !== (r.noEffect !== null) ||
      (r.phase === "failed" &&
        (r.reason === "unstack-refused"
          ? r.noEffect !== "unstack-422"
          : r.reason !== "authority-changed" ||
            r.noEffect !== "prepared-authority-refused")) ||
      (r.phase === "confirmed") !== (r.reason === "confirmed")
    )
      c.addIssue({
        code: "custom",
        message: "Unstack journal cannot prove its phase",
      });
  });
export type UnstackRecord = z.output<typeof unstackRecordSchema>;
/** Explicit private identity/ref/object traversal; phase, counts, flags and digests are metadata. */
export function unstackPrivateValues(r: UnstackRecord): string[] {
  const i = r.identity;
  return [
    ...new Set([
      r.operationId,
      r.command.key,
      r.command.taskId,
      i.projectId,
      i.taskId,
      i.repositoryId,
      i.repositoryPath,
      i.pr.nodeId,
      i.pr.headRef,
      i.pr.headSha,
      i.pr.baseRef,
      i.targetBaseRef,
      i.edge.blockerTaskId,
      i.edge.repositoryId,
      i.edge.parentHead,
      ...(i.edge.settledHead ? [i.edge.settledHead] : []),
      ...(i.edge.restackFromSha ? [i.edge.restackFromSha] : []),
      i.stack.baseRef,
      ...i.stack.members.flatMap((m) => [m.nodeId, m.headRef, m.headSha]),
      ...(r.newBaseSha ? [r.newBaseSha] : []),
    ]),
  ];
}
export const unstackTables = `CREATE TABLE IF NOT EXISTS delivery_unstack_operations (
  operationId TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES domain_tasks(id),
  projectId TEXT NOT NULL REFERENCES domain_projects(id), blockerTaskId TEXT NOT NULL REFERENCES domain_tasks(id),
  edgeSequence INTEGER NOT NULL, payloadHash TEXT NOT NULL, phase TEXT NOT NULL,
  revision INTEGER NOT NULL, recordJson TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS delivery_unstack_task ON delivery_unstack_operations(taskId);`;

/**
 * History of operator Unstacks, written before stacking was removed. Nothing writes it now; a
 * confirmed Unstack still retires its dependency edge, and redaction and deletion read it.
 */
export class UnstackStore {
  constructor(private readonly db: Database) {}
  migrate() {
    this.db.exec(unstackTables);
  }
  parse(row: unknown): UnstackRecord {
    const columns = z
      .object({
        operationId: id,
        taskId: id,
        projectId: id,
        blockerTaskId: id,
        edgeSequence: z.number().int().positive(),
        payloadHash: digest,
        phase: z.enum(unstackPhases),
        revision: z.number().int().positive(),
        recordJson: z.string(),
      })
      .strict()
      .parse(row);
    const r = unstackRecordSchema.parse(JSON.parse(columns.recordJson));
    if (
      r.operationId !== columns.operationId ||
      r.identity.taskId !== columns.taskId ||
      r.identity.projectId !== columns.projectId ||
      r.identity.edge.blockerTaskId !== columns.blockerTaskId ||
      r.identity.edge.seq !== columns.edgeSequence ||
      r.phase !== columns.phase ||
      r.revision !== columns.revision ||
      materialDigest(r.command) !== columns.payloadHash
    )
      throw new Error("Invalid persisted Unstack owner/phase");
    return r;
  }
  get(operationId: string): UnstackRecord | null {
    const row = this.db
      .prepare("SELECT * FROM delivery_unstack_operations WHERE operationId=?")
      .get(operationId);
    return row ? this.parse(row) : null;
  }
  records(taskId?: string): UnstackRecord[] {
    const rows = taskId
      ? this.db
          .prepare(
            "SELECT * FROM delivery_unstack_operations WHERE taskId=? ORDER BY rowid",
          )
          .all(taskId)
      : this.db
          .prepare("SELECT * FROM delivery_unstack_operations ORDER BY rowid")
          .all();
    return rows.map((r) => this.parse(r));
  }
  retired(taskId: string, blockerTaskId: string): boolean {
    const edge = this.db
      .prepare(
        "SELECT seq FROM task_dependency_records WHERE taskId=? AND blockerTaskId=?",
      )
      .get(taskId, blockerTaskId) as { seq: number } | undefined;
    return this.records(taskId).some(
      (r) =>
        r.phase === "confirmed" &&
        r.identity.edge.blockerTaskId === blockerTaskId &&
        (!edge || r.identity.edge.seq === edge.seq),
    );
  }
}
