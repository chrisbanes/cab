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
