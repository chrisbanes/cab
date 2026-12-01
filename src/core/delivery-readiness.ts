import {
  taskAcceptsWrites,
} from "./project-lifecycle.js";
import { z } from "zod";
import {
  hasLabelName,
  observedFacts,
  projectFieldsSchema,
  readinessSchema,
} from "./github-source-contracts.js";
import { itemIs } from "./source-storage.js";
import type { Database } from "./store.js";

/**
 * The values an imported task's readiness rule reads. Ready and the task version only change
 * when the rule's result flips, so a label or option moving between two satisfying values is
 * invisible to them; this keeps the values themselves, compared across an await. Internal to
 * delivery: no receipt, command or operator read carries it.
 */
const componentSchema = z
  .object({ id: z.string(), value: z.array(z.string()).nullable() })
  .strict();
const inputsSchema = z
  .object({
    /** `provider|instance|externalId` of the imported item. */
    item: z.string(),
    /** The rule text as stored, so a changed rule never reads as the same inputs. */
    rule: z.string().nullable(),
    /** One entry per referenced input, sorted by `id`; a `null` value is unobserved. */
    components: z.array(componentSchema),
  })
  .strict();
export type ReadinessInputs = z.output<typeof inputsSchema>;

type Row = Record<string, string | number | null>;
const unique = (values: Iterable<string>) => [...new Set(values)].sort();

/**
 * The imported task's current inputs, or `null` for a local task. `complete` is false while a
 * selection listing the item has no complete read (a restart, a failed or partial read), which
 * can still show a changed value but cannot vouch for an unchanged one.
 */
export function readinessInputs(
  db: Database,
  taskId: string,
  frozen?: ReadinessInputs,
): { inputs: ReadinessInputs; complete: boolean } | null {
  const item = db
    .prepare(
      `SELECT e.provider, e.instance, e.externalId, e.observedState, e.labels, e.observedStatus, e.observedFields, t.projectId
       FROM external_items e JOIN domain_tasks t ON t.id = e.taskId WHERE e.taskId = ?`,
    )
    .get(taskId) as Row | undefined;
  if (!item) return null;
  const key = [item.provider, item.instance, item.externalId] as [
    string,
    string,
    string,
  ];
  const source = db
    .prepare(
      "SELECT readiness, selections FROM project_task_sources WHERE projectId = ?",
    )
    .get(String(item.projectId)) as Row | undefined;
  const ruleText = source ? String(source.readiness) : null;
  const rule = ruleText
    ? readinessSchema.nullable().parse(JSON.parse(ruleText) as unknown)
    : null;
  const memberships = db
    .prepare(
      `SELECT selectionId, fields FROM source_memberships WHERE ${itemIs()} AND projectId = ?`,
    )
    .all(...key, String(item.projectId)) as Row[];
  // A Project's fields are read only through a selection on that Project: a repository
  // selection's memberships carry none, so they are no evidence about it.
  const projectSelections = new Map(
    z
      .array(
        z
          .object({
            id: z.string(),
            kind: z.string(),
            projectNodeId: z.string().optional(),
          })
          .passthrough(),
      )
      .parse(JSON.parse(String(source?.selections ?? "[]")))
      .flatMap((s) =>
        s.kind === "project" && s.projectNodeId
          ? [[s.id, s.projectNodeId]]
          : [],
      ),
  );
  const readProjects = new Set(
    memberships.flatMap(
      (m) => projectSelections.get(String(m.selectionId)) ?? [],
    ),
  );
  const facts = observedFacts(item);
  const fields = memberships.flatMap((row) =>
    projectFieldsSchema.parse(JSON.parse(String(row.fields))),
  );
  const coverage = db
    .prepare(
      "SELECT unreadSelectFields FROM delivery_readiness_coverage WHERE taskId = ?",
    )
    .get(taskId) as Row | undefined;
  const unread = new Set(
    z
      .array(z.string())
      .parse(JSON.parse(String(coverage?.unreadSelectFields ?? "[]"))),
  );
  const components = new Map<string, string[] | null>();
  for (const c of rule?.conditions ?? []) {
    if (c.kind === "label")
      components.set(
        `label:${c.name.toLowerCase()}`,
        hasLabelName(facts.labels, c.name) ? ["present"] : [],
      );
    else if (c.kind === "status")
      components.set("status", facts.status === null ? null : [facts.status]);
    else if (c.kind === "select-field")
      components.set(
        `select-field:${c.fieldId}`,
        unread.has(c.fieldId) || item.observedFields == null
          ? null
          : unique(
              facts.selectFields
                .filter((f) => f.fieldId === c.fieldId)
                .map((f) => f.optionId),
            ),
      );
    else
      components.set(
        `project-field:${c.projectNodeId}:${c.fieldNodeId}`,
        // An item the Project's selection does not list has no field page to have read. A closed
        // one that a filtered listing dropped after the close is not an observation of its fields
        // either: keep what the settlement froze, as no read can ever show more.
        !readProjects.has(c.projectNodeId)
          ? item.observedState === "closed"
            ? (frozen?.components.find(
                (f) =>
                  f.id === `project-field:${c.projectNodeId}:${c.fieldNodeId}`,
              )?.value ?? null)
            : null
          : unique(
              fields
                .filter(
                  (f) =>
                    f.projectNodeId === c.projectNodeId &&
                    f.fieldNodeId === c.fieldNodeId,
                )
                .map((f) => f.optionNodeId),
            ),
      );
  }
  const complete =
    components.size === 0 ||
    memberships.every(
      (m) =>
        (
          db
            .prepare(
              "SELECT complete FROM source_sync_state WHERE projectId = ? AND selectionId = ?",
            )
            .get(String(item.projectId), String(m.selectionId)) as
            | Row
            | undefined
        )?.complete === 1,
    );
  return {
    complete,
    inputs: {
      item: key.join("|"),
      rule: ruleText,
      components: [...components]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, value]) => ({ id, value })),
    },
  };
}





export class DeliveryReadinessStore {
  constructor(private readonly db: Database) {}



  /** The inputs as read now, for comparing across an await. */
  material(taskId: string): string | null {
    const now = readinessInputs(this.db, taskId);
    return now && JSON.stringify(now);
  }



  /** The requested Jira select fields the last read of the task's issue did not return as a value or null. */
  recordCoverage(taskId: string, unreadSelectFields: string[]): void {
    if (!taskAcceptsWrites(this.db, taskId)) return;
    this.db
      .prepare(
        `INSERT INTO delivery_readiness_coverage VALUES (?,?)
         ON CONFLICT(taskId) DO UPDATE SET unreadSelectFields = excluded.unreadSelectFields
         WHERE unreadSelectFields != excluded.unreadSelectFields`,
      )
      .run(taskId, JSON.stringify(unique(unreadSelectFields)));
  }
}
