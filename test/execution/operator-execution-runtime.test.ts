import assert from "node:assert/strict";
import { test } from "node:test";
import {
  profileRuntimeSchema,
  unsupportedRuntimeField,
} from "../../src/core/execution-runtime.js";
import {
  claudePolicyDisclosure,
  codexPolicyDisclosure,
} from "../../src/standalone/execution-policy.js";
import { claudePolicyLimits } from "../../src/standalone/claude.js";
import { policyDisclosureSchema } from "../../src/operator/contracts.js";
import {
  claudeLocalListeningLine,
  codexLocalListeningLine,
  localListeningLimit,
} from "../../src/operator/local-listening-copy.js";
import {
  autoReviewCostLine,
  claudeAutoModeWaitLine,
  claudeAutoReviewEvidenceLine,
  claudeBashTimeoutLine,
  claudeEscalateApprovalLine,
  claudeEscalateScrubLine,
  claudeEscalateAutoReviewLine,
  claudeUnsandboxedLine,
  codexEscalateApprovalLine,
  codexEscalateAutoReviewLine,
  codexUnsandboxedLine,
  escalateApprovalRiskLines,
  escalateAutoReviewRiskLines,
  newProjectSandboxLevelLine,
  unsandboxedRiskLines,
} from "../../src/operator/sandbox-level-copy.js";
import {
  executionSummary,
  failureNotice,
  harnessNote,
  runtimeCommand,
  runtimeErrors,
  runtimeSummary,
  runtimeValues,
  waitRoute,
} from "../../web/src/execution-runtime.js";
import {
  profileChanges,
  type ProfileConfigurationData,
} from "../../web/src/settings-changes.js";

const claude = (model: string, effort: string) => ({
  runtimeHarness: "claude",
  runtimeModel: model,
  runtimeEffort: effort,
});

test("runtime errors name the field and accept blank or token values", () => {
  assert.deepEqual(runtimeErrors(claude("a b", "")), {
    "runtime.model": "Model cannot contain spaces.",
  });
  assert.deepEqual(runtimeErrors(claude("", "x".repeat(129))), {
    "runtime.reasoningEffort":
      "Reasoning effort must be at most 128 characters.",
  });
  assert.deepEqual(runtimeErrors(claude("", "")), {});
  assert.deepEqual(runtimeErrors(claude("sonnet", "high")), {});
  const codex = (model: string, effort: string) => ({
    ...claude(model, effort),
    runtimeHarness: "codex",
  });
  assert.deepEqual(runtimeErrors(codex("a b", "")), {
    "runtime.model": "Model cannot contain spaces.",
  });
  assert.deepEqual(runtimeErrors(codex("m-alt", "medium")), {});
  assert.deepEqual(runtimeErrors(codex("default", "")), {
    "runtime.model": "Leave Model blank to use the runtime default.",
  });
  const supported = {
    models: [
      { model: "default", efforts: ["low", "high"] },
      { model: "m-alt", efforts: ["medium"] },
    ],
  };
  assert.deepEqual(runtimeErrors(codex("x", ""), supported), {
    "runtime.model": "Model must be one of: m-alt.",
  });
  assert.deepEqual(runtimeErrors(codex("m-alt", "high"), supported), {
    "runtime.reasoningEffort": "Reasoning effort must be one of: medium.",
  });
  assert.deepEqual(runtimeErrors(codex("", ""), supported), {});
});

test("runtime summaries and commands", () => {
  assert.equal(runtimeSummary({ harness: "codex" }), "Codex");
  assert.equal(
    runtimeSummary({
      harness: "claude",
      model: "sonnet",
      reasoningEffort: "high",
    }),
    "Claude · sonnet · high",
  );
  assert.equal(
    runtimeSummary({ harness: "claude", model: null, reasoningEffort: null }),
    "Claude · default model and effort",
  );
  assert.equal(
    runtimeSummary({
      harness: "claude",
      model: "sonnet",
      reasoningEffort: null,
    }),
    "Claude · sonnet · default effort",
  );
  assert.equal(runtimeSummary({ harness: "codex", model: null }), "Codex");
  assert.equal(
    runtimeSummary({
      harness: "codex",
      model: "m-alt",
      reasoningEffort: "medium",
    }),
    "Codex · m-alt · medium",
  );
  assert.equal(
    runtimeSummary({ harness: "codex", reasoningEffort: "high" }),
    "Codex · default model · high",
  );
  // `default` is the catalogue's entry for no model; it is stored as null, never as a name.
  assert.throws(
    () => profileRuntimeSchema.parse({ harness: "codex", model: "default" }),
    /Use no model/,
  );
  assert.deepEqual(
    profileRuntimeSchema.parse({
      harness: "claude",
      model: "default",
      reasoningEffort: null,
    }),
    { harness: "claude", model: "default", reasoningEffort: null },
  );
  // A Codex profile without settings keeps the bare stored form.
  assert.deepEqual(profileRuntimeSchema.parse({ harness: "codex" }), {
    harness: "codex",
  });
  assert.deepEqual(
    runtimeCommand({ ...claude("", " "), runtimeHarness: "codex" }),
    { harness: "codex" },
  );
  assert.deepEqual(
    runtimeCommand({ ...claude("m-alt", ""), runtimeHarness: "codex" }),
    { harness: "codex", model: "m-alt", reasoningEffort: null },
  );
  assert.deepEqual(
    runtimeValues({
      harness: "codex",
      model: "m-alt",
      reasoningEffort: "medium",
    }),
    { runtimeHarness: "codex", runtimeModel: "m-alt", runtimeEffort: "medium" },
  );
  assert.deepEqual(runtimeCommand(claude(" sonnet ", "")), {
    harness: "claude",
    model: "sonnet",
    reasoningEffort: null,
  });
  assert.deepEqual(
    runtimeValues({ harness: "claude", model: null, reasoningEffort: "low" }),
    claude("", "low"),
  );
});

test("profile changes name a runtime change once", () => {
  const data = {
    profile: { name: "Builder", summary: null, revoked: false },
    capabilities: "code",
    runtime: { harness: "codex" },
  } as unknown as ProfileConfigurationData;
  const base = { name: "Builder", summary: "", capabilities: "code" };
  assert.deepEqual(
    profileChanges(data, { ...base, ...runtimeValues({ harness: "codex" }) }),
    [],
  );
  assert.deepEqual(profileChanges(data, { ...base, ...claude("sonnet", "") }), [
    "Runtime: Codex → Claude · sonnet · default effort",
  ]);
  const back = {
    ...data,
    runtime: { harness: "claude", model: "sonnet", reasoningEffort: null },
  } as ProfileConfigurationData;
  assert.deepEqual(
    profileChanges(back, { ...base, ...runtimeValues({ harness: "codex" }) }),
    ["Runtime: Claude · sonnet · default effort → Codex"],
  );
});

const assignment = (over: Record<string, unknown> = {}) =>
  ({
    assignmentId: "a1",
    profileId: "p1",
    state: "pending",
    waitReason: null,
    runtime: { harness: "claude", model: "sonnet", reasoningEffort: "high" },
    executionGeneration: null,
    ...over,
  }) as unknown as Parameters<typeof executionSummary>[0];
const generation = (harness: string, failure: unknown = null) => ({
  workId: "w1",
  assignmentVersion: 1,
  requestSequence: 1,
  instructionsRevision: 1,
  profileRevision: 1,
  harness,
  failure,
});

test("execution summaries use the binding harness, else the captured runtime", () => {
  assert.deepEqual(executionSummary(assignment()), {
    harness: "claude",
    line: "Claude · sonnet · high",
    note: null,
  });
  assert.equal(
    executionSummary(assignment({ runtime: { harness: "codex" } })).line,
    "Codex",
  );
  const moved = executionSummary(
    assignment({ executionGeneration: generation("codex") }),
  );
  assert.equal(moved.line, "Codex");
  assert.match(moved.note ?? "", /stays on Codex.*selects Claude/);
});

test("runtime waits map to explanations and routes; unknown wording does not", () => {
  const routes = (reason: string) =>
    waitRoute(assignment({ waitReason: reason }))?.routes.map((r) => r.href);
  const notConfigured = waitRoute(
    assignment({ waitReason: "Claude runtime is not configured" }),
  );
  assert.match(notConfigured?.message ?? "", /not enabled.*never falls back/);
  assert.match(notConfigured?.message ?? "", /Stop/);
  assert.deepEqual(routes("Claude runtime is not configured"), [
    "/profiles/p1/settings",
    "/settings/runtime",
  ]);
  assert.match(
    notConfigured?.message ?? "",
    /If it is off, turn it on in Settings → Runtime; if that is refused, install `claude` on the service PATH first\. If it is already on, install `claude` on the service PATH, then turn it off and on/,
  );
  // The stored reason is the current text or the legacy one persisted before the off/on recovery.
  for (const reason of [
    "Claude runtime unavailable; turn it off and on in Settings → Runtime, or restart the service",
    "Claude runtime unavailable; restart the service",
  ]) {
    const unavailable = waitRoute(assignment({ waitReason: reason }));
    assert.equal(
      unavailable?.message,
      "The Claude runtime is unavailable. cab restarts it automatically after 30 s, 2 min and 10 min; if those retries run out, turn it off and on in Settings → Runtime, or restart the service. Queued work waits; running work is held, see Recovery.",
    );
    assert.deepEqual(routes(reason), [
      "/settings/runtime",
      "/assignments/a1/recovery",
    ]);
  }
  assert.match(
    waitRoute(
      assignment({
        waitReason: "Codex runtime unavailable; restart the service",
      }),
    )?.message ?? "",
    /The Codex runtime is unavailable/,
  );
  const detail = waitRoute(
    assignment({
      waitReason: "Claude runtime unavailable: sandbox self-test failed",
    }),
  );
  assert.match(
    detail?.message ?? "",
    /^Claude runtime unavailable: sandbox self-test failed\./,
  );
  assert.equal(
    waitRoute(assignment({ waitReason: "Project is paused" })),
    null,
  );
  assert.equal(waitRoute(assignment()), null);
});

const base = (harness: "codex" | "claude") => ({
  harness,
  policy: null,
  settings: null,
  enabled: true,
});

test("the profile runtime note names the recovery for each cause", () => {
  assert.equal(harnessNote({ ...base("codex"), state: "available" }), null);
  const disabled = harnessNote({
    ...base("claude"),
    state: "not-configured",
    reason: "disabled",
  });
  assert.match(disabled ?? "", /Turn it on in Settings → Runtime\./);
  // The switch is already on when the executable is missing: installing it is the fix.
  const missing = harnessNote({
    ...base("claude"),
    state: "not-configured",
    reason: "executable-missing",
  });
  assert.match(
    missing ?? "",
    /Install `claude` on the service PATH, then turn it off and on in Settings → Runtime\./,
  );
  assert.doesNotMatch(missing ?? "", /Turn it on/);
  assert.equal(
    harnessNote({ ...base("codex"), state: "unavailable", since: 1 }),
    "The Codex runtime is unavailable. cab restarts it automatically after 30 s, 2 min and 10 min; if those retries run out, turn it off and on in Settings → Runtime, or restart the service. Assignments using this agent wait meanwhile and never fall back to another runtime.",
  );
});

test("only Claude failures render a failure notice", () => {
  const failed = { classification: "permanent", reasonCode: "error_max_turns" };
  const notice = failureNotice(
    assignment({
      state: "held",
      executionGeneration: generation("claude", failed),
    }),
  );
  assert.equal(
    notice?.message,
    "Turn failed (permanent · error_max_turns). Held without automatic retry.",
  );
  assert.deepEqual(notice?.routes, [
    { label: "Recovery", href: "/assignments/a1/recovery" },
  ]);
  assert.equal(
    failureNotice(
      assignment({
        state: "held",
        executionGeneration: generation("codex", failed),
      }),
    ),
    null,
  );
  assert.equal(
    failureNotice(assignment({ executionGeneration: generation("claude") })),
    null,
  );
});

test("Claude policy disclosure names roots by category and keeps the runtime's limits", () => {
  const base = {
    writableRoots: ["/w", "/tmp/ens-0123"],
    sharedWriteRoots: [] as string[],
    network: "denied",
    fileToolConfinement: "hook",
    limits: ["Hook confinement is not OS confinement."],
  };
  const redirected = claudePolicyDisclosure(base, "/w");
  assert.match(
    redirected.lines[0] ?? "",
    /write only the task workspace and a per-task temporary directory/,
  );
  assert.ok(
    redirected.lines.some((l) =>
      /cab's hook, not by the operating system/.test(l),
    ),
  );
  assert.deepEqual(redirected.limits.slice(0, base.limits.length), base.limits);
  assert.equal(JSON.stringify(redirected).includes("/tmp/ens-"), false);
  const shared = claudePolicyDisclosure(
    { ...base, writableRoots: ["/w"], sharedWriteRoots: ["/tmp/claude-501"] },
    "/w",
  );
  assert.match(shared.lines[0] ?? "", /write only the task workspace,/);
  assert.ok(
    shared.lines.some((l) => /shared across tasks, not isolated/.test(l)),
  );
  assert.equal(JSON.stringify(shared).includes("claude-501"), false);
  for (const malformed of [
    { ...base, network: "allowed" },
    { ...base, fileToolConfinement: "os" },
    { ...base, limits: ["x".repeat(301)] },
    { ...base, extra: true },
  ])
    assert.throws(() => claudePolicyDisclosure(malformed, "/w"));
});

test("both harnesses' disclosures name the writable Git paths and their limits", () => {
  const claude = claudePolicyDisclosure(
    {
      writableRoots: ["/w", "/tmp/ens-0123"],
      sharedWriteRoots: [],
      network: "denied",
      fileToolConfinement: "hook",
      limits: [],
    },
    "/w",
  );
  for (const disclosure of [codexPolicyDisclosure(), claude]) {
    const git = disclosure.lines.find((line) => line.includes("Git commands"));
    assert.match(
      git ?? "",
      /objects\/ and reftable\/ and the worktree's own worktrees\/<name>\/ directory/,
    );
    assert.match(git ?? "", /config, info\/ and hooks stay read-only/);
    assert.ok(
      disclosure.limits.some((limit) =>
        /share their repository's objects and refs/.test(limit),
      ),
    );
    assert.ok(
      disclosure.limits.some((limit) =>
        /keeps a project's repositories after the project is deleted/.test(
          limit,
        ),
      ),
    );
  }
});

test("both harnesses' disclosures state the unsandboxed grant and risks within the disclosure caps", () => {
  const claude = claudePolicyDisclosure(
    {
      writableRoots: ["/w", "/tmp/ens-0123"],
      sharedWriteRoots: [],
      network: "denied",
      fileToolConfinement: "hook",
      limits: [...claudePolicyLimits],
    },
    "/w",
  );
  const shared = claudePolicyDisclosure(
    {
      writableRoots: ["/w", "/tmp/ens-0123"],
      sharedWriteRoots: ["/tmp/shared"],
      network: "denied",
      fileToolConfinement: "hook",
      limits: [...claudePolicyLimits],
    },
    "/w",
  );
  assert.deepEqual(policyDisclosureSchema.parse(shared), shared);
  const codex = codexPolicyDisclosure();
  assert.match(
    codexUnsandboxedLine("task"),
    /dangerFullAccess.*approval policy stays never/,
  );
  assert.match(claudeUnsandboxedLine("task"), /sandbox disabled/);
  assert.ok(claude.lines.includes(claudeUnsandboxedLine("task")));
  assert.ok(codex.lines.includes(codexUnsandboxedLine("task")));
  // The escalate-approval level: each harness states its grant and the shared risks; Claude also
  // states that its classifier can still refuse an approved call and that timeouts background.
  assert.match(
    codexEscalateApprovalLine("task"),
    /allows only sandbox escalation/,
  );
  assert.doesNotMatch(claudeEscalateApprovalLine("task"), /strict level/);
  assert.match(claudeEscalateApprovalLine("task"), /auto permission mode/);
  assert.match(
    claudeEscalateApprovalLine("task"),
    /classifier can still refuse an approved call/,
  );
  assert.match(claudeBashTimeoutLine, /60 minutes.*keeps running/);
  // The escalate levels run without the subprocess scrub, and the disclosure says why.
  assert.match(
    claudeEscalateScrubLine("task"),
    /without the subprocess environment scrub.*auto mode.*Sandboxed Bash can then read/,
  );
  assert.ok(codex.lines.includes(codexEscalateApprovalLine("task")));
  for (const line of [
    claudeEscalateApprovalLine("task"),
    claudeEscalateScrubLine("task"),
    claudeBashTimeoutLine,
    ...escalateApprovalRiskLines,
  ])
    assert.ok(claude.lines.includes(line), line);
  for (const risk of escalateApprovalRiskLines)
    assert.ok(codex.lines.includes(risk), risk);
  assert.ok(
    [
      codexEscalateApprovalLine("task"),
      claudeEscalateApprovalLine("task"),
      claudeEscalateScrubLine("task"),
      claudeBashTimeoutLine,
      ...escalateApprovalRiskLines,
    ].every((line) => line.length <= 300),
  );
  // The escalate-auto-review level: the reviewer, its cost and limits, and the advisory overrule.
  assert.match(
    codexEscalateAutoReviewLine("task"),
    /reviewer auto_review decides/,
  );
  assert.doesNotMatch(claudeEscalateAutoReviewLine("task"), /strict level/);
  assert.match(
    claudeEscalateAutoReviewLine("task"),
    /classifier decides each Bash call/,
  );
  // Claude's decisions carry no risk level or overrule, a denial keeps Claude Code's reason, and
  // the gaps are disclosed.
  assert.match(
    claudeAutoReviewEvidenceLine,
    /with Claude Code's reason.*Neither has a risk level or overrule.*untested/,
  );
  assert.ok(codex.lines.includes(codexEscalateAutoReviewLine("task")));
  for (const risk of escalateAutoReviewRiskLines)
    assert.ok(codex.lines.includes(risk), risk);
  for (const line of [
    claudeEscalateAutoReviewLine("task"),
    claudeAutoReviewEvidenceLine,
    autoReviewCostLine,
  ])
    assert.ok(claude.lines.includes(line), line);
  // The overrule is Codex's only.
  assert.ok(!claude.lines.some((line) => /overrule in the Inbox/.test(line)));
  const reviewer = escalateAutoReviewRiskLines.join(" ");
  for (const word of [
    /extra model call/,
    /availability depends on the account and model/,
    /does not contain agent-written code/,
    /advisory overrule/,
    /retry is reviewed again/,
    /not yet proven against a live denial/,
  ])
    assert.match(reviewer, word);
  assert.ok(
    [
      codexEscalateAutoReviewLine("task"),
      claudeEscalateAutoReviewLine("task"),
      claudeAutoReviewEvidenceLine,
      ...escalateAutoReviewRiskLines,
    ].every((line) => line.length <= 300),
  );
  // Both disclosures name the new-project default (ADR-1040); Claude's also says a model without
  // auto mode waits at the escalate levels.
  assert.match(newProjectSandboxLevelLine, /escalate-auto-review/);
  assert.match(claudeAutoModeWaitLine("task"), /no auto mode waits/);
  for (const line of [
    newProjectSandboxLevelLine,
    claudeAutoModeWaitLine("task"),
  ])
    assert.ok(line.length <= 300, line);
  assert.ok(codex.lines.includes(newProjectSandboxLevelLine));
  for (const line of [
    newProjectSandboxLevelLine,
    claudeEscalateScrubLine("task"),
    claudeAutoModeWaitLine("task"),
  ])
    assert.ok(claude.lines.includes(line), line);
  for (const disclosure of [claude, codex]) {
    for (const risk of unsandboxedRiskLines("task"))
      assert.ok(disclosure.lines.includes(risk));
    assert.deepEqual(policyDisclosureSchema.parse(disclosure), disclosure);
  }
  const risks = unsandboxedRiskLines("task").join(" ");
  for (const word of [
    /full filesystem, process, network and credential access/,
    /issue and pull request bodies/,
    /edit-tool confinement.*not a boundary/,
    /outlive the turn.*cab does not clean them up/,
    /environment scrub.*temporary directory confinement.*Seatbelt self-test/,
    /Only macOS is qualified/,
  ])
    assert.match(risks, word);
});

test("both harnesses' disclosures state local listening within the disclosure caps", () => {
  const claude = claudePolicyDisclosure(
    {
      writableRoots: ["/w", "/tmp/ens-0123"],
      sharedWriteRoots: ["/tmp/shared"],
      network: "denied",
      fileToolConfinement: "hook",
      limits: [...claudePolicyLimits],
    },
    "/w",
  );
  const codex = codexPolicyDisclosure();
  assert.ok(claude.lines.includes(claudeLocalListeningLine));
  assert.ok(claude.lines.includes(localListeningLimit));
  assert.ok(codex.lines.includes(codexLocalListeningLine));
  assert.ok(codex.lines.includes(localListeningLimit));
  // Codex enforces no loopback-only listening; its line says the setting does not apply.
  assert.match(codexLocalListeningLine, /does not change Codex turns/);
  // Limits include Claude, Git and retained global adapters.
  assert.equal(claude.limits.length, claudePolicyLimits.length + 4);
  for (const disclosure of [claude, codex])
    assert.deepEqual(policyDisclosureSchema.parse(disclosure), disclosure);
});

test("supported settings narrow runtime errors to listed values", () => {
  const supported = {
    models: [
      { model: "default", efforts: ["low", "high"] },
      { model: "sonnet", efforts: ["high"] },
    ],
  };
  assert.deepEqual(runtimeErrors(claude("opus", ""), supported), {
    "runtime.model": "Model must be one of: sonnet.",
  });
  assert.deepEqual(runtimeErrors(claude("sonnet", "low"), supported), {
    "runtime.reasoningEffort": "Reasoning effort must be one of: high.",
  });
  assert.deepEqual(runtimeErrors(claude("", "low"), supported), {});
  assert.deepEqual(runtimeErrors(claude("sonnet", ""), supported), {});
});

test("an unauthorized Claude failure points to native login and Settings", () => {
  const notice = failureNotice(
    assignment({
      state: "held",
      executionGeneration: generation("claude", {
        classification: "permanent",
        reasonCode: "unauthorized",
      }),
    }),
  );
  assert.match(notice?.message ?? "", /Claude rejected its native login/);
  assert.deepEqual(
    notice?.routes.map((r) => r.href),
    ["/settings/runtime", "/assignments/a1/recovery"],
  );
  assert.deepEqual(
    waitRoute(
      assignment({
        waitReason:
          "Claude runtime unavailable: subscription token is unavailable",
      }),
    )?.routes.map((r) => r.href),
    ["/settings/runtime", "/settings/runtime"],
  );
});

test("no runtime wait or failure route opens bare Settings", () => {
  const hrefs: string[] = [];
  for (const harness of ["Codex", "Claude"])
    for (const reason of [
      `${harness} runtime is not configured`,
      `${harness} runtime unavailable; restart the service`,
      `${harness} runtime unavailable: subscription token is unavailable`,
      `${harness} runtime unavailable: the runtime failed`,
    ])
      hrefs.push(
        ...(waitRoute(assignment({ waitReason: reason }))?.routes ?? []).map(
          (r) => r.href,
        ),
      );
  hrefs.push(
    ...(
      failureNotice(
        assignment({
          state: "held",
          executionGeneration: generation("claude", {
            classification: "permanent",
            reasonCode: "unauthorized",
          }),
        }),
      )?.routes ?? []
    ).map((r) => r.href),
  );
  assert.ok(hrefs.length >= 6);
  assert.deepEqual(
    hrefs.filter((h) => h === "/settings"),
    [],
  );
});

test("unsupported Codex settings are judged against the runtime catalogue", () => {
  const supported = {
    models: [
      { model: "default", efforts: ["low", "high"] },
      { model: "m-alt", efforts: ["medium"] },
    ],
  };
  const unsupported = (model: string | null, reasoningEffort: string | null) =>
    unsupportedRuntimeField(
      { harness: "codex", model, reasoningEffort },
      supported,
    );
  assert.equal(unsupportedRuntimeField({ harness: "codex" }, supported), null);
  assert.equal(unsupported(null, null), null);
  assert.equal(unsupported(null, "high"), null);
  assert.equal(unsupported("m-alt", "medium"), null);
  assert.equal(unsupported("x", null), "runtime.model");
  assert.equal(unsupported("default", null), "runtime.model");
  assert.equal(unsupported("m-alt", "high"), "runtime.reasoningEffort");
  // Settings the runtime has not reported cannot refuse a profile without them.
  assert.equal(
    unsupportedRuntimeField({ harness: "codex" }, { models: [] }),
    null,
  );
});

test("both runtime policy disclosures explain native configuration and trusted extension effects", () => {
  const claude = claudePolicyDisclosure(
    {
      writableRoots: ["/w"],
      sharedWriteRoots: [],
      network: "denied",
      fileToolConfinement: "hook",
      limits: [],
    },
    "/w",
  );
  for (const policy of [codexPolicyDisclosure(), claude]) {
    assert.match(policy.lines.join(" "), /native harness setup/);
    assert.match(policy.limits.join(" "), /extensions.*outside cab/);
  }
});
