import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantCredential } from "../server/contracts.js";
import {
  alertsUnavailableMessage,
  checkInSummary,
  credentialApps,
  credentialAppsRefusal,
  credentialDates,
  credentialDeliveryRefusal,
  credentialInterruptions,
  deliveryLabels,
  parseTimes,
  settingsRefusal,
  weekendMode,
} from "../web/src/settings-presentation.js";

test("check-ins read as one line, or as the interval fallback without them", () => {
  assert.equal(
    checkInSummary(null, "Europe/London"),
    "No check-in times. cab alerts you by its check interval instead.",
  );
  assert.equal(
    checkInSummary({ weekdays: ["09:00", "13:00"] }, "Europe/London"),
    "Weekdays 09:00, 13:00; weekends the same; Europe/London (system).",
  );
  assert.equal(
    checkInSummary(
      { weekdays: ["09:00"], weekends: [], timeZone: "America/New_York" },
      "Europe/London",
    ),
    "Weekdays 09:00; no weekend check-ins; America/New_York.",
  );
  assert.equal(
    checkInSummary({ weekdays: ["09:00"], weekends: ["10:30"] }, "UTC"),
    "Weekdays 09:00; weekends 10:30; UTC (system).",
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
  assert.deepEqual(parseTimes(" 09:00,13:00  17:30, "), [
    "09:00",
    "13:00",
    "17:30",
  ]);
  assert.deepEqual(parseTimes("  "), []);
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

test("a credential lists the sources its asks may name, or says it has none", () => {
  assert.equal(credentialApps({ apps: [] }), "No sources");
  assert.equal(
    credentialApps({ apps: ["t3", "github", "web"] }),
    "Sources: T3 Code, GitHub, Web",
  );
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
  assert.match(settingsRefusal("check-ins", "invalid-input"), /HH:MM/);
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
