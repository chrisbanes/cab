import { z } from "zod";

/** Words in a tool name that mark it as sending a message or deleting something. */
const sendOrDeleteWords = new Set([
  "send",
  "forward",
  "reply",
  "respond",
  "post",
  "publish",
  "share",
  "invite",
  "notify",
  "comment",
  "delete",
  "trash",
  "remove",
  "erase",
  "purge",
  "destroy",
  "archive",
  "cancel",
  "unsubscribe",
]);
/** Writes whose names don't say they send: a calendar event write mails its attendees. */
const sendingEventWords = new Set(["create", "update"]);
/** Known connector tools that send although no word in the name says so. */
const sendingTools = new Set(["request_access"]);

/** The tool part of a full name, split into lower-case words. */
function toolWords(name: string): { tool: string; words: string[] } {
  const tool = name.slice(name.lastIndexOf("__") + 2);
  return {
    tool,
    words: tool
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .toLowerCase()
      .split(/[_-]+/)
      .filter(Boolean),
  };
}

/**
 * Whether a connector tool's name says it sends a message or deletes something. Name-based: a
 * tool whose name hides what it does is not caught.
 */
export function sendsOrDeletes(name: string): boolean {
  const { tool, words } = toolWords(name);
  return (
    sendingTools.has(tool.toLowerCase()) ||
    words.some((word) => sendOrDeleteWords.has(word)) ||
    (words.some((word) => word === "event" || word === "events") &&
      words.some((word) => sendingEventWords.has(word)))
  );
}

const namePattern = /^mcp__claude_ai_[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/;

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

/** A claude.ai connector tool by its full name, `mcp__claude_ai_<connector>__<tool>`. */
export const connectorToolNameSchema = z
  .string()
  .max(128)
  .regex(
    namePattern,
    "A connector tool is named mcp__claude_ai_<connector>__<tool>",
  )
  .superRefine((name, ctx) => {
    if (sendsOrDeletes(name))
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

/** A stored list; one that no longer validates grants nothing. */
export function storedConnectorTools(value: unknown): string[] {
  try {
    return connectorToolListSchema.parse(JSON.parse(String(value)));
  } catch {
    return [];
  }
}
