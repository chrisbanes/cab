import { useId, type ReactNode } from "react";
import {
  ProjectFieldPicker,
  useReadinessDiscovery,
} from "./readiness-picker.js";
import { Button } from "./components.js";
import {
  defaultGrantMode,
  defaultGrantModes,
} from "../../src/core/grant-modes.js";
import type { TabProps } from "./project-config.js";
import {
  type DeliveryPolicyDraft,
  deliveryEditorValues,
  deliveryEditorDraft,
  deliveryPolicySubmission,
  deliveryPolicyChangeText,
  deliveryFieldErrors,
  deliveryRows,
  grantIdentityNames,
  type GrantRow,
} from "./delivery-policy-draft.js";
import {
  Panel,
  ChangeList,
  DraftOutcome,
  DraftField,
  locked,
  reloadDraft,
  submitDraft,
  useDraft,
  useLoadedDraft,
  key,
} from "./settings.js";
import { Input } from "./ui/input.js";
import { NativeSelect } from "./ui/native-select.js";
import { Alert } from "./ui/alert.js";

import { ghLoginCopy } from "./discovery-credential.js";
import {
  deliveryCredentialLimit,
  deliveryCredentialSummary,
} from "./delivery-presentation.js";
import { repositoryLabel, type RepositoryNames } from "./presentation.js";
import { Textarea } from "./ui/textarea.js";
import {
  deliveryActionCopy,
  grantSentence,
} from "../../src/operator/delivery-action-copy.js";
import { statusMappingAuthorityLine } from "../../src/operator/status-mapping-copy.js";
import { discoveredProjectTitle } from "./readiness-discovery.js";
import { ListedChoice } from "./settings-rows.js";
import { deliverySavedRowFormat } from "../../src/operator/contracts.js";
/** The actions a grant can name; the agent delivers its own change requests. */
const grantActions = Object.keys(defaultGrantModes) as VisibleGrant["action"][];
/** A grant row the operator can edit; an unavailable saved row is kept as it is. */
type VisibleGrant = Exclude<GrantRow, { savedRow: unknown }>;

export function DeliveryTab(p: TabProps) {
  return <DeliveryPolicyForm {...p} />;
}

/** Structured policy editing uses the same receipt, draft and authentication lifecycle as Settings. */
function DeliveryPolicyForm(p: TabProps) {
  const d = useDraft(p.drafts, `delivery.configure:${p.projectId}`, p.readOnly);
  const saved = p.data.delivery;
  const initial = saved ? deliveryEditorValues(saved) : null;
  useLoadedDraft(d, initial, p.loadedAt, saved);
  const authority = saved?.statusMappingAuthority;
  // Names for the grant pickers: the repositories and, for a Project grant, what discovery lists.
  const editableGrants = deliveryRows<GrantRow>(d.values.grants).filter(
    (row): row is VisibleGrant => !("savedRow" in row),
  );
  const projectGrants = editableGrants.filter(
    (row) =>
      row.action === "project.field" || row.action === "project.item.add",
  );
  const discovery = useReadinessDiscovery({
    client: p.client,
    csrfToken: p.session.csrfToken,
    // The mapping's Project title is what the authority line names it by.
    enabled: projectGrants.length > 0 || authority?.tracker === "github",
    labels: false,
    ownedProjects: true,
    repositories: editableGrants.length > 0,
    saved: p.data.repositories.links.map((link) => ({
      repositoryId: link.repositoryId ?? "",
    })),
    projectIds: projectGrants.flatMap((row) =>
      row.action === "project.field" && row.projectNodeId
        ? [row.projectNodeId]
        : [],
    ),
  });
  if (!saved || !initial)
    return (
      <Panel
        title="Delivery"
        description="Delivery configuration is unavailable. Refresh to try again."
      />
    );
  const v = d.values;
  const draft = deliveryEditorDraft(v);
  const grants = deliveryRows<GrantRow>(v.grants);
  const legacyGrant = grants.some(
    (row) =>
      "savedRow" in row && row.savedRow.format !== deliverySavedRowFormat,
  );
  const links = p.data.repositories.links;
  // Linked repositories name first; a discovered one the project does not link names the rest.
  const discovered =
    discovery.repositories?.state === "ready"
      ? discovery.repositories.repositories
      : [];
  const repositoryNames: RepositoryNames = [
    ...links,
    ...discovered.map((r) => ({
      repositoryId: r.repositoryId,
      name: `${r.owner}/${r.name}`,
    })),
  ];
  // The browser bundle cannot take the delivery store, so this repeats `isIssueTrackerAction`.
  const jiraContainer = (action: string) =>
    p.data.source.tracker === "jira" &&
    (action.startsWith("issue.") || action.startsWith("project."));
  const sentences = grants.map((row) =>
    "savedRow" in row
      ? undefined
      : grantSentence(row, {
          ...grantIdentityNames(row, repositoryNames, discovery),
          // A Jira container is typed, so its ID is what the operator knows it by.
          ...(jiraContainer(row.action)
            ? { repository: row.repositoryId }
            : {}),
        }),
  );
  const lines = deliveryPolicyChangeText(saved, draft);
  if (draft.credentialIntent !== "preserve")
    lines.push(
      draft.credentialIntent === "set"
        ? draft.credentialInput === "gh:github.com"
          ? "Credential reference: set GitHub CLI login"
          : "Credential reference: set new environment reference"
        : "Credential reference: cleared",
    );
  const isLocked = locked(d);
  const patchRow = (
    section: "grants",
    index: number,
    patch: Record<string, string | string[] | undefined>,
  ) => {
    const rows = deliveryRows<Record<string, unknown>>(v[section]);
    const row = { ...rows[index] };
    for (const [field, value] of Object.entries(patch))
      if (value === undefined) delete row[field];
      else row[field] = value;
    if (typeof patch.action === "string")
      row.mode = defaultGrantMode(
        patch.action as Parameters<typeof defaultGrantMode>[0],
      );
    // An item-add grant has a Project only; a field or options left from a field grant would be hidden.
    if (patch.action === "project.item.add") {
      delete row.fieldNodeId;
      delete row.optionNodeIds;
    }
    rows[index] = row;
    d.set(section, JSON.stringify(rows));
  };
  const setRow = (
    section: "grants",
    index: number,
    field: string,
    value: string | string[] | undefined,
  ) => patchRow(section, index, { [field]: value });
  const focus = (id: string) =>
    d.afterRender(() => document.getElementById(id)?.focus());
  const remove = (section: "grants", index: number) => {
    const rows = deliveryRows<{ rowKey: string }>(v[section]);
    rows.splice(index, 1);
    d.set(section, JSON.stringify(rows));
    focus(rows[index]?.rowKey ?? rows[index - 1]?.rowKey ?? `add-${section}`);
  };
  const add = (section: "grants") => {
    const rowKey = key();
    const rows = deliveryRows(v[section]);
    rows.push({
      rowKey,
      action: "issue.comment",
      repositoryId: "",
      mode: defaultGrantMode("issue.comment"),
    });
    d.set(section, JSON.stringify(rows));
    focus(rowKey);
  };
  const error = (path: string) =>
    d.errors[path] ??
    Object.entries(d.errors).find(([field]) =>
      field.startsWith(`${path}.`),
    )?.[1];
  const command = (value: DeliveryPolicyDraft) => ({
    type: "delivery.configure",
    key: v.key,
    projectId: p.projectId,
    expectedVersion: value.version,
    ...deliveryPolicySubmission(value),
  });
  return (
    <form
      onSubmit={(event) => {
        const errors = deliveryFieldErrors(draft);
        void submitDraft(
          event,
          d,
          p.client,
          p.session,
          Object.keys(errors).length ? {} : command(draft),
          p.refreshConfiguration,
          errors,
        );
      }}
    >
      {legacyGrant && (
        <Alert role="alert">
          This delivery draft is out of date. Refresh the policy, then discard
          changes before saving.
        </Alert>
      )}
      <div className="settings-split">
        <div className="settings-column">
          <Panel
            title="Delivery"
            description="Choose the credential, branch prefix and scoped write authority for cab's own writes. Missing grants deny operator writes; agents deliver changes themselves, and the status mapping is its own authority. Saving does not start work or change the status mapping."
          >
            {authority !== undefined && (
              <p className="body">
                {statusMappingAuthorityLine(
                  authority,
                  authority?.tracker === "github"
                    ? discoveredProjectTitle(
                        discovery.choices,
                        authority.projectNodeId,
                      )
                    : undefined,
                )}{" "}
                <a
                  href={`/projects/${p.projectId}/settings?tab=source#status-mapping`}
                >
                  Edit status mapping
                </a>
              </p>
            )}
            <DraftField
              draft={d}
              field="prefixMode"
              label="Branch prefix choice"
            >
              <option value="default">No configured prefix</option>
              <option value="set">Set prefix (empty is allowed)</option>
              {saved.branchPrefixUnavailable && (
                <option value="preserve">
                  Preserve unavailable saved prefix
                </option>
              )}
            </DraftField>
            <p className="metadata muted">
              An unconfigured prefix uses the existing delivery default. An
              explicit empty prefix is kept as empty.
            </p>
            {v.prefixMode === "set" && (
              <DraftField
                draft={d}
                field="branchPrefix"
                label="Branch prefix"
              />
            )}
            <p className="metadata muted">
              {deliveryCredentialSummary(
                saved.credentialConfigured,
                saved.credential,
              )}{" "}
              Saved references and values are never shown.
            </p>
            <DraftField
              draft={d}
              field="referenceMode"
              label="Credential reference change"
            >
              <option value="preserve">Preserve current reference</option>
              {saved.credential?.gh.state === "signed-in" ? (
                <option value="gh">
                  GitHub CLI · @{saved.credential.gh.login}
                </option>
              ) : (
                <option value="gh">GitHub CLI login</option>
              )}
              <option value="set">Set new environment reference</option>
              <option value="clear">Clear reference</option>
            </DraftField>
            {v.referenceMode === "gh" && saved.credential && (
              <p className="metadata" role="status">
                {ghLoginCopy(saved.credential.gh)}. Detection does not select
                this login; save to choose it.
              </p>
            )}
            {v.referenceMode === "set" && (
              <DraftField
                draft={d}
                field="credentialRef"
                label="New environment reference"
              />
            )}
            <p className="metadata muted">
              Use env:NAME for an environment reference; its value stays
              server-side. GitLab repositories use the installation's GitLab
              credential. {deliveryCredentialLimit}
            </p>
          </Panel>
          <Panel
            title="Authority grants"
            description="Each row applies to the exact repository or tracker container. IDs and optional scope lists retain their order and duplicates."
          >
            <fieldset disabled={isLocked} className="settings-rows">
              <legend className="sr-only">Authority grants</legend>
              {grants.map((row, index) => (
                <section
                  className="settings-row"
                  key={row.rowKey}
                  aria-label={`Grant ${index + 1}`}
                >
                  <h3 className="small-heading">Grant {index + 1}</h3>
                  {"savedRow" in row ? (
                    <p>Unavailable saved row · kept until removed</p>
                  ) : (
                    <>
                      <p className="body">{sentences[index]}</p>
                      <Field
                        id={row.rowKey}
                        label="Action"
                        error={error(`grants.${index}.action`)}
                        note={deliveryActionCopy[row.action].description}
                        value={row.action}
                        onChange={(value) =>
                          setRow("grants", index, "action", value)
                        }
                      >
                        {grantActions.map((action) => (
                          <option key={action} value={action}>
                            {deliveryActionCopy[action].label}
                          </option>
                        ))}
                      </Field>
                      <GrantRepository
                        row={row}
                        jira={jiraContainer(row.action)}
                        links={links}
                        discovered={discovered}
                        error={error(`grants.${index}.repositoryId`)}
                        onChange={(value) =>
                          setRow("grants", index, "repositoryId", value)
                        }
                      />
                      <Field
                        label="Authority"
                        value={row.mode}
                        error={error(`grants.${index}.mode`)}
                        onChange={(value) =>
                          setRow("grants", index, "mode", value)
                        }
                      >
                        <option value="approval">Require approval</option>
                        {row.action !== "branch.adopt" && (
                          <option value="allow">Allow</option>
                        )}
                      </Field>
                      {row.action === "project.field" ||
                      row.action === "project.item.add" ? (
                        <GrantProject
                          row={row}
                          index={index}
                          discovery={discovery}
                          error={error}
                          onChange={(patch) => patchRow("grants", index, patch)}
                        />
                      ) : null}
                      {(
                        [
                          ["projectNodeId", "Project ID"],
                          ["fieldNodeId", "Field ID"],
                          ["optionNodeIds", "Option IDs"],
                        ] as const
                      ).flatMap(([field, label]) => {
                        const project =
                          row.action === "project.field" ||
                          row.action === "project.item.add";
                        // The pickers above carry a Project grant's scope.
                        if (project) return [];
                        return [
                          <ScopeField
                            key={field}
                            label={label}
                            value={row[field]}
                            array={field === "optionNodeIds"}
                            error={error(`grants.${index}.${field}`)}
                            onChange={(value) =>
                              setRow("grants", index, field, value)
                            }
                          />,
                        ];
                      })}
                    </>
                  )}
                  {error(`grants.${index}.savedRow`) && (
                    <p role="alert">{error(`grants.${index}.savedRow`)}</p>
                  )}
                  <Button
                    id={"savedRow" in row ? row.rowKey : undefined}
                    aria-invalid={
                      "savedRow" in row &&
                      Boolean(error(`grants.${index}.savedRow`))
                    }
                    type="button"
                    variant="secondary"
                    onClick={() => remove("grants", index)}
                  >
                    Remove grant {index + 1}
                  </Button>
                </section>
              ))}
              {error("grants") && (
                <p role="alert" className="error-text">
                  {error("grants")}
                </p>
              )}
              <Button
                id="add-grants"
                type="button"
                variant="secondary"
                disabled={grants.length >= 256}
                onClick={() => add("grants")}
              >
                Add grant
              </Button>
            </fieldset>
          </Panel>
        </div>
        <aside className="settings-column">
          <ChangeList lines={lines} />
          <DraftOutcome
            draft={d}
            client={p.client}
            session={p.session}
            label="Save delivery"
            saveDisabled={!lines.length || legacyGrant}
            discard={() => reloadDraft(d, initial)}
            refresh={p.refreshConfiguration}
            review={
              legacyGrant
                ? undefined
                : () =>
                    d.adoptLatest(saved.version, initial, [
                      ["prefixMode", "branchPrefix"],
                    ])
            }
          />
        </aside>
      </div>
    </form>
  );
}

/** A grant's repository: a name select, or the typed ID where nothing can be listed. */
function GrantRepository({
  row,
  jira,
  links,
  discovered,
  error,
  onChange,
}: {
  row: VisibleGrant;
  /** A Jira project container has no list to choose from. */
  jira: boolean;
  links: RepositoryNames;
  discovered: readonly { repositoryId: string; owner: string; name: string }[];
  error: string | undefined;
  onChange: (value: string) => void;
}) {
  const errorId = `${row.rowKey}-repository-error`;
  const typed = (label: string) => (
    <TypedId
      label={label}
      value={row.repositoryId}
      invalid={Boolean(error)}
      errorId={errorId}
      onChange={onChange}
    />
  );
  const linked = links.flatMap((link) =>
    link.repositoryId
      ? [
          {
            value: link.repositoryId,
            label: repositoryLabel(link.repositoryId, links),
          },
        ]
      : [],
  );
  const options = [
    ...linked,
    ...discovered
      .filter((r) => !linked.some((l) => l.value === r.repositoryId))
      .map((r) => ({ value: r.repositoryId, label: `${r.owner}/${r.name}` })),
  ];
  return (
    <>
      {jira ? (
        typed("Jira project ID")
      ) : (
        <ListedChoice
          id={`${row.rowKey}-repository`}
          label="Repository"
          empty="Choose a repository"
          value={row.repositoryId}
          // shortcut: a project with no linked repository ID swaps this typed field for a select if discovery lists later; rare, upgrade if reported.
          options={options.length ? options : null}
          unlistedNote="This repository is not in the lists, so it stays as its node ID."
          invalid={Boolean(error)}
          describedBy={errorId}
          onChoose={onChange}
          typed={typed("Repository node ID (fallback)")}
        />
      )}
      {error && (
        <p id={errorId} className="error-text" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

/** A grant's Project, and for a field grant its field and options, by name where discovery lists them. */
function GrantProject({
  row,
  index,
  discovery,
  error,
  onChange,
}: {
  row: VisibleGrant;
  index: number;
  discovery: ReturnType<typeof useReadinessDiscovery>;
  error: (path: string) => string | undefined;
  onChange: (patch: Record<string, string | string[]>) => void;
}) {
  const field = row.action === "project.field";
  const errorId = `${row.rowKey}-scope-error`;
  const messages = (["projectNodeId", "fieldNodeId", "optionNodeIds"] as const)
    .flatMap((name) => error(`grants.${index}.${name}`) ?? [])
    .filter((message, at, all) => all.indexOf(message) === at);
  return (
    <>
      <ProjectFieldPicker
        index={index}
        idPrefix={`${row.rowKey}-scope`}
        row={{
          projectNodeId: row.projectNodeId ?? "",
          fieldNodeId: row.fieldNodeId ?? "",
          optionNodeIds: row.optionNodeIds ?? [],
        }}
        discovery={discovery}
        operator={false}
        fieldControls={field}
        otherProject
        wording={{
          project: "Project",
          field: "Field",
          options: "Options",
          projectTyped: "Project node ID (fallback)",
          fieldTyped: "Field node ID (fallback)",
          optionsTyped: "Option node IDs (fallback)",
          errorId,
        }}
        invalid={(name) => Boolean(error(`grants.${index}.${name}`))}
        // An item-add grant has a Project only; choosing one must not add an empty field.
        onChange={(patch) =>
          onChange(
            field
              ? Object.fromEntries(
                  Object.entries(patch).filter(([, v]) => v !== undefined),
                )
              : { projectNodeId: patch.projectNodeId ?? "" },
          )
        }
        input={(name, label) => (
          <TypedId
            id={
              name === "projectNodeId"
                ? `${row.rowKey}-scope-projectNodeId`
                : undefined
            }
            label={label}
            value={String(row[name as "projectNodeId" | "fieldNodeId"] ?? "")}
            invalid={Boolean(error(`grants.${index}.${name}`))}
            errorId={errorId}
            onChange={(value) => onChange({ [name]: value })}
          />
        )}
      />
      {messages.length > 0 && (
        <div id={errorId} role="alert" className="error-text">
          {messages.map((message) => (
            <p key={message}>{message}</p>
          ))}
        </div>
      )}
    </>
  );
}

function TypedId({
  id: suppliedId,
  label,
  value,
  invalid,
  errorId,
  onChange,
}: {
  id?: string | undefined;
  label: string;
  value: string;
  invalid: boolean;
  errorId: string;
  onChange: (value: string) => void;
}) {
  const generated = useId(),
    id = suppliedId ?? generated;
  return (
    <label className="field body" htmlFor={id}>
      {label}
      <Input
        id={id}
        aria-label={label}
        aria-invalid={invalid}
        aria-describedby={invalid ? errorId : undefined}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

function Field({
  id: suppliedId,
  label,
  value,
  onChange,
  error,
  note,
  children,
  multiline = false,
  disabled = false,
}: {
  id?: string | undefined;
  label: string;
  value: string;
  onChange: (value: string) => void;
  error?: string | undefined;
  /** What the ID refers to, read with the input and never part of its value. */
  note?: string | undefined;
  children?: ReactNode;
  multiline?: boolean;
  disabled?: boolean;
}) {
  const generated = useId(),
    id = suppliedId ?? generated;
  const props = {
    id,
    "aria-label": label,
    value,
    disabled,
    "aria-invalid": Boolean(error),
    "aria-describedby":
      [error && `${id}-error`, note && `${id}-note`]
        .filter(Boolean)
        .join(" ") || undefined,
    onChange: (event: { target: { value: string } }) =>
      onChange(event.target.value),
  };
  return (
    <label className="field body" htmlFor={id}>
      {label}
      {children ? (
        <NativeSelect {...props}>{children}</NativeSelect>
      ) : multiline ? (
        <Textarea {...props} rows={3} />
      ) : (
        <Input {...props} />
      )}
      {note && (
        <span id={`${id}-note`} className="metadata muted">
          {note}
        </span>
      )}
      {error && (
        <span id={`${id}-error`} className="error-text" role="alert">
          {error}
        </span>
      )}
    </label>
  );
}
function ScopeField({
  label,
  value,
  onChange,
  error,
  array = false,
}: {
  label: string;
  value: string | string[] | undefined;
  onChange: (value: string | string[] | undefined) => void;
  error?: string | undefined;
  array?: boolean;
}) {
  const included = value !== undefined;
  const id = useId();
  return (
    <div>
      <label className="body check-field" htmlFor={id}>
        <Input
          id={id}
          data-slot="checkbox-input"
          className="native-check size-5 shrink-0 p-0 accent-foreground"
          type="checkbox"
          checked={included}
          onChange={(event) =>
            onChange(event.target.checked ? (array ? [] : "") : undefined)
          }
        />
        Include {label}
      </label>
      {included && (
        <Field
          label={array ? `${label} (one per line)` : label}
          value={Array.isArray(value) ? value.join("\n") : (value ?? "")}
          multiline={array}
          error={error}
          onChange={(text) =>
            onChange(array ? (text === "" ? [] : text.split("\n")) : text)
          }
        />
      )}
    </div>
  );
}
