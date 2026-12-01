import { shownProjectName } from "./tasks.js";
import type { TaskInboxItem } from "../../src/operator/contracts.js";
import { ResourceStatus } from "./components.js";
import type { useInboxTask } from "./inbox-detail.js";
import {
  assignmentChain,
  holdNotices,
  taskContext,
} from "./inbox-presentation.js";

/**
 * The selected request's task context: task, lead, requester, assignment chain, holds and
 * evidence. Built from the Inbox's one task read; before it lands, or when it fails, the request's
 * own facts and evidence links still show.
 */
export function InboxContext({
  item,
  task: resource,
  open,
}: {
  item: TaskInboxItem;
  task: ReturnType<typeof useInboxTask>;
  /** Still unresolved in the current queue; a recorded or resolved request has no next action. */
  open: boolean;
}) {
  const task = resource.state.data?.data,
    context = taskContext(task, item, open),
    chain = task ? assignmentChain(task, item.requestingAssignmentId) : [],
    holds = task
      ? holdNotices(
          task,
          // A review is not an approval, so its holds read as for an answer.
          item.kind === "question" || item.kind === "result-review"
            ? "answer"
            : "approve",
          item.kind === "approval" ? (item.interactionId ?? item.id) : null,
        )
      : [];
  return (
    <aside className="inbox-context" aria-label="Item context">
      <section>
        <h2>Item</h2>
        <a className="inbox-context-task" href={`/tasks/${item.taskId}`}>
          {item.taskTitle ?? "Unavailable item"}
        </a>
        <p className="muted">
          {[
            shownProjectName(
              item.projectId,
              item.projectName,
              "Unavailable project",
            ),
            context.source ?? "Source unavailable",
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
        {context.next && <p className="inbox-context-next">{context.next}</p>}
      </section>
      {resource.state.error && (
        <ResourceStatus
          state={resource.state}
          retry={resource.refresh}
          label="Item details"
        />
      )}
      <dl>
        <dt>Lead</dt>
        <dd>{context.lead}</dd>
        {item.message && (
          <>
            <dt>From</dt>
            <dd>
              {[item.message.sender ?? "Unavailable", item.message.source]
                .filter(Boolean)
                .join(" · ")}
            </dd>
          </>
        )}
        {item.requesterName && (
          <>
            <dt>Requester</dt>
            <dd>{item.requesterName}</dd>
          </>
        )}
        {/* An intervention has no requesting assignment, so no chain. */}
        {item.requestingAssignmentId && (!task || chain.length > 0) && (
          <>
            <dt>Chain</dt>
            <dd className="inbox-context-chain">
              {task ? chain.join(" → ") : "Unavailable"}
            </dd>
          </>
        )}
      </dl>
      {holds.length > 0 && (
        <section>
          <h3>Holds · {holds.length}</h3>
          {holds.map((hold) => (
            <p key={hold.id} className="inbox-context-hold">
              {hold.title}
              {hold.items.length > 0 && <span>{hold.items.join(", ")}</span>}
            </p>
          ))}
        </section>
      )}
      {(item.evidence || item.conversation) && (
        <section className="inbox-context-evidence">
          <h3>Evidence</h3>
          {item.evidence && <a href={item.evidence}>Item evidence</a>}
          {item.conversation && (
            <a href={item.conversation}>Requesting conversation</a>
          )}
        </section>
      )}
    </aside>
  );
}
