import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  type AssistantDecision,
  assistantApiVersion,
  assistantRepositoryTaskCreateSchema,
  assistantRepositoryTaskUpdateSchema,
  outsideSourceAsSentSchema,
} from "./contracts.js";
import {
  addRepositoryTask,
  askDecision,
  OutsideClientError,
  listDecisions,
  listRepositoryTasks,
  mayRepositoryTask,
  type OutsideConnection,
  outsideAsk,
  outsideNotice,
  readNextCheckIn,
  updateDecision,
  updateRepositoryTask,
  waitForDecision,
  withdrawDecision,
} from "./outside-client.js";
import { skillSource } from "./connect.js";
import { evidenceSchema } from "./questions.js";

/** How long `cab_wait` waits by default: under Codex's 60-second default tool timeout. */
const defaultWaitSeconds = 50;
/** How many of a task's latest changes `cab_list_tasks` returns. */
const listedHistory = 10;

const text = (value: string, isError = false) => ({
  content: [{ type: "text" as const, text: value }],
  ...(isError ? { isError } : {}),
});

/** A decision as an agent sees it: without `taskId`, cab's own task ID, which no tool accepts. */
const forAgent = ({ taskId: _, ...decision }: AssistantDecision) => decision;

/** The result of a tool that returns one decision. */
const decisionResult = (decision: AssistantDecision) =>
  text(
    JSON.stringify({
      apiVersion: assistantApiVersion,
      decision: forAgent(decision),
    }),
  );

/** What a decision asks, as `cab_ask` and `cab_update` take it. */
const contentFields = {
  question: z
    .string()
    .describe("The headline: one line, at most 120 characters, no identifiers"),
  context: z
    .string()
    .optional()
    .describe("The detail the operator needs to decide"),
  options: z
    .array(
      z.object({
        label: z.string().describe("A short label, at most 80 characters"),
        effect: z.string().describe("What choosing this option causes"),
      }),
    )
    .optional()
    .describe("Choices; without them the operator answers in free text"),
  recommended: z
    .string()
    .optional()
    .describe("The label of the option you recommend"),
  approvesMerge: z
    .string()
    .optional()
    .describe(
      "Asking to merge a repository task: the label of the one option that approves it. " +
        "cab_may_i allows the merge only when the operator picks exactly that option and types nothing",
    ),
  deadline: z
    .string()
    .optional()
    .describe("When the decision is due: ISO 8601 with a UTC offset"),
  preparationMinutes: z
    .number()
    .int()
    .optional()
    .describe(
      "How long before the deadline the operator needs to act (0 to 10080)",
    ),
  expiresAt: z
    .string()
    .optional()
    .describe(
      "When the decision stops mattering: ISO 8601 with a UTC offset, later than now and no earlier than deadline. From then it reads withdrawn",
    ),
  evidence: evidenceSchema
    .optional()
    .describe(
      "What you checked before asking, at most 8 items shown with the decision: " +
        '{kind:"fact",label,value,status?:ok|warn|fail,checkedAt?} or {kind:"source",label,url?,quote?}. ' +
        "Display text only; cab fetches nothing. Never put secrets in it.",
    ),
  stopped: z
    .string()
    .optional()
    .describe(
      "Only when you cannot continue at all without the answer: why, in one line of at most 200 characters. " +
        "Never claim a block you do not have. Shown as your words; it orders Today and never makes an alert more urgent",
    ),
  holdsUp: z
    .array(z.string())
    .optional()
    .describe(
      "Named work that waits on the answer: 1 to 5 items, each one line of at most 120 characters. " +
        "Leave it out when nothing does. Shown as your words; it orders Today and never makes an alert more urgent",
    ),
};

/** Where a new decision or Notice goes, and how a retry is keyed. */
const placeFields = {
  subject: z
    .string()
    .optional()
    .describe(
      "Groups this with what this credential last sent under the same subject; never shown",
    ),
  threadId: z.string().optional().describe("A thread to put it in"),
  commandId: z
    .string()
    .optional()
    .describe(
      "A UUID keying the request; resend the same one, with the same fields, to retry it",
    ),
  source: outsideSourceAsSentSchema
    .optional()
    .describe(
      'Where you are asking from, so the operator can open it: {app:"t3",environmentId,threadId}, ' +
        '{app:"github",url} or {app:"web",url,replyWebhook?}. URLs are https: (web also loopback http:). ' +
        "This server's credential must allow the app.",
    ),
};

const taskShape = assistantRepositoryTaskCreateSchema.shape;
const taskChanges = assistantRepositoryTaskUpdateSchema.shape;
const taskWords = {
  title: "What the task is: one line of at most 200 characters",
  stage:
    "queued (up next), planning, working, reviewing, merging, stopped (it cannot go on), held (do not start it), done or cancelled",
  note: "Where it stands now, in one line of at most 300 characters. Never put secrets in it",
  issue: "Its GitHub issue number",
  pr: "Its pull request number. cab reads from GitHub whether it has merged",
  waitsFor: "The ids of the tasks in this repository it waits for",
  files:
    "The files it expects to change, so tasks that would clash don't run together",
  thread: "The id of the T3 thread working the task",
};

/** The agent's own thread, for a client that does not pass T3 Code's environment on. */
const yourThreadField = {
  yourThread: taskShape.caller.describe(
    "The id of the T3 thread you run in. Needed only when cab_list_tasks returns yourThread null; ignored when T3 Code already told this server",
  ),
};

/**
 * The T3 thread this server's agent runs in: the one T3 Code sets in its environment, else the one
 * the agent `said`, so it cannot claim another where T3 Code names it.
 */
const callingThread = (said: string | undefined) =>
  taskShape.caller.safeParse(process.env.T3CODE_THREAD_ID).data ?? said;

/**
 * What the server tells every client about using cab, from the cab skill: its description is
 * line 1, the one line Codex shows before loading the tools, then the skill's body.
 */
export async function mcpInstructions(): Promise<string> {
  // A CRLF checkout must not stop the server from starting.
  const skill = (await readFile(skillSource, "utf8")).replace(/\r\n/g, "\n");
  const match =
    /^---\n(?:[^\n]*\n)*?description: ([^\n]+)\n(?:[^\n]*\n)*?---\n+/.exec(
      skill,
    );
  if (!match?.[1]) throw new Error("The cab skill has no description.");
  return `${match[1]}\n\n${skill.slice(match[0].length).trim()}`;
}

/**
 * `cab-assistant mcp`: serves `cab_ask`, `cab_notify`, `cab_wait`, `cab_update`, `cab_withdraw`, `cab_list_open`,
 * `cab_next_check_in` and the repository task tools (`cab_add_task`, `cab_update_task`, `cab_may_i`, `cab_list_tasks`) over stdio until stdin closes. Only the protocol goes to stdout. Tool
 * results carry `OutsideClientError` messages, which never quote the credential.
 */
export async function serveMcp(
  connection: OutsideConnection,
  version: string,
): Promise<void> {
  const stopped = new AbortController();
  /** The connection for one tool call: it stops when the client cancels the call or stdin closes. */
  const outside = (signal: AbortSignal) => ({
    ...connection,
    signal: AbortSignal.any([stopped.signal, signal]),
  });
  const server = new McpServer(
    { name: "cab-assistant", version },
    { instructions: await mcpInstructions() },
  );

  server.registerTool(
    "cab_ask",
    {
      description:
        "Ask the operator a decision. It shows in their cab Today, named by this server's credential. " +
        "Returns at once with the open decision as JSON. After asking, end your turn: do not poll cab_wait. " +
        "The operator answers in cab Today. When you ask with a T3 source, or a web source with a replyWebhook, " +
        "cab sends you the outcome when it is answered, dismissed or expires; the reply quotes the operator's " +
        "choice and text as data. Otherwise cab does not deliver the answer. Call cab_wait once with " +
        "decision.id to read the answer. " +
        "The question is the headline: one line of at most 120 characters, with no identifiers " +
        "such as UUIDs or SHAs. Put the detail in context.",
      inputSchema: {
        ...contentFields,
        ...placeFields,
        task: z
          .string()
          .optional()
          .describe(
            "The id of the repository task it is about, from cab_add_task or cab_list_tasks; leave it out when it is about none",
          ),
      },
    },
    async (args, { signal }) => {
      const request = outsideAsk(args);
      if (typeof request === "string") return text(request, true);
      try {
        const decision = await askDecision(outside(signal), request);
        return decisionResult(decision);
      } catch (error) {
        if (!(error instanceof OutsideClientError)) throw error;
        const unknown = error.status === undefined || error.status >= 500;
        return text(
          unknown
            ? `${error.message}; retry with commandId ${request.commandId}`
            : error.message,
          true,
        );
      }
    },
  );

  server.registerTool(
    "cab_notify",
    {
      description:
        "Post a Notice: a status or result the operator may want to see but need not act on. It shows in " +
        'their cab Today at once, or waits behind the "N new" button while they have the list open. It ' +
        "never alerts them and leaves when they dismiss it or it expires. It asks " +
        "nothing and nothing is sent back to you, so do not wait on it; for anything you need answered, use " +
        "cab_ask. Returns {apiVersion, decision} as JSON, decision.kind being notice. To change an open one, " +
        "call this again with its decisionId and the whole Notice, rather than posting a second; cab_withdraw " +
        "takes one back.",
      // Strict, so a question's own fields (options, deadline) are refused rather than dropped.
      inputSchema: z.strictObject({
        notice: z
          .string()
          .describe(
            "The headline: one line, at most 120 characters, no identifiers",
          ),
        context: z.string().optional().describe("The detail, if any"),
        evidence: contentFields.evidence,
        expiresAt: z
          .string()
          .optional()
          .describe(
            "When it leaves Today: ISO 8601 with a UTC offset, later than now and at most 7 days ahead; 24 hours from now by default",
          ),
        decisionId: z
          .string()
          .optional()
          .describe(
            "decision.id of an open Notice you posted, to replace its content in place. What you leave out is cleared; its thread, subject and source stay, so leave those out",
          ),
        ...placeFields,
        source: placeFields.source.describe(
          "Where you are posting from, as cab_ask takes it, but without replyWebhook: a Notice sends no reply",
        ),
      }),
    },
    async ({ decisionId, ...args }, { signal }) => {
      const kept = (["threadId", "subject", "source"] as const).find(
        (field) => args[field] !== undefined,
      );
      if (decisionId !== undefined && kept)
        return text(
          `An update keeps the Notice's ${kept}: leave it out, or leave out decisionId to post a new Notice`,
          true,
        );
      const request = outsideNotice(args);
      try {
        const decision =
          decisionId === undefined
            ? await askDecision(outside(signal), request)
            : await updateDecision(outside(signal), decisionId, request);
        return decisionResult(decision);
      } catch (error) {
        if (!(error instanceof OutsideClientError)) throw error;
        const unknown = error.status === undefined || error.status >= 500;
        return text(
          unknown
            ? `${error.message}; retry with commandId ${request.commandId}`
            : error.message,
          true,
        );
      }
    },
  );

  server.registerTool(
    "cab_wait",
    {
      description:
        `Wait for a decision cab_ask asked until the operator settles it, or until timeoutSeconds ` +
        `(default ${defaultWaitSeconds}) pass. For scripts and answers expected within the call; ` +
        "an agent should end its turn after cab_ask instead of looping here. " +
        "Returns {apiVersion, decision, timedOut} as JSON. " +
        "decision.status is answered, dismissed or withdrawn once settled; the answer is in " +
        "decision.answers.answer. When timedOut is true it is still open; a script calls cab_wait again.",
      inputSchema: {
        id: z.string().describe("decision.id from cab_ask"),
        timeoutSeconds: z
          .number()
          .positive()
          .max(3600)
          .optional()
          .describe(
            `How long to wait, at most 3600; default ${defaultWaitSeconds}. Keep it under your tool-call timeout.`,
          ),
      },
    },
    async ({ id, timeoutSeconds = defaultWaitSeconds }, { signal }) => {
      try {
        const { decision, timedOut } = await waitForDecision(
          outside(signal),
          id,
          {
            timeoutMs: timeoutSeconds * 1000,
          },
        );
        const result = JSON.stringify({
          apiVersion: assistantApiVersion,
          decision: decision && forAgent(decision),
          timedOut,
        });
        return text(
          timedOut
            ? `${result}\n${decision ? `Decision ${id} is still open` : `Could not read decision ${id} in time`}: call cab_wait again with this id.`
            : result,
        );
      } catch (error) {
        if (!(error instanceof OutsideClientError)) throw error;
        return text(error.message, true);
      }
    },
  );

  server.registerTool(
    "cab_update",
    {
      description:
        "Update a decision cab_ask asked that is still open, when what you asked has changed: its card in the " +
        "operator's Today shows the new content in place, instead of a second card. Send the whole question again: " +
        "these fields replace the old ones, and one you leave out is cleared, deadline and expiresAt included. The " +
        "thread, subject and source stay. Returns {apiVersion, decision} as JSON. A decision already answered, " +
        "dismissed, withdrawn or expired is refused: ask a new one with cab_ask. For a Notice, call cab_notify " +
        "with its decisionId instead.",
      inputSchema: {
        decisionId: z.string().describe("decision.id from cab_ask"),
        ...contentFields,
        commandId: z
          .string()
          .optional()
          .describe(
            "A UUID keying the request; resend the same one, with the same fields, to retry it",
          ),
      },
    },
    async ({ decisionId, ...args }, { signal }) => {
      const request = outsideAsk(args);
      if (typeof request === "string") return text(request, true);
      try {
        const decision = await updateDecision(
          outside(signal),
          decisionId,
          request,
        );
        return decisionResult(decision);
      } catch (error) {
        if (!(error instanceof OutsideClientError)) throw error;
        const unknown = error.status === undefined || error.status >= 500;
        return text(
          unknown
            ? `${error.message}; retry with commandId ${request.commandId}`
            : error.message,
          true,
        );
      }
    },
  );

  server.registerTool(
    "cab_withdraw",
    {
      description:
        "Withdraw a decision cab_ask asked, or a Notice cab_notify posted, that no longer matters, so it leaves the operator's Today. " +
        "Returns {apiVersion, decision} as JSON. A decision already answered, dismissed or withdrawn " +
        "comes back as it stands: check decision.status, since the operator may have answered first.",
      inputSchema: {
        decisionId: z
          .string()
          .describe("decision.id from cab_ask or cab_notify"),
        reason: z
          .string()
          .optional()
          .describe(
            "Why, in one line of at most 200 characters, shown to the operator. Never put secrets in it.",
          ),
        commandId: z
          .string()
          .optional()
          .describe(
            "A UUID keying the request; resend the same one, with the same fields, to retry it",
          ),
      },
    },
    async ({ decisionId, reason, commandId = randomUUID() }, { signal }) => {
      try {
        const decision = await withdrawDecision(outside(signal), decisionId, {
          commandId,
          reason,
        });
        return decisionResult(decision);
      } catch (error) {
        if (!(error instanceof OutsideClientError)) throw error;
        const unknown = error.status === undefined || error.status >= 500;
        return text(
          unknown
            ? `${error.message}; retry with commandId ${commandId}`
            : error.message,
          true,
        );
      }
    },
  );

  server.registerTool(
    "cab_list_open",
    {
      description:
        "List the decisions this server's credential asked that are still open (snoozed ones included), " +
        "and the Notices it posted (kind notice), newest first, for example after a restart to find ones to wait on, update or withdraw. Returns " +
        "{apiVersion, decisions, hasMore} as JSON; hasMore is true when more matched than limit.",
      inputSchema: {
        subject: z
          .string()
          .optional()
          .describe("Only decisions asked with this subject"),
        threadId: z
          .string()
          .optional()
          .describe("Only decisions in this thread"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("At most this many, 1 to 100; default 50"),
        includeSettled: z
          .boolean()
          .optional()
          .describe(
            "Also list answered, dismissed and withdrawn decisions; default false",
          ),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ includeSettled, ...filter }, { signal }) => {
      try {
        const listed = await listDecisions(outside(signal), {
          ...filter,
          ...(includeSettled ? { status: "all" } : {}),
        });
        return text(
          JSON.stringify({
            ...listed,
            decisions: listed.decisions.map(forAgent),
          }),
        );
      } catch (error) {
        if (!(error instanceof OutsideClientError)) throw error;
        return text(error.message, true);
      }
    },
  );

  server.registerTool(
    "cab_next_check_in",
    {
      description:
        "When the operator next checks in, so you can time a question or know how long an answer may take. " +
        "Returns {apiVersion, nextCheckInAt} as JSON: nextCheckInAt is epoch milliseconds, or null when " +
        "the operator has set no check-in windows. Nothing else of their Today is returned.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async (_args, { signal }) => {
      try {
        const nextCheckInAt = await readNextCheckIn(outside(signal));
        return text(
          JSON.stringify({ apiVersion: assistantApiVersion, nextCheckInAt }),
        );
      } catch (error) {
        if (!(error instanceof OutsideClientError)) throw error;
        return text(error.message, true);
      }
    },
  );

  server.registerTool(
    "cab_add_task",
    {
      description:
        "Add a task to a repository the operator added to cab, so it shows in their Today. cab keeps the record and " +
        "runs nothing. Returns {apiVersion, task} as JSON; keep task.id. Check cab_list_tasks first: the task may be there already.",
      inputSchema: z.strictObject({
        repository: taskShape.repository.describe(
          "The repository's GitHub name, owner/repo",
        ),
        title: taskShape.title.describe(taskWords.title),
        stage: taskShape.stage.describe(
          `${taskWords.stage}; queued by default`,
        ),
        note: taskShape.note.describe(taskWords.note),
        issue: taskShape.issue.describe(taskWords.issue),
        pr: taskShape.pr.describe(taskWords.pr),
        waitsFor: taskShape.waitsFor.describe(taskWords.waitsFor),
        files: taskShape.files.describe(taskWords.files),
        thread: taskShape.thread.describe(
          `${taskWords.thread}. Left out, a task under way takes the T3 thread you run in, unless that is the repository's lead`,
        ),
        ...yourThreadField,
        commandId: z
          .string()
          .optional()
          .describe(
            "A UUID keying the request; resend the same one, with the same fields, to retry it",
          ),
      }),
    },
    async ({ commandId = randomUUID(), yourThread, ...task }, { signal }) => {
      try {
        const added = await addRepositoryTask(outside(signal), {
          ...task,
          commandId,
          caller: callingThread(yourThread),
        });
        return text(
          JSON.stringify({ apiVersion: assistantApiVersion, task: added }),
        );
      } catch (error) {
        if (!(error instanceof OutsideClientError)) throw error;
        const unknown = error.status === undefined || error.status >= 500;
        return text(
          unknown
            ? `${error.message}; retry with commandId ${commandId}`
            : error.message,
          true,
        );
      }
    },
  );

  server.registerTool(
    "cab_update_task",
    {
      description:
        "Change a repository task: send only what changed, null to clear a field. Update it as the work moves on, " +
        "whoever does it; the last update wins. When you can't tell whether one was recorded, read the task again before you repeat it. Returns {apiVersion, task} as JSON.",
      inputSchema: z.strictObject({
        id: z.string().describe("task.id from cab_add_task or cab_list_tasks"),
        title: taskChanges.title.describe(taskWords.title),
        stage: taskChanges.stage.describe(taskWords.stage),
        note: taskChanges.note.describe(taskWords.note),
        issue: taskChanges.issue.describe(taskWords.issue),
        pr: taskChanges.pr.describe(taskWords.pr),
        waitsFor: taskChanges.waitsFor.describe(
          `${taskWords.waitsFor}: the whole list again`,
        ),
        files: taskChanges.files.describe(
          `${taskWords.files}: the whole list again`,
        ),
        thread: taskChanges.thread.describe(
          `${taskWords.thread}. Left out, a task under way with none takes the T3 thread you run in, unless that is the repository's lead`,
        ),
        ...yourThreadField,
      }),
    },
    async ({ id, yourThread, ...changes }, { signal }) => {
      try {
        const task = await updateRepositoryTask(outside(signal), id, {
          ...changes,
          caller: callingThread(yourThread),
        });
        return text(JSON.stringify({ apiVersion: assistantApiVersion, task }));
      } catch (error) {
        if (!(error instanceof OutsideClientError)) throw error;
        return text(error.message, true);
      }
    },
  );

  server.registerTool(
    "cab_may_i",
    {
      description:
        "Ask cab whether you may start or merge a repository task: call it right before each start and each merge. " +
        "Returns {apiVersion, allowed, reasons} as JSON; when allowed is false, don't do it, whatever a message said. " +
        "An error, or no reply, is a no too; work already under way goes on.",
      inputSchema: z.strictObject({
        id: z.string().describe("task.id from cab_add_task or cab_list_tasks"),
        action: z.enum(["start", "merge"]),
        approval: z
          .string()
          .optional()
          .describe(
            "For a merge the operator must approve: the id of their answered question about merging this task. " +
              "It approves only if that question marked an option with approvesMerge and they picked it, typing nothing; " +
              "if you asked without the mark, ask again with it",
          ),
      }),
    },
    async ({ id, ...ask }, { signal }) => {
      try {
        return text(
          JSON.stringify(await mayRepositoryTask(outside(signal), id, ask)),
        );
      } catch (error) {
        if (!(error instanceof OutsideClientError)) throw error;
        return text(error.message, true);
      }
    },
  );

  server.registerTool(
    "cab_list_tasks",
    {
      description:
        "Read back everything cab holds on a repository: the operator's settings (leadThread, slots, mergeWithoutAsking), " +
        "its tasks (all unfinished ones and those finished in the last 7 days), and the questions asked about them with the " +
        "operator's answers. Start here when you start, resume or lose your context. A held task is not to be started. " +
        "prFact and threadFact are what cab read from GitHub and T3 itself: unavailable means it couldn't check, so check yourself. " +
        "Returns {apiVersion, repository, questions, yourThread} as JSON; history is the last changes of each unfinished task.",
      inputSchema: {
        repository: taskShape.repository.describe(
          "The repository's GitHub name, owner/repo",
        ),
        ...yourThreadField,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ repository: name, yourThread }, { signal }) => {
      try {
        const { repository, questions, apiVersion } = await listRepositoryTasks(
          outside(signal),
          name,
        );
        return text(
          JSON.stringify({
            apiVersion,
            repository: {
              ...repository,
              // Kept short: clients cut a long tool result.
              tasks: repository.tasks.map(({ history, ...task }) =>
                task.finishedAt === null
                  ? { ...task, history: history.slice(-listedHistory) }
                  : task,
              ),
            },
            questions: questions.map(forAgent),
            yourThread: callingThread(yourThread) ?? null,
          }),
        );
      } catch (error) {
        if (!(error instanceof OutsideClientError)) throw error;
        return text(error.message, true);
      }
    },
  );

  const closed = new Promise<void>((done) => {
    process.stdin.once("end", done);
    process.stdin.once("close", done);
  });
  await server.connect(new StdioServerTransport());
  await closed;
  stopped.abort();
  await server.close();
}
