import type { AssistantThread } from "../../server/contracts.js";

type Link = AssistantThread["context"]["links"][number];

/** The task a request link added now is meant for: the thread's latest, as the server binds it. */
// shortcut: assumes the latest task is open (nothing closes a task yet); read the target from the server once tasks can close.
export const nextRequestTask = (thread: Pick<AssistantThread, "tasks">) =>
  thread.tasks.at(-1)?.id ?? null;

/** Whether a link already applies to the next request, so its thread is not offered again. */
export const appliesToNextRequest = (
  link: Link,
  thread: Pick<AssistantThread, "tasks">,
) => link.lifetime === "thread" || link.taskId === nextRequestTask(thread);

/** The link a confirmed add created or returned: its thread, under its lifetime and task. */
export const addedLink = (
  links: readonly Link[],
  added: Pick<Link, "threadId" | "lifetime" | "taskId">,
) =>
  links.find(
    (link) =>
      link.threadId === added.threadId &&
      link.lifetime === added.lifetime &&
      link.taskId === added.taskId,
  );
