import type { AssistantThread } from "../../server/contracts.js";

type Context = AssistantThread["context"];
type Link = Context["links"][number];

/** Whether a link already applies to the next request, so its thread is not offered again. */
export const appliesToNextRequest = (
  link: Link,
  context: Pick<Context, "requestTaskId">,
) => link.lifetime === "thread" || link.taskId === context.requestTaskId;

/**
 * The newer of two whole context snapshots, by the server's revision: never a merge of both.
 * Equal revisions are the same snapshot, so the first is kept.
 */
export const newerContext = (shown: Context, other: Context | null) =>
  other && other.revision > shown.revision ? other : shown;
