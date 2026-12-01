import type { z } from "zod";
import type { deliveryConfigurationSchema } from "../../src/operator/contracts.js";
import type { RepositoryNames } from "./presentation.js";
import type { FieldsRead, projectChoices } from "./readiness-discovery.js";
import type { Values } from "./settings-changes.js";
import type { DeliveryPolicy } from "../../src/core/delivery.js";
export type DeliveryAction = DeliveryPolicy["grants"][number]["action"];
export type DeliveryGrant = DeliveryPolicy["grants"][number];
type DeliveryConfiguration = z.infer<typeof deliveryConfigurationSchema>;
export type DeliveryPolicyValues = Omit<
  DeliveryConfiguration,
  "version" | "credentialConfigured" | "credential" | "statusMappingAuthority"
>;
export type DeliveryPolicySeed = DeliveryPolicyValues & {
  version: number;
  credentialConfigured: boolean;
  credential?: unknown;
  statusMappingAuthority?: unknown;
};
export type DeliveryPolicyDraft = DeliveryPolicyValues & {
  version: number;
  credentialIntent: "preserve" | "clear" | "set";
  credentialInput?: string;
  grantKeys: string[];
};

export function deliveryPolicyDraft(
  seed: DeliveryPolicySeed,
): DeliveryPolicyDraft {
  const {
    credentialConfigured: _configured,
    credential: _credential,
    // A read-only summary of the status mapping; never part of the policy.
    statusMappingAuthority: _authority,
    ...values
  } = seed;
  return {
    ...structuredClone(values),
    credentialIntent: "preserve",
    grantKeys: values.grants.map((_, index) => `grant-${index}`),
  };
}

export function addGrantRow(
  draft: DeliveryPolicyDraft,
  grant: DeliveryPolicyValues["grants"][number],
  key: string,
): DeliveryPolicyDraft {
  if (!key || draft.grantKeys.includes(key))
    throw new Error("Grant row key must be new and non-empty.");
  return {
    ...draft,
    grants: [...draft.grants, structuredClone(grant)],
    grantKeys: [...draft.grantKeys, key],
  };
}

export function removeGrantRow(
  draft: DeliveryPolicyDraft,
  key: string,
): DeliveryPolicyDraft {
  const index = draft.grantKeys.indexOf(key);
  if (index < 0) return draft;
  return {
    ...draft,
    grants: draft.grants.filter((_, i) => i !== index),
    grantKeys: draft.grantKeys.filter((_, i) => i !== index),
  };
}

const deliveryCredentialPattern = /^(?:env:[A-Z][A-Z0-9_]*|gh:github\.com)$/;

/** Builds JSON input with opaque keep references; credential input exists only for an explicit Set. */
export function deliveryPolicySubmission(draft: DeliveryPolicyDraft) {
  const {
    version: _version,
    credentialIntent,
    credentialInput,
    grantKeys: _grantKeys,
    branchPrefixUnavailable: _prefixUnavailable,
    branchPrefix,
    ...policy
  } = draft;
  const keep = <T extends object>(row: T) =>
    ("savedRow" in row
      ? { savedRow: row.savedRow, keep: true }
      : row) as T extends { savedRow: infer S }
      ? { savedRow: S; keep: true }
      : T;
  const values = {
    ...policy,
    ...(branchPrefix === null
      ? { preserveBranchPrefix: true as const }
      : branchPrefix !== undefined
        ? { branchPrefix }
        : {}),
    grants: policy.grants.map(keep),
  };
  if (credentialIntent === "set") {
    if (!credentialInput || !deliveryCredentialPattern.test(credentialInput))
      throw new Error("Enter a valid delivery credential reference.");
    return { ...structuredClone(values), credentialRef: credentialInput };
  }
  if (credentialIntent === "clear")
    return { ...structuredClone(values), credentialRef: null };
  return structuredClone(values);
}

export type DeliveryPolicyFieldError = { path: string; message: string };
const identityValid = (value: string) =>
  value.trim().length > 0 && value.trim().length <= 512;
const branchPrefixValid = (value: string) =>
  value.length <= 64 &&
  !value.startsWith("/") &&
  /^[A-Za-z0-9._/-]*$/.test(value) &&
  !value.includes("..") &&
  !value.includes("//") &&
  value.split("/").every((part) => !/^[.-]|\.lock$/.test(part));

/** Indexed field errors for the domain's accepted policy shape and configure-time grant rules. */
export function validateDeliveryPolicyDraft(
  draft: DeliveryPolicyDraft,
): DeliveryPolicyFieldError[] {
  const errors: DeliveryPolicyFieldError[] = [];
  const add = (path: string, message: string) => errors.push({ path, message });
  if (draft.grants.length > 256)
    add("grants", "At most 256 grants are allowed.");
  if (
    draft.branchPrefix !== undefined &&
    draft.branchPrefix !== null &&
    !branchPrefixValid(draft.branchPrefix)
  )
    add("branchPrefix", "Enter a valid branch prefix.");
  draft.grants.forEach((grant, index) => {
    if ("savedRow" in grant) {
      if (grant.savedRow.version !== draft.version)
        add(
          `grants.${draft.grantKeys[index] ?? index}.savedRow`,
          "This unavailable row belongs to an older version. Remove it or discard changes to load the latest saved rows.",
        );
      return;
    }
    const at = `grants.${draft.grantKeys[index] ?? index}`;
    if (!identityValid(grant.repositoryId))
      add(`${at}.repositoryId`, "Enter a repository or tracker container ID.");
    if (grant.action === "branch.adopt" && grant.mode !== "approval")
      add(`${at}.mode`, "Branch adoption grants require approval.");
    if (grant.action === "project.field") {
      if (!grant.projectNodeId || !identityValid(grant.projectNodeId))
        add(`${at}.projectNodeId`, "Choose a Project.");
      if (!grant.fieldNodeId || !identityValid(grant.fieldNodeId))
        add(`${at}.fieldNodeId`, "Choose a field.");
      if (!grant.optionNodeIds?.length)
        add(`${at}.optionNodeIds`, "Choose at least one option.");
    }
    if (
      grant.action === "project.item.add" &&
      (!grant.projectNodeId || !identityValid(grant.projectNodeId))
    )
      add(`${at}.projectNodeId`, "Choose a Project.");
    for (const field of ["projectNodeId", "fieldNodeId"] as const)
      if (grant[field] !== undefined && !identityValid(grant[field]))
        add(`${at}.${field}`, "Enter a valid ID.");
    grant.optionNodeIds?.forEach((id, optionIndex) => {
      if (!identityValid(id))
        add(`${at}.optionNodeIds.${optionIndex}`, "Enter a valid ID.");
    });
  });
  if (
    draft.credentialIntent === "set" &&
    (!draft.credentialInput ||
      !deliveryCredentialPattern.test(draft.credentialInput))
  )
    add("credentialInput", "Enter a valid delivery credential reference.");
  if (draft.grantKeys.length !== draft.grants.length)
    add("grants", "Grant row keys do not match the grant rows.");
  if (new Set(draft.grantKeys).size !== draft.grantKeys.length)
    add("grants", "Grant row keys must be unique.");
  return errors;
}

export function deliveryPolicyChangeText(
  before: DeliveryPolicyValues,
  after: DeliveryPolicyValues,
): string[] {
  const changes: string[] = [];
  if (before.branchPrefix !== after.branchPrefix)
    changes.push("Branch prefix changed");
  if (JSON.stringify(before.grants) !== JSON.stringify(after.grants))
    changes.push("Delivery grants changed");
  return changes;
}

/** Stable UI keys never enter the submitted policy or indexed API paths. */
export function deliveryFieldErrors(
  draft: DeliveryPolicyDraft,
): Record<string, string> {
  return Object.fromEntries(
    validateDeliveryPolicyDraft(draft).map(({ path, message }) => {
      const parts = path.split(".");
      if (
        parts[0] === "grants" &&
        parts[1] &&
        draft.grantKeys.includes(parts[1])
      )
        parts[1] = String(draft.grantKeys.indexOf(parts[1]));
      if (path === "credentialInput") parts[0] = "credentialRef";
      return [parts.join("."), message];
    }),
  );
}
export function deliveryEditorValues(seed: DeliveryPolicySeed): Values {
  const draft = deliveryPolicyDraft(seed);
  return {
    expectedVersion: String(seed.version),
    prefixMode:
      seed.branchPrefix === null
        ? "preserve"
        : seed.branchPrefix === undefined
          ? "default"
          : "set",
    branchPrefix: seed.branchPrefix ?? "",
    referenceMode: "preserve",
    credentialRef: "",
    grants: JSON.stringify(
      draft.grants.map((row, index) => ({
        ...row,
        rowKey: draft.grantKeys[index],
      })),
    ),
  };
}
type Keyed<T> = T & { rowKey: string };
export type GrantRow = Keyed<DeliveryPolicyValues["grants"][number]>;
export function deliveryRows<T>(value: Values[string] | undefined): T[] {
  return typeof value === "string" ? JSON.parse(value) : [];
}
export function deliveryEditorDraft(values: Values): DeliveryPolicyDraft {
  const grants = deliveryRows<GrantRow>(values.grants);
  return {
    version: Number(values.expectedVersion),
    ...(values.prefixMode === "preserve"
      ? { branchPrefix: null, branchPrefixUnavailable: true as const }
      : values.prefixMode === "set"
        ? { branchPrefix: String(values.branchPrefix ?? "") }
        : {}),
    credentialIntent:
      values.referenceMode === "set" || values.referenceMode === "gh"
        ? "set"
        : values.referenceMode === "clear"
          ? "clear"
          : "preserve",
    ...(values.referenceMode === "set"
      ? { credentialInput: String(values.credentialRef ?? "") }
      : values.referenceMode === "gh"
        ? { credentialInput: "gh:github.com" }
        : {}),
    grantKeys: grants.map((row) => row.rowKey),
    grants: grants.map(({ rowKey: _key, ...row }) => row),
  };
}

/**
 * What a grant row's identity IDs refer to, for the names shown beside the inputs. Only what is
 * known is named: a repository with a verified name, and a Project, field and options a listed
 * discovery read supplies. The values stay IDs.
 */
export function grantIdentityNames(
  row: {
    repositoryId: string;
    projectNodeId?: string | undefined;
    fieldNodeId?: string | undefined;
    optionNodeIds?: readonly string[] | undefined;
  },
  links: RepositoryNames,
  discovery: {
    choices: ReturnType<typeof projectChoices>;
    fieldReads: Record<string, FieldsRead | undefined>;
  },
) {
  const field =
    row.projectNodeId && row.fieldNodeId
      ? discovery.fieldReads[row.projectNodeId]
      : undefined;
  const listed =
    field?.state === "ready"
      ? field.fields.find((f) => f.fieldNodeId === row.fieldNodeId)
      : undefined;
  // Follows `optionNodeIds`, so a name that could not be found leaves its place empty.
  const options = (row.optionNodeIds ?? []).map(
    (id) => listed?.options.find((o) => o.optionNodeId === id)?.name,
  );
  return {
    repository:
      links.find((l) => l.repositoryId === row.repositoryId)?.name || undefined,
    project:
      discovery.choices.state === "ready"
        ? discovery.choices.projects.find(
            (p) => p.projectNodeId === row.projectNodeId,
          )?.label
        : undefined,
    field: listed?.name,
    options: options.some(Boolean) ? options : undefined,
  };
}
