import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  jiraCredentialReasons,
  operatorCommandSchema,
  type HarnessStatus,
  type Workspace,
} from "../../src/operator/contracts.js";
import {
  readinessCheckIds,
  readinessSchema,
} from "../../src/operator/readiness.js";
import {
  jiraCredentialExplanation,
  sourceCredentialExplanation,
} from "../../src/operator/source-credential.js";
import { ClientError, OperatorClient } from "../../web/src/api.js";
import { ConfigurationDraft } from "../../web/src/settings-state.js";
import { settingsHeader } from "../../web/src/settings-view.js";
import {
  blankRow,
  buildProjectCreate,
  createHold,
  duplicateRows,
  emptyRow,
  folderCaption,
  jiraCredentialLine,
  listedProject,
  parseTypedRepository,
  pickerStart,
  type ReadinessRead,
  readyCheckItems,
  type SetupDraftPhase,
  rowsFromDraft,
  rowsToDraft,
  deliveryReadyLine,
  setupDeliveryCopy,
  setupSourceCredentialCopy,
  sourceCredentialLine,
  sourceCredentialShown,
  typedRepositoryId,
  typeRepository,
  verificationCopy,
} from "../../web/src/setup-model.js";

const values = {
  key: randomUUID(),
  projectId: randomUUID(),
  name: "Atlas",
  leadProfileId: "",
  instructions: "  ",
};

test("Jira setup keeps code-host defaults but excludes GitHub task-source fields", () => {
  const row = {
    ...emptyRow("discovered"),
    repositoryId: "R_atlas",
    owner: "acme",
    name: "atlas",
    path: "~/atlas",
    ref: "main",
  };
  const { command } = buildProjectCreate(
    { ...values, tracker: "jira" },
    [row],
    "PVT_1",
    { state: "signed-in", login: "fixture" },
  );
  assert.equal(command.type, "project.create");
  if (command.type !== "project.create") return;
  assert.equal(command.tracker, "jira");
  assert.equal("githubProject" in command, false);
  assert.equal("sourceCredentialRef" in command, false);
  assert.equal(command.repositories?.[0]?.repositoryId, "R_atlas");
  assert.deepEqual(command.deliveryDefault, { credentialRef: "gh:github.com" });
  assert.equal(operatorCommandSchema.safeParse(command).success, true);
  assert.equal(
    "tracker" in buildProjectCreate(values, [], "").command,
    false,
    "old GitHub payload stays unchanged",
  );
});

test("typed repositories and rows build the one create command", () => {
  assert.equal(typedRepositoryId("Acme", "Atlas"), "github.com/acme/atlas");
  for (const bad of [
    "acme",
    "acme/",
    "a/b/c",
    "acme /atlas",
    "../x",
    "acme/..",
  ])
    assert.equal(parseTypedRepository(bad), null, bad);
  assert.deepEqual(parseTypedRepository(" acme/atlas "), {
    owner: "acme",
    name: "atlas",
  });
  const bare = buildProjectCreate(values, [emptyRow("discovered")], "PVT_x");
  assert.equal("instructions" in bare.command, false);
  assert.equal("repositories" in bare.command, false);
  assert.deepEqual(bare.rowIndex, []);
  assert.equal(operatorCommandSchema.safeParse(bare.command).success, true);
  const typed = {
    ...typeRepository(emptyRow("typed"), "Acme/Atlas"),
    ref: "main",
    path: "~/src/atlas",
  };
  const rows = [typed, emptyRow("typed"), { ...typed, id: "dup" }];
  assert.deepEqual([...duplicateRows(rows)], ["dup"]);
  // A typed row and a discovered row naming the same repository collide.
  assert.deepEqual(
    [
      ...duplicateRows([
        typed,
        {
          ...emptyRow("discovered"),
          id: "node",
          repositoryId: "R_atlas",
          owner: "acme",
          name: "atlas",
        },
      ]),
    ],
    ["node"],
  );
  const { command, rowIndex } = buildProjectCreate(
    { ...values, instructions: "Private" },
    rows.slice(0, 2),
    "PVT_atlas",
  );
  assert.deepEqual(rowIndex, [0]);
  assert.deepEqual(command, {
    type: "project.create",
    key: values.key,
    projectId: values.projectId,
    name: "Atlas",
    leadProfileId: null,
    instructions: "Private",
    repositories: [
      {
        repositoryId: "github.com/acme/atlas",
        owner: "Acme",
        name: "Atlas",
        path: "~/src/atlas",
        ref: "main",
      },
    ],
    githubProject: { projectNodeId: "PVT_atlas" },
    deliveryDefault: {},
  });
  assert.equal(operatorCommandSchema.safeParse(command).success, true);
  assert.deepEqual(rowsFromDraft(rowsToDraft(rows)), rows);
  assert.deepEqual(rowsFromDraft("not json"), []);
});

test("verification and folder copy never include a path", () => {
  const expected = { owner: "acme", name: "atlas", ref: "main" };
  assert.equal(
    verificationCopy(
      { state: "rejected", reason: "origin-mismatch", origin: "acme/relay" },
      expected,
    ),
    "This folder is a checkout of acme/relay, not acme/atlas. Choose another folder or change the repository.",
  );
  assert.equal(
    verificationCopy(
      { state: "verified", origin: "acme/atlas", branch: "main" },
      expected,
    ),
    "Verified on this Mac: git checkout · origin acme/atlas · main available.",
  );
  const reasons = [
    "path-invalid",
    "not-checkout",
    "origin-missing",
    "origin-provider",
    "ref-unavailable",
    "unreadable",
  ] as const;
  const copies = reasons.map((reason) =>
    verificationCopy({ state: "rejected", reason, origin: null }, expected),
  );
  assert.equal(new Set(copies).size, reasons.length);
  assert.ok(copies.every((c) => !c.includes("/src")));
  assert.equal(
    folderCaption({
      name: "a",
      kind: "git",
      origin: "acme/atlas",
      branch: "main",
    }),
    "Git checkout · origin acme/atlas · main",
  );
  assert.equal(
    folderCaption({ name: "a", kind: "folder", origin: null, branch: null }),
    "Folder",
  );
  assert.equal(pickerStart("~/src/atlas"), "~/src");
  assert.equal(pickerStart(""), "~");
  assert.equal(pickerStart("/Users/x/src"), "~");
});

test("setup posts carry CSRF and a JSON body and surface refusals", async () => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const client = new OperatorClient(async (url, init) => {
    calls.push({ url: String(url), init });
    return Response.json(
      { error: { code: "forbidden", message: "Request denied." } },
      { status: 403 },
    );
  });
  await assert.rejects(
    client.folders("~/src/escape", "csrf"),
    (e) => e instanceof ClientError && e.code === "forbidden",
  );
  await assert.rejects(
    client.verifyCheckout(
      {
        path: "~/src/atlas",
        repository: { owner: "acme", name: "atlas" },
        ref: "main",
      },
      "csrf",
    ),
    (e) => e instanceof ClientError && e.status === 403,
  );
  for (const call of calls) {
    assert.equal(call.init?.method, "POST");
    assert.equal(new Headers(call.init?.headers).get("x-csrf-token"), "csrf");
    assert.equal(call.url.includes("~"), false);
  }
  assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), {
    path: "~/src/escape",
  });
});

test("a discovery credential receipt settles only its own outcome", async () => {
  const receipt = (configured: boolean) =>
    new OperatorClient(async (_url, init) => {
      const c = JSON.parse(String(init?.body));
      return Response.json({
        kind: "configuration",
        key: c.key,
        recorded: true,
        result: {
          commandType: "discovery.configure",
          resourceId: "system:discovery",
          configured,
        },
      });
    });
  const command = {
    type: "discovery.configure" as const,
    key: randomUUID(),
    credentialRef: "env:FIXTURE_DISCOVERY",
  };
  const matched = new ConfigurationDraft();
  await matched.submit(receipt(true), command, "csrf");
  assert.equal(matched.phase, "recorded");
  const mismatched = new ConfigurationDraft();
  await mismatched.submit(receipt(false), command, "csrf");
  assert.equal(mismatched.phase, "unknown");
});

test("setup headers follow the first-run and settings frames", () => {
  const workspace = (projects: number) =>
    ({
      data: {
        projects: Array.from({ length: projects }, () => ({
          id: randomUUID(),
        })),
        profiles: [],
      },
    }) as never;
  assert.deepEqual(settingsHeader("/settings/projects/new", "", workspace(0)), {
    title: "Set up your first project",
    trail: [{ label: "Inbox", href: "/inbox" }, { label: "New project" }],
  });
  assert.deepEqual(
    settingsHeader("/settings/projects/new", "", workspace(1))?.trail.map(
      (c) => c.label,
    ),
    ["Settings", "Projects", "Create project"],
  );
  // Setup latches the heading for the visit, so the project it creates keeps it.
  assert.equal(
    settingsHeader("/settings/projects/new", "", workspace(1), true)?.title,
    "Set up your first project",
  );
  assert.equal(
    settingsHeader("/settings/projects/new", "", workspace(0), false)?.title,
    "Create project",
  );
});

test("a Project is sent only while the current list shows it", () => {
  const list = {
    linked: [{ projectNodeId: "PVT_atlas" }],
    owned: [{ projectNodeId: "PVT_web" }],
  };
  assert.equal(listedProject("PVT_atlas", list), "PVT_atlas");
  assert.equal(listedProject("PVT_web", list), "PVT_web");
  // Loading, unavailable or a changed list: the control shows nothing, so nothing is sent.
  assert.equal(listedProject("PVT_atlas", null), "");
  assert.equal(listedProject("PVT_gone", list), "");
  assert.equal(listedProject("", list), "");
});

test("a visible ref alone makes a row count", () => {
  // Typed entry shows the Ref field, so a ref there is operator input that must be validated.
  assert.equal(blankRow({ ...emptyRow("typed"), ref: "main" }), false);
  // A discovered row without a repository hides its Ref field.
  assert.equal(blankRow({ ...emptyRow("discovered"), ref: "main" }), true);
  assert.equal(blankRow(emptyRow("typed")), true);
  const { rowIndex } = buildProjectCreate(
    values,
    [{ ...emptyRow("typed"), ref: "main" }],
    "",
  );
  assert.deepEqual(rowIndex, [0]);
});

const leadId = randomUUID();
const harness = (
  name: "codex" | "claude",
  state: "available" | "not-configured" | "unavailable" = "available",
): HarnessStatus =>
  state === "unavailable"
    ? {
        harness: name,
        enabled: true,
        state,
        since: 1,
        policy: null,
        settings: null,
      }
    : state === "not-configured"
      ? {
          harness: name,
          enabled: true,
          state,
          reason: "executable-missing",
          policy: null,
          settings: null,
        }
      : { harness: name, enabled: true, state, policy: null, settings: null };
const workspace = (
  lead: "codex" | "claude" | null,
  patch: Partial<Workspace["data"]> = {},
): Workspace["data"] => ({
  projects: [],
  profiles: lead
    ? [
        {
          id: leadId,
          name: "Mira Private",
          summary: "",
          version: 1,
          revoked: false,
          avatar: null,
          runtime:
            lead === "claude"
              ? { harness: "claude", model: null, reasoningEffort: null }
              : { harness: "codex" },
        },
      ]
    : [],
  runtime: { state: "available" },
  harnesses: [harness("codex"), harness("claude", "not-configured")],
  gettingStarted: { turnStarted: false, dismissed: false },
  ...patch,
});
/** A schema-valid readiness read: everything passes except the named checks. */
const readiness = (
  failing: Partial<Record<(typeof readinessCheckIds)[number], string>> = {},
): ReadinessRead => {
  const checks = readinessCheckIds.map((id) => {
    const status = failing[id];
    return {
      id,
      label: id,
      status: (status ?? "pass") as "pass" | "fail" | "not-configured",
      reason: status ? `${id} reason` : null,
      fix: status ? `${id} fix` : null,
    };
  });
  readinessSchema.parse({ data: { checks }, observedAt: 1 });
  return { state: "ready", checks };
};
const free = {
  globalUsage: 0,
  globalLimit: 4,
  projectUsage: 0,
  projectLimit: 2,
};
const input = (
  patch: Partial<Parameters<typeof readyCheckItems>[0]> = {},
): Parameters<typeof readyCheckItems>[0] => ({
  leadProfileId: leadId,
  workspace: workspace("codex"),
  readiness: readiness(),
  capacity: free,
  ...patch,
});

test("the ready check lists only what would make this lead's work wait", () => {
  assert.deepEqual(readyCheckItems(input()), {
    items: [],
    checking: false,
    blocked: false,
    capacityFull: false,
  });
  // No lead, or one revoked since creation.
  for (const missing of [
    input({ leadProfileId: null }),
    input({
      workspace: {
        ...workspace("codex"),
        profiles: workspace("codex").profiles.map((p) => ({
          ...p,
          revoked: true,
        })),
      },
    }),
  ]) {
    const result = readyCheckItems(missing);
    assert.deepEqual(
      result.items.map((i) => i.text),
      ["No lead agent. Items wait for a lead before starting."],
    );
    assert.equal(result.blocked, true);
  }
  // A Codex lead reads the Codex checks and ignores the others.
  const login = readyCheckItems(
    input({ readiness: readiness({ "codex-login": "fail", git: "fail" }) }),
  );
  assert.deepEqual(login.items, [
    { text: "codex-login reason", fix: "codex-login fix" },
  ]);
  assert.equal(login.blocked, true);
  // A Claude lead reads the token check, and its fix is Add Claude.
  const token = readyCheckItems(
    input({
      workspace: workspace("claude", {
        harnesses: [harness("codex"), harness("claude")],
      }),
      readiness: readiness({
        "claude-token": "not-configured",
        "codex-login": "fail",
      }),
    }),
  );
  assert.deepEqual(token.items, [
    {
      text: "claude-token reason",
      fix: "claude-token fix",
      link: { label: "Add Claude", href: "/settings/runtime#add-claude" },
    },
  ]);
  assert.equal(token.blocked, true);
  // A missing claude is its own item with its fix, no Add Claude link; the token item keeps it.
  const executable = readyCheckItems(
    input({
      workspace: workspace("claude", {
        harnesses: [harness("codex"), harness("claude")],
      }),
      readiness: readiness({
        "claude-executable": "fail",
        "claude-token": "not-configured",
      }),
    }),
  );
  assert.deepEqual(executable.items, [
    { text: "claude-executable reason", fix: "claude-executable fix" },
    {
      text: "claude-token reason",
      fix: "claude-token fix",
      link: { label: "Add Claude", href: "/settings/runtime#add-claude" },
    },
  ]);
  // A Codex lead ignores it.
  assert.deepEqual(
    readyCheckItems(
      input({ readiness: readiness({ "claude-executable": "fail" }) }),
    ).items,
    [],
  );
});

test("the ready check names a runtime that cannot run the lead's work in fixed words", () => {
  const plain =
    /recorded|receipt|observation|admission|reconcile|submission|revision|\d|project\.|conflict|invalid|Mira/i;
  const cases = [
    [
      input({ workspace: workspace("claude") }),
      "Claude runtime isn't enabled for this service.",
    ],
    [
      input({
        workspace: workspace("codex", {
          runtime: { state: "unavailable", since: 1 },
        }),
      }),
      "Codex runtime unavailable — turn it off and on in Settings → Runtime, or restart the service",
    ],
    [
      input({
        workspace: workspace("claude", {
          harnesses: [harness("codex"), harness("claude", "unavailable")],
        }),
      }),
      "Claude runtime unavailable — turn it off and on in Settings → Runtime, or restart the service",
    ],
    [
      input({ readiness: { state: "unavailable" } }),
      "Readiness couldn't be checked.",
    ],
  ] as const;
  for (const [given, text] of cases) {
    const result = readyCheckItems(given);
    assert.deepEqual(
      result.items.map((i) => i.text),
      [text],
    );
    assert.equal(result.blocked, true);
    assert.doesNotMatch(text, plain);
  }
});

test("the ready check links a disabled runtime to Settings > Runtime and says it once when none is enabled", () => {
  const link = { label: "Runtime settings", href: "/settings/runtime" };
  assert.deepEqual(
    readyCheckItems(input({ workspace: workspace("claude") })).items,
    [{ text: "Claude runtime isn't enabled for this service.", link }],
  );
  // Nothing enabled: the readiness check speaks once, not once more for the lead's runtime.
  assert.deepEqual(
    readyCheckItems(
      input({
        workspace: workspace("claude"),
        readiness: readiness({ "runtime-enabled": "fail" }),
      }),
    ).items,
    [
      {
        text: "runtime-enabled reason",
        fix: "runtime-enabled fix",
        link,
      },
    ],
  );
});

test("the ready check fails closed while loading and never blocks on capacity", () => {
  const loading = readyCheckItems(input({ readiness: { state: "loading" } }));
  assert.deepEqual(loading, {
    items: [],
    checking: true,
    blocked: true,
    capacityFull: false,
  });
  assert.equal(readyCheckItems(input({ workspace: null })).checking, true);
  const full = readyCheckItems(
    input({ capacity: { ...free, globalUsage: 4 } }),
  );
  assert.equal(full.capacityFull, true);
  assert.equal(full.blocked, false);
  // A full project limit does not hold the lead's first turn.
  assert.equal(
    readyCheckItems(input({ capacity: { ...free, projectUsage: 2 } }))
      .capacityFull,
    false,
  );
  assert.equal(readyCheckItems(input({ capacity: null })).capacityFull, false);
});

test("the ready check judges the lead's own model and effort against the supported settings", () => {
  const supported = { models: [{ model: "sonnet", efforts: ["high"] }] };
  const claude = (runtime: { model: string | null; effort: string | null }) => {
    const base = workspace("claude");
    return input({
      workspace: {
        ...base,
        profiles: base.profiles.map((p) => ({
          ...p,
          runtime: {
            harness: "claude" as const,
            model: runtime.model,
            reasoningEffort: runtime.effort,
          },
        })),
        harnesses: [
          harness("codex"),
          { ...harness("claude"), settings: supported },
        ],
      },
    });
  };
  const edit = {
    text: "Claude runtime doesn't accept the lead agent's model or reasoning effort.",
    link: { label: "Edit agent", href: `/profiles/${leadId}/settings` },
  };
  // A model the runtime lacks, and an effort its model lacks: the lead cannot run.
  for (const rejected of [
    { model: "gone", effort: null },
    { model: "sonnet", effort: "low" },
    // The default model is missing from these settings too.
    { model: null, effort: null },
  ]) {
    const result = readyCheckItems(claude(rejected));
    assert.deepEqual(result.items, [edit], JSON.stringify(rejected));
    assert.equal(result.blocked, true);
  }
  assert.deepEqual(
    readyCheckItems(claude({ model: "sonnet", effort: "high" })).items,
    [],
  );
  // The settings are unknown before the first Claude turn: nothing can be judged, and
  // blocking would stop the first task that reads them.
  const unknown = claude({ model: "gone", effort: null });
  const harnesses = [harness("codex"), harness("claude")];
  assert.deepEqual(
    readyCheckItems({
      ...unknown,
      workspace: unknown.workspace && { ...unknown.workspace, harnesses },
    }).items,
    [],
  );
  // A runtime that is not running is named by its own item, not by this one.
  const down = readyCheckItems({
    ...unknown,
    workspace: unknown.workspace && {
      ...unknown.workspace,
      harnesses: [
        harness("codex"),
        { ...harness("claude", "unavailable"), settings: supported },
      ],
    },
  });
  assert.deepEqual(
    down.items.map((i) => i.text),
    [
      "Claude runtime unavailable — turn it off and on in Settings → Runtime, or restart the service",
    ],
  );
});

test("setup sends the source credential only for a signed-in login and at least one repository", () => {
  const rows = [
    {
      ...typeRepository(emptyRow("typed"), "acme/atlas"),
      ref: "main",
      path: "~/src/atlas",
    },
  ];
  const login = { state: "signed-in" as const, login: "octo" };
  const signedIn = buildProjectCreate(values, rows, "", login).command;
  assert.equal(
    (signedIn as { sourceCredentialRef?: string }).sourceCredentialRef,
    "gh:github.com",
  );
  assert.equal(operatorCommandSchema.safeParse(signedIn).success, true);
  // A repository-free project has no source to use the login, so none is recorded.
  const free = buildProjectCreate(values, [emptyRow("discovered")], "", login);
  assert.equal("sourceCredentialRef" in free.command, false);
  assert.equal(operatorCommandSchema.safeParse(free.command).success, true);
  for (const gh of [
    undefined,
    null,
    { state: "not-signed-in" as const },
    { state: "unreadable" as const },
    { state: "not-installed" as const },
  ]) {
    assert.equal(
      "sourceCredentialRef" in buildProjectCreate(values, rows, "", gh).command,
      false,
    );
    assert.match(
      setupSourceCredentialCopy(gh),
      gh === undefined
        ? /^GitHub source credential: checking…$/
        : /^GitHub source credential: none\./,
    );
  }
  assert.match(
    setupSourceCredentialCopy({ state: "signed-in", login: "octo" }),
    /^GitHub source credential: GitHub CLI · @octo\./,
  );
  assert.match(setupSourceCredentialCopy(null), /could not be checked/);
  assert.match(
    setupSourceCredentialCopy({ state: "not-signed-in" }),
    /No usable GitHub CLI login was detected/,
  );
});

test("the ready check states the recorded source credential with a settings link when it cannot sync", () => {
  const id = "p1";
  const link = {
    label: "Item source settings",
    href: "/projects/p1/settings?tab=source",
  };
  const credential = (
    over: Partial<{
      configured: boolean;
      source: "env" | "gh" | null;
      usable: boolean;
      reason: "gh-not-signed-in" | null;
    }> = {},
  ) => ({
    configured: true,
    source: "gh" as const,
    usable: true,
    reason: null,
    gh: { state: "signed-in" as const, login: "octo" },
    ...over,
  });
  assert.deepEqual(
    sourceCredentialLine(id, {
      credentialConfigured: true,
      credential: credential(),
    }),
    { text: "GitHub source credential: GitHub CLI · @octo" },
  );
  assert.deepEqual(
    sourceCredentialLine(id, {
      credentialConfigured: false,
      credential: credential({
        configured: false,
        source: null,
        usable: false,
      }),
    }),
    {
      text: "GitHub source credential: not set. The source won't sync until one is set.",
      link,
    },
  );
  assert.deepEqual(
    sourceCredentialLine(id, {
      credentialConfigured: true,
      credential: credential({ usable: false, reason: "gh-not-signed-in" }),
    }),
    {
      text: `GitHub source credential: GitHub CLI. ${sourceCredentialExplanation("gh-not-signed-in", "item")}`,
      link,
    },
  );
  assert.deepEqual(sourceCredentialLine(id, undefined), {
    text: "GitHub source credential: checking…",
  });
  for (const unavailable of [null, { credentialConfigured: true }])
    assert.deepEqual(sourceCredentialLine(id, unavailable), {
      text: "GitHub source credential: status unavailable.",
    });
});

test("the ready check shows the source credential line for a Jira source or any repository", () => {
  // The rule reads the tracker and repository count, never the code host.
  assert.equal(sourceCredentialShown("github", 0), false);
  assert.equal(sourceCredentialShown("github", 1), true);
  assert.equal(sourceCredentialShown("jira", 0), true);
  assert.equal(sourceCredentialShown("jira", 1), true);
});

test("jiraCredentialLine reports the Jira site credential in Jira wording", () => {
  const id = randomUUID();
  const site = "fixture.atlassian.net";
  const link = {
    label: "Item source settings",
    href: `/projects/${id}/settings?tab=source`,
  };
  const configured = { instance: site, credentialConfigured: true };
  const row = (
    over: Partial<{
      usable: boolean;
      reason: (typeof jiraCredentialReasons)[number] | null;
    }> = {},
  ) => ({
    issueTracker: "jira" as const,
    instance: site,
    usable: true,
    account: { accountId: "acct-1", displayName: "Fixture" },
    reason: null,
    ...over,
  });
  const checking = { text: "Jira credential: checking…" };
  const unavailable = { text: "Jira credential: status unavailable." };
  const cases: [Parameters<typeof jiraCredentialLine>, object][] = [
    [[id, undefined, [row()]], checking],
    [[id, configured, undefined], checking],
    [[id, null, [row()]], unavailable],
    [[id, configured, null], unavailable],
    [
      [id, { instance: null, credentialConfigured: true }, [row()]],
      unavailable,
    ],
    [[id, configured, []], unavailable],
    [
      [id, { instance: "", credentialConfigured: false }, []],
      {
        text: "Jira credential: no site chosen. The source won't sync until a site and its credential are set.",
        link,
      },
    ],
    [
      [id, { instance: site, credentialConfigured: false }, []],
      {
        text: `Jira credential: not set for ${site}. The source won't sync until one is set.`,
        link,
      },
    ],
    ...jiraCredentialReasons.map(
      (reason): [Parameters<typeof jiraCredentialLine>, object] => [
        [id, configured, [row({ usable: false, reason })]],
        {
          text: `Jira credential: ${site} · ${jiraCredentialExplanation(reason)}. The source won't sync until it's fixed.`,
          link,
        },
      ],
    ),
    [[id, configured, [row()]], { text: `Jira credential: ${site} · Fixture` }],
  ];
  for (const [args, expected] of cases) {
    const line = jiraCredentialLine(...args);
    assert.deepEqual(line, expected);
    assert.doesNotMatch(line.text, /GitHub|gh\b/);
  }
});

test("setup sends a delivery default with any repository, and the login only when signed in", () => {
  const rows = [
    {
      ...typeRepository(emptyRow("typed"), "acme/atlas"),
      ref: "main",
      path: "~/src/atlas",
    },
  ];
  const deliveryOf = (gh: Parameters<typeof buildProjectCreate>[3]) =>
    (
      buildProjectCreate(values, rows, "", gh).command as {
        deliveryDefault?: unknown;
      }
    ).deliveryDefault;
  assert.deepEqual(deliveryOf({ state: "signed-in", login: "octo" }), {
    credentialRef: "gh:github.com",
  });
  for (const gh of [
    undefined,
    null,
    { state: "not-signed-in" as const },
    { state: "unreadable" as const },
    { state: "not-installed" as const },
  ])
    assert.deepEqual(deliveryOf(gh), {});
  const signedIn = buildProjectCreate(values, rows, "", {
    state: "signed-in",
    login: "octo",
  }).command;
  assert.equal(operatorCommandSchema.safeParse(signedIn).success, true);
  // A repository-free project has nothing to grant, so no default is sent.
  const free = buildProjectCreate(values, [emptyRow("discovered")], "", {
    state: "signed-in",
    login: "octo",
  });
  assert.equal("deliveryDefault" in free.command, false);
  assert.equal(operatorCommandSchema.safeParse(free.command).success, true);
});

test("setup states the delivery default and its credential before Create", () => {
  const signedIn = { state: "signed-in" as const, login: "octo" };
  assert.match(
    setupDeliveryCopy(signedIn, true),
    /^Delivery: each task's agent pushes its branch and opens its own change request\..*may push a finished task's committed work.*Delivery credential: GitHub CLI · @octo\./,
  );
  assert.match(
    setupDeliveryCopy(undefined, true),
    /Checking the GitHub CLI login/,
  );
  assert.match(
    setupDeliveryCopy(null, true),
    /Delivery credential: none\. The GitHub CLI login could not be checked/,
  );
  assert.match(
    setupDeliveryCopy({ state: "not-signed-in" }, true),
    /Delivery credential: none\. No usable GitHub CLI login was detected/,
  );
  // GitLab delivery uses the installation credential, whatever the login says.
  assert.match(
    setupDeliveryCopy(signedIn, false),
    /GitLab delivery uses the installation's GitLab credential/,
  );
  assert.doesNotMatch(setupDeliveryCopy(signedIn, false), /@octo/);
});

test("the ready check reports a missing push grant or delivery credential with a Delivery link, and never blocks", () => {
  const id = "p1";
  const link = {
    label: "Delivery settings",
    href: "/projects/p1/settings?tab=delivery",
  };
  const credential = (usable = true) => ({
    configured: true,
    source: "gh" as const,
    usable,
    reason: usable ? null : ("gh-not-signed-in" as const),
    gh: { state: "signed-in" as const, login: "octo" },
  });
  const push = (repositoryId: string) => ({
    action: "branch.push" as const,
    repositoryId,
    mode: "allow" as const,
  });
  const github = (repositoryId: string) => ({
    repositoryId,
    codeHost: "github",
  });
  const gitlab = (repositoryId: string) => ({
    repositoryId,
    codeHost: "gitlab",
  });
  const policy = (
    over: Partial<{
      grants: ReturnType<typeof push>[];
      credentialConfigured: boolean;
      credential: ReturnType<typeof credential> | undefined;
    }> = {},
  ) => ({
    credentialConfigured: true,
    credential: credential(),
    grants: [push("R1")],
    ...over,
  });
  // No push grant: workspace removal can't push a finished task's committed work.
  const noPush =
    "1 linked repository has no branch push grant, so cab can't push a finished task's committed work there when it removes the workspace.";
  assert.deepEqual(
    deliveryReadyLine(id, policy({ grants: [] }), [github("R1")]),
    { text: `Delivery: ${noPush}`, link },
  );
  // Both, for two repositories.
  assert.equal(
    deliveryReadyLine(
      id,
      policy({ credentialConfigured: false, credential: undefined }),
      [github("R1"), github("R2")],
    )?.text,
    `Delivery: ${noPush} No GitHub delivery credential is set.`,
  );
  // No credential.
  assert.deepEqual(
    deliveryReadyLine(
      id,
      policy({ credentialConfigured: false, credential: undefined }),
      [github("R1")],
    ),
    { text: "Delivery: No GitHub delivery credential is set.", link },
  );
  // An unusable credential.
  assert.deepEqual(
    deliveryReadyLine(id, policy({ credential: credential(false) }), [
      github("R1"),
    ]),
    { text: "Delivery: The GitHub delivery credential isn't usable.", link },
  );
  // GitLab uses the installation credential, so it has no credential line.
  assert.deepEqual(
    deliveryReadyLine(
      id,
      policy({ credentialConfigured: false, credential: undefined }),
      [gitlab("R1")],
    ),
    { text: "Delivery: ready" },
  );
  // Complete.
  assert.deepEqual(deliveryReadyLine(id, policy(), [github("R1")]), {
    text: "Delivery: credential set · GitHub CLI · @octo",
  });
  // Loading, failed, and a project with no repository.
  assert.deepEqual(deliveryReadyLine(id, undefined, []), {
    text: "Delivery: checking…",
  });
  assert.deepEqual(deliveryReadyLine(id, null, []), {
    text: "Delivery: status unavailable.",
  });
  assert.equal(deliveryReadyLine(id, policy(), []), null);
  // The line is informational: the items that block Resume do not include it.
  const ready = readyCheckItems({
    leadProfileId: null,
    workspace: null,
    readiness: { state: "loading" },
    capacity: null,
  });
  assert.equal(
    ready.items.some((item) => /^Delivery/.test(item.text)),
    false,
  );
});

test("Create is held or actionable by one function of the project and the lead agent", () => {
  const phases: SetupDraftPhase[] = [
    "editing",
    "pending",
    "rejected",
    "conflict",
    "unknown",
    "recorded",
  ];
  const projectHold: Record<SetupDraftPhase, string | null> = {
    editing: null,
    rejected: null,
    conflict: null,
    pending: "Creating the project…",
    unknown: "Check whether the project was created first.",
    recorded: "The project is already created.",
  };
  const profileHold = (phase: SetupDraftPhase, name: string) =>
    phase === "pending"
      ? "Wait for the lead agent to be created."
      : phase === "unknown"
        ? "Check whether the lead agent was saved first."
        : phase !== "recorded" && name.trim()
          ? "Create the lead agent first, or clear its name."
          : null;
  for (const project of phases)
    for (const profile of phases)
      for (const profileName of ["", "  ", "Ada"])
        for (const profileForm of [false, true]) {
          const expected =
            projectHold[project] ??
            (profileForm ? profileHold(profile, profileName) : null);
          assert.equal(
            createHold({ project, profileForm, profile, profileName }),
            expected,
            `${project} / form ${profileForm} / ${profile} / "${profileName}"`,
          );
        }
  // Spot checks of the cells that matter, stated outright rather than derived.
  const held = (
    project: SetupDraftPhase,
    profile: SetupDraftPhase,
    profileName: string,
  ) => createHold({ project, profileForm: true, profile, profileName });
  // A refused profile stays a hold when it is unedited and once it is edited: the phase is
  // `rejected` in both, so only the typed content can decide.
  assert.match(
    held("editing", "rejected", "x".repeat(513)) ?? "",
    /Create the lead agent first/,
  );
  assert.match(
    held("editing", "rejected", "Ada") ?? "",
    /Create the lead agent first/,
  );
  assert.equal(held("editing", "rejected", ""), null);
  assert.equal(held("editing", "recorded", "Ada"), null);
  // A refused project can be edited and sent again.
  assert.equal(held("rejected", "editing", ""), null);
  assert.equal(held("conflict", "editing", ""), null);
  // The project outcome outranks the profile.
  assert.equal(
    held("unknown", "pending", "Ada"),
    "Check whether the project was created first.",
  );
});

test("a setup row's chosen base and fetch policy go into the create command; a default row sends neither", () => {
  const row = {
    ...emptyRow("discovered"),
    repositoryId: "R_atlas",
    owner: "acme",
    name: "atlas",
    path: "~/atlas",
    ref: "main",
  };
  const create = (rows: (typeof row)[]) => {
    const { command } = buildProjectCreate(values, rows, "");
    assert.equal(operatorCommandSchema.safeParse(command).success, true);
    return command.type === "project.create" ? command.repositories?.[0] : null;
  };
  assert.deepEqual(
    create([
      { ...row, baseMode: "remote-default", fetchBeforeProvisioning: true },
    ]),
    {
      repositoryId: "R_atlas",
      owner: "acme",
      name: "atlas",
      path: "~/atlas",
      ref: "main",
      baseMode: "remote-default",
      fetchBeforeProvisioning: true,
    },
  );
  const plain = create([row]);
  assert.equal(plain && "baseMode" in plain, false);
});
