import type { LeftoverExecution } from "./contracts.js";
import { sayAgain, type TaskNoun, taskWords } from "./task-noun.js";
import { taskHoldReasons } from "./wait-reasons.js";

type Item = LeftoverExecution["items"][number];
type Hold = Pick<
  Extract<Item, { kind: "hold" }>,
  "hold" | "reason" | "workspaceEffects"
>;

/** Why retiring a task's leftover execution is refused, shared by the service, CLI and web. */
export const leftoverRetireRefusalText = (
  noun: TaskNoun,
): Record<NonNullable<LeftoverExecution["refusal"]>, string> => ({
  "task-not-closed": `Only a done or cancelled ${taskWords(noun).task}'s leftovers can be retired.`,
  "live-turn": "Execution is still live; wait for it to end, then list again.",
  "nothing-to-retire": "Nothing is left to retire.",
});

/**
 * A refused retire's conflict message, which the service writes as `<refusal>: <text>` with task.
 * A known refusal is said again with `noun`; any other message is kept as written.
 */
export const retireConflictText = (message: string, noun: TaskNoun) => {
  // Relies on the only writer, the retire refusal in service.ts, writing exactly `<code>: <canned sentence>`.
  const code = message.split(":", 1)[0] ?? "";
  const sentences = leftoverRetireRefusalText(noun);
  return Object.hasOwn(sentences, code)
    ? sentences[code as keyof typeof sentences]
    : message;
};

export const leftoverRetireNote =
  "Retiring cannot be undone. Each request is kept as history with its writer and capacity freed, and each hold is deleted. cab cannot prove a listed process has stopped.";

const holdNames = {
  writer: "Writer",
  ambiguity: "Ambiguity",
  archival: "Archival",
} as const;

/** One task hold as the listing and the receipt name it. Only cab's fixed hold reasons take `noun`. */
export const leftoverHoldText = (h: Hold, noun: TaskNoun) =>
  `${holdNames[h.hold]} hold: ${sayAgain(taskHoldReasons, h.reason, noun)}${h.workspaceEffects ? " (workspace effects unresolved)" : ""}`;

/** One leftover as the listing names it. */
export const leftoverItemText = (item: Item, noun: TaskNoun) =>
  item.kind === "request"
    ? `${item.status === "live" ? "Live" : "Unsettled"} request ${item.workId} (${item.profile}): ${sayAgain(taskHoldReasons, item.reason, noun)}`
    : leftoverHoldText(item, noun);
