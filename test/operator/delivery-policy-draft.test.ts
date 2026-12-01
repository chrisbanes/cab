import assert from "node:assert/strict";
import { test } from "node:test";
import { deliveryPolicySchema, grantKinds } from "../../src/core/delivery.js";
import {
  deliveryPolicyChangeText,
  deliveryPolicyDraft,
  deliveryPolicySubmission,
  addGrantRow,
  grantIdentityNames,
  removeGrantRow,
  validateDeliveryPolicyDraft,
  type DeliveryPolicySeed,
} from "../../web/src/delivery-policy-draft.js";

const seed = (
  overrides: Partial<DeliveryPolicySeed> = {},
): DeliveryPolicySeed => ({
  version: 7,
  credentialConfigured: true,
  branchPrefix: "",
  grants: [],
  ...overrides,
});

test("all grantable actions round-trip public fields exactly and remain domain-schema valid", () => {
  for (const action of grantKinds) {
    const policy = deliveryPolicySchema.parse({
      credentialRef: "env:FIXTURE",
      branchPrefix: "",
      grants: [
        {
          action,
          repositoryId: "tracker-container",
          mode: action === "branch.adopt" ? "approval" : "allow",
          ...(action.startsWith("project.") ? { projectNodeId: "P" } : {}),
          ...(action === "project.field"
            ? { fieldNodeId: "F", optionNodeIds: [] }
            : {}),
        },
        {
          action,
          repositoryId: "tracker-container",
          mode: action === "branch.adopt" ? "approval" : "allow",
          ...(action === "project.field"
            ? {
                projectNodeId: "P",
                fieldNodeId: "F",
                optionNodeIds: ["O", "O"],
              }
            : {}),
          ...(action === "project.item.add" ? { projectNodeId: "P" } : {}),
        },
      ],
    });
    const { credentialRef: _savedReference, ...publicPolicy } = policy;
    const publicSeed = {
      ...publicPolicy,
      credentialConfigured: true,
      version: 7,
    };
    const draft = deliveryPolicyDraft(publicSeed);
    assert.equal("credentialRef" in draft, false);
    assert.equal(draft.credentialIntent, "preserve");
    const {
      credentialIntent: _intent,
      version: _version,
      grantKeys: _grantKeys,
      ...roundTripped
    } = draft;
    deliveryPolicySchema.parse({
      ...roundTripped,
      credentialRef: "env:FIXTURE",
    });
    assert.deepEqual(roundTripped, {
      branchPrefix: policy.branchPrefix,
      grants: policy.grants,
    });
  }
  const missing = deliveryPolicyDraft({
    version: 1,
    credentialConfigured: false,
    grants: [],
  });
  delete missing.branchPrefix;
  assert.equal("branchPrefix" in missing, false);
  assert.equal("credentialRef" in deliveryPolicySubmission(missing), false);
});

test("credential intent preserves, clears or submits only newly entered reference", () => {
  const base = deliveryPolicyDraft(seed({ credentialConfigured: true }));
  assert.equal("credentialRef" in base, false);
  assert.equal("credentialRef" in deliveryPolicySubmission(base), false);
  assert.deepEqual(
    deliveryPolicySubmission({ ...base, credentialIntent: "clear" }),
    {
      branchPrefix: "",
      grants: [],
      credentialRef: null,
    },
  );
  assert.throws(
    () => deliveryPolicySubmission({ ...base, credentialIntent: "set" }),
    /valid delivery credential/,
  );
  assert.deepEqual(
    deliveryPolicySubmission({
      ...base,
      credentialIntent: "set",
      credentialInput: "env:NEW",
    }),
    {
      branchPrefix: "",
      grants: [],
      credentialRef: "env:NEW",
    },
  );
});

test("the GitHub CLI login is a valid delivery credential and its status never reaches a submission", () => {
  const base = deliveryPolicyDraft(
    seed({
      credential: {
        configured: true,
        source: "gh",
        usable: true,
        reason: null,
        gh: { state: "signed-in", login: "octo" },
      },
    }),
  );
  assert.equal("credential" in base, false);
  assert.equal("credential" in deliveryPolicySubmission(base), false);
  const chosen = { ...base, credentialIntent: "set" as const };
  assert.deepEqual(
    deliveryPolicySubmission({ ...chosen, credentialInput: "gh:github.com" }),
    { ...deliveryPolicySubmission(base), credentialRef: "gh:github.com" },
  );
  assert.throws(
    () =>
      deliveryPolicySubmission({
        ...chosen,
        credentialInput: "gh:example.com",
      }),
    /valid delivery credential/,
  );
  assert.deepEqual(
    validateDeliveryPolicyDraft({
      ...chosen,
      credentialInput: "gh:github.com",
    }),
    [],
  );
});

test("stable row keys survive edits and removal while submission contains only policy fields", () => {
  const base = deliveryPolicyDraft(
    seed({
      grants: [
        { action: "issue.comment", repositoryId: "R", mode: "allow" },
        { action: "issue.edit", repositoryId: "R", mode: "approval" },
      ],
    }),
  );
  assert.deepEqual(base.grantKeys, ["grant-0", "grant-1"]);
  const added = addGrantRow(
    base,
    { action: "branch.push", repositoryId: "R", mode: "allow" },
    "new-row",
  );
  assert.deepEqual(added.grantKeys, ["grant-0", "grant-1", "new-row"]);
  assert.deepEqual(removeGrantRow(added, "grant-0").grantKeys, [
    "grant-1",
    "new-row",
  ]);
  assert.throws(
    () => addGrantRow(added, added.grants[0]!, "grant-1"),
    /must be new/,
  );
  const submission = deliveryPolicySubmission(added);
  assert.equal("grantKeys" in submission, false);
  assert.deepEqual(submission.grants, added.grants);
});

test("indexed validation matches domain accepted policy requirements", () => {
  const invalid = deliveryPolicyDraft(
    seed({
      branchPrefix: "../bad",
      grants: [
        { action: "branch.adopt", repositoryId: "R", mode: "allow" },
        {
          action: "project.field",
          repositoryId: "R",
          mode: "allow",
          projectNodeId: "",
          fieldNodeId: "",
          optionNodeIds: [],
        },
        { action: "project.item.add", repositoryId: "R", mode: "allow" },
      ],
    }),
  );
  const paths = validateDeliveryPolicyDraft(invalid).map((error) => error.path);
  for (const expected of [
    "branchPrefix",
    "grants.grant-0.mode",
    "grants.grant-1.optionNodeIds",
    "grants.grant-2.projectNodeId",
  ])
    assert.ok(paths.includes(expected), expected);
  const valid = deliveryPolicyDraft(
    seed({
      grants: grantKinds.map((action) => ({
        action,
        repositoryId: "R",
        mode: action === "branch.adopt" ? "approval" : "allow",
        ...(action === "project.field"
          ? { projectNodeId: "P", fieldNodeId: "F", optionNodeIds: ["O"] }
          : {}),
        ...(action === "project.item.add" ? { projectNodeId: "P" } : {}),
      })),
    }),
  );
  assert.deepEqual(validateDeliveryPolicyDraft(valid), []);
});

test("change text excludes credential input and reports policy changes only", () => {
  const before = deliveryPolicyDraft(seed());
  const after = {
    ...before,
    version: 8,
    credentialIntent: "set" as const,
    credentialInput: "env:SECRET",
  };
  assert.deepEqual(deliveryPolicyChangeText(before, after), []);
  assert.doesNotMatch(
    JSON.stringify(deliveryPolicyChangeText(before, after)),
    /SECRET/,
  );
});

test("opaque rows and prefix round-trip through editor values without synthetic identity or UI keys", async () => {
  const { deliveryEditorValues, deliveryEditorDraft, deliveryFieldErrors } =
    await import("../../web/src/delivery-policy-draft.js");
  const savedRow = {
    projectId: "p",
    section: "delivery-grants" as const,
    version: 7,
    index: 0,
  };
  const unavailable = {
    kind: "unavailable" as const,
    label: "Unavailable saved row" as const,
    savedRow,
  };
  const saved = seed({
    branchPrefix: null,
    branchPrefixUnavailable: true,
    grants: [
      unavailable,
      {
        action: "issue.comment",
        repositoryId: "r",
        mode: "allow",
        optionNodeIds: [],
      },
    ],
  });
  const values = deliveryEditorValues(saved);
  const draft = deliveryEditorDraft(values);
  assert.deepEqual(deliveryFieldErrors(draft), {});
  const submitted = deliveryPolicySubmission(draft);
  assert.deepEqual(submitted, {
    preserveBranchPrefix: true,
    grants: [{ savedRow, keep: true }, saved.grants[1]],
  });
  assert.doesNotMatch(
    JSON.stringify(submitted),
    /rowKey|credential|unavailable/,
  );
  assert.deepEqual(deliveryPolicyChangeText(saved, draft), []);
  values.grants = JSON.stringify(JSON.parse(String(values.grants)).slice(1));
  assert.deepEqual(
    deliveryPolicySubmission(deliveryEditorDraft(values)).grants,
    [saved.grants[1]],
  );
  assert.deepEqual(
    deliveryPolicySubmission(deliveryEditorDraft(deliveryEditorValues(saved))),
    submitted,
  );
});

test("editor preserves missing versus empty prefix and optional lists, and maps keyed errors to numeric fields", async () => {
  const { deliveryEditorValues, deliveryEditorDraft, deliveryFieldErrors } =
    await import("../../web/src/delivery-policy-draft.js");
  for (const prefix of [undefined, ""]) {
    const saved = seed({
      grants: [
        {
          action: "issue.comment",
          repositoryId: "r",
          mode: "allow",
          optionNodeIds: [],
          projectNodeId: "P",
          fieldNodeId: "F",
        },
      ],
    });
    if (prefix === undefined) delete saved.branchPrefix;
    else saved.branchPrefix = prefix;
    const result = deliveryPolicySubmission(
      deliveryEditorDraft(deliveryEditorValues(saved)),
    );
    assert.equal(Object.hasOwn(result, "branchPrefix"), prefix !== undefined);
    assert.deepEqual(result.grants, saved.grants);
  }
  const draft = deliveryPolicyDraft(
    seed({
      grants: [{ action: "project.field", repositoryId: "", mode: "allow" }],
    }),
  );
  draft.credentialIntent = "set";
  assert.deepEqual(Object.keys(deliveryFieldErrors(draft)), [
    "grants.0.repositoryId",
    "grants.0.projectNodeId",
    "grants.0.fieldNodeId",
    "grants.0.optionNodeIds",
    "credentialRef",
  ]);
});

test("all grantable actions keep every accepted supplemental scope through the editor adapter", async () => {
  const { deliveryEditorValues, deliveryEditorDraft, deliveryFieldErrors } =
    await import("../../web/src/delivery-policy-draft.js");
  for (const action of grantKinds) {
    const saved = seed({
      grants: [
        {
          action,
          repositoryId: "tracker",
          mode: action === "branch.adopt" ? "approval" : "allow",
          projectNodeId: "P",
          fieldNodeId: "F",
          optionNodeIds: action === "project.field" ? ["O", "O"] : [],
        },
      ],
    });
    const draft = deliveryEditorDraft(deliveryEditorValues(saved));
    assert.deepEqual(deliveryFieldErrors(draft), {}, action);
    const result = deliveryPolicySubmission(draft);
    assert.deepEqual(
      result,
      { branchPrefix: "", grants: saved.grants },
      action,
    );
    deliveryPolicySchema.parse({ ...result, credentialRef: null });
  }
});

test("reviewing a newer policy cannot rebind an old unavailable ordinal", async () => {
  const { deliveryEditorValues, deliveryEditorDraft, deliveryFieldErrors } =
    await import("../../web/src/delivery-policy-draft.js");
  const saved = seed({
    grants: [
      {
        kind: "unavailable",
        label: "Unavailable saved row",
        savedRow: {
          projectId: "p",
          section: "delivery-grants",
          version: 7,
          index: 0,
        },
      },
    ],
  });
  const values = deliveryEditorValues(saved);
  values.expectedVersion = "8";
  assert.match(
    deliveryFieldErrors(deliveryEditorDraft(values))["grants.0.savedRow"]!,
    /older version/,
  );
  const row = deliveryPolicySubmission(deliveryEditorDraft(values)).grants[0];
  assert.ok(row && "savedRow" in row);
  assert.equal(row.savedRow.version, 7);
});

test("a grant row's identity IDs are named only where a read supplies the name", () => {
  const links = [
    { repositoryId: "R_atlas", name: "acme/atlas" },
    { repositoryId: "R_plain", name: null },
  ];
  const discovery = {
    choices: {
      state: "ready" as const,
      projects: [{ projectNodeId: "PVT_atlas", label: "Atlas roadmap" }],
    },
    fieldReads: {
      PVT_atlas: {
        state: "ready" as const,
        truncated: false,
        fields: [
          {
            fieldNodeId: "PVTSSF_status",
            name: "Status",
            options: [
              { optionNodeId: "PVTSSO_todo", name: "Todo" },
              { optionNodeId: "PVTSSO_ready", name: "Ready" },
            ],
          },
        ],
      },
    },
  } as unknown as Parameters<typeof grantIdentityNames>[2];
  assert.deepEqual(
    grantIdentityNames(
      {
        repositoryId: "R_atlas",
        projectNodeId: "PVT_atlas",
        fieldNodeId: "PVTSSF_status",
        optionNodeIds: ["PVTSSO_ready", "PVTSSO_unknown", "PVTSSO_todo"],
      },
      links,
      discovery,
    ),
    {
      repository: "acme/atlas",
      project: "Atlas roadmap",
      field: "Status",
      options: ["Ready", undefined, "Todo"],
    },
  );
  // Unknown IDs, an unnamed link and an unavailable discovery name nothing.
  const none = {
    repository: undefined,
    project: undefined,
    field: undefined,
    options: undefined,
  };
  assert.deepEqual(
    grantIdentityNames(
      {
        repositoryId: "R_plain",
        projectNodeId: "PVT_other",
        fieldNodeId: "PVTSSF_status",
        optionNodeIds: ["PVTSSO_ready"],
      },
      links,
      discovery,
    ),
    none,
  );
  assert.deepEqual(
    grantIdentityNames(
      { repositoryId: "tracker", projectNodeId: "PVT_atlas" },
      links,
      { choices: { state: "loading" }, fieldReads: {} },
    ),
    none,
  );
});
