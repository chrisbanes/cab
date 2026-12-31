import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantCredential } from "../server/contracts.js";
import {
  alertsUnavailableMessage,
  checkInSummary,
  credentialAppsRefusal,
  credentialConnection,
  credentialDates,
  credentialDeliveryRefusal,
  credentialInterruptions,
  credentialState,
  credentialSummary,
  deliveryLabels,
  hostConnectionConfirmation,
  hostConnectionResult,
  loopbackOriginNote,
  pushServiceName,
  remoteConnectCommand,
  remoteDisconnectConfirmation,
  settingsRefusal,
  timeZoneOptions,
  weekendMode,
} from "../web/src/settings-presentation.js";

test("check-ins read as weekday times over the weekends and zone, or as the interval fallback", () => {
  assert.deepEqual(checkInSummary(null, "Europe/London"), {
    title: "No check-in times",
    detail: "cab alerts you by its check interval instead.",
  });
  assert.deepEqual(
    checkInSummary({ weekdays: ["09:00", "13:00"] }, "Europe/London"),
    {
      title: "Weekdays 09:00, 13:00",
      detail: "Weekends the same · Europe/London (system)",
    },
  );
  assert.equal(
    checkInSummary(
      { weekdays: ["09:00"], weekends: [], timeZone: "America/New_York" },
      "Europe/London",
    ).detail,
    "No weekend check-ins · America/New_York",
  );
  assert.equal(
    checkInSummary({ weekdays: ["09:00"], weekends: ["10:30"] }, "UTC").detail,
    "Weekends 10:30 · UTC (system)",
  );
});

test("the time zones offered include UTC and a saved zone the browser doesn't list, each once", () => {
  const zones = timeZoneOptions("GB");
  for (const zone of ["Europe/London", "UTC", "GB"])
    assert.equal(zones.filter((z) => z === zone).length, 1);
  assert.equal(
    timeZoneOptions("Europe/London").length,
    timeZoneOptions(undefined).length,
  );
});

test("weekend times are the weekday ones when omitted, none when empty, else their own", () => {
  assert.equal(weekendMode(null), "same");
  assert.equal(weekendMode({ weekdays: ["09:00"] }), "same");
  assert.equal(weekendMode({ weekdays: ["09:00"], weekends: [] }), "none");
  assert.equal(
    weekendMode({ weekdays: ["09:00"], weekends: ["10:00"] }),
    "custom",
  );
});

test("a credential's dates say when it was issued, used, and expires or was revoked", () => {
  const day = (d: string) => Date.parse(`${d}T12:00:00Z`);
  const credential: AssistantCredential = {
    id: "00000000-0000-4000-8000-000000000001",
    name: "Claude Code",
    scope: "read-write",
    apps: [],
    delivery: "time-sensitive",
    interruptions: { alerted: 0, answered: 0, dismissed: 0, snoozed: 0 },
    createdAt: day("2026-12-01"),
    expiresAt: day("2027-03-01"),
    lastUsedAt: null,
    revokedAt: null,
    state: "active",
  };
  const dates = (c: AssistantCredential) => credentialDates(c, "en-GB", "UTC");
  assert.equal(
    dates(credential),
    "Issued 1 Dec 2026; never used; expires 1 Mar 2027.",
  );
  assert.equal(
    dates({ ...credential, lastUsedAt: day("2026-12-10"), state: "expired" }),
    "Issued 1 Dec 2026; last used 10 Dec 2026; expired 1 Mar 2027.",
  );
  assert.equal(
    dates({ ...credential, revokedAt: day("2026-12-16"), state: "revoked" }),
    "Issued 1 Dec 2026; never used; revoked 16 Dec 2026.",
  );
});

test("a credential reads as connected, never used, expired or revoked", () => {
  const now = new Date(2026, 9, 1, 12).getTime();
  const state = (
    s: AssistantCredential["state"],
    lastUsedAt: number | null = null,
    expiresAt = new Date(2026, 11, 1).getTime(),
  ) => credentialState({ state: s, lastUsedAt, expiresAt }, now);
  assert.deepEqual(state("active", 1), { label: "Connected", tone: "success" });
  assert.deepEqual(state("active"), { label: "Never used", tone: "neutral" });
  assert.deepEqual(state("expired", 1, now - 1), {
    label: "Expired",
    tone: "idle",
  });
  assert.deepEqual(state("revoked", 1), { label: "Revoked", tone: "idle" });
  assert.deepEqual(state("revoked", null, now), {
    label: "Revoked",
    tone: "idle",
  });
});

test("a live credential warns of its expiry for its last 14 calendar days, used or not", () => {
  // Across the autumn clock change where there is one, late in the day and early.
  const now = new Date(2026, 9, 20, 23).getTime();
  const state = (days: number, lastUsedAt: number | null) =>
    credentialState(
      {
        state: "active",
        lastUsedAt,
        expiresAt: new Date(2026, 9, 20 + days, 23, 30).getTime(),
      },
      now,
    );
  for (const lastUsedAt of [1, null]) {
    assert.equal(
      state(15, lastUsedAt).label,
      lastUsedAt === null ? "Never used" : "Connected",
    );
    for (const [days, label] of [
      [14, "Expires in 14 days"],
      [1, "Expires in 1 day"],
      [0, "Expires today"],
    ] as const)
      assert.deepEqual(state(days, lastUsedAt), { label, tone: "warning" });
  }
});

test("a credential is a host connection by its token file, a remote one by its agent's name", () => {
  const id = "00000000-0000-4000-8000-000000000001";
  const hosted = [{ client: "codex" as const, credentialId: id }];
  const connection = (
    credential: { id: string; name: string },
    state: AssistantCredential["state"] = "active",
    scope: AssistantCredential["scope"] = "read-write",
  ) => credentialConnection({ ...credential, state, scope }, hosted);
  // A host connection stays one until disconnected, so an expired one can still be removed.
  assert.deepEqual(connection({ id, name: "anything" }, "expired"), {
    client: "codex",
    where: "host",
  });
  assert.deepEqual(connection({ id: "other", name: "Antigravity" }), {
    client: "antigravity",
    where: "remote",
  });
  assert.equal(
    connection({ id: "other", name: "Antigravity" }, "revoked"),
    undefined,
  );
  // Connect agent issues read-write: a read one named for an agent is not a connection.
  assert.equal(
    connection({ id: "other", name: "Antigravity" }, "active", "read"),
    undefined,
  );
  assert.equal(
    connection({ id: "other", name: "Claude Code on laptop" }),
    undefined,
  );
});

test("connecting an agent names its command, the files it changes, and what came of it", () => {
  // Claude Code and Codex read the server's instructions; only a skill an earlier cab wrote is deleted.
  assert.deepEqual(hostConnectionConfirmation("claude", "connect"), {
    title: "Connect Claude Code on this machine?",
    body: "cab runs claude mcp add as the user it runs as, the same as cab-assistant connect claude. It changes Claude Code's cab MCP entry and Claude Code's token file in cab's data directory, and deletes the cab skill an earlier cab wrote in Claude Code's skills folder, if there is one. cab keeps a live credential, and issues a read-write replacement only when it needs one.",
    confirm: "Connect",
  });
  assert.equal(
    hostConnectionConfirmation("antigravity", "connect").body,
    "cab runs agy mcp add as the user it runs as, the same as cab-assistant connect antigravity. It changes Antigravity's cab MCP entry, the cab skill in Antigravity's skills folder, and Antigravity's token file in cab's data directory. cab keeps a live credential, and issues a read-write replacement only when it needs one.",
  );
  assert.deepEqual(hostConnectionConfirmation("antigravity", "disconnect"), {
    title: "Disconnect Antigravity on this machine?",
    body: "cab runs agy mcp remove as the user it runs as, the same as cab-assistant disconnect antigravity. It removes Antigravity's cab MCP entry, the cab skill cab wrote, and Antigravity's token file, and revokes its credential.",
    confirm: "Disconnect",
  });
  assert.equal(
    remoteDisconnectConfirmation("codex").body,
    "cab revokes Codex's credential at once; this can't be undone. Then run cab-assistant disconnect codex on that machine to remove the cab MCP entry, the cab skill and the token file.",
  );
  assert.equal(
    remoteConnectCommand("codex", "https://cab.example.com"),
    "cab-assistant connect codex --url https://cab.example.com --token-stdin",
  );
  // Brackets would be a shell glob: an IPv6 origin is quoted.
  assert.equal(
    remoteConnectCommand("codex", "https://[2001:db8::1]"),
    "cab-assistant connect codex --url 'https://[2001:db8::1]' --token-stdin",
  );
  assert.equal(
    loopbackOriginNote("http://127.0.0.1:8788"),
    "This page is on http://127.0.0.1:8788, which only this machine reaches. On the other machine, use an address of cab it can reach, such as its HTTPS origin, or a tunnel to this one.",
  );
  assert.match(
    loopbackOriginNote("http://localhost:8788") ?? "",
    /only this machine/,
  );
  assert.match(
    loopbackOriginNote("http://[::1]:8788") ?? "",
    /only this machine/,
  );
  assert.equal(loopbackOriginNote("https://cab.example.com"), undefined);
  assert.equal(
    hostConnectionResult({ client: "codex", outcome: "done" }, "connect"),
    "Codex is connected on this machine.",
  );
  assert.equal(
    hostConnectionResult({ client: "codex", outcome: "done" }, "disconnect"),
    "Codex is disconnected on this machine.",
  );
  assert.equal(
    hostConnectionResult({ client: "claude", outcome: "failed" }, "connect"),
    "Claude Code could not be connected on this machine: a step failed. Run this command there to finish.",
  );
  assert.equal(
    hostConnectionResult(
      { client: "antigravity", outcome: "not-found" },
      "connect",
    ),
    "cab can't find agy on this machine, so nothing changed. Run this command there instead.",
  );
});

test("a credential's line says where it runs, its access, sources and last use", () => {
  const now = new Date(2026, 11, 26, 12).getTime();
  const unused = { scope: "read", apps: [], lastUsedAt: null } as const;
  assert.equal(
    credentialSummary({ ...unused, apps: [] }, undefined, now, "en-GB"),
    "Read only · No sources",
  );
  assert.equal(
    credentialSummary(
      {
        scope: "read-write",
        apps: ["t3", "github", "web"],
        lastUsedAt: new Date(2026, 11, 12).getTime(),
      },
      "host",
      now,
      "en-GB",
    ),
    "This machine · Read and write · T3 Code, GitHub, Web · last used 12 Dec",
  );
  assert.match(
    credentialSummary({ ...unused, apps: [] }, "remote", now, "en-GB"),
    /^Another machine · /,
  );
});

test("sources that couldn't be saved say why", () => {
  assert.equal(
    credentialAppsRefusal("conflict"),
    "It's no longer active, so its sources can't change.",
  );
  assert.equal(
    credentialAppsRefusal("unavailable"),
    "Couldn't save its sources. Try again.",
  );
});

test("a refused save or issue says why, and whether it may have taken effect", () => {
  assert.equal(
    settingsRefusal("check-ins", "config-invalid"),
    "config.json is unreadable or invalid, so cab can't change check-ins. Fix it, or run cab-assistant init.",
  );
  assert.match(settingsRefusal("check-ins", "invalid-input"), /listed once/);
  assert.equal(
    settingsRefusal("credential", "invalid-input"),
    "Name it with 1 to 64 characters.",
  );
  assert.equal(
    settingsRefusal("credential", "command-outcome-unknown"),
    "cab may have issued it. Check the list before issuing again.",
  );
  assert.equal(
    settingsRefusal("check-ins", "unavailable"),
    "Couldn't save check-ins. Try again.",
  );
});

test("alerts name the Home Screen only on an iPhone or iPad in a secure browser tab", () => {
  const generic =
    "Alerts aren't available in this browser. They need an HTTPS address and a browser that supports push.";
  const open = { secureContext: true, ios: true, standalone: false };
  assert.match(alertsUnavailableMessage(open), /Add to Home Screen/);
  assert.equal(
    alertsUnavailableMessage({ ...open, secureContext: false }),
    generic,
  );
  assert.equal(alertsUnavailableMessage({ ...open, ios: false }), generic);
  assert.equal(
    alertsUnavailableMessage({ ...open, standalone: true }),
    generic,
  );
});

test("a push service reads as its maker, or as its host when unknown", () => {
  for (const [host, name] of [
    ["web.push.apple.com", "Apple"],
    ["fcm.googleapis.com", "Google"],
    ["updates.push.services.mozilla.com", "Mozilla"],
    ["wns2-par02p.notify.windows.com", "Microsoft"],
    ["push.example.com", "push.example.com"],
    ["apple.com.example.com", "apple.com.example.com"],
  ] as const)
    assert.equal(pushServiceName(host), name);
});

test("a credential's delivery and interruptions read as Settings shows them", () => {
  assert.deepEqual(deliveryLabels, {
    "scheduled-summary": "Scheduled Summary",
    "time-sensitive": "Time-Sensitive allowed",
    muted: "Muted",
  });
  const counts = { alerted: 0, answered: 0, dismissed: 0, snoozed: 0 };
  assert.equal(credentialInterruptions(counts), "No interruptions yet.");
  assert.equal(
    credentialInterruptions({ ...counts, alerted: 1, answered: 1 }),
    "1 interruption: 1 answered, 0 dismissed, 0 snoozed. Signal-to-noise 1/1.",
  );
  assert.equal(
    credentialInterruptions({
      alerted: 4,
      answered: 1,
      dismissed: 2,
      snoozed: 1,
    }),
    "4 interruptions: 1 answered, 2 dismissed, 1 snoozed. Signal-to-noise 1/4.",
  );
  assert.equal(
    credentialDeliveryRefusal("conflict"),
    "It's no longer active, so its delivery can't change.",
  );
  assert.equal(
    credentialDeliveryRefusal("unavailable"),
    "Couldn't save its delivery. Try again.",
  );
});
