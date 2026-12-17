import type { AssistantCredential, CheckIns } from "../../server/contracts.js";
import { sourceAppLabels } from "./decision-presentation.js";

export const credentialStateLabels = {
  active: { label: "Active", tone: "success" },
  expired: { label: "Expired", tone: "idle" },
  revoked: { label: "Revoked", tone: "idle" },
} as const;

export const scopeLabels = {
  read: "Read only",
  "read-write": "Read and write",
} as const;

/** The sources a credential's asks may name, as its row lists them. */
export function credentialApps(credential: Pick<AssistantCredential, "apps">) {
  return credential.apps.length
    ? `Sources: ${credential.apps.map((app) => sourceAppLabels[app]).join(", ")}`
    : "No sources";
}

/** Why a credential's sources weren't saved. */
export function credentialAppsRefusal(code: string): string {
  return code === "conflict"
    ? "It's no longer active, so its sources can't change."
    : "Couldn't save its sources. Try again.";
}

/** Each delivery setting as Settings names it. */
export const deliveryLabels = {
  "scheduled-summary": "Scheduled Summary",
  "time-sensitive": "Time-Sensitive allowed",
  muted: "Muted",
} as const;

/** Why a credential's delivery wasn't saved. */
export function credentialDeliveryRefusal(code: string): string {
  return code === "conflict"
    ? "It's no longer active, so its delivery can't change."
    : "Couldn't save its delivery. Try again.";
}

/** How often a credential's asks interrupted, what came of them, and the answered share. */
export function credentialInterruptions({
  alerted,
  answered,
  dismissed,
  snoozed,
}: AssistantCredential["interruptions"]): string {
  if (!alerted) return "No interruptions yet.";
  return `${alerted} ${alerted === 1 ? "interruption" : "interruptions"}: ${answered} answered, ${dismissed} dismissed, ${snoozed} snoozed. Signal-to-noise ${answered}/${alerted}.`;
}

/** How the weekend times relate to the weekday ones: the same, none, or their own. */
export type WeekendMode = "same" | "none" | "custom";

export function weekendMode(checkIns: CheckIns | null): WeekendMode {
  const weekends = checkIns?.weekends;
  return weekends === undefined ? "same" : weekends.length ? "custom" : "none";
}

/** Times typed as a list, such as `09:00, 13:00`: split on commas and spaces, blanks dropped. */
export function parseTimes(text: string): string[] {
  return text.split(/[\s,]+/).filter(Boolean);
}

/** One line for the saved check-ins, or for the interval fallback when there are none. */
export function checkInSummary(
  checkIns: CheckIns | null,
  systemTimeZone: string,
): string {
  if (!checkIns)
    return "No check-in times. cab alerts you by its check interval instead.";
  const weekends =
    checkIns.weekends === undefined
      ? "weekends the same"
      : checkIns.weekends.length
        ? `weekends ${checkIns.weekends.join(", ")}`
        : "no weekend check-ins";
  const zone = checkIns.timeZone ?? `${systemTimeZone} (system)`;
  return `Weekdays ${checkIns.weekdays.join(", ")}; ${weekends}; ${zone}.`;
}

/** When a credential was issued, last used, and expires or was revoked. */
export function credentialDates(
  credential: AssistantCredential,
  locales?: Intl.LocalesArgument,
  timeZone?: string,
): string {
  const format = new Intl.DateTimeFormat(locales, {
    dateStyle: "medium",
    ...(timeZone ? { timeZone } : {}),
  });
  const date = (at: number) => format.format(at);
  const end =
    credential.revokedAt !== null
      ? `revoked ${date(credential.revokedAt)}`
      : credential.state === "expired"
        ? `expired ${date(credential.expiresAt)}`
        : `expires ${date(credential.expiresAt)}`;
  const used =
    credential.lastUsedAt === null
      ? "never used"
      : `last used ${date(credential.lastUsedAt)}`;
  return `Issued ${date(credential.createdAt)}; ${used}; ${end}.`;
}

/** Why a check-in save or credential issue did not take effect, by the error code. */
export function settingsRefusal(
  action: "check-ins" | "credential",
  code: string,
): string {
  const checkIns = action === "check-ins";
  switch (code) {
    case "config-invalid":
      return "config.json is unreadable or invalid, so cab can't change check-ins. Fix it, or run cab-assistant init.";
    case "invalid-input":
      return checkIns
        ? "Check the times and zone: 24-hour HH:MM times, each listed once, and an IANA zone such as Europe/London."
        : "Name it with 1 to 64 characters.";
    case "command-outcome-unknown":
      return checkIns
        ? "cab may have saved them. Reload to check before saving again."
        : "cab may have issued it. Check the list before issuing again.";
    default:
      return checkIns
        ? "Couldn't save check-ins. Try again."
        : "Couldn't issue a credential. Try again.";
  }
}

/** Why alerts can't be turned on here; on an iPhone or iPad in Safari the fix is the Home Screen. */
export function alertsUnavailableMessage({
  secureContext,
  ios,
  standalone,
}: {
  secureContext: boolean;
  ios: boolean;
  standalone: boolean;
}): string {
  return secureContext && ios && !standalone
    ? "Alerts need cab on your Home Screen. In Safari, tap Share, then Add to Home Screen, and open cab from there to turn on alerts."
    : "Alerts aren't available in this browser. They need an HTTPS address and a browser that supports push.";
}
