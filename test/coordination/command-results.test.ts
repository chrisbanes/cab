import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type DomainCommandOutcome,
  type DomainCommandResultMap,
  parseDomainCommandOutcome,
  parseFreshDomainCommandOutcome,
} from "../../src/core/command-results.js";
import type { DomainCommand } from "../../src/core/domain.js";

const projectId = "10000000-0000-4000-8000-000000000001";
const profileId = "20000000-0000-4000-8000-000000000001";
const taskId = "30000000-0000-4000-8000-000000000001";
const assignmentId = "40000000-0000-4000-8000-000000000001";

const project: DomainCommandResultMap["project.create"] = {
  id: projectId,
  name: "Project",
  version: 1,
  paused: 0,
  leadProfileId: null,
  instructionsRevision: 1,
  instructions: "",
};
const task: DomainCommandResultMap["task.create"] = {
  id: taskId,
  projectId,
  version: 1,
  outcome: "",
  ready: 0,
  state: "open",
  importedBlockers: "clear",
  title: "Task",
};
const schedule: DomainCommandResultMap["schedule.create"] = {
  id: "50000000-0000-4000-8000-000000000001",
  projectId,
  version: 1,
  paused: 0,
  deleted: 0,
};
const profile: DomainCommandResultMap["profile.create"] = {
  id: profileId,
  version: 1,
  name: "Profile",
  summary: "",
  instructions: "",
  capabilities: "",
  revoked: 0,
};
const assignment: DomainCommandResultMap["assignment.create"] = {
  id: assignmentId,
  taskId,
  projectId,
  version: 1,
  profileId,
  profileRevision: 1,
  instructionsRevision: 1,
  brief: "",
  resultDestination: "lead",
  requesterAssignmentId: null,
  resultRecipientAssignmentId: null,
  resultRecipientDisposition: "unresolved",
  state: "pending",
};
const capacity: DomainCommandResultMap["capacity.configure"] = {
  globalLimit: 1,
  minimumLeadSlots: 0,
  projectOverrides: {},
  agentOverrides: {},
  currentUsage: { global: 0, lead: 0, projects: {}, agents: {} },
};
const github: DomainCommandResultMap["github.configure"] = {
  version: 1,
  credentialRef: null,
  selections: [],
  readiness: {
    mode: "all",
    conditions: [{ kind: "label", operator: "has", name: "ready" }],
  },
  closedIssues: "skip",
};
const repositories: DomainCommandResultMap["repositories.configure"] = {
  version: 2,
  repositories: [
    {
      codeHost: "github",
      host: "github.com",
      repositoryId: "R_kgDOExample",
      path: "/repo",
      ref: "main",
      gitCommonDirectory: "/repo/.git",
    },
  ],
};

const cases = {
  "delivery.configure": {
    mode: "reviewable-pr",
    grants: [],
    requiredChecks: [],
    version: 1,
    credentialConfigured: false,
  },
  "project.create": project,
  "project.configure": project,
  "project.reasoning.delete": { ...project, archived: 0 },
  "project.archive": { ...project, archived: 1, paused: 1 },
  "project.restore": { ...project, archived: 0, paused: 1 },
  "project.delete": {
    kind: "project-deleted",
    projectId: project.id,
    deletedAt: "2026-11-04T00:00:00.000Z",
  },
  "task.create": task,
  "task.configure": task,
  "task.snooze": task,
  "task.priority.set": task,
  "profile.create": profile,
  "profile.configure": profile,
  "permitted-agents.configure": {
    projectId,
    version: 1,
    candidateProfileIds: [],
  },
  "schedule.create": schedule,
  "schedule.configure": schedule,
  "schedule.delete": { ...schedule, deleted: 1 },
  "github.configure": github,
  "repositories.configure": repositories,
  "status-mapping.configure": {
    version: 2,
    mapping: {
      selectionId: "selection",
      projectNodeId: "P1",
      fieldNodeId: "F1",
      events: { turnStarted: "O1", handedBack: null, held: null, done: null },
    },
  },
  "github.activate": {
    projectId,
    selectionId: "selection",
    configVersion: 1,
    active: true,
    alreadyActive: false,
  },
  "jira.configure": {
    closedIssues: "skip",
    version: 2,
    instance: "example.atlassian.net",
    selections: [{ id: "S-1", kind: "jql", jql: "project = ABC" }],
    readiness: null,
  },
  "github.place": task,
  "source.review": task,
  "assignment.create": assignment,
  "assignment.apply": assignment,
  "dependency.add": task,
  "dependency.remove": task,
  "imported-blockers.set": task,
  "capacity.configure": capacity,
  "discovery.configure": { configured: false },
  "code-host-credential.configure": { configured: false },
  "issue-tracker-credential.configure": { configured: false },
  "claude-token.configure": { configured: false },
  "getting-started.configure": { dismissed: false },
  "runtime.configure": { harness: "claude", enabled: false },
} satisfies { [K in DomainCommand["type"]]: DomainCommandResultMap[K] };

test("validates one concrete result shape for every domain command", () => {
  for (const [type, result] of Object.entries(cases) as [
    DomainCommand["type"],
    unknown,
  ][]) {
    assert.deepEqual(parseDomainCommandOutcome(type, result), {
      type,
      result,
    });
  }
});

test("preserves nullable values, zero SQLite flags, and original JSON fields", () => {
  const zeroFlagTask = { ...task, ready: 0 };
  const parsed = parseDomainCommandOutcome("task.create", zeroFlagTask);
  assert.equal(parsed.type, "task.create");
  if (parsed.type === "task.create") {
    assert.equal(parsed.result.ready, 0);
    assert.equal(parsed.result.outcome, "");
  }

  const parsedProject = parseDomainCommandOutcome("project.create", project);
  assert.equal(parsedProject.type, "project.create");
  if (parsedProject.type === "project.create")
    assert.equal(parsedProject.result.leadProfileId, null);
  const parsedAssignment = parseDomainCommandOutcome(
    "assignment.create",
    assignment,
  );
  assert.equal(parsedAssignment.type, "assignment.create");
  if (parsedAssignment.type === "assignment.create")
    assert.equal(parsedAssignment.result.requesterAssignmentId, null);
  const configured = {
    ...github,
    credentialRef: "env:GITHUB_TOKEN",
    selections: [
      {
        id: "repo",
        kind: "repository",
        repositoryId: "R_kgDOExample",
        owner: "owner",
        name: "repo",
      },
    ],
    repositories: [
      {
        repositoryId: "R_kgDOExample",
        path: "/repo",
        ref: "main",
        gitCommonDirectory: "/repo/.git",
      },
    ],
  };
  assert.deepEqual(
    parseDomainCommandOutcome("github.configure", configured).result,
    configured,
  );
});

test("rejects schemas that normalize result identities", () => {
  const untrustedActivation = {
    projectId,
    selectionId: " selector ",
    configVersion: 1,
    active: true,
    alreadyActive: false,
  };
  assert.throws(
    () => parseDomainCommandOutcome("github.activate", untrustedActivation),
    /changed validated material/,
  );

  const untrustedGithub = {
    ...github,
    selections: [
      {
        id: " selection ",
        kind: "project",
        projectNodeId: " project-node ",
        filter: "  preserve this filter  ",
      },
    ],
    readiness: {
      mode: "all",
      conditions: [{ kind: "label", operator: "has", name: " ready " }],
    },
    repositories: [
      {
        repositoryId: " repo ",
        path: " /repo ",
        ref: " main ",
        gitCommonDirectory: "/repo/.git",
      },
    ],
  };
  assert.throws(
    () => parseDomainCommandOutcome("github.configure", untrustedGithub),
    /changed validated material/,
  );

  const untrustedDelivery = {
    mode: "reviewable-pr",
    grants: [
      {
        action: "issue.comment",
        repositoryId: " repo ",
        mode: "allow",
        projectNodeId: " project-node ",
      },
    ],
    requiredChecks: [{ name: " check " }],
    version: 1,
    credentialConfigured: false,
  };
  assert.throws(
    () => parseDomainCommandOutcome("delivery.configure", untrustedDelivery),
    /changed validated material/,
  );
});

test("a delivery receipt recorded with a retired issue.status grant still parses", () => {
  const recorded = {
    mode: "reviewable-pr",
    grants: [
      { action: "issue.comment", repositoryId: "J1", mode: "allow" },
      {
        action: "issue.status",
        repositoryId: "J1",
        mode: "allow",
        statusIds: ["1"],
      },
      // The Delivery editor also let an issue.status row carry Project scope fields.
      {
        action: "issue.status",
        repositoryId: "J1",
        mode: "approval",
        projectNodeId: "P",
        fieldNodeId: "F",
        optionNodeIds: ["O"],
        statusIds: ["1"],
      },
    ],
    requiredChecks: [],
    version: 3,
    credentialConfigured: false,
  };
  assert.deepEqual(parseDomainCommandOutcome("delivery.configure", recorded), {
    type: "delivery.configure",
    result: recorded,
  });
  // Only the fields the old grant shape accepted: nothing else is let through.
  assert.throws(() =>
    parseDomainCommandOutcome("delivery.configure", {
      ...recorded,
      grants: [{ ...recorded.grants[1], extra: true }],
    }),
  );
});

test("accepts unchanged material with whitespace, reordered keys, and null prototypes", () => {
  const reorderedNullPrototypeProject = Object.assign(Object.create(null), {
    instructions: "  preserve these instructions\n",
    instructionsRevision: 1,
    leadProfileId: null,
    paused: 0,
    version: 1,
    name: " Project ",
    id: projectId,
  });
  const parsedProject = parseDomainCommandOutcome(
    "project.create",
    reorderedNullPrototypeProject,
  );
  assert.deepEqual(parsedProject.result, {
    id: projectId,
    name: " Project ",
    version: 1,
    paused: 0,
    leadProfileId: null,
    instructionsRevision: 1,
    instructions: "  preserve these instructions\n",
  });

  const projectOverrides = Object.create(null) as Record<string, number>;
  projectOverrides[projectId] = 3;
  const realSqliteStyleCapacity = Object.assign(Object.create(null), {
    effectiveProjectLimits: projectOverrides,
    currentUsage: Object.assign(Object.create(null), {
      projects: Object.create(null),
      global: 0,
    }),
    projectOverrides,
    defaultProjectLimit: 2,
    globalLimit: 4,
  });
  assert.equal(
    parseDomainCommandOutcome("capacity.configure", realSqliteStyleCapacity)
      .type,
    "capacity.configure",
  );
});

test("rejects malformed result fields rather than coercing them", () => {
  const invalid: Array<[DomainCommand["type"], unknown]> = [
    ["project.create", { ...project, id: "not-a-uuid" }],
    ["project.create", { ...project, instructionsRevision: 0 }],
    ["project.create", { ...project, instructionsRevision: 1.5 }],
    ["project.create", { ...project, instructionsRevision: Number.NaN }],
    [
      "project.create",
      { ...project, instructionsRevision: Number.POSITIVE_INFINITY },
    ],
    ["project.create", { ...project, instructionsRevision: "1" }],
    ["project.create", { ...project, leadProfileId: "" }],
    ["project.create", { ...project, paused: 2 }],
    ["project.create", { ...project, paused: "0" }],
    ["project.create", { ...project, paused: Number.POSITIVE_INFINITY }],
    ["task.create", { ...task, ready: 0.5 }],
    ["task.create", { ...task, state: "pending" }],
    [
      "permitted-agents.configure",
      { ...cases["permitted-agents.configure"], version: -1 },
    ],
    [
      "permitted-agents.configure",
      { ...cases["permitted-agents.configure"], candidateProfileIds: "[]" },
    ],
    [
      "permitted-agents.configure",
      { ...cases["permitted-agents.configure"], candidateProfileIds: ["bad"] },
    ],
    [
      "github.configure",
      { ...github, selections: [{ id: "x", kind: "unknown" }] },
    ],
    [
      "github.configure",
      { ...github, readiness: { mode: "all", conditions: [] } },
    ],
    [
      "github.configure",
      {
        ...github,
        repositories: [{ repositoryId: "r", path: "/r", ref: "main" }],
      },
    ],
    [
      "github.configure",
      {
        ...github,
        repositories: Array(21).fill({
          repositoryId: "r",
          path: "/r",
          ref: "main",
          gitCommonDirectory: "/r/.git",
        }),
      },
    ],
    [
      "github.configure",
      {
        ...github,
        repositories: [
          {
            repositoryId: "R_DUP",
            path: "/first",
            ref: "main",
            gitCommonDirectory: "/first/.git",
          },
          {
            repositoryId: "R_DUP",
            path: "/second",
            ref: "main",
            gitCommonDirectory: "/second/.git",
          },
        ],
      },
    ],
    [
      "github.configure",
      {
        ...github,
        selections: [
          { id: "same", kind: "search", query: "one" },
          { id: "same", kind: "search", query: "two" },
        ],
      },
    ],
    ["capacity.configure", { ...capacity, globalLimit: 0 }],
    ["capacity.configure", { ...capacity, globalLimit: 1.5 }],
    [
      "capacity.configure",
      { ...capacity, globalLimit: Number.POSITIVE_INFINITY },
    ],
    [
      "capacity.configure",
      { ...capacity, currentUsage: { global: -1, projects: {} } },
    ],
    [
      "capacity.configure",
      { ...capacity, projectOverrides: { [projectId]: null } },
    ],
    ["discovery.configure", { configured: "false" }],
    ["claude-token.configure", { configured: 1 }],
    ["getting-started.configure", { dismissed: 1 }],
    ["discovery.configure", { configured: null }],
    ["assignment.apply", { ...assignment, requesterAssignmentId: "" }],
  ];

  for (const [type, result] of invalid)
    assert.throws(
      () => parseDomainCommandOutcome(type, result),
      `${type}: ${JSON.stringify(result)}`,
    );
});

test("legacy receipt validation preserves only the known migrated omissions", () => {
  const { summary: _summary, ...legacyProfile } = profile;
  assert.deepEqual(
    parseDomainCommandOutcome("profile.create", legacyProfile).result,
    legacyProfile,
  );
  assert.throws(() =>
    parseFreshDomainCommandOutcome("profile.create", legacyProfile),
  );
  assert.throws(() =>
    parseDomainCommandOutcome("profile.create", {
      ...legacyProfile,
      summary: 1,
    }),
  );

  const {
    resultRecipientAssignmentId: _recipient,
    resultRecipientDisposition: _disposition,
    ...legacyAssignment
  } = assignment;
  assert.deepEqual(
    parseDomainCommandOutcome("assignment.create", legacyAssignment).result,
    legacyAssignment,
  );
  assert.throws(() =>
    parseFreshDomainCommandOutcome("assignment.create", legacyAssignment),
  );
  assert.throws(() =>
    parseDomainCommandOutcome("assignment.create", {
      ...legacyAssignment,
      resultRecipientAssignmentId: "invalid",
    }),
  );
  assert.throws(() =>
    parseDomainCommandOutcome("assignment.create", {
      ...legacyAssignment,
      resultRecipientDisposition: "unresolved",
    }),
  );
  assert.throws(() =>
    parseDomainCommandOutcome("assignment.create", {
      ...legacyAssignment,
      resultRecipientDisposition: "unknown",
    }),
  );

  const { closedIssues: _closedIssues, ...legacyGithub } = github;
  assert.deepEqual(
    parseDomainCommandOutcome("github.configure", legacyGithub).result,
    legacyGithub,
  );
  assert.throws(() =>
    parseFreshDomainCommandOutcome("github.configure", legacyGithub),
  );
  // Links moved to the project: a new source result carries none, and a result recorded with
  // them still parses.
  const legacyLinks = {
    ...github,
    repositories: [
      {
        repositoryId: "R_kgDOExample",
        path: "/repo",
        ref: "main",
        gitCommonDirectory: "/repo/.git",
      },
    ],
  };
  assert.deepEqual(
    parseDomainCommandOutcome("github.configure", legacyLinks).result,
    legacyLinks,
  );
  assert.throws(() =>
    parseFreshDomainCommandOutcome("github.configure", legacyLinks),
  );
  assert.throws(() =>
    parseDomainCommandOutcome("repositories.configure", {
      ...repositories,
      repositories: [{ repositoryId: "R_1", path: "/r", ref: "main" }],
    }),
  );
  assert.deepEqual(
    parseFreshDomainCommandOutcome("github.configure", {
      ...github,
      closedIssues: "done",
    }).result.closedIssues,
    "done",
  );
  assert.throws(() =>
    parseDomainCommandOutcome("github.configure", {
      ...github,
      closedIssues: "closed",
    }),
  );

  const activation = {
    projectId,
    selectionId: "selection",
    configVersion: 1,
    active: true as const,
  };
  assert.deepEqual(
    parseDomainCommandOutcome("github.activate", activation).result,
    activation,
  );
  assert.throws(() =>
    parseFreshDomainCommandOutcome("github.activate", activation),
  );
  assert.equal(
    parseFreshDomainCommandOutcome("github.activate", {
      ...activation,
      alreadyActive: true,
    }).result.alreadyActive,
    true,
  );
  for (const parse of [
    parseDomainCommandOutcome,
    parseFreshDomainCommandOutcome,
  ])
    assert.throws(() =>
      parse("github.activate", { ...activation, alreadyActive: "yes" }),
    );
});

test("keeps result variants correlated with their command key", () => {
  const taskOutcome: DomainCommandOutcome = {
    type: "task.configure",
    result: task,
  };
  assert.equal(taskOutcome.type, "task.configure");
});

test("historical Jira configuration receipts keep their original shape", () => {
  const { closedIssues: _, ...legacy } = cases["jira.configure"];
  assert.deepEqual(
    parseDomainCommandOutcome("jira.configure", legacy).result,
    legacy,
  );
  assert.throws(() => parseFreshDomainCommandOutcome("jira.configure", legacy));
  assert.equal(
    parseFreshDomainCommandOutcome("jira.configure", {
      ...legacy,
      closedIssues: "done",
    }).result.closedIssues,
    "done",
  );
});

test("fresh project results require lifecycle while legacy keyed receipts preserve exact shape", () => {
  assert.deepEqual(
    parseDomainCommandOutcome("project.create", project).result,
    project,
  );
  assert.throws(() =>
    parseFreshDomainCommandOutcome("project.create", project),
  );
  assert.deepEqual(
    parseFreshDomainCommandOutcome("project.create", {
      ...project,
      archived: 0,
    }).result,
    { ...project, archived: 0 },
  );
  assert.throws(() => parseDomainCommandOutcome("project.archive", project));
  assert.throws(() =>
    parseDomainCommandOutcome("project.restore", { ...project, archived: 2 }),
  );
});
