import { z } from "zod";

/** Words in a tool name that mark it as sending, deleting, or acting for the operator. */
const refusedWords = new Set([
  "send",
  "forward",
  "reply",
  "respond",
  "post",
  "publish",
  "share",
  "unshare",
  "invite",
  "notify",
  "comment",
  "schedule",
  "meeting",
  "spawn",
  "delete",
  "trash",
  "remove",
  "erase",
  "purge",
  "destroy",
  "archive",
  "cancel",
  "revoke",
  "unsubscribe",
]);
/** A label change can trash or archive (removing a mail's inbox label archives it). */
const labelWords = new Set(["label", "unlabel"]);
const readWords = new Set(["list", "get", "search", "read"]);
/** An event or calendar write mails its attendees. */
const eventWords = new Set(["event", "calendar"]);
const eventWriteWords = new Set(["create", "update", "insert"]);

/** The word and its uninflected forms: `deleted` → `delete`, `sharing` → `share`, `resend` → `send`. */
function forms(word: string): string[] {
  const stems = [word];
  for (const suffix of ["s", "es", "d", "ed", "ing"])
    if (word.length > suffix.length + 2 && word.endsWith(suffix))
      stems.push(word.slice(0, -suffix.length));
  if (word.endsWith("ing")) stems.push(`${word.slice(0, -3)}e`);
  return [
    ...stems,
    ...stems.flatMap((stem) =>
      stem.startsWith("re") && stem.length > 4 ? [stem.slice(2)] : [],
    ),
  ];
}

/** Every word of a tool's own name, lower-cased, split at `_`, `-`, `.` and case changes. */
function toolWords(tool: string): string[] {
  return tool
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[_.-]+/)
    .filter(Boolean);
}

/**
 * Whether a tool's own name (a Codex server's `radarr_delete_queue_item`) says it sends a
 * message, deletes something, or acts for the operator. Name-based: a tool whose name hides
 * what it does is not caught.
 */
export function toolSendsOrDeletes(tool: string): boolean {
  const words = toolWords(tool);
  const has = (set: ReadonlySet<string>) =>
    words.some((word) => forms(word).some((form) => set.has(form)));
  return (
    has(refusedWords) ||
    (has(labelWords) && !readWords.has(words[0] ?? "")) ||
    (has(eventWords) && has(eventWriteWords)) ||
    words.join("").includes("requestaccess")
  );
}

/** {@link toolSendsOrDeletes} for a claude.ai connector tool's full name. */
export function sendsOrDeletes(name: string): boolean {
  const rest = name.slice("mcp__claude_ai_".length);
  return toolSendsOrDeletes(rest.slice(rest.indexOf("__") + 2));
}

const namePattern = /^mcp__claude_ai_[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/;
/** A server from the service user's Codex configuration; Codex names servers this way. */
const codexServerPattern = /^codex:[A-Za-z0-9_-]+$/;
/** Codex's apps server: hundreds of connector tools, sends included, so never grantable. */
export const codexAppsServer = "codex_apps";
export const codexServerPrefix = "codex:";

/** The Claude tools and the Codex servers in an agent's list, each for its own harness. */
export function connectorGrants(names: readonly string[]): {
  claude: string[];
  codex: string[];
} {
  return {
    claude: names.filter((name) => !name.startsWith(codexServerPrefix)),
    codex: names
      .filter((name) => name.startsWith(codexServerPrefix))
      .map((name) => name.slice(codexServerPrefix.length)),
  };
}

/** The well-formed names in a proposed list that send or delete, for a refusal that names them. */
export function sendOrDeleteTools(names: unknown): string[] {
  return Array.isArray(names)
    ? names.filter(
        (name): name is string =>
          typeof name === "string" &&
          name.length <= 128 &&
          namePattern.test(name) &&
          sendsOrDeletes(name),
      )
    : [];
}

/** The refusal for a list that names tools that send or delete; fits an API error message. */
export const sendOrDeleteRefusal = (names: readonly string[]) =>
  `No agent can be given a connector tool that sends or deletes: ${names[0]}${names.length > 1 ? ` and ${names.length - 1} more` : ""}.`;

/**
 * A claude.ai connector tool by its full name, `mcp__claude_ai_<connector>__<tool>`, for Claude
 * turns, or `codex:<server>`, a server from the service user's Codex configuration, for Codex
 * turns. A Codex server's tools that send or delete are withheld when its turn starts.
 */
export const connectorToolNameSchema = z
  .string()
  .max(128)
  .refine(
    (name) =>
      namePattern.test(name) ||
      (codexServerPattern.test(name) &&
        name !== codexServerPrefix + codexAppsServer),
    "A connector tool is named mcp__claude_ai_<connector>__<tool>, or codex:<server> for a Codex server",
  )
  .superRefine((name, ctx) => {
    if (namePattern.test(name) && sendsOrDeletes(name))
      ctx.addIssue({
        code: "custom",
        message: sendOrDeleteRefusal([name]),
      });
  });

/** An agent's connector tool list: empty by default, no duplicates. */
export const connectorToolListSchema = z
  .array(connectorToolNameSchema)
  .max(200)
  .refine(
    (names) => new Set(names).size === names.length,
    "A connector tool is listed twice",
  );

/**
 * A stored list as written, and the names in it the current rule refuses. A list with any
 * refused name grants nothing.
 */
export function storedConnectorTools(value: unknown): {
  stored: string[];
  invalid: string[];
} {
  let stored: string[];
  try {
    const parsed: unknown = JSON.parse(String(value));
    stored = Array.isArray(parsed)
      ? parsed.filter((name): name is string => typeof name === "string")
      : [];
    if (stored.length !== (Array.isArray(parsed) ? parsed.length : 0))
      return { stored, invalid: stored };
  } catch {
    return { stored: [], invalid: [] };
  }
  if (connectorToolListSchema.safeParse(stored).success)
    return { stored, invalid: [] };
  const invalid = stored.filter(
    (name) => !connectorToolNameSchema.safeParse(name).success,
  );
  return { stored, invalid: invalid.length > 0 ? invalid : stored };
}
