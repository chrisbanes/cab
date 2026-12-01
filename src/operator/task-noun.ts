/**
 * The operator's word for a task. The web interface says item (ADR-1039); the CLI, the API and
 * the text the service writes keep task. Copy shared by both takes the noun explicitly.
 */
export type TaskNoun = "task" | "item";

export const taskWords = (noun: TaskNoun) =>
  noun === "item"
    ? {
        task: "item",
        Task: "Item",
        tasks: "items",
        Tasks: "Items",
        aTask: "an item",
        ATask: "An item",
      }
    : {
        task: "task",
        Task: "Task",
        tasks: "tasks",
        Tasks: "Tasks",
        aTask: "a task",
        ATask: "A task",
      };

/**
 * Says a sentence the service wrote with task again with `noun`, when it is exactly one of the
 * table's task sentences; any other text, which may be another writer's, is kept as written.
 */
export function sayAgain<K extends string>(
  table: (noun: TaskNoun) => Record<K, string>,
  text: string,
  noun: TaskNoun,
): string {
  const written = table("task");
  const key = (Object.keys(written) as K[]).find((k) => written[k] === text);
  return key === undefined ? text : table(noun)[key];
}
