import { initializedWorkspaceLifecycle } from "./workspace-lifecycle.js";
import {
  assertOwnedTaskWritable,
  assertProjectWritable,
  projectAcceptsWrites,
  projectLifecycle,
} from "./project-lifecycle.js";
import { DeliveryStore, withdrawChangeRequestsOnReopen } from "./delivery.js";
import type { ReadinessInputs } from "./delivery-readiness.js";
import { composeIssueBrief, type IssueCommentsRead } from "./issue-brief.js";
import { LeadTextStore } from "./lead-text.js";
import { TaskReviewStore } from "./task-review.js";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { githubIssueTracker } from "./github-source-contracts.js";
import {
  itemColumns,
  itemIs,
  itemKey,
  itemParams,
  migrateSourceStorage,
  sameItem,
  type SourceTracker,
} from "./source-storage.js";
import {
  syncDependencyRecords,
  syncDependentsOf,
} from "./stacked-dependencies.js";
import { transaction, type Database } from "./store.js";
import {
  type ProjectFieldIds,
  type ProjectFieldName,
  projectFieldNames,
  replaceProjectFieldNames,
  withProjectFieldNames,
} from "./project-field-names.js";

const parseRule = (json: unknown) =>
  readinessSchema.nullable().parse(JSON.parse(String(json)) as unknown);

/** Why an imported task is or is not Draft, with its project's rule. */
export interface TaskReadiness {
  rule: Readiness | null;
  outcome: "matched" | "unmet" | "not-evaluated";
  unmet: ReadinessCondition[];
}

export interface IssueSnapshot {
  /** The issue tracker's instance: `github.com`, or a Jira site host. */
  providerInstance: string;
  nodeId: string;
  repositoryId: string;
  repositoryName: string;
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: string[];
  /** The tracker's own status, stored for Jira; GitHub has none. */
  status?: { id: string; name: string; categoryKey: string };
  /** The tracker's single-select field values, stored for Jira; GitHub has none. */
  selectFields?: Array<{ fieldId: string; optionId: string; name: string }>;
  /** Jira: requested select fields the read returned neither a value nor null for. */
  unreadSelectFields?: string[];
  /** Jira: the issues this one "is blocked by", read with it. Not stored with the issue. */
  blockedBy?: IssueSnapshot[];
  projectFields: Array<{
    projectNodeId: string;
    fieldNodeId: string;
    optionNodeId: string;
  }>;
  /** The Project item holding this issue; set only by Project selections. */
  projectItemNodeId?: string;
  /** When the read that produced this Project item began (epoch ms); a later write is newer than it. */
  projectReadAt?: number;
}
/** `resumeAt` (epoch ms) marks a rate-limited read: do not read again before then. */
export type SelectionSnapshot =
  | {
      complete: true;
      issues: IssueSnapshot[];
      reason: null;
      /** A Project selection's single-select fields, as this read listed them. */
      projectFields?: ProjectFieldName[];
    }
  | {
      complete: false;
      issues: IssueSnapshot[];
      reason: string;
      resumeAt?: number;
    };
export type IssueStatus = {
  status: "open" | "closed" | "unknown";
  reason?: string;
  resumeAt?: number;
};
export type BlockerSnapshot = {
  complete: boolean;
  blockers: IssueSnapshot[];
  reason: string | null;
  resumeAt?: number;
};
export interface IssueReference {
  nodeId: string;
  repositoryId: string;
  repositoryName: string;
  number: number;
}

export type { IssueCommentsRead } from "./issue-brief.js";

export interface GitHubObservationBinding {
  projectId: string;
  configVersion: number;
  projectVersion?: number;
  credentialRef: string | null;
}

import {
  nonempty,
  projectFieldsSchema,
  repositoryLinkSchema,
  readinessSchema,
  selectionSchema,
  jiraSelectionSchema,
  evaluateReadiness,
  observedFacts,
  observedFieldsSchema,
  observedStatusSchema,
  type Readiness,
  type ReadinessCondition,
} from "./github-source-contracts.js";
export {
  repositoryLinkSchema,
  readinessSchema,
  selectionSchema,
  githubConfigurationSchema,
  githubConfigurationCommandSchema,
  type GitHubConfigurationInput,
  type GitHubSelection,
} from "./github-source-contracts.js";
export const linkedRepositorySchema = repositoryLinkSchema.extend({
  gitCommonDirectory: z.string().min(1).refine(isAbsolute),
});
export type LinkedRepository = z.output<typeof linkedRepositorySchema>;

export type RepositoryVerificationReason =
  | "path-invalid"
  | "not-checkout"
  | "origin-missing"
  | "origin-provider"
  | "origin-mismatch"
  | "ref-unavailable";
/** A failed checkout check; `actual` is the origin's `owner/name` on `origin-mismatch`. */
export class RepositoryVerificationError extends Error {
  constructor(
    readonly reason: RepositoryVerificationReason,
    readonly actual: string | null = null,
  ) {
    super(`Repository verification failed: ${reason}`);
    this.name = "RepositoryVerificationError";
  }
}
const githubSegment = /^[A-Za-z0-9_.-]{1,100}$/;
/** A GitLab project-path segment; `.` and `..` are excluded separately. */
const gitLabSegment = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}$/;
/** A GitLab project path: 2-21 segments, none `.`, `..` or ending in `.git`. */
export function isGitLabProjectPath(path: string): boolean {
  const parts = path.split("/");
  return (
    parts.length >= 2 &&
    parts.length <= 21 &&
    parts.every(
      (part) =>
        gitLabSegment.test(part) &&
        part !== "." &&
        part !== ".." &&
        !part.endsWith(".git"),
    )
  );
}
/** The host, port, scheme and path of a remote URL or scp-style address; never kept. */
function splitOrigin(url: string): {
  protocol: string | null;
  host: string;
  port: string;
  path: string;
} | null {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    try {
      const parsed = new URL(url);
      return {
        protocol: parsed.protocol,
        host: parsed.hostname,
        port: parsed.port,
        path: decodeURIComponent(parsed.pathname),
      };
    } catch {
      return null;
    }
  }
  const scp = /^(?:[^@/:]+@)?([^/:]+):(.+)$/.exec(url);
  if (!scp?.[1] || !scp[2]) return null;
  return { protocol: null, host: scp[1], port: "", path: scp[2] };
}
const trimmedOriginPath = (path: string) =>
  path
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
/**
 * `owner/name` of a `github.com` remote URL, or null for any other host or shape.
 * Userinfo, a trailing `/` and a `.git` suffix are ignored; the URL itself is never returned.
 */
export function parseGitHubOrigin(
  url: string,
): { owner: string; name: string } | null {
  const origin = splitOrigin(url);
  if (
    !origin ||
    (origin.protocol !== null &&
      !["https:", "ssh:", "git:"].includes(origin.protocol)) ||
    origin.port ||
    origin.host.toLowerCase() !== "github.com"
  )
    return null;
  const parts = trimmedOriginPath(origin.path).split("/");
  const [owner, name] = parts;
  if (
    parts.length !== 2 ||
    !owner ||
    !name ||
    !githubSegment.test(owner) ||
    !githubSegment.test(name) ||
    [owner, name].some((segment) => segment === "." || segment === "..")
  )
    return null;
  return { owner, name };
}
/**
 * The full project path of a remote URL on `host` (compared case-insensitively), or null
 * for another host or shape. Accepts `https://`, `ssh://` (the only form that may carry a
 * port, as identity is host and path) and scp-style addresses; the URL is never returned.
 */
export function parseGitLabOrigin(url: string, host: string): string | null {
  const origin = splitOrigin(url);
  if (
    !origin ||
    origin.host.toLowerCase() !== host.toLowerCase() ||
    !(
      origin.protocol === null ||
      origin.protocol === "ssh:" ||
      (origin.protocol === "https:" && !origin.port)
    )
  )
    return null;
  const path = trimmedOriginPath(origin.path);
  return isGitLabProjectPath(path) ? path : null;
}
/** The repository identity a checkout's `origin` must match. */
export type ExpectedOrigin =
  | { owner: string; name: string }
  | { codeHost: "gitlab"; host: string; projectPath: string };
/** Verifies a local checkout; the host supplies the implementation (see `DomainStore`). */
export type RepositoryVerifier = (
  input: z.output<typeof repositoryLinkSchema>,
  expectedOrigin?: ExpectedOrigin,
) => Promise<LinkedRepository>;

type Row = Record<string, string | number | null>;

/** SQL testing for a recorded own-delivery closure of the item key `item` that no reopen superseded. */
export function effectiveOwnClosure(
  item: readonly [string, string, string],
): string {
  return `EXISTS (SELECT 1 FROM source_closures d WHERE d.provider = ${item[0]}
    AND d.instance = ${item[1]} AND d.externalId = ${item[2]}
    AND NOT EXISTS (SELECT 1 FROM source_closure_supersessions s
      WHERE ${sameItem("s", "d")} AND s.operationId = d.operationId))`;
}

/**
 * Whether the rule held apart from the closure itself. Closing moves a Jira status to Done, and a
 * sync may have stored it before this runs, so a status condition cannot count against a closure
 * made through the tracker's own status.
 * shortcut: a mixed any-mode rule whose only satisfier was the status reads as unmet (the pre-close status is not kept), which holds the task; revisit if it matters.
 */
function closureReadinessProof(
  rule: Readiness | null,
  facts: Parameters<typeof evaluateReadiness>[1],
  hasStatus: boolean,
  frozenFields: ReadinessInputs["components"] | null = null,
): boolean {
  const readiness = evaluateReadiness(rule, facts);
  if (frozenFields && rule) {
    const replacements = new Map(
      frozenFields.map((c) => [c.id, c.value ?? []]),
    );
    const referenced = rule.conditions.filter(
      (c) => c.kind === "project-field",
    );
    const fields = facts.fields.filter(
      (f) =>
        !replacements.has(`project-field:${f.projectNodeId}:${f.fieldNodeId}`),
    );
    for (const c of referenced) {
      const options = replacements.get(
        `project-field:${c.projectNodeId}:${c.fieldNodeId}`,
      );
      if (options)
        for (const optionNodeId of options)
          fields.push({
            projectNodeId: c.projectNodeId,
            fieldNodeId: c.fieldNodeId,
            optionNodeId,
          });
    }
    if (evaluateReadiness(rule, { ...facts, fields }).satisfied) return true;
  }
  return (
    readiness.satisfied ||
    (hasStatus && readiness.unmet.every((c) => c.kind === "status"))
  );
}

/** Provider-owned observations. Each selection's complete generation commits atomically. */
export class GitHubSourceStore {
  /**
   * `tracker` binds the items entered by `externalId`; a method entered by task reads the
   * tracker from the task's row. shortcut: this GitHub-named store also serves Jira, rename
   * when a third tracker lands.
   */
  constructor(
    private readonly db: Database,
    private readonly tracker: SourceTracker = githubIssueTracker,
  ) {}

  /** One store per Jira site that has a source or imported items. */
  jiraStores(): GitHubSourceStore[] {
    return (
      this.db
        .prepare(
          `SELECT instance FROM external_items WHERE provider = 'jira'
           UNION SELECT instance FROM project_task_sources WHERE provider = 'jira'`,
        )
        .all() as Row[]
    ).map((row) =>
      this.forTracker({ provider: "jira", instance: String(row.instance) }),
    );
  }

  /** The store bound to another issue tracker over the same database. */
  forTracker(tracker: SourceTracker): GitHubSourceStore {
    return new GitHubSourceStore(this.db, tracker);
  }

  private key(nodeId: string) {
    return itemKey(nodeId, this.tracker);
  }

  /** The store bound to the tracker of `taskId`'s item, or this one for a local task. */
  private ownerOf(taskId: string): GitHubSourceStore {
    const row = this.db
      .prepare("SELECT provider, instance FROM external_items WHERE taskId = ?")
      .get(taskId) as SourceTracker | undefined;
    return !row ||
      (row.provider === this.tracker.provider &&
        row.instance === this.tracker.instance)
      ? this
      : new GitHubSourceStore(this.db, row);
  }

  private ownerWritable(taskId: string): boolean {
    const task = this.db
      .prepare("SELECT projectId FROM domain_tasks WHERE id = ?")
      .get(taskId) as { projectId: string } | undefined;
    return task !== undefined && projectAcceptsWrites(this.db, task.projectId);
  }

  private currentBinding(
    binding: GitHubObservationBinding,
    selectionId?: string,
  ): boolean {
    if (!projectAcceptsWrites(this.db, binding.projectId)) return false;
    if (
      binding.projectVersion !== undefined &&
      projectLifecycle(this.db, binding.projectId).version !==
        binding.projectVersion
    )
      return false;
    const current = this.db
      .prepare(
        "SELECT version, credentialRef FROM project_task_sources WHERE projectId = ?",
      )
      .get(binding.projectId) as Row | undefined;
    if (
      !current ||
      Number(current.version) !== binding.configVersion ||
      current.credentialRef !== binding.credentialRef
    )
      return false;
    return (
      !selectionId ||
      Boolean(
        this.db
          .prepare(
            "SELECT 1 FROM project_active_selections WHERE projectId = ? AND selectionId = ? AND configVersion = ?",
          )
          .get(binding.projectId, selectionId, binding.configVersion),
      )
    );
  }

  /** The domain migration already runs this; it stays for stores opened on their own. */
  migrate(): void {
    transaction(this.db, () => migrateSourceStorage(this.db));
  }

  issue(nodeId: string): Row | undefined {
    return this.db
      .prepare(
        `SELECT instance AS providerInstance, externalId AS nodeId, taskId, containerId AS repositoryId,
          containerName AS repositoryName, number AS issueNumber, observedTitle, observedBody,
          observedState, labels FROM external_items WHERE ${itemIs()}`,
      )
      .get(...this.key(nodeId)) as Row | undefined;
  }

  /** The tracker's own status of an issue as JSON `{id,name,categoryKey}`; null for GitHub. */
  observedStatus(nodeId: string): string | null {
    const row = this.db
      .prepare(`SELECT observedStatus FROM external_items WHERE ${itemIs()}`)
      .get(...this.key(nodeId)) as Row | undefined;
    return row?.observedStatus === undefined || row.observedStatus === null
      ? null
      : String(row.observedStatus);
  }

  /**
   * For a tracker whose items have no Project item (Jira): the tracker status stored for the issue
   * and when it was read, or `null` when the issue has no membership in the project. The status is
   * shared by every project that reads the issue, so its time is the newest read in any of them.
   */
  membershipRead(
    projectId: string,
    nodeId: string,
  ): { readAt: number | null; statusId: string | null } | null {
    const member = this.db
      .prepare(
        `SELECT 1 FROM source_memberships WHERE projectId = ? AND ${itemIs()}`,
      )
      .get(projectId, ...this.key(nodeId));
    if (!member) return null;
    const row = this.db
      .prepare(
        `SELECT MAX(readAt) AS readAt FROM source_memberships WHERE ${itemIs()}`,
      )
      .get(...this.key(nodeId)) as Row;
    const status = this.observedStatus(nodeId);
    return {
      readAt: row.readAt === null ? null : Number(row.readAt),
      statusId:
        status === null
          ? null
          : observedStatusSchema.parse(JSON.parse(status) as unknown).id,
    };
  }

  memberships(nodeId: string): Row[] {
    return this.db
      .prepare(
        `SELECT projectId, selectionId, externalId AS nodeId, fields AS projectFields FROM source_memberships WHERE ${itemIs()} ORDER BY selectionId, projectId`,
      )
      .all(...this.key(nodeId)) as Row[];
  }

  /** An issue's current item in one Project selection, with its stored Project field values. */
  membershipItem(
    projectId: string,
    selectionId: string,
    nodeId: string,
  ): {
    itemNodeId: string;
    projectFields: z.output<typeof projectFieldsSchema>;
    /** Epoch ms of the read that last set these fields, or null before it was recorded. */
    readAt: number | null;
  } | null {
    const row = this.db
      .prepare(
        `SELECT itemId AS itemNodeId, fields AS projectFields, readAt FROM source_memberships WHERE projectId = ? AND selectionId = ? AND ${itemIs()}`,
      )
      .get(projectId, selectionId, ...this.key(nodeId)) as Row | undefined;
    if (!row?.itemNodeId) return null;
    return {
      itemNodeId: String(row.itemNodeId),
      projectFields: projectFieldsSchema.parse(
        JSON.parse(String(row.projectFields)),
      ),
      readAt: row.readAt === null ? null : Number(row.readAt),
    };
  }

  syncState(projectId: string, selectionId: string): Row | undefined {
    return this.db
      .prepare(
        "SELECT projectId, selectionId, complete, reason, refreshedAt FROM source_sync_state WHERE projectId = ? AND selectionId = ?",
      )
      .get(projectId, selectionId) as Row | undefined;
  }

  /** The latest operator decision on the item's source hold; history only, it gates nothing. */
  reviewDecision(nodeId: string): Row | undefined {
    return this.db
      .prepare(
        `SELECT decision, decidedAt FROM source_review_decisions WHERE ${itemIs()} ORDER BY id DESC LIMIT 1`,
      )
      .get(...this.key(nodeId)) as Row | undefined;
  }

  /** Set only while a Done task was completed by provider closure. */
  providerCompletion(taskId: string): Row | undefined {
    return this.db
      .prepare(
        "SELECT externalId AS nodeId, completedAt FROM source_completions WHERE taskId = ?",
      )
      .get(taskId) as Row | undefined;
  }

  /**
   * Completes a closure-held task under every closed-issue setting once its execution and
   * delivery have settled. Every condition is rechecked here, and `settled` runs inside the
   * same transaction.
   */
  completeFromProviderClosure(taskId: string, settled: () => boolean): boolean {
    return transaction(this.db, () => {
      if (!this.ownerWritable(taskId)) return false;
      const task = this.db
        .prepare(`SELECT e.externalId AS nodeId, e.provider, e.instance, t.projectId FROM external_items e
        JOIN domain_tasks t ON t.id = e.taskId
        WHERE e.taskId = ? AND t.state = 'open' AND e.observedState = 'closed'
          AND EXISTS (SELECT 1 FROM source_holds h
            WHERE ${sameItem("h", "e")} AND h.active = 1 AND h.reason = 'closed')
          AND NOT ${effectiveOwnClosure(itemColumns("e"))}`)
        .get(taskId) as Row | undefined;
      // An unsuperseded own closure is never provider closure, proved or not.
      if (
        !task ||
        new DeliveryStore(this.db).ownsConfirmedClosure(
          taskId,
          String(task.nodeId),
        )
      )
        return false;
      const memberships = this.db
        .prepare(`SELECT CASE WHEN a.configVersion = c.version THEN s.complete ELSE 0 END AS complete
        FROM source_memberships m
        JOIN project_task_sources c ON c.projectId = m.projectId
        LEFT JOIN source_sync_state s ON s.projectId = m.projectId AND s.selectionId = m.selectionId
        LEFT JOIN project_active_selections a ON a.projectId = m.projectId AND a.selectionId = m.selectionId
        WHERE ${itemIs("m")} AND m.projectId = ?`)
        .all(
          String(task.provider),
          String(task.instance),
          String(task.nodeId),
          String(task.projectId),
        ) as Row[];
      if (
        memberships.length === 0 ||
        memberships.some((row) => Number(row.complete) !== 1) ||
        new DeliveryStore(this.db).closureCompletionWait(taskId) ||
        !settled()
      )
        return false;
      this.db
        .prepare(
          "UPDATE domain_tasks SET state = 'done', version = version + 1 WHERE id = ?",
        )
        .run(taskId);
      this.db
        .prepare(
          "INSERT INTO source_completions (taskId, provider, instance, externalId, completedAt) VALUES (?, ?, ?, ?, ?)",
        )
        .run(
          taskId,
          String(task.provider),
          String(task.instance),
          String(task.nodeId),
          new Date().toISOString(),
        );
      initializedWorkspaceLifecycle(this.db)?.taskStateChanged(taskId, "done");
      new LeadTextStore(this.db).recordHandback(taskId, "done");
      return true;
    });
  }

  hold(nodeId: string): Row | undefined {
    return this.db
      .prepare(
        `SELECT active, reason, generation FROM source_holds WHERE ${itemIs()}`,
      )
      .get(...this.key(nodeId)) as Row | undefined;
  }

  conflicts(): Array<{ nodeId: string; taskId: string; projectIds: string[] }> {
    const rows = this.db
      .prepare(`SELECT e.externalId AS nodeId, e.taskId, m.projectId
      FROM external_items e JOIN source_memberships m ON ${sameItem("m", "e")}
      WHERE e.provider = ? AND e.instance = ?
        AND NOT EXISTS (SELECT 1 FROM source_placement_decisions d WHERE ${sameItem("d", "e")})
        AND NOT EXISTS (SELECT 1 FROM domain_assignments a WHERE a.taskId = e.taskId)
      ORDER BY e.externalId, m.projectId`)
      .all(this.tracker.provider, this.tracker.instance) as Row[];
    const grouped = new Map<
      string,
      { nodeId: string; taskId: string; projectIds: Set<string> }
    >();
    for (const row of rows) {
      const nodeId = String(row.nodeId);
      const item = grouped.get(nodeId) ?? {
        nodeId,
        taskId: String(row.taskId),
        projectIds: new Set<string>(),
      };
      item.projectIds.add(String(row.projectId));
      grouped.set(nodeId, item);
    }
    return [...grouped.values()]
      .filter((item) => item.projectIds.size > 1)
      .map((item) => ({
        nodeId: item.nodeId,
        taskId: item.taskId,
        projectIds: [...item.projectIds],
      }));
  }

  /** The issue's recorded blockers, with the cab task each was imported as when it is in the blocked task's project. */
  nativeBlockers(nodeId: string): Row[] {
    return this.db
      .prepare(
        `SELECT b.blockerExternalId AS blockerNodeId, b.containerId AS repositoryId,
          b.containerName AS repositoryName, b.number AS issueNumber, b.status,
          i.taskId, t.title AS taskTitle FROM source_native_blockers b
          LEFT JOIN imported_tasks i ON i.provider = b.provider AND i.instance = b.instance
            AND i.externalId = b.blockerExternalId
            AND (SELECT projectId FROM tasks WHERE id = i.taskId) =
              (SELECT bt.projectId FROM imported_tasks bi JOIN tasks bt ON bt.id = bi.taskId
                WHERE ${sameItem("bi", "b")})
          LEFT JOIN tasks t ON t.id = i.taskId
          WHERE ${itemIs("b")} ORDER BY b.blockerExternalId`,
      )
      .all(...this.key(nodeId)) as Row[];
  }

  activeHolds(): Array<{
    nodeId: string;
    taskId: string;
    reason: string;
    generation: number;
  }> {
    const rows = this.db
      .prepare(`SELECT h.externalId AS nodeId, e.taskId, h.reason, h.generation
      FROM source_holds h JOIN external_items e ON ${sameItem("e", "h")}
      WHERE h.active = 1 AND h.provider = ? AND h.instance = ? ORDER BY h.externalId`)
      .all(this.tracker.provider, this.tracker.instance) as Row[];
    return rows.map((row) => ({
      nodeId: String(row.nodeId),
      taskId: String(row.taskId),
      reason: String(row.reason),
      generation: Number(row.generation),
    }));
  }

  localBlockerReferences(): Array<{
    projectId: string;
    reference: IssueReference;
  }> {
    const rows = this.db
      .prepare(`SELECT DISTINCT t.projectId, e.externalId AS nodeId, e.containerId AS repositoryId,
      e.containerName AS repositoryName, e.number AS issueNumber FROM local_dependencies d
      JOIN external_items e ON e.taskId = d.blockerTaskId
      JOIN domain_tasks t ON t.id = e.taskId
      WHERE e.provider = ? AND e.instance = ? ORDER BY e.externalId`)
      .all(this.tracker.provider, this.tracker.instance) as Row[];
    return rows.map((row) => ({
      projectId: String(row.projectId),
      reference: {
        nodeId: String(row.nodeId),
        repositoryId: String(row.repositoryId),
        repositoryName: String(row.repositoryName),
        number: Number(row.issueNumber),
      },
    }));
  }

  recordIssueStatus(
    nodeId: string,
    observation: IssueStatus,
    binding?: GitHubObservationBinding & { reference: IssueReference },
  ): boolean {
    return transaction(this.db, () => {
      const issue = this.issue(nodeId);
      if (
        binding &&
        (!this.currentBinding(binding) ||
          !issue ||
          issue.nodeId !== binding.reference.nodeId ||
          issue.repositoryId !== binding.reference.repositoryId ||
          issue.repositoryName !== binding.reference.repositoryName ||
          Number(issue.issueNumber) !== binding.reference.number ||
          !this.db
            .prepare(
              "SELECT 1 FROM domain_tasks WHERE id = ? AND projectId = ?",
            )
            .get(String(issue.taskId), binding.projectId))
      ) {
        return false;
      }
      if (!issue) throw new Error("Unknown imported issue");
      const prior = this.db
        .prepare(`SELECT status FROM external_item_status WHERE ${itemIs()}`)
        .get(...this.key(nodeId)) as Row | undefined;
      this.db
        .prepare(
          "INSERT INTO external_item_status (provider, instance, externalId, status, reason, refreshedAt) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(provider, instance, externalId) DO UPDATE SET status = excluded.status, reason = excluded.reason, refreshedAt = excluded.refreshedAt",
        )
        .run(
          ...this.key(nodeId),
          observation.status,
          observation.reason ?? null,
          new Date().toISOString(),
        );
      if ((prior?.status === "closed") !== (observation.status === "closed"))
        this.db
          .prepare(
            "UPDATE domain_tasks SET version = version + 1 WHERE projectId IN (SELECT id FROM domain_projects WHERE archived = 0) AND id IN (SELECT taskId FROM local_dependencies WHERE blockerTaskId = ?)",
          )
          .run(String(issue.taskId));
      return true;
    });
  }

  /** Each imported task's current version, for every provider; read before startup invalidation. */
  importedTaskVersions(): Map<string, number> {
    const rows = this.db
      .prepare(
        "SELECT id, version FROM domain_tasks WHERE id IN (SELECT taskId FROM external_items)",
      )
      .all() as { id: string; version: number }[];
    return new Map(rows.map((row) => [row.id, Number(row.version)]));
  }

  invalidateProviderObservations(): void {
    transaction(this.db, () => {
      this.db
        .prepare(`UPDATE domain_tasks SET importedBlockers = 'unknown', version = version + 1
        WHERE projectId IN (SELECT id FROM domain_projects WHERE archived = 0)
          AND id IN (SELECT taskId FROM external_items WHERE provider = ? AND instance = ?)
          AND importedBlockers != 'unknown'`)
        .run(this.tracker.provider, this.tracker.instance);
      this.db
        .prepare(`UPDATE domain_tasks SET version = version + 1
        WHERE projectId IN (SELECT id FROM domain_projects WHERE archived = 0)
          AND id IN (SELECT d.taskId FROM local_dependencies d
          JOIN external_items e ON e.taskId = d.blockerTaskId
          JOIN external_item_status s ON ${sameItem("s", "e")}
          WHERE s.status = 'closed' AND e.provider = ? AND e.instance = ?)`)
        .run(this.tracker.provider, this.tracker.instance);
      this.db
        .prepare(
          "UPDATE external_item_status SET status = 'unknown', reason = 'startup-refresh-required' WHERE provider = ? AND instance = ?",
        )
        .run(this.tracker.provider, this.tracker.instance);
      this.db
        .prepare(
          "UPDATE source_dependency_observations SET complete = 0, reason = 'startup-refresh-required' WHERE provider = ? AND instance = ? AND externalId IN (SELECT e.externalId FROM external_items e JOIN domain_tasks t ON t.id = e.taskId JOIN domain_projects p ON p.id = t.projectId WHERE e.provider = ? AND e.instance = ? AND p.archived = 0)",
        )
        .run(
          this.tracker.provider,
          this.tracker.instance,
          this.tracker.provider,
          this.tracker.instance,
        );
      this.db
        .prepare(
          "UPDATE source_sync_state SET complete = 0, reason = 'startup-refresh-required' WHERE projectId IN (SELECT id FROM domain_projects WHERE archived = 0)",
        )
        .run();
    });
  }

  /** A failed credential check invalidates knowledge, never fabricates a provider attempt. */
  invalidateCredentialFailure(
    binding: GitHubObservationBinding,
    reason:
      | "missing-credential"
      | "invalid-credential-reference"
      | "gh-not-installed"
      | "gh-not-signed-in"
      | "gh-unreadable",
  ): boolean {
    const controlled = z
      .enum([
        "missing-credential",
        "invalid-credential-reference",
        "gh-not-installed",
        "gh-not-signed-in",
        "gh-unreadable",
      ])
      .parse(reason);
    return transaction(this.db, () => {
      if (!this.currentBinding(binding)) return false;
      this.db
        .prepare(`UPDATE domain_tasks SET importedBlockers = 'unknown', version = version + 1
        WHERE projectId = ? AND id IN (SELECT taskId FROM external_items) AND importedBlockers != 'unknown'`)
        .run(binding.projectId);
      this.db
        .prepare(`UPDATE domain_tasks SET version = version + 1
        WHERE projectId IN (SELECT id FROM domain_projects WHERE archived = 0)
          AND id IN (SELECT d.taskId FROM local_dependencies d
          JOIN external_items e ON e.taskId = d.blockerTaskId
          JOIN domain_tasks b ON b.id = e.taskId
          JOIN external_item_status s ON ${sameItem("s", "e")}
          WHERE b.projectId = ? AND s.status = 'closed')`)
        .run(binding.projectId);
      this.db
        .prepare(`UPDATE external_item_status SET status = 'unknown', reason = ?
        WHERE (provider, instance, externalId) IN (SELECT e.provider, e.instance, e.externalId FROM external_items e
          JOIN domain_tasks t ON t.id = e.taskId WHERE t.projectId = ?)`)
        .run(controlled, binding.projectId);
      this.db
        .prepare(`UPDATE source_dependency_observations SET complete = 0, reason = ?
        WHERE (provider, instance, externalId) IN (SELECT e.provider, e.instance, e.externalId FROM external_items e
          JOIN domain_tasks t ON t.id = e.taskId WHERE t.projectId = ?)`)
        .run(controlled, binding.projectId);
      this.db
        .prepare(`UPDATE domain_tasks SET version = version + 1
        WHERE projectId = ? AND id IN (SELECT e.taskId FROM external_items e
          JOIN source_memberships m ON ${sameItem("m", "e")}
          JOIN source_sync_state s ON s.projectId = m.projectId AND s.selectionId = m.selectionId
          JOIN project_active_selections a ON a.projectId = m.projectId AND a.selectionId = m.selectionId
          WHERE m.projectId = ? AND a.configVersion = ? AND s.complete = 1)`)
        .run(binding.projectId, binding.projectId, binding.configVersion);
      this.db
        .prepare(`UPDATE source_sync_state SET complete = 0, reason = ?
        WHERE projectId = ? AND selectionId IN (SELECT selectionId FROM project_active_selections
          WHERE projectId = ? AND configVersion = ?)`)
        .run(
          controlled,
          binding.projectId,
          binding.projectId,
          binding.configVersion,
        );
      return true;
    });
  }

  /** Whether a per-issue read made under `binding` still describes the imported `issue`. */
  private boundIssue(
    nodeId: string,
    issue: Row,
    binding?: GitHubObservationBinding & {
      selectionId: string;
      reference: IssueReference;
    },
  ): boolean {
    return (
      this.ownerWritable(String(issue.taskId)) &&
      (!binding ||
        (this.currentBinding(binding, binding.selectionId) &&
          nodeId === binding.reference.nodeId &&
          issue.repositoryId === binding.reference.repositoryId &&
          issue.repositoryName === binding.reference.repositoryName &&
          Number(issue.issueNumber) === binding.reference.number &&
          Boolean(
            this.db
              .prepare(
                `SELECT 1 FROM source_memberships WHERE projectId = ? AND selectionId = ? AND ${itemIs()}`,
              )
              .get(binding.projectId, binding.selectionId, ...this.key(nodeId)),
          )))
    );
  }

  /**
   * The most recently read repository name (`owner/name`) of each given repository ID that this
   * tracker has imported an issue from. Display only: IDs remain the identity.
   */
  repositoryNames(repositoryIds: readonly string[]): Map<string, string> {
    const names = new Map<string, string>();
    if (repositoryIds.length === 0) return names;
    // Every write of an item's name also upserts its membership's `readAt`, and an update keeps
    // the item's rowid, so the last read orders the rows and the rowid breaks ties. Oldest first,
    // so the newest observation overwrites.
    for (const row of this.db
      .prepare(
        `SELECT i.containerId, i.containerName FROM external_items i
         LEFT JOIN (
           SELECT provider, instance, externalId, MAX(readAt) AS readAt
           FROM source_memberships GROUP BY provider, instance, externalId
         ) m USING (provider, instance, externalId)
         WHERE i.provider = ? AND i.instance = ? AND i.containerId IN (${repositoryIds.map(() => "?").join(",")})
         ORDER BY COALESCE(m.readAt, 0), i.rowid`,
      )
      .all(
        this.tracker.provider,
        this.tracker.instance,
        ...repositoryIds,
      ) as Row[])
      names.set(String(row.containerId), String(row.containerName));
    return names;
  }

  /** The task's stored issue brief, or null when it has none. */
  issueBrief(taskId: string): { text: string; truncated: boolean } | null {
    const row = this.db
      .prepare(
        `SELECT b.brief, b.truncated FROM source_issue_briefs b JOIN external_items e ON ${sameItem("b", "e")} WHERE e.taskId = ?`,
      )
      .get(taskId) as Row | undefined;
    return row
      ? { text: String(row.brief), truncated: Number(row.truncated) === 1 }
      : null;
  }

  /**
   * Stores the issue brief a complete comment read composes; a changed brief is a live text
   * change (a new source revision, no hold or version bump). An incomplete read keeps the
   * stored brief. Returns false when the read's binding is stale.
   */
  reconcileIssueBrief(
    nodeId: string,
    read: IssueCommentsRead,
    binding?: GitHubObservationBinding & {
      selectionId: string;
      reference: IssueReference;
    },
  ): boolean {
    return transaction(this.db, () => {
      const issue = this.issue(nodeId);
      if (!issue) throw new Error("Unknown imported issue");
      if (!this.boundIssue(nodeId, issue, binding)) return false;
      if (!read.complete) return true;
      const taskId = String(issue.taskId);
      const next = composeIssueBrief(read.comments);
      const stored = this.issueBrief(taskId);
      if (stored?.text === next?.text && stored?.truncated === next?.truncated)
        return true;
      if (next)
        this.db
          .prepare(
            `INSERT INTO source_issue_briefs (provider, instance, externalId, brief, truncated) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(provider, instance, externalId) DO UPDATE SET brief = excluded.brief, truncated = excluded.truncated`,
          )
          .run(...this.key(nodeId), next.text, Number(next.truncated));
      else
        this.db
          .prepare(`DELETE FROM source_issue_briefs WHERE ${itemIs()}`)
          .run(...this.key(nodeId));
      if (stored?.text !== next?.text)
        new TaskReviewStore(this.db).captureSource(
          taskId,
          this.tracker.provider === "jira" ? "jira" : "github",
          {
            title: String(issue.observedTitle),
            body: String(issue.observedBody),
          },
        );
      return true;
    });
  }

  reconcileBlockers(
    nodeId: string,
    snapshot: BlockerSnapshot,
    binding?: GitHubObservationBinding & {
      selectionId: string;
      reference: IssueReference;
    },
  ): boolean {
    return transaction(this.db, () => {
      const issue = this.issue(nodeId);
      if (!issue) throw new Error("Unknown imported issue");
      if (!this.boundIssue(nodeId, issue, binding)) return false;
      if (snapshot.complete) {
        this.db
          .prepare(`DELETE FROM source_native_blockers WHERE ${itemIs()}`)
          .run(...this.key(nodeId));
        for (const blocker of snapshot.blockers) {
          if (blocker.providerInstance !== this.tracker.instance)
            throw new Error("Provider identity mismatch");
          this.db
            .prepare(
              "INSERT OR IGNORE INTO source_native_blockers (provider, instance, externalId, blockerExternalId, containerId, containerName, number, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .run(
              ...this.key(nodeId),
              blocker.nodeId,
              blocker.repositoryId,
              blocker.repositoryName,
              blocker.number,
              blocker.state,
            );
        }
        syncDependencyRecords(this.db, String(issue.taskId));
      }
      this.db
        .prepare(
          "INSERT INTO source_dependency_observations (provider, instance, externalId, complete, reason, refreshedAt) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(provider, instance, externalId) DO UPDATE SET complete = excluded.complete, reason = excluded.reason, refreshedAt = excluded.refreshedAt",
        )
        .run(
          ...this.key(nodeId),
          Number(snapshot.complete),
          snapshot.reason,
          new Date().toISOString(),
        );
      const state = !snapshot.complete
        ? "unknown"
        : this.nativeBlockers(nodeId).some(
              (blocker) => blocker.status === "open",
            )
          ? "blocked"
          : "clear";
      const task = this.db
        .prepare("SELECT importedBlockers FROM domain_tasks WHERE id = ?")
        .get(String(issue.taskId)) as Row;
      if (task.importedBlockers !== state)
        this.db
          .prepare(
            "UPDATE domain_tasks SET importedBlockers = ?, version = version + 1 WHERE id = ?",
          )
          .run(state, String(issue.taskId));
      return true;
    });
  }

  reconcileSelection(
    projectId: string,
    selectionId: string,
    snapshot: SelectionSnapshot,
    binding?: GitHubObservationBinding,
  ): boolean {
    return transaction(this.db, () => {
      if (!projectAcceptsWrites(this.db, projectId)) return false;
      if (
        binding &&
        (binding.projectId !== projectId ||
          !this.currentBinding(binding, selectionId))
      ) {
        return false;
      }
      const config = this.db
        .prepare(
          "SELECT version, readiness, selections, closedIssues FROM project_task_sources WHERE projectId = ?",
        )
        .get(projectId) as Row | undefined;
      if (!config) throw new Error("GitHub selection is not active");
      const active = this.db
        .prepare(
          "SELECT 1 FROM project_active_selections WHERE projectId = ? AND selectionId = ? AND configVersion = ?",
        )
        .get(projectId, selectionId, Number(config.version)) as Row | undefined;
      if (!active) throw new Error("GitHub selection is not active");
      const selections = z
        .array(z.union([selectionSchema, jiraSelectionSchema]))
        .parse(JSON.parse(String(config.selections)) as unknown);
      const selection = selections.find((s) => s.id === selectionId);
      if (!selection) throw new Error("Unknown GitHub selection");
      // Names only label stored node IDs; a partial read may list fields partially, so it keeps them.
      if (
        snapshot.complete &&
        snapshot.projectFields &&
        selection.kind === "project"
      )
        replaceProjectFieldNames(
          this.db,
          selection.projectNodeId,
          snapshot.projectFields,
        );
      const previousSync = this.syncState(projectId, selectionId);
      const seen = new Set<string>();
      // Closed issues this read left unimported; counted as observed without a task.
      const skipped = new Set<string>();
      const sourceCaptures: {
        taskId: string;
        kind: "github" | "jira";
        supplied: { title: string; body: string };
      }[] = [];
      const sourceKind = this.tracker.provider === "jira" ? "jira" : "github";
      // Tasks imported Done: later edits are changes since that handback.
      const importedDone: string[] = [];
      for (const issue of snapshot.issues) {
        if (issue.providerInstance !== this.tracker.instance)
          throw new Error("Provider identity mismatch");
        if (seen.has(issue.nodeId)) continue;
        seen.add(issue.nodeId);
        const existing = this.issue(issue.nodeId);
        let taskId: string;
        // An issue cab is publishing is not new: its task is converted when the create resolves.
        if (!existing && this.publishingIssue(issue)) continue;
        if (!existing) {
          // A closed issue is imported, as Done, only by an Import as Done source on a complete read.
          const importClosed =
            config.closedIssues === "done" && snapshot.complete;
          if (issue.state === "closed" && !importClosed) {
            skipped.add(issue.nodeId);
            continue;
          }
          taskId = randomUUID();
          this.db
            .prepare(
              "INSERT INTO tasks (id, projectId, title) VALUES (?, ?, ?)",
            )
            .run(taskId, projectId, issue.title);
          this.db
            .prepare(
              "INSERT INTO domain_tasks (id, projectId, version, outcome, ready, state, importedBlockers) VALUES (?, ?, 1, ?, 0, ?, 'unknown')",
            )
            .run(
              taskId,
              projectId,
              issue.body,
              issue.state === "closed" ? "done" : "open",
            );
          this.db
            .prepare(
              "INSERT INTO imported_tasks (taskId, provider, instance, externalId, containerId) VALUES (?, ?, ?, ?, ?)",
            )
            .run(taskId, ...this.key(issue.nodeId), issue.repositoryId);
          syncDependentsOf(this.db, taskId);
          this.db
            .prepare(
              "INSERT INTO external_items (provider, instance, externalId, taskId, containerId, containerName, number, observedTitle, observedBody, observedState, labels, observedStatus, observedFields) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .run(
              ...this.key(issue.nodeId),
              taskId,
              issue.repositoryId,
              issue.repositoryName,
              issue.number,
              issue.title,
              issue.body,
              issue.state,
              JSON.stringify(issue.labels),
              issue.status ? JSON.stringify(issue.status) : null,
              issue.selectFields ? JSON.stringify(issue.selectFields) : null,
            );
          if (issue.state === "closed") {
            this.db
              .prepare(
                "INSERT INTO source_completions (taskId, provider, instance, externalId, completedAt) VALUES (?, ?, ?, ?, ?)",
              )
              .run(taskId, ...this.key(issue.nodeId), new Date().toISOString());
            importedDone.push(taskId);
          }
        } else {
          taskId = String(existing.taskId);
          if (this.ownerWritable(taskId)) {
            this.adoptText(taskId, issue);
            this.db
              .prepare(
                `UPDATE external_items SET containerId = ?, containerName = ?, number = ?, observedTitle = ?, observedBody = ?, observedState = ?, labels = ?, observedStatus = ?, observedFields = ? WHERE ${itemIs()}`,
              )
              .run(
                issue.repositoryId,
                issue.repositoryName,
                issue.number,
                issue.title,
                issue.body,
                issue.state,
                JSON.stringify(issue.labels),
                issue.status ? JSON.stringify(issue.status) : null,
                issue.selectFields ? JSON.stringify(issue.selectFields) : null,
                ...this.key(issue.nodeId),
              );
          }
        }
        if (issue.unreadSelectFields && this.ownerWritable(taskId))
          new DeliveryStore(this.db).recordReadinessCoverage(
            taskId,
            issue.unreadSelectFields,
          );
        this.db
          .prepare(
            "INSERT INTO source_memberships (projectId, selectionId, provider, instance, externalId, fields, itemId, readAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(projectId, selectionId, provider, instance, externalId) DO UPDATE SET fields = excluded.fields, itemId = excluded.itemId, readAt = excluded.readAt, missedReads = NULL",
          )
          .run(
            projectId,
            selectionId,
            ...this.key(issue.nodeId),
            JSON.stringify(issue.projectFields),
            issue.projectItemNodeId ?? null,
            issue.projectReadAt ?? Date.now(),
          );
        if (!this.ownerWritable(taskId)) continue;
        sourceCaptures.push({
          taskId,
          kind: sourceKind,
          supplied: { title: issue.title, body: issue.body },
        });
        this.updateReadiness(taskId);
        if (snapshot.complete) this.releaseSourceHold(taskId);
      }
      new TaskReviewStore(this.db).captureSources(sourceCaptures);
      const leadText = new LeadTextStore(this.db);
      for (const taskId of importedDone)
        leadText.recordHandback(taskId, "done");
      if (snapshot.complete) {
        const old = this.db
          .prepare(
            "SELECT externalId AS nodeId, missedReads FROM source_memberships WHERE projectId = ? AND selectionId = ?",
          )
          .all(projectId, selectionId) as Row[];
        for (const membership of old)
          if (!seen.has(String(membership.nodeId))) {
            // GitHub's lists trail a create: a just-published issue survives one complete read that omits it.
            if (membership.missedReads === 0) {
              this.db
                .prepare(
                  `UPDATE source_memberships SET missedReads = 1 WHERE projectId = ? AND selectionId = ? AND ${itemIs()}`,
                )
                .run(
                  projectId,
                  selectionId,
                  ...this.key(String(membership.nodeId)),
                );
              continue;
            }
            this.db
              .prepare(
                `DELETE FROM source_memberships WHERE projectId = ? AND selectionId = ? AND ${itemIs()}`,
              )
              .run(
                projectId,
                selectionId,
                ...this.key(String(membership.nodeId)),
              );
            const external = this.issue(String(membership.nodeId));
            if (external && this.ownerWritable(String(external.taskId)))
              this.updateReadiness(String(external.taskId));
          }
      } else {
        const retained = this.db
          .prepare(`SELECT e.externalId AS nodeId, e.taskId FROM source_memberships m
          JOIN external_items e ON ${sameItem("e", "m")}
          WHERE m.projectId = ? AND m.selectionId = ?`)
          .all(projectId, selectionId) as Row[];
        for (const issue of retained) {
          if (!this.ownerWritable(String(issue.taskId))) continue;
          this.db
            .prepare(
              `UPDATE source_dependency_observations SET complete = 0, reason = 'source-read-incomplete' WHERE ${itemIs()}`,
            )
            .run(...this.key(String(issue.nodeId)));
          this.db
            .prepare(
              "UPDATE domain_tasks SET importedBlockers = 'unknown', version = version + 1 WHERE id = ? AND importedBlockers != 'unknown'",
            )
            .run(String(issue.taskId));
        }
      }
      // A complete read replaces the skipped issues; a partial read adds to them, as it
      // adds memberships without pruning.
      if (!snapshot.complete) {
        const stored = this.db
          .prepare(
            "SELECT skippedClosedIds FROM source_sync_state WHERE projectId = ? AND selectionId = ?",
          )
          .get(projectId, selectionId) as Row | undefined;
        const prior = z
          .array(z.string())
          .parse(
            JSON.parse(String(stored?.skippedClosedIds ?? "[]")) as unknown,
          );
        for (const id of prior) skipped.add(id);
      }
      this.db
        .prepare(
          "INSERT INTO source_sync_state (projectId, selectionId, complete, reason, refreshedAt, skippedClosedIds) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(projectId, selectionId) DO UPDATE SET complete = excluded.complete, reason = excluded.reason, refreshedAt = excluded.refreshedAt, skippedClosedIds = excluded.skippedClosedIds",
        )
        .run(
          projectId,
          selectionId,
          Number(snapshot.complete),
          snapshot.reason,
          new Date().toISOString(),
          JSON.stringify([...skipped]),
        );
      if (
        previousSync &&
        Number(previousSync.complete) !== Number(snapshot.complete)
      )
        this.db
          .prepare(`UPDATE domain_tasks SET version = version + 1 WHERE projectId IN (SELECT id FROM domain_projects WHERE archived=0) AND id IN (
          SELECT e.taskId FROM external_items e JOIN source_memberships m ON ${sameItem("m", "e")}
          WHERE m.projectId = ? AND m.selectionId = ?)`)
          .run(projectId, selectionId);
      return true;
    });
  }

  /**
   * A complete read that lists the issue again while its task is Ready resolves a source-caused
   * `withdrawn` or `readiness-lost` hold: the source has recovered. Every other source hold stays
   * for `source.review`, and a partial read never calls this.
   */
  private releaseSourceHold(taskId: string): void {
    const releasable = this.db
      .prepare(
        `SELECT hold.provider, hold.instance, hold.externalId, hold.generation, hold.reason
          FROM source_holds hold JOIN external_items item ON item.provider = hold.provider
            AND item.instance = hold.instance AND item.externalId = hold.externalId
          JOIN domain_tasks task ON task.id = item.taskId
          WHERE item.taskId = ? AND task.ready = 1 AND hold.active = 1
            AND hold.reason IN ('withdrawn', 'readiness-lost')`,
      )
      .all(taskId) as Row[];
    for (const hold of releasable) {
      this.db
        .prepare(`INSERT INTO source_hold_release_records
          (provider, instance, externalId, generation, reason, taskId) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(provider, instance, externalId, generation) DO NOTHING`)
        .run(
          String(hold.provider),
          String(hold.instance),
          String(hold.externalId),
          Number(hold.generation),
          String(hold.reason),
          taskId,
        );
      this.db
        .prepare(`UPDATE source_holds SET active = 0 WHERE provider = ? AND instance = ?
          AND externalId = ? AND generation = ? AND active = 1`)
        .run(
          String(hold.provider),
          String(hold.instance),
          String(hold.externalId),
          Number(hold.generation),
        );
    }
    if (releasable.length > 0)
      this.db
        .prepare("UPDATE domain_tasks SET version = version + 1 WHERE id = ?")
        .run(taskId);
  }

  /**
   * Whether `body` carries the marker of a task publication whose create is unresolved. Such an
   * issue belongs to that task, so a racing sync must not import it as a second one.
   */
  private publishingIssue(issue: { nodeId: string; body: string }): boolean {
    return (
      this.db
        .prepare(
          "SELECT publicationId,issueNodeId FROM task_publications WHERE state='sending'",
        )
        .all() as Row[]
    ).some(
      (row) =>
        // The create's confirmed issue is known by identity; one still unproved only by its marker.
        row.issueNodeId === issue.nodeId ||
        issue.body.includes(
          `<!-- cab-operation:${String(row.publicationId)} -->`,
        ),
    );
  }

  /**
   * Turns a published local task into the imported task of the issue it created, writing what the
   * sync would have written for it. Ready is kept, as the next sync recomputes it from GitHub.
   */
  convertPublishedTaskWithinTransaction(input: {
    taskId: string;
    projectId: string;
    selectionId: string;
    repositoryId: string;
    repositoryName: string;
    nodeId: string;
    number: number;
    title: string;
    /** The body as created, marker included. */
    body: string;
    labels: string[];
    itemNodeId: string | null;
    projectFields: z.output<typeof projectFieldsSchema>;
  }): void {
    assertProjectWritable(this.db, input.projectId);
    assertOwnedTaskWritable(this.db, input.taskId);
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO imported_tasks (taskId, provider, instance, externalId, containerId) VALUES (?, ?, ?, ?, ?)",
      )
      .run(input.taskId, ...this.key(input.nodeId), input.repositoryId);
    syncDependentsOf(this.db, input.taskId);
    this.db
      .prepare(
        "INSERT INTO external_items (provider, instance, externalId, taskId, containerId, containerName, number, observedTitle, observedBody, observedState, labels) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)",
      )
      .run(
        ...this.key(input.nodeId),
        input.taskId,
        input.repositoryId,
        input.repositoryName,
        input.number,
        input.title,
        input.body,
        JSON.stringify(input.labels),
      );
    this.adoptText(input.taskId, input);
    // Local dependents keep treating the task as an open blocker, not an unknown one.
    this.db
      .prepare(
        "INSERT INTO external_item_status (provider, instance, externalId, status, reason, refreshedAt) VALUES (?, ?, ?, 'open', NULL, ?) ON CONFLICT(provider, instance, externalId) DO UPDATE SET status = 'open', reason = NULL, refreshedAt = excluded.refreshedAt",
      )
      .run(...this.key(input.nodeId), new Date(now).toISOString());
    this.db
      .prepare(
        "INSERT INTO source_memberships (projectId, selectionId, provider, instance, externalId, fields, itemId, readAt, missedReads) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)",
      )
      .run(
        input.projectId,
        input.selectionId,
        ...this.key(input.nodeId),
        JSON.stringify(input.projectFields),
        input.itemNodeId,
        now,
      );
    this.db
      .prepare(
        "UPDATE domain_tasks SET readinessRule = ?, importedBlockers = 'unknown', version = version + 1 WHERE id = ?",
      )
      .run(this.readinessRuleText(input.projectId) ?? "null", input.taskId);
    new TaskReviewStore(this.db).captureSources([
      {
        taskId: input.taskId,
        kind: "github",
        supplied: { title: input.title, body: input.body },
      },
    ]);
  }

  recordDeliveryClosure(
    projectId: string,
    configVersion: number,
    input: IssueSnapshot,
    operationId: string,
    closerPrNodeId: string | null,
    closedEventId: string | null,
    projectVersion?: number,
  ): boolean {
    const snapshot = z
      .object({
        providerInstance: z.literal(this.tracker.instance),
        nodeId: nonempty,
        repositoryId: nonempty,
        repositoryName: nonempty,
        number: z.number().int().positive(),
        title: z.string(),
        body: z.string(),
        state: z.literal("closed"),
        labels: z.array(nonempty),
        projectFields: projectFieldsSchema,
        // Jira's own status; GitHub has none.
        status: z
          .object({ id: nonempty, name: z.string(), categoryKey: nonempty })
          .strict()
          .optional(),
      })
      .strict()
      .parse(input);
    return transaction(this.db, () => {
      if (
        !projectAcceptsWrites(this.db, projectId) ||
        (projectVersion !== undefined &&
          projectLifecycle(this.db, projectId).version !== projectVersion)
      )
        return false;
      const issue = this.issue(snapshot.nodeId),
        config = this.db
          .prepare(
            "SELECT version,readiness,selections FROM project_task_sources WHERE projectId=?",
          )
          .get(projectId) as Row | undefined;
      if (
        !issue ||
        !config ||
        config.version !== configVersion ||
        issue.repositoryId !== snapshot.repositoryId ||
        issue.repositoryName !== snapshot.repositoryName ||
        Number(issue.issueNumber) !== snapshot.number ||
        !this.db
          .prepare("SELECT 1 FROM domain_tasks WHERE id=? AND projectId=?")
          .get(String(issue.taskId), projectId)
      ) {
        return false;
      }
      this.adoptText(String(issue.taskId), snapshot);
      this.db
        .prepare(
          `UPDATE external_items SET observedState='closed',observedTitle=?,observedBody=?,labels=?,observedStatus=COALESCE(?,observedStatus) WHERE ${itemIs()}`,
        )
        .run(
          snapshot.title,
          snapshot.body,
          JSON.stringify(snapshot.labels),
          snapshot.status ? JSON.stringify(snapshot.status) : null,
          ...this.key(snapshot.nodeId),
        );
      new TaskReviewStore(this.db).captureSource(
        String(issue.taskId),
        this.tracker.provider === "jira" ? "jira" : "github",
        { title: snapshot.title, body: snapshot.body },
      );
      const priorHold = this.db
        .prepare(`SELECT active,reason FROM source_holds WHERE ${itemIs()}`)
        .get(...this.key(snapshot.nodeId)) as Row | undefined;
      this.updateReadiness(String(issue.taskId), true);
      const rule = parseRule(config.readiness);
      // The closure read carries no Project fields and closing changes none: use those last observed.
      const observed = this.db
        .prepare(
          `SELECT observedStatus, observedFields FROM external_items WHERE ${itemIs()}`,
        )
        .get(...this.key(snapshot.nodeId)) as Row;
      const facts = this.readinessFacts({ ...issue, ...observed, projectId });
      const readinessProof = closureReadinessProof(
        rule,
        { ...facts, labels: snapshot.labels },
        snapshot.status !== undefined,
        new DeliveryStore(this.db).closureProjectFields(
          String(issue.taskId),
          operationId,
        ),
      );
      const hold = priorHold;
      if (
        readinessProof &&
        (!hold?.active ||
          [
            "closed",
            "withdrawn",
            "closure-read-unavailable",
            "closure-attribution-unproved",
          ].includes(String(hold.reason)))
      )
        this.setSourceHold(snapshot.nodeId, "closed");
      else if (!readinessProof && (!hold?.active || hold.reason === "closed"))
        this.setSourceHold(snapshot.nodeId, "readiness-lost");
      else if (hold?.active)
        this.setSourceHold(snapshot.nodeId, String(hold.reason));
      this.db
        .prepare(
          "INSERT INTO source_closures (provider,instance,externalId,operationId,closerChangeRequestId,snapshotJson,closedEventId) VALUES (?,?,?,?,?,?,?) ON CONFLICT(provider,instance,externalId) DO UPDATE SET operationId=excluded.operationId,closerChangeRequestId=excluded.closerChangeRequestId,snapshotJson=excluded.snapshotJson,closedEventId=excluded.closedEventId",
        )
        .run(
          ...this.key(snapshot.nodeId),
          operationId,
          closerPrNodeId,
          JSON.stringify(snapshot),
          closedEventId,
        );
      return true;
    });
  }
  recordDeliveryClosureUnavailable(nodeId: string): void {
    const issue = this.issue(nodeId);
    if (!issue || !this.ownerWritable(String(issue.taskId))) return;
    const hold = this.db
      .prepare(`SELECT active,reason FROM source_holds WHERE ${itemIs()}`)
      .get(...this.key(nodeId)) as Row | undefined;
    if (!hold?.active || hold.reason === "closed")
      this.setSourceHold(nodeId, "closure-read-unavailable");
  }
  /**
   * A fresh read shows the issue closed, but not provably by the confirmed own-delivery
   * operation. The closure is observed; the explained hold replaces a pending proof.
   */
  recordDeliveryClosureAttributionUnproved(nodeId: string): void {
    transaction(this.db, () => {
      const owned = this.issue(nodeId);
      if (!owned || !this.ownerWritable(String(owned.taskId))) return;
      const issue = this.issue(nodeId);
      if (!issue) return;
      const hold = this.hold(nodeId);
      if (
        !hold?.active ||
        ["closed", "withdrawn", "closure-read-unavailable"].includes(
          String(hold.reason),
        )
      )
        this.setSourceHold(nodeId, "closure-attribution-unproved");
      this.db
        .prepare(
          `UPDATE external_items SET observedState = 'closed' WHERE ${itemIs()}`,
        )
        .run(...this.key(nodeId));
      this.updateReadiness(String(issue.taskId));
    });
  }
  /** The stored own-delivery closure for an issue, superseded or not. */
  deliveryClosure(
    nodeId: string,
  ): { operationId: string; closedEventId: string | null } | undefined {
    const row = this.db
      .prepare(
        `SELECT operationId, closedEventId FROM source_closures WHERE ${itemIs()}`,
      )
      .get(...this.key(nodeId)) as Row | undefined;
    return row
      ? {
          operationId: String(row.operationId),
          closedEventId:
            row.closedEventId === null ? null : String(row.closedEventId),
        }
      : undefined;
  }
  /**
   * The issue was reopened after the operation closed it: that own closure no longer
   * counts, so a later closure is provider closure. Append-only; a pending-proof hold
   * becomes the ordinary closure hold and every other hold is kept.
   */
  supersedeDeliveryClosure(nodeId: string, operationId: string): void {
    transaction(this.db, () => {
      const owned = this.issue(nodeId);
      if (!owned || !this.ownerWritable(String(owned.taskId))) return;
      this.db
        .prepare(
          "INSERT OR IGNORE INTO source_closure_supersessions (provider, instance, externalId, operationId, supersededAt) VALUES (?, ?, ?, ?, ?)",
        )
        .run(...this.key(nodeId), operationId, new Date().toISOString());
      const hold = this.hold(nodeId);
      if (
        hold?.active &&
        ["closure-read-unavailable", "closure-attribution-unproved"].includes(
          String(hold.reason),
        )
      )
        this.setSourceHold(nodeId, "closed");
      this.db
        .prepare(
          `UPDATE domain_tasks SET version = version + 1 WHERE id = (SELECT taskId FROM external_items WHERE ${itemIs()})`,
        )
        .run(...this.key(nodeId));
    });
  }

  /** `deliveryClosure` marks the own-delivery closure flow, which sets its own hold. */
  updateReadiness(taskId: string, deliveryClosure = false): void {
    const update = () => {
      if (!this.ownerWritable(taskId)) return;
      const owner = this.ownerOf(taskId);
      if (owner !== this) {
        owner.updateReadiness(taskId, deliveryClosure);
        return;
      }
      const external = this.db
        .prepare(
          "SELECT e.externalId AS nodeId, e.labels, e.observedStatus, e.observedFields, e.observedState, t.projectId FROM external_items e JOIN domain_tasks t ON t.id = e.taskId WHERE e.taskId = ?",
        )
        .get(taskId) as Row;
      const config = this.db
        .prepare(
          "SELECT readiness FROM project_task_sources WHERE projectId = ?",
        )
        .get(String(external.projectId)) as Row;
      const nodeId = String(external.nodeId);
      const closed = external.observedState === "closed";
      // Reopening reverses a provider completion; holds are untouched.
      if (!closed && this.providerCompletion(taskId)) {
        this.db
          .prepare("DELETE FROM source_completions WHERE taskId = ?")
          .run(taskId);
        this.db
          .prepare(
            "UPDATE domain_tasks SET state = 'open', version = version + 1 WHERE id = ?",
          )
          .run(taskId);
        initializedWorkspaceLifecycle(this.db)?.taskStateChanged(
          taskId,
          "open",
        );
        withdrawChangeRequestsOnReopen(this.db, taskId);
      }
      const facts = this.readinessFacts(external);
      const memberships = facts.memberships;
      const ready =
        memberships > 0 &&
        external.observedState === "open" &&
        evaluateReadiness(parseRule(config.readiness), facts).satisfied;
      const row = this.db
        .prepare(
          "SELECT ready, state, readinessRule FROM domain_tasks WHERE id = ?",
        )
        .get(taskId) as Row;
      const hold = this.hold(nodeId);
      if (
        closed &&
        row.state === "open" &&
        !deliveryClosure &&
        !(
          this.db
            .prepare(`SELECT ${effectiveOwnClosure(itemParams)} AS present`)
            .get(...this.key(nodeId)) as Row
        ).present &&
        !new DeliveryStore(this.db).ownsConfirmedClosure(taskId, nodeId)
      ) {
        // Closure after import holds the task whatever its readiness. Stricter text review
        // keeps its hold; an unsuperseded own closure, proved or not, is not this closure.
        if (
          !hold?.active ||
          ["withdrawn", "readiness-lost"].includes(String(hold.reason))
        ) {
          this.setSourceHold(nodeId, "closed");
          if (Number(row.ready) === Number(ready))
            this.db
              .prepare(
                "UPDATE domain_tasks SET version = version + 1 WHERE id = ?",
              )
              .run(taskId);
        }
      } else if (
        Number(row.ready) === 1 &&
        !ready &&
        // A closure hold, or a pending or unattributed own-delivery closure proof, keeps its reason:
        // only the operator resolves it, so a later readiness loss or withdrawal must not make it self-releasing.
        !(
          hold?.active &&
          [
            "closed",
            "closure-read-unavailable",
            "closure-attribution-unproved",
          ].includes(String(hold.reason))
        )
      )
        this.setSourceHold(
          String(external.nodeId),
          external.observedState === "closed"
            ? "closed"
            : memberships === 0
              ? "withdrawn"
              : "readiness-lost",
        );
      if (Number(row.ready) !== Number(ready)) {
        const { version } = this.db
          .prepare("SELECT version FROM domain_tasks WHERE id = ?")
          .get(taskId) as { version: number };
        // The readiness the closure itself removed, were the issue still open.
        const change =
          closed &&
          Number(row.ready) === 1 &&
          memberships > 0 &&
          closureReadinessProof(
            parseRule(config.readiness),
            facts,
            external.observedStatus != null,
            new DeliveryStore(this.db).closureProjectFields(taskId),
          )
            ? "closed"
            : !closed && ready
              ? "reopened-read"
              : undefined;
        if (change)
          new DeliveryStore(this.db).carryClosureVersionWithinTransaction(
            taskId,
            nodeId,
            version,
            change,
          );
        this.db
          .prepare(
            "UPDATE domain_tasks SET ready = ?, readinessRule = ?, version = version + 1 WHERE id = ?",
          )
          .run(Number(ready), String(config.readiness), taskId);
      }
      // Stamp only: approval bindings compare the task version, which Ready alone moves.
      else if (row.readinessRule !== config.readiness)
        this.db
          .prepare("UPDATE domain_tasks SET readinessRule = ? WHERE id = ?")
          .run(String(config.readiness), taskId);
      // Every committed source write passes here, whether or not it moved Ready.
      new DeliveryStore(this.db).observeReadinessInputs(taskId);
    };
    if (this.db.isTransaction) update();
    else transaction(this.db, update);
  }

  /** The stored readiness rule; `null` filters nothing. */
  readinessRule(projectId: string): Readiness | null {
    const text = this.readinessRuleText(projectId);
    return text === undefined ? null : parseRule(text);
  }

  /** The stored rule JSON, the identity a task's Ready flag is stamped with. */
  private readinessRuleText(projectId: string): string | undefined {
    const row = this.db
      .prepare("SELECT readiness FROM project_task_sources WHERE projectId = ?")
      .get(projectId) as Row | undefined;
    return row ? String(row.readiness) : undefined;
  }

  /** One issue's labels and the Project fields of its memberships in its task's project. */
  private readinessFacts(external: Row) {
    const rows = this.db
      .prepare(
        `SELECT fields AS projectFields FROM source_memberships WHERE ${itemIs()} AND projectId = ?`,
      )
      .all(
        ...this.key(String(external.nodeId)),
        String(external.projectId),
      ) as Row[];
    return {
      memberships: rows.length,
      ...observedFacts(external),
      fields: rows.flatMap((row) =>
        projectFieldsSchema.parse(JSON.parse(String(row.projectFields))),
      ),
    };
  }

  /**
   * Read-only counts per read selection of a project, from stored observations, in a
   * fixed number of queries. Never a readiness grant: matching is not Ready or admissible.
   */
  selectionCounts(projectId: string): Map<
    string,
    {
      observed: number;
      open: number;
      closedSkipped: number;
      /** `null` while a member's stored Ready flag predates the current rule. */
      matching: number | null;
      complete: boolean;
    }
  > {
    const states = this.db
      .prepare(
        "SELECT selectionId, complete, skippedClosedIds FROM source_sync_state WHERE projectId = ?",
      )
      .all(projectId) as Row[];
    const rows = this.db
      .prepare(`SELECT m.selectionId, m.externalId AS nodeId, m.fields AS projectFields, e.observedState, e.labels,
        e.observedStatus, e.observedFields, t.ready, t.readinessRule, t.projectId AS taskProjectId
        FROM source_memberships m JOIN external_items e ON ${sameItem("e", "m")}
        JOIN domain_tasks t ON t.id = e.taskId
        WHERE m.projectId = ?`)
      .all(projectId) as Row[];
    const ruleText = this.readinessRuleText(projectId);
    const rule = ruleText === undefined ? null : parseRule(ruleText);
    // Each issue's fields from every membership in the project, as `readinessFacts` reads them.
    const fields = new Map<string, z.output<typeof projectFieldsSchema>>();
    for (const r of rows)
      fields.set(String(r.nodeId), [
        ...(fields.get(String(r.nodeId)) ?? []),
        ...projectFieldsSchema.parse(JSON.parse(String(r.projectFields))),
      ]);
    const matches = new Map<string, boolean>();
    const matching = (r: Row) => {
      const nodeId = String(r.nodeId);
      if (!matches.has(nodeId))
        matches.set(
          nodeId,
          evaluateReadiness(rule, {
            ...observedFacts(r),
            fields: fields.get(nodeId) ?? [],
          }).satisfied,
        );
      return matches.get(nodeId) === true;
    };
    return new Map(
      states.map((sync) => {
        const members = rows.filter((r) => r.selectionId === sync.selectionId);
        const memberIds = new Set(members.map((r) => String(r.nodeId)));
        // An issue imported since it was skipped (reopened on a partial read) counts once.
        const closedSkipped = z
          .array(z.string())
          .parse(JSON.parse(String(sync.skippedClosedIds)) as unknown)
          .filter((id) => !memberIds.has(id)).length;
        const open = members.filter((r) => r.observedState === "open");
        // A rule change re-evaluates Ready only on the next read; claim no match until then.
        const stale = open.some(
          (r) =>
            r.taskProjectId === projectId &&
            (r.readinessRule !== ruleText ||
              matching(r) !== (Number(r.ready) === 1)),
        );
        return [
          String(sync.selectionId),
          {
            observed: members.length + closedSkipped,
            open: open.length,
            closedSkipped,
            matching: stale ? null : open.filter(matching).length,
            complete: Number(sync.complete) === 1,
          },
        ];
      }),
    );
  }

  /**
   * Jira status and single-select option names, from the last observation of the project's
   * imported issues. A status or option no imported issue holds has no name.
   */
  observedNames(projectId: string): {
    statuses: Map<string, string>;
    options: Map<string, Map<string, string>>;
  } {
    const names = {
      statuses: new Map<string, string>(),
      options: new Map<string, Map<string, string>>(),
    };
    const rows = this.db
      .prepare(`SELECT e.observedStatus, e.observedFields FROM external_items e
        JOIN domain_tasks t ON t.id = e.taskId
        WHERE t.projectId = ? AND (e.observedStatus IS NOT NULL OR e.observedFields IS NOT NULL)`)
      .all(projectId) as Row[];
    for (const row of rows) {
      if (row.observedStatus != null) {
        const status = observedStatusSchema.parse(
          JSON.parse(String(row.observedStatus)) as unknown,
        );
        names.statuses.set(status.id, status.name);
      }
      if (row.observedFields != null)
        for (const f of observedFieldsSchema.parse(
          JSON.parse(String(row.observedFields)) as unknown,
        )) {
          const options = names.options.get(f.fieldId) ?? new Map();
          options.set(f.optionId, f.name);
          names.options.set(f.fieldId, options);
        }
    }
    return names;
  }

  /** Conditions or field values with their stored names; see `withProjectFieldNames`. */
  withFieldNames<T extends ProjectFieldIds>(
    items: readonly T[],
    disclose?: (name: string) => boolean,
  ) {
    return withProjectFieldNames(this.db, items, disclose);
  }

  /**
   * Each Project selection's single-select fields, named by its last complete read, with how
   * many open items of the selection hold each option. Never a readiness grant.
   */
  selectionFieldCounts(projectId: string): Map<
    string,
    {
      projectNodeId: string;
      fields: {
        fieldNodeId: string;
        name: string;
        options: { optionNodeId: string; name: string; open: number }[];
      }[];
    }
  > {
    const row = this.db
      .prepare(
        "SELECT selections FROM project_task_sources WHERE projectId = ?",
      )
      .get(projectId) as Row | undefined;
    const projects = z
      .array(z.union([selectionSchema, jiraSelectionSchema]))
      .parse(JSON.parse(String(row?.selections ?? "[]")) as unknown)
      .flatMap((s) => (s.kind === "project" ? [s] : []));
    const names = projectFieldNames(
      this.db,
      projects.map((s) => s.projectNodeId),
    );
    // Open items per selection, field and option, tallied in one pass.
    const open = new Map<string, number>();
    const key = (selectionId: string, fieldNodeId: string, optionId: string) =>
      `${selectionId}\0${fieldNodeId}\0${optionId}`;
    for (const m of this.db
      .prepare(`SELECT m.selectionId, m.fields AS projectFields FROM source_memberships m
        JOIN external_items e ON ${sameItem("e", "m")}
        WHERE m.projectId = ? AND e.observedState = 'open'`)
      .all(projectId) as Row[])
      for (const f of projectFieldsSchema.parse(
        JSON.parse(String(m.projectFields)),
      )) {
        const k = key(String(m.selectionId), f.fieldNodeId, f.optionNodeId);
        open.set(k, (open.get(k) ?? 0) + 1);
      }
    return new Map(
      projects.map((s) => [
        s.id,
        {
          projectNodeId: s.projectNodeId,
          fields: names
            .filter((f) => f.projectNodeId === s.projectNodeId)
            .map((f) => ({
              fieldNodeId: f.fieldNodeId,
              name: f.name,
              options: f.options.map((o) => ({
                ...o,
                open: open.get(key(s.id, f.fieldNodeId, o.optionNodeId)) ?? 0,
              })),
            })),
        },
      ]),
    );
  }

  /**
   * Why an imported task is or is not Draft under the rule; `null` for a local task.
   * `not-evaluated` covers closed and withdrawn issues.
   */
  taskReadiness(taskId: string) {
    const r = this.readinessByTask([taskId]).get(taskId);
    return r ? { outcome: r.outcome, unmet: r.unmet } : null;
  }

  /**
   * `taskReadiness` for many imported tasks in a fixed number of queries, with each
   * task's project rule. Local tasks are absent.
   */
  readinessByTask(taskIds: readonly string[]): Map<string, TaskReadiness> {
    const ids = JSON.stringify(taskIds);
    const externals = this.db
      .prepare(`SELECT e.taskId, e.externalId AS nodeId, e.labels, e.observedStatus, e.observedFields, e.observedState, t.projectId, t.ready,
        t.readinessRule
        FROM external_items e JOIN domain_tasks t ON t.id = e.taskId
        WHERE e.taskId IN (SELECT value FROM json_each(?))`)
      .all(ids) as Row[];
    const memberships = this.db
      .prepare(`SELECT m.externalId AS nodeId, m.projectId, m.fields AS projectFields FROM source_memberships m
        JOIN external_items e ON ${sameItem("e", "m")}
        WHERE e.taskId IN (SELECT value FROM json_each(?))`)
      .all(ids) as Row[];
    const rules = new Map(
      (
        this.db
          .prepare(`SELECT projectId, readiness FROM project_task_sources
          WHERE projectId IN (SELECT DISTINCT t.projectId FROM domain_tasks t
            WHERE t.id IN (SELECT value FROM json_each(?)))`)
          .all(ids) as Row[]
      ).map((row) => [String(row.projectId), String(row.readiness)]),
    );
    // The facts `readinessFacts` reads: memberships in the task's project.
    const byIssue = new Map<string, Row[]>();
    for (const m of memberships) {
      const key = `${String(m.projectId)}\0${String(m.nodeId)}`;
      byIssue.set(key, [...(byIssue.get(key) ?? []), m]);
    }
    return new Map(
      externals.map((external): [string, TaskReadiness] => {
        const projectId = String(external.projectId),
          ruleText = rules.get(projectId),
          rule = ruleText === undefined ? null : parseRule(ruleText);
        const own =
          byIssue.get(`${projectId}\0${String(external.nodeId)}`) ?? [];
        const notEvaluated: TaskReadiness = {
          rule,
          outcome: "not-evaluated",
          unmet: [],
        };
        // A stamp other than the current rule (or none) fails closed: Ready predates the rule.
        if (
          external.observedState !== "open" ||
          own.length === 0 ||
          external.readinessRule !== ruleText
        )
          return [String(external.taskId), notEvaluated];
        const result = evaluateReadiness(rule, {
          ...observedFacts(external),
          fields: own.flatMap((m) =>
            projectFieldsSchema.parse(JSON.parse(String(m.projectFields))),
          ),
        });
        // Until the next read re-evaluates Ready under a changed rule, explain nothing.
        if (result.satisfied !== (Number(external.ready) === 1))
          return [String(external.taskId), notEvaluated];
        return [
          String(external.taskId),
          result.satisfied
            ? { rule, outcome: "matched" as const, unmet: [] }
            : {
                rule,
                outcome: "unmet" as const,
                unmet: result.unmet,
              },
        ];
      }),
    );
  }

  /**
   * An imported task's title and outcome are its issue's latest text. Text is not structure: it
   * sets no hold and leaves the task version, and so queued turns and routing, valid.
   */
  private adoptText(
    taskId: string,
    text: { title: string; body: string },
  ): void {
    assertOwnedTaskWritable(this.db, taskId);
    this.db
      .prepare("UPDATE tasks SET title = ? WHERE id = ? AND title IS NOT ?")
      .run(text.title, taskId, text.title);
    this.db
      .prepare(
        "UPDATE domain_tasks SET outcome = ? WHERE id = ? AND outcome IS NOT ?",
      )
      .run(text.body, taskId, text.body);
  }

  private setSourceHold(nodeId: string, reason: string): void {
    const owned = this.issue(nodeId);
    if (owned && !this.ownerWritable(String(owned.taskId))) return;
    this.db
      .prepare(`INSERT INTO source_holds (provider, instance, externalId, active, reason, generation) VALUES (?, ?, ?, 1, ?, 1)
      ON CONFLICT(provider, instance, externalId) DO UPDATE SET active = 1, reason = excluded.reason,
      generation = CASE WHEN active = 0 OR reason != excluded.reason THEN generation + 1 ELSE generation END`)
      .run(...this.key(nodeId), reason);
  }
}
