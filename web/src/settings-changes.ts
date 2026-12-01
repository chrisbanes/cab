import { randomUUID } from "./browser-crypto.js";
/**
 * Pure change lists and command builders for the settings forms. Each form edits current
 * values in place; these functions compare the draft with the loaded read and name every
 * change on one line. Private values (instructions, guidance, queries, filters, paths and
 * reference names) never appear in a line.
 */
import type { AgentAvatar } from "../../src/core/agent-avatar.js";
import { avatarDescription, avatarFromValues } from "./agent-identity.js";
import {
  codexServerPrefix,
  connectorGrants,
  connectorToolListSchema,
  sendOrDeleteRefusal,
  sendOrDeleteTools,
} from "../../src/core/connector-tools.js";
import type { z } from "zod";
import type {
  profileConfigurationSchema,
  projectConfigurationSchema,
  runtimeSettingsSchema,
  projectPrivateValuesSchema,
} from "../../src/operator/contracts.js";

import {
  executionHarnessLabels,
  type ProfileRuntime,
  readinessCommandValue,
} from "../../src/operator/contracts.js";
import {
  closedIssueLabels,
  closureCompletionNote,
} from "../../src/operator/closed-issue-copy.js";
import { runtimeCommand, runtimeSummary } from "./execution-runtime.js";
import { repositoryLabel } from "./presentation.js";
import {
  describeLinkBase,
  linkBaseChangeNote,
  type RepositoryBaseMode,
} from "../../src/core/github-source-contracts.js";
import { diagnosticCaptureLabels, plural } from "./settings-view.js";
import { sandboxLevelLabels } from "../../src/operator/sandbox-level-copy.js";
import type { SandboxLevel } from "../../src/core/sandbox-level.js";

export type Values = Record<string, string | boolean | string[]>;
export type ProjectConfigurationData = z.infer<
  typeof projectConfigurationSchema
>["data"];
export type ProfileConfigurationData = z.infer<
  typeof profileConfigurationSchema
>["data"];
export type RuntimeSettingsData = z.infer<typeof runtimeSettingsSchema>["data"];

/** Text compared as a textarea returns it: line breaks are LF whatever they were saved as. */
export const sameText = (a: string, b: string | undefined) =>
  b !== undefined && a.replace(/\r\n?/g, "\n") === b.replace(/\r\n?/g, "\n");
/**
 * How a private text field differs from the text the operator revealed: `null` when it
 * was never edited or equals the revealed text. A field edited while its revealed
 * baseline is unknown counts as edited, so the save carries it and the version fence
 * decides.
 */
export function privateEdit(
  value: Values[string] | undefined,
  revealed: string | undefined,
) {
  if (typeof value !== "string" || sameText(value, revealed)) return null;
  return value === "" ? "cleared" : "edited";
}
/** The command field for an edited private text; empty when it was not edited. */
export const privateField = (
  name: "instructions" | "guidance",
  value: Values[string] | undefined,
  revealed: string | undefined,
) => (privateEdit(value, revealed) ? { [name]: String(value) } : {});
const nameOf = (
  profiles: { id: string; name: string | null }[],
  id: string | null | undefined,
) =>
  id
    ? (profiles.find((p) => p.id === id)?.name ?? "Name unavailable")
    : "Unconfigured";

function referenceChange(v: Values) {
  return v.referenceMode === "set"
    ? ["Credential reference: set new environment reference"]
    : v.referenceMode === "clear"
      ? ["Credential reference: cleared"]
      : [];
}

export function projectChanges(
  data: ProjectConfigurationData,
  v: Values,
  revealed?: string,
) {
  const lines: string[] = [];
  const name = data.project.name ?? "";
  if (v.name !== undefined && v.name !== name)
    lines.push(`Project name: ${name || "Name unavailable"} → ${v.name}`);
  const lead = data.project.leadProfileId ?? "";
  if (v.leadProfileId !== undefined && v.leadProfileId !== lead)
    lines.push(
      `Default agent: ${nameOf(data.profiles, lead)} → ${nameOf(data.profiles, String(v.leadProfileId))}`,
    );
  if (v.paused !== undefined && Boolean(v.paused) !== data.project.paused)
    lines.push(v.paused ? "Pause project" : "Unpause project");
  if (
    v.commandNetworkAccess !== undefined &&
    data.commandNetworkAccess !== undefined &&
    Boolean(v.commandNetworkAccess) !== data.commandNetworkAccess
  )
    lines.push(
      `Command network access ${v.commandNetworkAccess ? "enabled" : "disabled"}`,
    );
  if (
    v.localListening !== undefined &&
    data.localListening !== undefined &&
    Boolean(v.localListening) !== data.localListening
  )
    lines.push(`Local listening ${v.localListening ? "enabled" : "disabled"}`);
  if (
    v.sandbox !== undefined &&
    data.sandbox !== undefined &&
    v.sandbox !== data.sandbox
  )
    lines.push(
      `Sandbox level: ${sandboxLevelLabels[data.sandbox]} → ${sandboxLevelLabels[v.sandbox as SandboxLevel]}`,
    );
  const mode = diagnosticCaptureLabels;
  const reasoning =
    v.diagnosticCapture === "baseline" ? false : v.reasoningSummaries;
  if (
    data.reasoningSummaries !== undefined &&
    reasoning !== undefined &&
    Boolean(reasoning) !== data.reasoningSummaries
  )
    lines.push(`Reasoning summaries ${reasoning ? "enabled" : "disabled"}`);
  if (
    data.diagnosticCapture !== undefined &&
    v.diagnosticCapture !== undefined &&
    v.diagnosticCapture !== data.diagnosticCapture
  )
    lines.push(
      `Diagnostic capture: ${mode[data.diagnosticCapture]} → ${mode[v.diagnosticCapture as keyof typeof mode]}`,
    );
  const instructions = privateEdit(v.instructions, revealed);
  if (instructions) lines.push(`Instructions ${instructions}`);
  return lines;
}

export function profileChanges(
  data: ProfileConfigurationData,
  v: Values,
  revealed?: string,
) {
  const lines: string[] = [];
  const name = data.profile.name ?? "";
  if (v.name !== undefined && v.name !== name)
    lines.push(`Agent name: ${name || "Name unavailable"} → ${v.name}`);
  if (v.summary !== undefined && v.summary !== (data.profile.summary ?? ""))
    lines.push(`Summary: ${v.summary || "cleared"}`);
  if (
    data.capabilities === null
      ? Boolean(v.replaceCapabilities)
      : v.capabilities !== undefined && v.capabilities !== data.capabilities
  )
    lines.push("Capabilities edited");
  const instructions = privateEdit(v.instructions, revealed);
  if (instructions) lines.push(`Instructions ${instructions}`);
  if (v.revoked !== undefined && Boolean(v.revoked) !== data.profile.revoked)
    lines.push(`${v.revoked ? "Revoke" : "Restore"} ${name || "agent"}`);
  if (v.runtimeHarness !== undefined && runtimeChanged(data.runtime, v))
    lines.push(
      `Runtime: ${runtimeSummary(data.runtime)} → ${runtimeSummary(runtimeCommand(v))}`,
    );
  const avatar = avatarFromValues(v);
  if (v.avatarText !== undefined && avatarChanged(data.profile.avatar, v))
    lines.push(
      `Avatar: ${avatarDescription(data.profile.avatar)} → ${avatar === undefined ? "invalid" : avatarDescription(avatar)}`,
    );
  if (connectorToolsChanged(data.connectorTools, v)) {
    const before = connectorGrants(data.connectorTools);
    const after = connectorGrants(connectorToolsFromValues(v));
    if (JSON.stringify(before.claude) !== JSON.stringify(after.claude))
      lines.push(
        `${executionHarnessLabels.claude} connector tools: ${connectorToolsDescription(before.claude)} → ${connectorToolsDescription(after.claude)}`,
      );
    if (JSON.stringify(before.codex) !== JSON.stringify(after.codex))
      lines.push(
        `${executionHarnessLabels.codex} servers: ${connectorToolsDescription(before.codex)} → ${connectorToolsDescription(after.codex)}`,
      );
  }
  return lines;
}
const lineNames = (text: unknown) =>
  String(text ?? "")
    .split(/[\s,]+/)
    .filter(Boolean);
/** The form's two fields: Claude tools one name per line, Codex servers one name per line. */
export const connectorToolValues = (tools: readonly string[]) => {
  const grants = connectorGrants(tools);
  return {
    connectorToolsText: grants.claude.join("\n"),
    codexServersText: grants.codex.join("\n"),
  };
};
/** The stored list both fields make: Claude tools, then `codex:<server>` for each server. */
export const connectorToolsFromValues = (v: Values) => [
  ...lineNames(v.connectorToolsText),
  ...lineNames(v.codexServersText).map((name) => codexServerPrefix + name),
];
export const connectorToolsChanged = (tools: readonly string[], v: Values) => {
  if (v.connectorToolsText === undefined && v.codexServersText === undefined)
    return false;
  const before = connectorGrants(tools);
  const after = connectorGrants(connectorToolsFromValues(v));
  return JSON.stringify(before) !== JSON.stringify(after);
};
const connectorToolsDescription = (tools: readonly string[]) =>
  tools.length === 0 ? "none" : tools.join(", ");
/** Shown when the stored list fails the current rule, so no turn gets any of it. */
export const invalidConnectorToolsNotice = (invalid: readonly string[]) =>
  `The stored list is invalid and grants nothing. The current rule refuses: ${invalid.join(", ")}. Remove them and save.`;
/** Why the typed Claude connector tools can't be saved, or undefined. */
export function connectorToolsError(v: Values): string | undefined {
  const names = lineNames(v.connectorToolsText);
  const refused = sendOrDeleteTools(names);
  if (refused.length > 0) return sendOrDeleteRefusal(refused);
  return !names.some((name) => name.startsWith(codexServerPrefix)) &&
    connectorToolListSchema.safeParse(names).success
    ? undefined
    : "Enter full tool names, each mcp__claude_ai_<connector>__<tool> and listed once.";
}
/** Why the typed Codex servers can't be saved, or undefined. */
export function codexServersError(v: Values): string | undefined {
  return connectorToolListSchema.safeParse(
    lineNames(v.codexServersText).map((name) => codexServerPrefix + name),
  ).success
    ? undefined
    : `Enter server names from the service user's ${executionHarnessLabels.codex} configuration, each listed once.`;
}
export const avatarChanged = (avatar: AgentAvatar | null, v: Values) =>
  JSON.stringify(avatarFromValues(v) ?? null) !== JSON.stringify(avatar) ||
  avatarFromValues(v) === undefined;
export const runtimeChanged = (runtime: ProfileRuntime, v: Values) =>
  JSON.stringify(runtimeCommand(v)) !== JSON.stringify(runtime);

/** Agents a Permitted agents save can keep: revoked profiles are not selectable. */
const selectable = (data: ProjectConfigurationData, ids: string[]) =>
  ids.filter((id) => !data.profiles.find((p) => p.id === id)?.revoked);
export const selectableCandidates = selectable;
export const savedCandidates = (data: ProjectConfigurationData) =>
  selectable(data, data.permittedAgents.candidateProfileIds);

export function permittedAgentsChanges(
  data: ProjectConfigurationData,
  ids: string[],
) {
  const saved = savedCandidates(data),
    next = selectable(data, ids);
  return [
    ...next
      .filter((id) => !saved.includes(id))
      .map((id) => `Agent added: ${nameOf(data.profiles, id)}`),
    ...saved
      .filter((id) => !next.includes(id))
      .map((id) => `Agent removed: ${nameOf(data.profiles, id)}`),
  ];
}

export function reference(v: Values) {
  return v.referenceMode === "clear"
    ? { credentialRef: null }
    : v.referenceMode === "set"
      ? { credentialRef: v.credentialRef }
      : {};
}

/**
 * One row of the GitHub source or repository form. A saved row carries no private definition
 * until the operator edits it: `query` (search) and `path` (repository link) then hold the edit.
 */
export type SourceRow = Record<string, string | boolean | string[]>;
/** Drafts keep opaque references as JSON inside the existing scalar row model. */
const opaqueRow = (savedRow: object): SourceRow => ({
  keep: true,
  unavailable: true,
  savedRow: JSON.stringify(savedRow),
});
const keepOpaque = (row: SourceRow) => ({
  savedRow: JSON.parse(String(row.savedRow)),
  keep: true,
});
const rowIdentity = (row: SourceRow, field: string) =>
  row.unavailable ? `opaque:${row.savedRow}` : `identity:${row[field]}`;
const sourceIdentity = (row: SourceRow) => rowIdentity(row, "id");
const repositoryIdentity = (row: SourceRow) => rowIdentity(row, "repositoryId");
type Source = ProjectConfigurationData["source"];
type Repositories = ProjectConfigurationData["repositories"];
/** What the session-only read returned for this source version: the baseline of any edit. */
export interface SourcePrivate {
  searches: { id: string; query: string }[];
}
/** What the session-only read returned for this repository-link version. */
export interface RepositoryPrivate {
  links: { repositoryId: string; path: string }[];
}
/** A saved search row whose query the operator changed from the loaded one. */
const queryEdited = (r: SourceRow, known?: SourcePrivate) =>
  Boolean(r.keep) &&
  typeof r.query === "string" &&
  r.query !== known?.searches.find((s) => s.id === r.id)?.query;
/** A saved repository link whose local path the operator changed from the loaded one. */
const pathEdited = (r: SourceRow, known?: RepositoryPrivate) =>
  Boolean(r.keep) &&
  typeof r.path === "string" &&
  r.path !== known?.links.find((x) => x.repositoryId === r.repositoryId)?.path;

export function parseRows(value: Values[string] | undefined): SourceRow[] {
  try {
    const rows = JSON.parse(String(value ?? "[]"));
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

/**
 * Draft values for the GitHub source form from the saved read. `incomplete` is true when a
 * saved selection or link cannot be named, so an in-place save could not keep it.
 */
export function sourceRowsFrom(source: Source) {
  const saved = source.tracker !== "jira";
  const readiness = saved ? source.readiness : { kind: "none" as const };
  return {
    selections: (saved ? source.selections : []).map((s) =>
      s.id === null && s.savedRow
        ? { ...opaqueRow(s.savedRow), kind: s.kind, active: s.active }
        : {
            id: s.id ?? "",
            kind: s.kind,
            descriptor: s.descriptor ?? "",
            active: s.active,
            keep: true,
          },
    ),
    // No rule and an unavailable rule both load no condition; nothing is prefilled.
    conditions: (readinessCommandValue(readiness)?.conditions ?? []).map(
      (c) => ({ ...c }),
    ),
    mode: readiness.kind === "rule" ? readiness.mode : "all",
    closedIssues: saved ? source.closedIssues : "skip",
    incomplete:
      saved && source.selections.some((s) => s.id === null && !s.savedRow),
    preserveReadiness: readiness.kind === "unavailable",
  };
}

/**
 * Draft values for the repository form from the saved read. `incomplete` is true when a
 * saved link cannot be named, so an in-place save could not keep it.
 */
export function repositoryRowsFrom(saved: Repositories) {
  return {
    // `savedRef` remembers the loaded ref, so adoption can tell an edited ref from a stale one.
    repositories: saved.links.map((r) =>
      r.savedRow
        ? opaqueRow(r.savedRow)
        : {
            codeHost: r.codeHost,
            host: r.host ?? "",
            repositoryId: r.repositoryId ?? "",
            ref: r.ref ?? "",
            savedRef: r.ref ?? "",
            // Only a non-default base is carried, so an untouched default row sends none.
            ...((r.baseMode ?? "ref") !== "ref" || r.fetchBeforeProvisioning
              ? {
                  baseMode: r.baseMode ?? "ref",
                  fetchBeforeProvisioning: r.fetchBeforeProvisioning === true,
                }
              : {}),
            keep: true,
          },
    ),
    incomplete: saved.links.some(
      (r) =>
        !r.savedRow &&
        (r.repositoryId === null || r.ref === null || r.host === null),
    ),
  };
}

/** Hidden saved IDs require independent allocation; otherwise keep sequential IDs above removed rows. */
export function nextSelectionId(saved: (string | null)[], drafted: string[]) {
  if (saved.includes(null)) return randomUUID();
  const highest = Math.max(
    0,
    ...[...saved, ...drafted].map((id) =>
      Number(/^S-(\d+)$/.exec(id ?? "")?.[1] ?? 0),
    ),
  );
  return `S-${highest + 1}`;
}

const strip = ({ rowKey: _rowKey, ...row }: SourceRow) => row;
const live = (rows: SourceRow[]) => rows.filter((r) => !r.removed);

/** Whether the draft removes every saved repository link. */
export function removesAllAccess(saved: Repositories, v: Values) {
  return saved.links.length > 0 && live(parseRows(v.repositories)).length === 0;
}

function newSelectionLine(r: SourceRow) {
  const what =
    r.kind === "repository"
      ? `Repository ${r.owner}/${r.name}`
      : r.kind === "project"
        ? `GitHub Project ${r.projectNodeId} · filter private`
        : "Search";
  return `+ ${r.id} · ${what} · added inactive`;
}

/** The drafted rule; no condition rows is no readiness rule, sent as `null`. */
const draftedRule = (v: Values) => {
  const conditions = parseRows(v.conditions).map(strip);
  return conditions.length ? { mode: v.mode, conditions } : null;
};

export function sourceChanges(
  source: Source,
  v: Values,
  known?: SourcePrivate,
) {
  const lines: string[] = [];
  const selections = parseRows(v.selections),
    conditions = parseRows(v.conditions);
  for (const r of selections)
    if (r.unavailable) {
      if (r.removed) lines.push("− Unavailable saved source");
    } else if (r.keep && r.removed)
      lines.push(
        `− ${r.id} · ${kindLabel(r.kind)}${r.descriptor ? ` ${r.descriptor}` : ""}`,
      );
    else if (!r.keep && !r.removed) lines.push(newSelectionLine(r));
    else if (!r.removed && queryEdited(r, known))
      lines.push(`Search query edited for ${r.id}`);
  // Saved rows the form does not hold (saved elsewhere since it loaded) are removed by a save.
  for (const s of source.selections)
    if (s.id !== null && !selections.some((r) => r.id === s.id))
      lines.push(
        `− ${s.id} · ${kindLabel(s.kind)} (saved since this form loaded)`,
      );
  for (const row of source.selections)
    if (
      row.id === null &&
      row.savedRow &&
      !selections.some(
        (draft) => draft.savedRow === JSON.stringify(row.savedRow),
      )
    )
      lines.push("− Unavailable saved source (saved since this form loaded)");
  const saved = source.readiness;
  const unavailable = saved.kind === "unavailable";
  if (
    unavailable
      ? conditions.length > 0
      : JSON.stringify(draftedRule(v)) !==
        JSON.stringify(readinessCommandValue(saved))
  )
    lines.push(
      `Readiness: ${conditions.length ? `${v.mode === "any" ? "any" : "all"} of ${plural(conditions.length, "condition")}` : "no readiness rule"}${unavailable ? " (replaces unavailable readiness)" : ""}`,
    );
  // A draft without the field keeps the saved mode.
  if (v.closedIssues !== undefined && v.closedIssues !== source.closedIssues)
    lines.push(
      `Closed issues at import: ${closedIssueLabels[v.closedIssues === "done" ? "done" : "skip"]}`,
    );
  return [
    ...lines,
    ...(v.referenceMode === "gh"
      ? ["Credential reference: use GitHub CLI login"]
      : referenceChange(v)),
  ];
}

export function repositoryChanges(
  saved: Repositories,
  v: Values,
  known?: RepositoryPrivate,
) {
  const lines: string[] = [];
  let baseChanged = false;
  const repositories = parseRows(v.repositories);
  for (const r of repositories) {
    if (r.unavailable) {
      if (r.removed) lines.push("− Unavailable saved repository link");
    } else if (r.keep && r.removed)
      lines.push(
        `− Repository access: ${repositoryLabel(String(r.repositoryId), saved.links)}`,
      );
    else if (!r.keep && !r.removed) {
      lines.push(
        `+ Repository access: ${r.repositoryId} · ${plainRef(r) ? r.ref : describeLinkBase(rowBase(r))}${r.codeHost === "gitlab" ? ` · GitLab ${r.host}` : ""}`,
      );
      if (!plainRef(r)) baseChanged = true;
    } else if (r.keep) {
      const current = saved.links.find(
        (s) => s.repositoryId === r.repositoryId,
      );
      if (current && current.ref !== r.ref)
        lines.push(
          `Ref for ${repositoryLabel(String(r.repositoryId), saved.links)}: ${current.ref} → ${r.ref}`,
        );
      const from =
        current && describeLinkBase({ ...current, ref: String(current.ref) });
      const to = describeLinkBase(rowBase(r));
      if (
        current &&
        from !== describeLinkBase({ ...rowBase(r), ref: String(current.ref) })
      ) {
        lines.push(
          `Base for ${repositoryLabel(String(r.repositoryId), saved.links)}: ${from} → ${to}`,
        );
        baseChanged = true;
      }
      if (pathEdited(r, known))
        lines.push(
          `Local path changed for ${repositoryLabel(String(r.repositoryId), saved.links)}`,
        );
    }
  }
  for (const s of saved.links)
    if (
      s.repositoryId !== null &&
      !repositories.some((r) => r.repositoryId === s.repositoryId)
    )
      lines.push(
        `− Repository access: ${repositoryLabel(s.repositoryId, saved.links)} (saved since this form loaded)`,
      );
  for (const row of saved.links)
    if (
      row.savedRow &&
      !repositories.some(
        (draft) => draft.savedRow === JSON.stringify(row.savedRow),
      )
    )
      lines.push(
        "− Unavailable saved repository link (saved since this form loaded)",
      );
  if (baseChanged) lines.push(linkBaseChangeNote);
  return lines;
}

/** A form row's base fields; an unset mode is an explicit ref. */
const rowBase = (r: Record<string, unknown>) => ({
  ref: String(r.ref ?? ""),
  baseMode: (r.baseMode ?? "ref") as RepositoryBaseMode,
  fetchBeforeProvisioning: r.fetchBeforeProvisioning === true,
});
const plainRef = (r: Record<string, unknown>) =>
  rowBase(r).baseMode === "ref" && !rowBase(r).fetchBeforeProvisioning;

/**
 * Kept rows that are no longer saved (removed elsewhere). A save cannot keep them, so the
 * form blocks Save until the latest revision is reviewed.
 */
export function staleSourceRows(source: Source, v: Values) {
  return [
    ...parseRows(v.selections).filter(
      (r) =>
        r.keep &&
        !r.removed &&
        !sourceRowsFrom(source).selections.some(
          (s) => sourceIdentity(s) === sourceIdentity(r),
        ),
    ),
  ].map((r) => (r.unavailable ? "Unavailable saved source" : String(r.id)));
}

/** Kept links that are no longer saved (removed elsewhere); Save is blocked until reviewed. */
export function staleRepositoryRows(saved: Repositories, v: Values) {
  return parseRows(v.repositories)
    .filter(
      (r) =>
        r.keep &&
        !r.removed &&
        !repositoryRowsFrom(saved).repositories.some(
          (s) => repositoryIdentity(s) === repositoryIdentity(r),
        ),
    )
    .map((r) =>
      r.unavailable
        ? "Unavailable saved repository link"
        : String(r.repositoryId),
    );
}

/**
 * Merges the draft rows with the latest saved rows: kept rows take the latest saved
 * definition, rows saved elsewhere join as kept rows, and kept rows removed elsewhere drop.
 */
const mergeRows = (
  draft: SourceRow[],
  saved: SourceRow[],
  id: (r: SourceRow) => unknown,
  refresh: (draft: SourceRow, saved: SourceRow) => SourceRow,
) => [
  ...draft.flatMap((r) => {
    if (!r.keep) return [r];
    const latest = saved.find((s) => id(s) === id(r));
    return latest ? [refresh(r, latest)] : [];
  }),
  ...saved
    .filter((s) => !draft.some((r) => r.keep && id(r) === id(s)))
    .map((s) => ({ ...s, rowKey: randomUUID() })),
];

/**
 * Rows for a newly adopted revision. Kept rows take the latest saved definition; rows saved
 * elsewhere join as kept rows; kept rows removed elsewhere are dropped; a new selection whose
 * id was saved elsewhere or cannot be checked against withheld identities gets a fresh id.
 */
export function adoptSourceRows(source: Source, v: Values) {
  const loaded = sourceRowsFrom(source);
  const saved = source.selections.map((x) => x.id);
  const taken = parseRows(v.selections).map((x) => String(x.id));
  const selections = parseRows(v.selections).map((r) => {
    if (r.keep || (!saved.includes(null) && !saved.includes(String(r.id))))
      return r;
    const id = nextSelectionId(saved, taken);
    taken.push(id);
    return { ...r, id };
  });
  // Saved sources the operator edited or marked for removal that were removed elsewhere, or
  // replaced by a source of another kind under the same id: the edit does not fit the new
  // source, so it is dropped rather than carried onto it.
  const droppedSelections = parseRows(v.selections)
    .filter((r) => {
      if (!r.keep) return false;
      const latest = loaded.selections.find(
        (s) => sourceIdentity(s) === sourceIdentity(r),
      );
      if (r.unavailable) return Boolean(r.removed) && !latest;
      return latest
        ? (latest.kind !== r.kind || latest.descriptor !== r.descriptor) &&
            (Boolean(r.removed) || typeof r.query === "string")
        : !r.removed && typeof r.query === "string";
    })
    .map((r) => (r.unavailable ? "Unavailable saved source" : String(r.id)));
  return {
    dropped: droppedSelections,
    selections: JSON.stringify(
      mergeRows(selections, loaded.selections, sourceIdentity, (r, latest) =>
        latest.kind !== r.kind || latest.descriptor !== r.descriptor
          ? { ...latest, rowKey: r.rowKey ?? randomUUID() }
          : {
              ...latest,
              rowKey: r.rowKey ?? randomUUID(),
              ...(r.removed ? { removed: true } : {}),
              // An edited query stays until the operator saves or discards it, with its baseline.
              ...(typeof r.query === "string"
                ? { query: r.query, queryBase: String(r.queryBase ?? "") }
                : {}),
            },
      ),
    ),
  };
}

/**
 * Rows for a newly adopted link revision. A new link whose id was saved elsewhere stays
 * beside the saved link, and `duplicateRepositoryIds` blocks Save until one is removed.
 */
export function adoptRepositoryRows(saved: Repositories, v: Values) {
  const loaded = repositoryRowsFrom(saved);
  // Kept links the operator edited but that were removed elsewhere; adoption drops them.
  const dropped = parseRows(v.repositories)
    .filter(
      (r) =>
        r.keep &&
        (r.unavailable || !r.removed) &&
        (r.unavailable
          ? Boolean(r.removed)
          : r.ref !== r.savedRef || typeof r.path === "string") &&
        !loaded.repositories.some(
          (s) => repositoryIdentity(s) === repositoryIdentity(r),
        ),
    )
    .map((r) =>
      r.unavailable
        ? "Unavailable saved repository link"
        : String(r.repositoryId),
    );
  return {
    dropped,
    repositories: JSON.stringify(
      mergeRows(
        parseRows(v.repositories),
        loaded.repositories,
        repositoryIdentity,
        (r, latest) =>
          latest.unavailable
            ? {
                ...latest,
                rowKey: r.rowKey ?? randomUUID(),
                ...(r.removed ? { removed: true } : {}),
              }
            : {
                ...r,
                codeHost: String(latest.codeHost),
                host: String(latest.host),
                ref: String(r.ref === r.savedRef ? latest.ref : r.ref),
                savedRef: String(latest.ref),
              },
      ),
    ),
  };
}

/** Selection ids held by more than one live row; Save is blocked until one goes. */
export function duplicateSourceIds(v: Values) {
  return duplicateIds(parseRows(v.selections), (r) => r.id);
}

/** Repository ids held by more than one live row; Save is blocked until one goes. */
export function duplicateRepositoryIds(v: Values) {
  return duplicateIds(parseRows(v.repositories), (r) => r.repositoryId);
}

const duplicateIds = (rows: SourceRow[], id: (r: SourceRow) => unknown) => [
  ...new Set(
    rows
      .filter((r) => !r.removed && !r.unavailable)
      .map((r) => String(id(r)))
      .filter((x, i, all) => x !== "" && all.indexOf(x) !== i),
  ),
];

export const kindLabel = (kind: unknown) =>
  kind === "repository"
    ? "Repository"
    : kind === "project"
      ? "GitHub Project"
      : "Search";

export { closedIssueLabels, closureCompletionNote };

export function sourceCommand(
  projectId: string,
  v: Values,
  known?: SourcePrivate,
) {
  return {
    type: "github.configure",
    key: v.key,
    projectId,
    expectedVersion: Number(v.expectedVersion),
    selections: live(parseRows(v.selections)).map((r) => {
      if (r.unavailable) return keepOpaque(r);
      if (r.keep)
        return queryEdited(r, known)
          ? { id: r.id, kind: "search", query: r.query }
          : { id: r.id, keep: true };
      const { rowKey: _k, ...row } = r;
      return row;
    }),
    ...(v.preserveReadiness && parseRows(v.conditions).length === 0
      ? {}
      : { readiness: draftedRule(v) }),
    closedIssues: v.closedIssues,
    ...(v.referenceMode === "gh"
      ? { credentialRef: "gh:github.com" }
      : reference(v)),
  };
}

export function repositoryCommand(
  projectId: string,
  v: Values,
  known?: RepositoryPrivate,
) {
  return {
    type: "repositories.configure",
    key: v.key,
    projectId,
    expectedVersion: Number(v.expectedVersion),
    // A saved row keeps its code host and host; a row added in the form is GitHub or GitLab,
    // and only a new GitLab row names its project path.
    repositories: live(parseRows(v.repositories)).map((r) =>
      r.unavailable
        ? keepOpaque(r)
        : {
            codeHost: r.codeHost ?? "github",
            host: r.host ?? "github.com",
            repositoryId: r.repositoryId,
            ref: r.ref,
            ...(r.baseMode === undefined
              ? {}
              : {
                  baseMode: r.baseMode,
                  fetchBeforeProvisioning: r.fetchBeforeProvisioning === true,
                }),
            ...(r.keep
              ? pathEdited(r, known)
                ? { path: r.path }
                : {}
              : {
                  ...(r.codeHost === "gitlab"
                    ? { projectPath: r.projectPath }
                    : {}),
                  path: r.path,
                }),
          },
    ),
  };
}

/** A capped row's usage, or that it has no limit of its own. */
export function capacityUsage(
  usage: number,
  limit: number | null,
  kind: "agent" | "project",
) {
  return limit === null
    ? `Usage ${usage} · No ${kind} limit`
    : `Usage ${usage} / limit ${limit}`;
}

export function capacityChanges(
  data: RuntimeSettingsData,
  v: Values,
  /** The project's displayed label, which tells same-named projects apart. */
  labelOf: (r: RuntimeSettingsData["projects"][number]) => string = (r) =>
    r.project.name ?? "Project",
) {
  const lines: string[] = [];
  if (v.globalLimit !== undefined && Number(v.globalLimit) !== data.globalLimit)
    lines.push(
      `Global active-turn cap: ${data.globalLimit} → ${v.globalLimit}`,
    );
  if (
    v.minimumLeadSlots !== undefined &&
    Number(v.minimumLeadSlots) !== data.minimumLeadSlots
  )
    lines.push(
      `Minimum lead slots: ${data.minimumLeadSlots} → ${v.minimumLeadSlots}`,
    );
  const override = (
    name: string,
    current: number | null,
    set: boolean,
    limit: number,
  ) => {
    if (set && current === null)
      lines.push(`${name}: override set to ${limit}`);
    else if (!set && current !== null) lines.push(`${name}: override cleared`);
    else if (set && current !== limit)
      lines.push(`${name} override: ${current} → ${limit}`);
  };
  for (const r of data.agents)
    override(
      r.agent.name ?? "Agent",
      r.limit,
      Boolean(v[`agent-override-${r.agent.id}`]),
      Number(v[`agent-limit-${r.agent.id}`]),
    );
  for (const r of data.projects)
    override(
      labelOf(r),
      r.override,
      Boolean(v[`override-${r.project.id}`]),
      Number(v[`limit-${r.project.id}`]),
    );
  return lines;
}

/** Public rows stay preservable while a session-only Jira query read is unavailable. */
export function jiraRowsFrom(
  source: Source,
  known?: Pick<
    z.infer<typeof projectPrivateValuesSchema>["data"]["source"],
    "jql"
  >,
) {
  const visible: { id: string; jql: string }[] = [];
  const kept: SourceRow[] = [];
  let incomplete = false;
  for (const row of source.selections) {
    const query =
      row.id === null
        ? undefined
        : known?.jql?.find((entry) => entry.id === row.id);
    if (query) visible.push(query);
    else if (row.savedRow) kept.push(opaqueRow(row.savedRow));
    else incomplete = true;
  }
  return {
    incomplete,
    selections: JSON.stringify(kept),
    jql: visible.map((row) => row.jql.replace(/\s*\n\s*/g, " ")).join("\n"),
    jqlIds: visible.map((row) => row.id),
  };
}

/** Retained rows carry no JQL or hidden id; visible query edits keep their original visible id. */
export function jiraSelections(source: Source, values: Values) {
  const kept = live(parseRows(values.selections)).map(keepOpaque);
  const ids = Array.isArray(values.jqlIds) ? [...values.jqlIds] : [];
  const taken = source.selections.map((row) => row.id);
  const queries = String(values.jql ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return [
    ...kept,
    ...queries.map((jql, index) => {
      const id = ids[index] || nextSelectionId(taken, ids);
      ids[index] = id;
      return { id, kind: "jql", jql };
    }),
  ];
}

/** A newer snapshot cannot identify an old opaque row: restore current placeholders, never transfer its removal by ordinal. */
export function adoptJiraRows(
  source: Source,
  values: Values,
  known?: Pick<
    z.infer<typeof projectPrivateValuesSchema>["data"]["source"],
    "jql"
  >,
) {
  const loaded = jiraRowsFrom(source, known);
  const ids = Array.isArray(values.jqlIds) ? values.jqlIds : [];
  const visible = source.selections.flatMap((row) =>
    row.id === null ? [] : [row.id],
  );
  let dropped = 0;
  const queries = String(values.jql ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  // Positional ids shrink on review; deletion intent must survive the next conflict.
  const removedIds = new Set(
    Array.isArray(values.removedJqlIds) ? values.removedJqlIds : [],
  );
  for (const id of ids.slice(queries.length)) if (id) removedIds.add(id);
  for (const id of removedIds) {
    if (!visible.includes(id)) {
      removedIds.delete(id);
      dropped++;
    }
  }
  const drafted = queries.flatMap((jql, index) => {
    const id = ids[index] ?? "";
    if (id && !visible.includes(id)) {
      dropped++;
      return [];
    }
    return [{ id, jql }];
  });
  for (const row of drafted) removedIds.delete(row.id);
  const latest = loaded.jql
    .split("\n")
    .filter(Boolean)
    .flatMap((jql, index) => {
      const id = loaded.jqlIds[index]!;
      // An original id without a draft query was deliberately removed.
      return removedIds.has(id) || drafted.some((row) => row.id === id)
        ? []
        : [{ id, jql }];
    });
  const previous = parseRows(values.selections);
  const placeholders = parseRows(loaded.selections)
    .filter((row) => {
      const reference = JSON.parse(String(row.savedRow)) as { index: number };
      const id = source.selections[reference.index]?.id;
      // A still-public identity is already edited or removed in the query field.
      return (
        id === null ||
        id === undefined ||
        (!removedIds.has(id) && !drafted.some((entry) => entry.id === id))
      );
    })
    .map((row) =>
      previous.some((old) => old.savedRow === row.savedRow && old.removed)
        ? { ...row, removed: true }
        : row,
    );
  dropped += previous.filter(
    (row) =>
      row.removed &&
      !placeholders.some((current) => current.savedRow === row.savedRow),
  ).length;
  return {
    dropped,
    selections: JSON.stringify(placeholders),
    jql: [...drafted, ...latest].map((row) => row.jql).join("\n"),
    jqlIds: [...drafted, ...latest].map((row) => row.id),
    removedJqlIds: [...removedIds],
  };
}
