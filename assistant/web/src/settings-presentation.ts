import type {
  AssistantCredential,
  AssistantHostConnection,
  CheckIns,
} from "../../server/contracts.js";
import {
  clientExecutables,
  type McpClient,
  mcpClients,
  shellWord,
} from "../../server/mcp-setup.js";
import { sourceAppLabels } from "./decision-presentation.js";

/**
 * A credential's connection state, from the credential alone: cab can't see an agent's config,
 * so a live credential that has been used reads as connected.
 */
export function credentialState(
  credential: Pick<AssistantCredential, "state" | "lastUsedAt">,
) {
  if (credential.state === "revoked")
    return { label: "Revoked", tone: "idle" } as const;
  if (credential.state === "expired")
    return { label: "Expired", tone: "idle" } as const;
  return credential.lastUsedAt === null
    ? ({ label: "Never used", tone: "neutral" } as const)
    : ({ label: "Connected", tone: "success" } as const);
}

/**
 * The agent a credential connects, if any: `host` when its token file is cab's own for that
 * agent, else `remote` when it is active, read-write and named for the agent, as Connect agent
 * issues one for another machine.
 */
export function credentialConnection(
  credential: Pick<AssistantCredential, "id" | "name" | "state" | "scope">,
  hostConnections: readonly { client: McpClient; credentialId: string }[],
): { client: McpClient; where: "host" | "remote" } | undefined {
  const host = hostConnections.find((c) => c.credentialId === credential.id);
  if (host) return { client: host.client, where: "host" };
  if (credential.state !== "active" || credential.scope !== "read-write")
    return undefined;
  const named = (Object.keys(mcpClients) as McpClient[]).find(
    (client) => mcpClients[client] === credential.name,
  );
  return named && { client: named, where: "remote" };
}

/** The confirmation before Settings connects or disconnects an agent on cab's host. */
export function hostConnectionConfirmation(
  client: McpClient,
  action: "connect" | "disconnect",
) {
  const name = mcpClients[client];
  const exe = clientExecutables[client];
  return action === "connect"
    ? {
        title: `Connect ${name} on this machine?`,
        body: `cab runs ${exe} mcp add as the user it runs as, the same as cab-assistant connect ${client}. It changes ${name}'s cab MCP entry${
          client === "antigravity"
            ? `, the cab skill in ${name}'s skills folder, and ${name}'s token file in cab's data directory`
            : ` and ${name}'s token file in cab's data directory, and deletes the cab skill an earlier cab wrote in ${name}'s skills folder, if there is one`
        }. cab keeps a live credential, and issues a read-write replacement only when it needs one.`,
        confirm: "Connect",
      }
    : {
        title: `Disconnect ${name} on this machine?`,
        body: `cab runs ${exe} mcp remove as the user it runs as, the same as cab-assistant disconnect ${client}. It removes ${name}'s cab MCP entry, the cab skill cab wrote, and ${name}'s token file, and revokes its credential.`,
        confirm: "Disconnect",
      };
}

/** The confirmation before Settings revokes an agent's credential on another machine. */
export function remoteDisconnectConfirmation(client: McpClient) {
  const name = mcpClients[client];
  return {
    title: `Disconnect ${name} on its machine?`,
    body: `cab revokes ${name}'s credential at once; this can't be undone. Then run cab-assistant disconnect ${client} on that machine to remove the cab MCP entry, the cab skill and the token file.`,
    confirm: "Revoke and disconnect",
  };
}

/** What connects an agent on another machine: a token prompt, then the usual connect steps. */
export const remoteConnectCommand = (client: McpClient, origin: string) =>
  `cab-assistant connect ${client} --url ${shellWord(origin)} --token-stdin`;

/** Why the command may not reach cab from another machine: this page is on a loopback origin. */
export function loopbackOriginNote(origin: string): string | undefined {
  const { hostname } = new URL(origin);
  return ["127.0.0.1", "localhost", "[::1]"].includes(hostname)
    ? `This page is on ${origin}, which only this machine reaches. On the other machine, use an address of cab it can reach, such as its HTTPS origin, or a tunnel to this one.`
    : undefined;
}

/** The heading over what a host connect or disconnect did. */
export function hostConnectionResult(
  result: Pick<AssistantHostConnection, "client" | "outcome">,
  action: "connect" | "disconnect",
): string {
  const name = mcpClients[result.client];
  switch (result.outcome) {
    case "done":
      return action === "connect"
        ? `${name} is connected on this machine.`
        : `${name} is disconnected on this machine.`;
    case "failed":
      return `${name} could not be ${action}ed on this machine: a step failed. Run this command there to finish.`;
    case "not-found":
      return `cab can't find ${clientExecutables[result.client]} on this machine, so nothing changed. Run this command there instead.`;
  }
}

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

/** A push service by its maker, from its host; one cab doesn't know keeps its host. */
export function pushServiceName(host: string): string {
  if (host.endsWith(".push.apple.com")) return "Apple";
  if (host === "fcm.googleapis.com") return "Google";
  if (host === "updates.push.services.mozilla.com") return "Mozilla";
  if (host.endsWith(".notify.windows.com")) return "Microsoft";
  return host;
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
