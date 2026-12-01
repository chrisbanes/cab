import { isBuiltInProject } from "../../src/core/project-names.js";
import {
  CircleQuestionMark,
  ClipboardCheck,
  Diamond,
  HardDrive,
  ServerOff,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import type {
  InboxItem,
  RuntimeInboxItem,
  TaskInboxItem,
  WorkspaceMaintenanceInboxItem,
} from "../../src/operator/contracts.js";
import { inboxSelectionHref } from "../../src/operator/attention.js";
import {
  itemTotal,
  requestActionLabel,
  requestKindLabel,
} from "./inbox-presentation.js";
export { requestActionLabel, requestKindLabel };
/** One symbol per request kind, shared by the Inbox rows, pinned problems and detail. */
export const requestKindIcons: Record<InboxItem["kind"], LucideIcon> = {
  question: CircleQuestionMark,
  approval: Diamond,
  intervention: TriangleAlert,
  runtime: ServerOff,
  "result-review": ClipboardCheck,
  "workspace-maintenance": HardDrive,
};
type Request =
  | Pick<
      TaskInboxItem,
      "id" | "kind" | "taskId" | "destination" | "requesterName" | "createdAt"
    >
  | Pick<RuntimeInboxItem, "id" | "kind" | "destination" | "createdAt">
  | Pick<
      WorkspaceMaintenanceInboxItem,
      "id" | "kind" | "destination" | "createdAt"
    >;
/**
 * A question or result review opens in the Inbox's own selection; other kinds go to their exact
 * destination, which for a runtime is its settings.
 */
export const requestHref = (item: Request) =>
  item.kind === "question" || item.kind === "result-review"
    ? inboxSelectionHref(item)
    : item.destination;
/** Who is responsible for an uncertain execution: only an intervention request names that. */
export const interventionRequester = (
  items: readonly (
    | Pick<TaskInboxItem, "taskId" | "kind" | "requesterName">
    | Pick<RuntimeInboxItem, "kind">
    | Pick<WorkspaceMaintenanceInboxItem, "kind">
  )[],
  taskId: string,
) => {
  const found = items.find(
    (i) => i.kind === "intervention" && "taskId" in i && i.taskId === taskId,
  );
  return found && "requesterName" in found ? found.requesterName : null;
};
/** A count is a total only when the whole Inbox was read and the last read succeeded. */
export function inboxSummaryOf(state: {
  data: {
    complete: boolean;
    unavailable: boolean;
    items: readonly (
      | Pick<TaskInboxItem, "id" | "kind" | "projectId" | "taskId">
      | Pick<RuntimeInboxItem, "id" | "kind">
      | Pick<WorkspaceMaintenanceInboxItem, "id" | "kind">
    )[];
  } | null;
  error: string | null;
}) {
  return state.data?.complete && !state.data.unavailable && !state.error
    ? {
        // One per item, as Needs you lists them, plus each problem without one.
        count: itemTotal(state.data.items),
        // A runtime or maintenance item, or one in the built-in project, adds no project.
        projects: new Set(
          state.data.items.flatMap((item) =>
            "projectId" in item && !isBuiltInProject(item.projectId)
              ? [item.projectId]
              : [],
          ),
        ).size,
      }
    : null;
}
