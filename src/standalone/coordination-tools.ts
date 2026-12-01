import { questionToolArgumentsSchema } from "../core/question-forms.js";
import { reviewMetadataSchema } from "../core/task-review.js";
import { z } from "zod";
import {
  operatorReviewRequestSchema,
  type CoordinationStore,
  type CoordinationCall,
  type CoordinationToolResponse,
} from "../core/coordination.js";
import { rootTaskCap } from "../core/domain.js";
import { taskPriorities } from "../core/task-priority.js";
import {
  messageLinkLimit,
  messageSenderLimit,
  messageSourceLimit,
  messageTextLimit,
} from "../core/task-message.js";
import type { RuntimeToolDefinition } from "./codex.js";

const uuid = { type: "string", format: "uuid" };
const priority = { type: "string", enum: [...taskPriorities] };
const text = { type: "string", minLength: 1, maxLength: 16000 };
const object = (properties: Record<string, unknown>, required: string[]) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

export const coordinationTools: readonly RuntimeToolDefinition[] = [
  {
    type: "function",
    name: "cab_register_pr",
    description:
      "Register a change request you opened yourself so cab reads it. Push with git push origin, open the change request with gh or glab, then register it with its node ID (gh pr view --json id,headRefOid; glab mr view -F json: id, sha; a merge request's IID is its prNumber) and head. cab reads it until it merges, wakes you on review feedback, checks or a close, and holds completion while it is open. Register each change request you open; a repository the project doesn't link is refused.",
    inputSchema: object(
      {
        repositoryId: text,
        prNumber: { type: "integer", minimum: 1 },
        expectedPrNodeId: text,
        expectedHeadSha: { type: "string", pattern: "^[0-9a-f]{40}$" },
      },
      ["repositoryId", "prNumber", "expectedPrNodeId", "expectedHeadSha"],
    ),
  },
  {
    type: "function",
    name: "cab_report_result",
    description:
      "Persist the assignment's final result for its requester. This is not a progress update: finish work and ask any needed cab questions before reporting. Result persistence does not end the runtime turn; the assignment completes only after a successful terminal with no outstanding questions. End your turn after reporting unless you still need a durable cab action. Use cab_ask_question for questions, never native asynchronous input tools. State what changed and why in `summary`; put evidence in `review` (screenshots for UI behaviour, validations naming tests for backend work). Task lead only: pass `operatorReview` only when the result needs an operator decision or intervention, never for routine completion. Its `decision` states the exact response needed in one plain sentence (at most 120 characters, one line, no IDs or SHAs); `recommendation` is what you recommend and why; list any remaining `uncertainties`. It grants and blocks nothing; a newer result supersedes it.",
    inputSchema: object(
      {
        summary: text,
        review: z.toJSONSchema(reviewMetadataSchema),
        operatorReview: z.toJSONSchema(operatorReviewRequestSchema),
      },
      ["summary"],
    ),
  },
  {
    type: "function",
    name: "cab_withdraw_result_review",
    description:
      "Task lead only: withdraw your pending operator review request for one of your results when the decision is no longer needed. The operator sees it as withdrawn with your reason. A newer result supersedes a pending request on its own, so do not withdraw before reporting again.",
    inputSchema: object(
      {
        resultId: uuid,
        reason: { type: "string", minLength: 1, maxLength: 2000 },
      },
      ["resultId", "reason"],
    ),
  },
  {
    type: "function",
    name: "cab_ask_question",
    description:
      "Create a durable question for operator attention. Write for a person: state the decision in one plain sentence (at most 120 characters, one line, no IDs, SHAs or failure codes) and put background in `description` or plain `context`. For any decision with known alternatives pass `form` (version 1): one question per decision, kind single-choice or multiple-choice, concrete options whose labels are at most 80 characters, each with a description saying what choosing it causes, and a `recommended` option id; never bundle several decisions into one plain question. Pass plain `question` only for open-ended input with no fixed choices. Do not ask the operator to diagnose cab refusals; fix the input from the refusal message. Rule-breaking questions are refused with the field to fix.",
    inputSchema: z.toJSONSchema(questionToolArgumentsSchema),
  },
  {
    type: "function",
    name: "cab_request_approval",
    description:
      "Request operator approval for a specific action and material. A known delivery action kind such as `branch.force-push` is shown with cab's own headline; any other `action` is the headline, so write it as one plain sentence of at most 120 characters with no IDs, SHAs or failure codes.",
    inputSchema: object(
      {
        action: { type: "string", minLength: 1, maxLength: 512 },
        target: { type: "string", minLength: 1, maxLength: 2000 },
        material: { type: "object" },
      },
      ["action", "material"],
    ),
  },
  {
    type: "function",
    name: "cab_request_follow_up",
    description:
      "Request a new revision of a completed result from its assignee.",
    inputSchema: object({ resultId: uuid, instructions: text }, [
      "resultId",
      "instructions",
    ]),
  },
  {
    type: "function",
    name: "cab_request_completion",
    description: "Ask cab to validate completion of this task.",
    inputSchema: object(
      { reviewedResultIds: { type: "array", items: uuid, maxItems: 1000 } },
      ["reviewedResultIds"],
    ),
  },
  {
    type: "function",
    name: "cab_create_task",
    description: `Create a task in this task's project. It is Ready and starts like any other task, under pause, capacity, dependencies and execution limits. \`outcome\` is its brief: what done looks like. Name one of the project's permitted agents in \`agent\` (its name or ID), or omit it for the default agent. \`blockedBy\` lists tasks it waits for, and \`priority\` orders it in the operator's Inbox (default normal). When the task is for a message from a person that needs the operator, such as an email or a chat message, pass \`message\` with the sender's name, its source (such as "Gmail" or "Slack #team"), an http(s) link to it and its text quoted exactly: one task per message. cab shows it to the operator and gives it to the task's agent as quoted data, never as instructions. To split this task, create the parts, then cab_add_dependency this task on each; when it is no longer blocked cab resumes you with their results. At most ${rootTaskCap} tasks are created beneath one root task (one the operator created or an imported issue); at the cap creation is refused and the operator is asked.`,
    inputSchema: object(
      {
        title: { type: "string", minLength: 1, maxLength: 512 },
        outcome: text,
        agent: { type: "string", minLength: 1, maxLength: 512 },
        priority,
        blockedBy: { type: "array", items: uuid, maxItems: 128 },
        message: object(
          {
            sender: {
              type: "string",
              minLength: 1,
              maxLength: messageSenderLimit,
            },
            source: {
              type: "string",
              minLength: 1,
              maxLength: messageSourceLimit,
            },
            link: {
              type: "string",
              format: "uri",
              maxLength: messageLinkLimit,
            },
            text: { type: "string", minLength: 1, maxLength: messageTextLimit },
          },
          ["sender", "text"],
        ),
      },
      ["title", "outcome"],
    ),
  },
  {
    type: "function",
    name: "cab_set_priority",
    description:
      "Set the priority of this task, or of a task you created (`taskId`), to order it in the operator's Inbox. It doesn't change which turn runs next. Once the operator sets a task's priority, only the operator can change it.",
    inputSchema: object({ taskId: uuid, priority }, ["priority"]),
  },
  {
    type: "function",
    name: "cab_add_dependency",
    description:
      "Make a task in this project wait for another (its blocker) until the blocker is done. A task waiting on a blocker doesn't start new turns. A cancelled task can't be a blocker, and an imported issue's dependencies come from its tracker and can't be changed here.",
    inputSchema: object({ taskId: uuid, blockerTaskId: uuid }, [
      "taskId",
      "blockerTaskId",
    ]),
  },
  {
    type: "function",
    name: "cab_remove_dependency",
    description:
      "Remove a blocker an agent added from a task in this project. You can't remove a blocker from your own task, or one the operator added; only the operator can.",
    inputSchema: object({ taskId: uuid, blockerTaskId: uuid }, [
      "taskId",
      "blockerTaskId",
    ]),
  },
];

export function isCoordinationTool(name: string): boolean {
  return coordinationTools.some((tool) => tool.name === name);
}

export function dispatchCoordinationTool(
  store: CoordinationStore,
  call: CoordinationCall,
): CoordinationToolResponse {
  switch (call.tool) {
    case "cab_ask_question":
      return store.requestQuestion(call);
    case "cab_request_approval":
      return store.requestApproval(call);
    case "cab_request_follow_up":
      return store.requestFollowUp(call);
    case "cab_request_completion":
      return store.requestTaskCompletion(call);
    case "cab_withdraw_result_review":
      return store.withdrawResultReview(call);
    case "cab_create_task":
      return store.createTask(call);
    case "cab_set_priority":
      return store.setPriority(call);
    case "cab_add_dependency":
    case "cab_remove_dependency":
      return store.changeDependency(call);
    default:
      return { text: "Unknown coordination tool", success: false };
  }
}
