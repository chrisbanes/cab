import { z } from "zod";
import { type McpClient, mcpClients } from "./mcp-setup.js";
import {
  evidenceSchema,
  questionAnswersSchema,
  questionFormSchema,
  questionToolArgumentsSchema,
} from "./questions.js";

// SQLite stores ill-formed UTF-16 as U+FFFD, so two such keys or texts would become one.
export const wellFormed = z
  .string()
  // A lone surrogate is its own code point under the u flag; a pair is not.
  .refine((s) => !/\p{Cs}/u.test(s), "contains ill-formed Unicode");

/** `cab_report_check_failed`: why a watch run could not make its check; one plain line. */
export const reportCheckFailedToolArgumentsSchema = z
  .object({
    reason: wellFormed
      .min(1)
      .max(200)
      .refine((s) => !/[\r\n\u2028\u2029]/.test(s), "must be one line")
      .refine((s) => s.trim().length > 0, "must not be blank"),
  })
  .strict();

/** The longest standing instruction an agent may ask for, after trimming. */
export const standingInstructionLimit = 2000;

/** `cab_ask_standing_instruction`: the instruction the agent asks the operator to give. */
export const askStandingInstructionToolArgumentsSchema = z
  .object({
    text: wellFormed
      .min(1)
      // Checked again after trimming; surrounding space is never stored.
      .max(16000)
      .refine((s) => s.trim().length > 0, "must not be blank")
      .refine(
        (s) => s.trim().length <= standingInstructionLimit,
        `must be at most ${standingInstructionLimit} characters`,
      ),
  })
  .strict();

/** `cab_list_standing_instructions` takes no arguments. */
export const listStandingInstructionsToolArgumentsSchema = z
  .object({})
  .strict();

/** A run's created task's title and brief, as `cab_create_task` and `cab_file_finding` take them. */
export const titleSchema = wellFormed.min(1).max(512);
export const briefSchema = wellFormed.min(1).max(16000);

/** Assistant API v1 (docs/design/assistant-api.md): subject threads, shared by the service and clients. */
export const assistantApiVersion = 1;
export const assistantApiPrefix = "/api/assistant/v1";
/** The task outcome limit, which carries the message text unchanged. */
export const assistantMessageLimit = 16000;

/** The longest message text a read shows; a longer redacted text is withheld. */
export const assistantTextLimit = 65536;

const uuid = z.string().uuid();
const timestamp = z.number().int().nonnegative().safe();

/** Status of a run, from its execution state; `waiting` is held for a person or a limit. */
export const assistantRunStatusSchema = z.enum([
  "queued",
  "running",
  "waiting",
  "done",
  "failed",
]);
/** Status of a task: its own state while closed, otherwise from its runs and admission. */
export const assistantTaskStatusSchema = z.enum([
  "queued",
  "running",
  "waiting",
  "done",
  "failed",
  "cancelled",
]);
export type AssistantTaskStatus = z.infer<typeof assistantTaskStatusSchema>;

/** A next step an agent offered with its reply; label and prompt are the agent's text. */
export const assistantNextStepSchema = z
  .object({
    id: uuid,
    label: z.string().min(1).max(80),
    prompt: z.string().min(1).max(4000),
  })
  .strict();
export type AssistantNextStep = z.infer<typeof assistantNextStepSchema>;

export const assistantMessageSchema = z
  .object({
    id: uuid,
    author: z.enum(["operator", "agent"]),
    /** Redacted at read time; null when it cannot be shown safely or exceeds the limit. */
    text: z.string().max(assistantTextLimit).nullable(),
    createdAt: timestamp,
    taskId: uuid,
    runId: z.string().min(1).max(512).nullable(),
    /** An agent reply's next steps while they are live; omitted otherwise and when none is shown safely. */
    nextSteps: z.array(assistantNextStepSchema).min(1).max(3).optional(),
    /** An operator message that chose a next step: the prompt the agent wrote, or null when it cannot be shown safely. */
    chosenStep: z
      .object({ prompt: z.string().min(1).max(4000).nullable() })
      .strict()
      .optional(),
  })
  .strict();
export type AssistantMessage = z.infer<typeof assistantMessageSchema>;

/** A plain-http origin carries its traffic readable on the way, so only loopback may use one. */
export function loopback(url: URL): boolean {
  return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
}

/**
 * An `https:` URL, or a loopback `http:` one when `loopbackHttp` allows it, as its absolute
 * `href`: a form such as `https:host/path` would otherwise resolve against cab's own origin.
 */
export const secureUrl = (loopbackHttp: boolean) =>
  acceptedUrl(loopbackHttp)
    .transform((value) => new URL(value).href)
    // Again once canonical: percent-encoding can make it longer than what was sent.
    .pipe(z.string().max(2048));

/** What `secureUrl` accepts, left as given. */
const acceptedUrl = (loopbackHttp: boolean) =>
  wellFormed.max(2048).refine(
    (value) => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return (
        url.protocol === "https:" ||
        (loopbackHttp && url.protocol === "http:" && loopback(url))
      );
    },
    loopbackHttp
      ? "must be an https: URL, or http: on loopback"
      : "must be an https: URL",
  );

/** The apps an outside ask can name as its source; each credential lists those it may name. */
export const outsideAppSchema = z.enum(["t3", "github", "web"]);
export type OutsideApp = z.infer<typeof outsideAppSchema>;
// T3 ids are UUIDs or prefixed keys such as `mcp:launch:<hex>`, some holding `%3A` themselves.
// `.` and `..`, also percent-encoded, would walk a link's path instead of naming a thread.
const t3Id = z
  .string()
  .regex(/^[A-Za-z0-9._:%-]{1,256}$/)
  .refine((id) => !/^(?:\.|%2e){1,2}$/i.test(id), "must name a thread");
/** A T3 thread or environment id, as a repository's lead and an outside ask's source take it. */
export const t3IdSchema = t3Id;
/** Where an outside ask came from: the app and what cab needs to open it (and later reply). */
const sourceSchema = (url: typeof secureUrl | typeof acceptedUrl) =>
  z.discriminatedUnion("app", [
    z
      .object({ app: z.literal("t3"), environmentId: t3Id, threadId: t3Id })
      .strict(),
    z.object({ app: z.literal("github"), url: url(false) }).strict(),
    z
      .object({
        app: z.literal("web"),
        url: url(true),
        /** Stored for reply delivery; never returned. */
        replyWebhook: url(true).optional(),
      })
      .strict(),
  ]);
export const outsideSourceSchema = sourceSchema(secureUrl);
export type OutsideSource = z.infer<typeof outsideSourceSchema>;
/**
 * The same rules, leaving the source as given: a client forwards it so, and the service's secret
 * check sees what the agent sent before canonicalising it.
 */
export const outsideSourceAsSentSchema = sourceSchema(acceptedUrl);

/** One line an agent wrote, not blank, of at most `max` characters. */
const oneLine = (max: number) =>
  wellFormed
    .max(max)
    .refine((s) => !/[\r\n\u2028\u2029]/u.test(s), "Keep it to one line")
    .refine((s) => s.trim().length > 0, "must not be blank");
/**
 * What an outside asker says its question blocks: why it cannot continue, and what waits on the
 * answer. Kept as sent: trimming could cut a configured secret short of the secret check.
 */
export const stoppedSchema = oneLine(200);
export const holdsUpSchema = z.array(oneLine(120)).min(1).max(5);

/** Where a decision stands: open in Today, or disposed and kept as history. */
export const assistantDecisionStatusSchema = z.enum([
  "open",
  "answered",
  "dismissed",
  "withdrawn",
]);
export type AssistantDecisionStatus = z.infer<
  typeof assistantDecisionStatusSchema
>;

/**
 * A question a thread's task asked the operator. Its form carries the evidence (each question's
 * description) and each option's consequence (the option's description).
 */
export const assistantDecisionSchema = z
  .object({
    id: uuid,
    threadId: uuid,
    taskId: uuid,
    /** Opaque; changes whenever the decision is answered, dismissed or otherwise changed. */
    revision: z.number().int().positive().safe(),
    status: assistantDecisionStatusSchema,
    /** `notice`: a card an outside agent posted that asks nothing, so its form and answers are null. */
    kind: z.enum(["plain", "form", "native", "notice"]),
    /** Redacted at read time: the question (a Notice's headline), form and answers are null when they cannot be shown safely. */
    question: z.string().min(1).max(assistantTextLimit).nullable(),
    /** A Notice's detail; absent when it has none or is withheld, and for any other kind. */
    context: z.string().min(1).max(16000).optional(),
    form: questionFormSchema.nullable(),
    answers: questionAnswersSchema.nullable(),
    /** What the agent checked before asking; empty when it gave none or the decision is withheld. */
    evidence: evidenceSchema,
    /**
     * What its outside asker says the decision blocks: why it cannot continue, and what waits on
     * the answer. cab cannot check either; absent when not given or withheld, and on a Notice.
     */
    stopped: stoppedSchema.optional(),
    holdsUp: holdsUpSchema.optional(),
    /** The id of the option that approves the merge of its repository task; absent when none does or it is withheld. */
    approvesMerge: z.string().min(1).optional(),
    createdAt: timestamp,
    /** When its outside asker last updated it in place; absent until it does. */
    updatedAt: timestamp.optional(),
    disposedAt: timestamp.nullable(),
    /** When the decision's own snooze ends; null when it has none in force. */
    snoozedUntil: timestamp.nullable(),
    /** Moves on every applied snooze or End snooze of this decision; 0 before any. */
    snoozeRevision: z.number().int().nonnegative(),
    /** When the decision must be settled by, as its task set it; null when it has none. */
    deadline: timestamp.nullable(),
    /** How long before the deadline the operator needs to act. */
    preparationMinutes: z.number().int().min(0).max(10080),
    /** Open, with a deadline the operator would miss before their next check. */
    atRisk: z.boolean(),
    /** When it stops being actionable and reads withdrawn; null when it never expires. */
    expiresAt: timestamp.nullable(),
    /**
     * Why its outside asker withdrew it, redacted at read time; null when none was given, it
     * cannot be shown safely, or it was not withdrawn that way.
     */
    withdrawReason: z.string().min(1).max(200).nullable(),
    /**
     * The decision this one replaces: the latest one an earlier version of the same finding
     * event asked, where its task is now, with where it stands and its form and answers redacted
     * as its own read shows them (null when withheld). Absent for any other decision.
     */
    follows: z
      .object({
        decisionId: uuid,
        threadId: uuid,
        status: assistantDecisionStatusSchema,
        disposedAt: timestamp.nullable(),
        form: questionFormSchema.nullable(),
        answers: questionAnswersSchema.nullable(),
      })
      .strict()
      .optional(),
    /**
     * In Today's `decisions` only: the decision last answered in the same thread before this one
     * was asked, redacted as its own read shows it. Absent without one, when it cannot be shown
     * safely, beside `follows`, which names the earlier decision itself, and on a Notice.
     */
    earlier: z
      .object({
        decisionId: uuid,
        disposedAt: timestamp,
        form: questionFormSchema,
        answers: questionAnswersSchema,
      })
      .strict()
      .optional(),
    /**
     * The watch whose run or finding started the decision's task, with its instruction redacted
     * as the watch read shows it (null when it cannot be shown). Absent for any other decision.
     */
    watch: z
      .object({
        id: uuid,
        instruction: z.string().max(assistantTextLimit).nullable(),
      })
      .strict()
      .optional(),
    /**
     * The bearer credential an agent outside cab asked it with, named as issued, revoked or
     * not. Absent for a decision a cab task asked.
     */
    outside: z
      .object({ credentialId: uuid, name: z.string().min(1).max(64) })
      .strict()
      .optional(),
    /**
     * The repository task its outside asker said it is about; absent without one, once its
     * repository is removed, or on reads while the repository's name can't be shown safely.
     */
    repositoryTask: z
      .object({ id: uuid, repository: z.string() })
      .strict()
      .optional(),
    /**
     * The app an outside decision was asked from and its links back: `app` opens the native app,
     * `web` an https address; null where there is none. Absent when it named no source.
     */
    source: z
      .object({
        app: outsideAppSchema,
        links: z
          .object({
            // Built by cab from bounded parts.
            app: z.string().nullable(),
            web: z.string().nullable(),
          })
          .strict(),
      })
      .strict()
      .optional(),
    /**
     * The reply cab owes the outside asker for this decision's settlement: `pending` while cab
     * retries it, `delivered`, or `failed` with cab's short reason and, for *Copy reply*, the reply
     * as cab would send it, redacted at read time (null when it cannot be shown safely), and when
     * it was delivered (null until then). Absent when no reply is owed: a cab decision, an open
     * one, or a source with no reply route.
     */
    reply: z
      .object({
        status: z.enum(["pending", "delivered", "failed"]),
        failure: z.string().min(1).max(200).nullable(),
        deliveredAt: timestamp.nullable(),
        text: z.string().min(1).max(assistantTextLimit).nullable(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type AssistantDecision = z.infer<typeof assistantDecisionSchema>;

const outsideFields = {
  commandId: uuid,
  /** The app and place it was asked from, which its credential must allow; none when omitted. */
  source: outsideSourceSchema.optional(),
  /** The thread to put it in; otherwise the subject's thread, or a new one. */
  threadId: uuid.optional(),
  /** What the agent groups its decisions under, per credential; never returned. */
  subject: wellFormed
    .min(1)
    .max(200)
    .refine((s) => !/[\r\n\u2028\u2029]/u.test(s), "Keep it to one line")
    .optional(),
};
const [askedQuestion, askedForm] = questionToolArgumentsSchema.options;
/** What a question blocks, in the asker's words; it orders Today only. A Notice takes neither. */
const blockFields = {
  stopped: stoppedSchema.optional(),
  holdsUp: holdsUpSchema.optional(),
};
/** The repository task a new question is about; none when omitted. A Notice and an update take none. */
const taskField = { repositoryTaskId: uuid.optional() };
/** The label of the option that approves the task's merge. */
const mergeField = { approvesMerge: z.string().optional() };
/** A Notice's content: its headline in `notice`, and none of a question's own fields. */
const postedNotice = askedQuestion
  .omit({ question: true, deadline: true, preparationMinutes: true })
  .extend({ notice: askedQuestion.shape.question });
/**
 * An agent outside cab asks a decision, with the agent ask tool's fields, or posts a Notice, which
 * asks nothing; keyed by `commandId`.
 */
export const assistantOutsideDecisionCreateSchema = z.union([
  askedQuestion
    .extend({ ...outsideFields, ...blockFields, ...taskField, ...mergeField })
    .strict(),
  askedForm
    .extend({ ...outsideFields, ...blockFields, ...taskField, ...mergeField })
    .strict(),
  postedNotice.extend(outsideFields).strict(),
]);
export type AssistantOutsideDecisionCreate = z.infer<
  typeof assistantOutsideDecisionCreateSchema
>;
/** An outside ask as sent, before its source URLs are canonicalised. */
export type AssistantOutsideDecisionCreateInput = z.input<
  typeof assistantOutsideDecisionCreateSchema
>;

/**
 * An agent outside cab replaces the content of an open decision it asked, or Notice it posted:
 * every field the first request takes for its content, so one left out is cleared. Its thread,
 * subject and source never change, nor whether it is a Notice.
 */
export const assistantOutsideDecisionUpdateSchema = z.union([
  askedQuestion
    .extend({ commandId: uuid, ...blockFields, ...mergeField })
    .strict(),
  askedForm.extend({ commandId: uuid, ...blockFields, ...mergeField }).strict(),
  postedNotice.extend({ commandId: uuid }).strict(),
]);
export type AssistantOutsideDecisionUpdate = z.infer<
  typeof assistantOutsideDecisionUpdateSchema
>;

/** Default and largest page of an outside agent's decision list. */
export const assistantDecisionListLimits = { default: 50, max: 100 };

/**
 * An outside agent lists the decisions its credential asked, as query parameters: `open` ones by
 * default or `all`, optionally under one `subject` or in one thread, newest first, at most `limit`.
 */
export const assistantDecisionListQuerySchema = z
  .object({
    status: z.enum(["open", "all"]).default("open"),
    subject: outsideFields.subject,
    threadId: uuid.optional(),
    limit: z
      .string()
      .regex(/^[1-9]\d{0,2}$/)
      .transform(Number)
      .pipe(z.number().max(assistantDecisionListLimits.max))
      .default(assistantDecisionListLimits.default),
  })
  .strict();
export type AssistantDecisionListQuery = z.infer<
  typeof assistantDecisionListQuerySchema
>;

/** An outside agent's decisions, newest first; `hasMore` when more matched than `limit`. */
export const assistantDecisionListResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    decisions: z.array(assistantDecisionSchema),
    hasMore: z.boolean(),
  })
  .strict();
export type AssistantDecisionListResponse = z.infer<
  typeof assistantDecisionListResponseSchema
>;

/** An agent outside cab withdraws a decision it asked, optionally saying why in one line. */
export const assistantOutsideDecisionWithdrawSchema = z
  .object({
    commandId: uuid,
    // Kept as sent, as `stoppedSchema` is, so the secret check sees all of it.
    reason: oneLine(200).optional(),
  })
  .strict();
export type AssistantOutsideDecisionWithdraw = z.infer<
  typeof assistantOutsideDecisionWithdrawSchema
>;

/** A repository's GitHub name, `owner/repo`; GitHub ignores its case, and so does cab. */
export const repositoryNameSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/,
    "must be owner/repo",
  );
export const repositorySlotLimits = { min: 1, max: 20, default: 3 } as const;
/** A folder on the cab machine, inside the T3 project whose threads a lead is chosen from. */
export const t3ProjectSchema = z
  .string()
  .max(1024)
  .refine((path) => path.startsWith("/"), "must be an absolute path")
  .refine((path) => !/\p{Cc}/u.test(path), "must hold no control characters");
/** The operator's own name for a repository; blank is none. */
const displayNameSchema = wellFormed
  .trim()
  .max(60)
  .refine((s) => !/[\r\n\u2028\u2029]/u.test(s), "Keep it to one line")
  .transform((s) => s || null);
const repositorySettings = {
  /** The T3 thread that leads it. */
  leadThread: t3Id,
  /** How many tasks the lead may have under way at once. */
  slots: z
    .number()
    .int()
    .min(repositorySlotLimits.min)
    .max(repositorySlotLimits.max),
  /** Whether approving a task's start also covers its merge. */
  mergeWithoutAsking: z.boolean(),
  /** The folder Settings lists the lead's thread from; null for none. */
  t3Project: t3ProjectSchema.nullable().default(null),
  /** What cab calls it to the operator instead of `owner/repo`; null for none. */
  displayName: displayNameSchema.nullable().default(null),
};
/** The operator adds a repository, or brings a removed one back with its tasks. */
export const assistantRepositoryCreateSchema = z
  .object({
    ...repositorySettings,
    name: repositoryNameSchema,
    slots: repositorySettings.slots.default(repositorySlotLimits.default),
    mergeWithoutAsking: repositorySettings.mergeWithoutAsking.default(false),
  })
  .strict();
export type AssistantRepositoryCreate = z.input<
  typeof assistantRepositoryCreateSchema
>;
/** The operator changes a repository's settings: all of them, so saving again is safe. */
export const assistantRepositoryUpdateSchema = z
  .object(repositorySettings)
  .strict();
export type AssistantRepositoryUpdate = z.infer<
  typeof assistantRepositoryUpdateSchema
>;
export const assistantRepositorySchema = z
  .object({
    id: uuid,
    name: z.string(),
    ...repositorySettings,
    /** Shown values: the withheld text is not a thread id or a path. */
    leadThread: z.string(),
    t3Project: z.string().nullable(),
    displayName: z.string().nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .strict();
export type AssistantRepository = z.infer<typeof assistantRepositorySchema>;
export const assistantRepositoryResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    repository: assistantRepositorySchema,
  })
  .strict();
export const assistantRepositoryListResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    repositories: z.array(assistantRepositorySchema),
  })
  .strict();
/**
 * The open T3 threads of the project holding a folder on this machine, newest first, for Settings to
 * offer as a repository's lead. Unavailable, with no threads, for `no-project` when no T3 project holds
 * the folder, and `unavailable` when T3's list, its environment id or the secrets to redact can't be read.
 */
const listedThreadSchema = z
  .object({ threadId: t3Id, title: z.string() })
  .strict();
export const assistantT3ThreadListResponseSchema = z.union([
  z
    .object({
      apiVersion: z.literal(assistantApiVersion),
      available: z.literal(true),
      threads: z.array(listedThreadSchema),
    })
    .strict(),
  z
    .object({
      apiVersion: z.literal(assistantApiVersion),
      available: z.literal(false),
      reason: z.enum(["no-project", "unavailable"]),
      threads: z.array(listedThreadSchema).max(0),
    })
    .strict(),
]);
export type AssistantT3ThreadList = z.infer<
  typeof assistantT3ThreadListResponseSchema
>;

/** Where a repository task stands, as the agent working it last said. */
export const repositoryTaskStageSchema = z.enum([
  "queued",
  "planning",
  "working",
  "reviewing",
  "merging",
  "stopped",
  "held",
  "done",
  "cancelled",
]);
export type RepositoryTaskStage = z.infer<typeof repositoryTaskStageSchema>;
/** The stages that take one of the repository's slots. */
export const underWayStages: ReadonlySet<RepositoryTaskStage> = new Set([
  "planning",
  "working",
  "reviewing",
  "merging",
]);

const githubNumber = z.number().int().positive().max(2_147_483_647);
const repositoryTaskFields = {
  title: oneLine(200),
  stage: repositoryTaskStageSchema,
  /** Where it stands, in one line. */
  note: oneLine(300),
  /** Its GitHub issue and pull request in the repository, by number. */
  issue: githubNumber,
  pr: githubNumber,
  /** The tasks of the same repository it waits for, by id. */
  waitsFor: z.array(uuid).max(50),
  /** The files it expects to change. */
  files: z.array(oneLine(300)).max(100),
  /** The T3 thread working it. */
  thread: t3Id,
};
/** The T3 thread the request came from, for the history and, on a task under way with no thread, its thread. */
const callerField = { caller: t3Id.optional() };
/** An agent adds a task to a repository; keyed by `commandId`. */
export const assistantRepositoryTaskCreateSchema = z
  .object({
    commandId: uuid,
    repository: repositoryNameSchema,
    title: repositoryTaskFields.title,
    stage: repositoryTaskFields.stage.default("queued"),
    note: repositoryTaskFields.note.optional(),
    issue: repositoryTaskFields.issue.optional(),
    pr: repositoryTaskFields.pr.optional(),
    waitsFor: repositoryTaskFields.waitsFor.default([]),
    files: repositoryTaskFields.files.default([]),
    thread: repositoryTaskFields.thread.optional(),
    ...callerField,
  })
  .strict();
export type AssistantRepositoryTaskCreate = z.input<
  typeof assistantRepositoryTaskCreateSchema
>;
const repositoryTaskChanges = {
  title: repositoryTaskFields.title.optional(),
  stage: repositoryTaskFields.stage.optional(),
  note: repositoryTaskFields.note.nullable().optional(),
  issue: repositoryTaskFields.issue.nullable().optional(),
  pr: repositoryTaskFields.pr.nullable().optional(),
  waitsFor: repositoryTaskFields.waitsFor.optional(),
  files: repositoryTaskFields.files.optional(),
  thread: repositoryTaskFields.thread.nullable().optional(),
};
/** What one change to a task records, and its lists, as the database keeps them in JSON. */
export const repositoryTaskChangesSchema = z
  .object({
    ...repositoryTaskChanges,
    /** The operator pressed Start; no agent can record one. */
    approval: z.enum(["start", "start-anyway"]).optional(),
  })
  .strict();
export const repositoryTaskWaitsForSchema = repositoryTaskFields.waitsFor;
export const repositoryTaskFilesSchema = repositoryTaskFields.files;
/**
 * An agent changes a task: only the fields given, `null` clearing one. The last update wins, and
 * one that changes nothing records nothing. It carries no `commandId`: a repeat is a new update, which
 * undoes any made since.
 */
export const assistantRepositoryTaskUpdateSchema = z
  .object({ ...repositoryTaskChanges, ...callerField })
  .strict();
export type AssistantRepositoryTaskUpdate = z.infer<
  typeof assistantRepositoryTaskUpdateSchema
>;

const threadLinks = z
  .object({ app: z.string().nullable(), web: z.string().nullable() })
  .strict()
  .nullable();
/**
 * A pull request as `gh` reports it, never as an agent says: `checking` until the first read
 * ends, `unavailable` when it could not be read.
 */
export const pullRequestFactSchema = z
  .object({
    state: z.enum(["checking", "unavailable", "open", "closed", "merged"]),
    /** When it merged; null unless it has. */
    mergedAt: timestamp.nullable(),
  })
  .strict();
export type PullRequestFact = z.infer<typeof pullRequestFactSchema>;
/** A T3 thread as `t3 thread show` reports it, with `checking` and `unavailable` as above. */
export const threadFactSchema = z
  .object({
    state: z.enum(["checking", "unavailable", "running", "idle"]),
    /** Null while `checking` or `unavailable`. */
    lastActiveAt: timestamp.nullable(),
  })
  .strict();
export type ThreadFact = z.infer<typeof threadFactSchema>;

/** The operator's own Stop or Hold, which no agent's update lifts. */
export const taskControlSchema = z.enum(["stopped", "held"]);
/** Why a task may not be started or merged. */
export const mayReasonCodeSchema = z.enum([
  "stopped",
  "held",
  "finished",
  "slots-full",
  "waiting-for",
  "files-clash",
  "no-files",
  "needs-approval",
]);
export type MayReasonCode = z.infer<typeof mayReasonCodeSchema>;
const mayReasonSchema = z
  .object({
    code: mayReasonCodeSchema,
    /** The tasks waited for, or clashed with; empty for the other reasons. */
    tasks: z.array(z.object({ id: uuid, title: z.string() }).strict()),
  })
  .strict();
export type MayReason = z.infer<typeof mayReasonSchema>;
/** An agent asks whether it may start a task, or merge it, right before it does. */
export const assistantRepositoryTaskMaySchema = z
  .object({
    action: z.enum(["start", "merge"]),
    /** For a merge: the id of a question answered with exactly its marked option, nothing typed. */
    approval: uuid.optional(),
  })
  .strict();
export type AssistantRepositoryTaskMay = z.infer<
  typeof assistantRepositoryTaskMaySchema
>;
export const assistantRepositoryTaskMayResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    allowed: z.boolean(),
    reasons: z.array(mayReasonSchema),
  })
  .strict();
export type AssistantRepositoryTaskMayResponse = z.infer<
  typeof assistantRepositoryTaskMayResponseSchema
>;
/** The operator's Start; `anyway` starts past full slots, for this task alone. */
export const assistantRepositoryTaskStartSchema = z
  .object({ anyway: z.literal(true).optional() })
  .strict();
/** The operator's "Start a task": an issue of the repository, or a description. */
export const assistantRepositoryTaskNewSchema = z
  .object({
    repository: repositoryNameSchema,
    issue: githubNumber.optional(),
    title: oneLine(200).optional(),
  })
  .strict()
  .refine((t) => (t.issue === undefined) !== (t.title === undefined), {
    message: "give an issue number or a description",
    path: ["title"],
  });
export type AssistantRepositoryTaskNew = z.input<
  typeof assistantRepositoryTaskNewSchema
>;

/** The latest message cab owes or sent a T3 thread about a task. */
const taskWakeSchema = z
  .object({
    reason: z.enum(["start", "released", "resumed", "stopped", "free"]),
    at: timestamp,
    status: z.enum(["pending", "delivered", "failed"]),
    deliveredAt: timestamp.nullable(),
    /** Delivered over 10 minutes ago, with nothing from the thread or the task since. */
    silent: z.boolean(),
    /** The woken thread: the task's own, or the lead's. */
    links: threadLinks,
  })
  .strict();
export type TaskWake = z.infer<typeof taskWakeSchema>;

/** A task as reads show it. Its text is redacted at read time, so it has no length of its own. */
export const assistantRepositoryTaskSchema = z
  .object({
    id: uuid,
    title: z.string(),
    stage: repositoryTaskStageSchema,
    note: z.string().nullable(),
    issue: githubNumber.nullable(),
    pr: githubNumber.nullable(),
    /** Null without a `pr`. */
    prFact: pullRequestFactSchema.nullable(),
    waitsFor: z.array(
      z
        .object({
          id: uuid,
          title: z.string(),
          stage: repositoryTaskStageSchema,
        })
        .strict(),
    ),
    files: z.array(z.string()),
    thread: z.string().nullable(),
    threadLinks,
    /** Null without a `thread`, and once the task is finished. */
    threadFact: threadFactSchema.nullable(),
    /** The operator's Stop or Hold; null without one. */
    control: taskControlSchema.nullable(),
    /** Set while a stopped task's thread has not been seen idle. */
    stoppingSince: timestamp.nullable(),
    /** When the operator last pressed Start for it, which approves its start. */
    startApprovedAt: timestamp.nullable(),
    /** Why a queued task may not be started now; empty for any other. */
    blockers: z.array(mayReasonSchema),
    /** The last "may I merge?" answered no, until one is answered yes or the stage changes. */
    mergeRefused: z
      .object({ at: timestamp, reasons: z.array(mayReasonSchema) })
      .strict()
      .nullable(),
    wake: taskWakeSchema.nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
    /** When it became done or cancelled; null otherwise. */
    finishedAt: timestamp.nullable(),
    /** What happened, oldest first: who changed it, from which T3 thread, and the new values. */
    history: z.array(
      z
        .object({
          at: timestamp,
          by: z.string(),
          thread: z.string().nullable(),
          changes: z
            .object({
              title: z.string().optional(),
              stage: repositoryTaskStageSchema.optional(),
              note: z.string().nullable().optional(),
              issue: githubNumber.nullable().optional(),
              pr: githubNumber.nullable().optional(),
              waitsFor: z.array(uuid).optional(),
              files: z.array(z.string()).optional(),
              thread: z.string().nullable().optional(),
              approval: z.enum(["start", "start-anyway"]).optional(),
            })
            .strict(),
        })
        .strict(),
    ),
  })
  .strict();
export type AssistantRepositoryTask = z.infer<
  typeof assistantRepositoryTaskSchema
>;
export const assistantRepositoryTaskResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    task: assistantRepositoryTaskSchema,
  })
  .strict();

/** A button's result: the task, and why nothing changed when it was refused. */
export const assistantRepositoryTaskActionResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    task: assistantRepositoryTaskSchema,
    refusal: z.array(mayReasonSchema),
  })
  .strict();
export type AssistantRepositoryTaskActionResponse = z.infer<
  typeof assistantRepositoryTaskActionResponseSchema
>;

/** A repository with its tasks: every unfinished one and those finished in the last 7 days, oldest first. */
export const assistantRepositoryTasksSchema = assistantRepositorySchema
  .extend({
    /**
     * Whether its lead has gone quiet. `idle`: no task is under way, which is normal. `quiet`: some
     * are, and neither the lead's thread nor theirs has been active for 60 minutes. `checking` and
     * `unavailable`: cab cannot say.
     */
    lead: z
      .object({
        status: z.enum(["idle", "active", "quiet", "checking", "unavailable"]),
        /** When the lead's own thread was last active; null when idle or unknown. */
        lastActiveAt: timestamp.nullable(),
        links: threadLinks,
      })
      .strict(),
    tasks: z.array(assistantRepositoryTaskSchema),
  })
  .strict();
export type AssistantRepositoryTasks = z.infer<
  typeof assistantRepositoryTasksSchema
>;
/** Everything a lead needs to carry on: the settings, tasks, and the questions asked about them. */
export const assistantRepositoryTasksResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    repository: assistantRepositoryTasksSchema,
    /** Open, answered and dismissed questions about the listed tasks, oldest first. */
    questions: z.array(assistantDecisionSchema),
  })
  .strict();
export type AssistantRepositoryTasksResponse = z.infer<
  typeof assistantRepositoryTasksResponseSchema
>;

/** A context link lives for one request (its task) or for the thread until revoked. */
export const assistantContextLifetimeSchema = z.enum(["request", "thread"]);
export type AssistantContextLifetime = z.infer<
  typeof assistantContextLifetimeSchema
>;

/** What a thread's runs may consult besides the thread itself. */
const assistantThreadContextSchema = z
  .object({
    /**
     * Only grows: every link, revoke, new task and task moved in or out raises it, and a replay that
     * changes nothing leaves it. Of two snapshots the larger is newer; equal ones are the same.
     * Anything that later closes a thread's own task must also raise it.
     */
    revision: z.number().int().positive(),
    /** The task a `request` link added now binds to; null when none is open. */
    requestTaskId: uuid.nullable(),
    wiki: z
      .object({
        status: z.enum(["not-configured", "available", "unavailable"]),
      })
      .strict(),
    /** Live links only: unrevoked, and for a request link, its task still open. */
    links: z.array(
      z
        .object({
          id: uuid,
          threadId: uuid,
          /** Redacted like a thread title; null when it cannot be shown. */
          title: z.string().min(1).max(512).nullable(),
          lifetime: assistantContextLifetimeSchema,
          taskId: uuid.nullable(),
          createdAt: timestamp,
          /** Whether the next run gets the thread quoted; `reason` says why not. */
          usable: z.boolean(),
          /** `too-large`: its newest message alone is past the quote bound. */
          reason: z.enum(["redaction-unavailable", "too-large"]).optional(),
        })
        .strict(),
    ),
  })
  .strict();

const contextEntrySchema = z
  .object({ threadId: uuid, lifetime: assistantContextLifetimeSchema })
  .strict();

/** A task an agent's run started in another thread; its title is null when it can't be shown. */
const createdTaskSchema = z
  .object({
    taskId: uuid,
    threadId: uuid,
    /** Redacted like a thread title; null when it cannot be shown. */
    title: z.string().min(1).max(512).nullable(),
  })
  .strict();

/**
 * A task moved out of this thread (`out`: `threadId` is where it went) or into it (`in`:
 * `threadId` is where it came from). Titles are redacted like a thread title; null when they
 * cannot be shown.
 */
const assistantTaskMoveEntrySchema = z
  .object({
    id: uuid,
    taskId: uuid,
    direction: z.enum(["out", "in"]),
    threadId: uuid,
    threadTitle: z.string().min(1).max(512).nullable(),
    taskTitle: z.string().min(1).max(512).nullable(),
    movedAt: timestamp,
    /** For `out`: the first message still here at or after where the task was; null at the end, and for `in`. */
    beforeMessageId: uuid.nullable(),
    /** For `out`: where the task was in this thread, to order entries before the same message; null for `in`. */
    position: z.number().int().positive().nullable(),
  })
  .strict();

/** A watch's persistent gap: which watch, and since when. */
const watchGapSchema = z.object({ watchId: uuid, since: timestamp }).strict();

export const assistantThreadSchema = z
  .object({
    id: uuid,
    title: z.string().min(1).max(512),
    createdAt: timestamp,
    /** When the thread was archived; null when it is in the Inbox. */
    archivedAt: timestamp.nullable(),
    /** When the thread's snooze ends; null when it has none in force. */
    snoozedUntil: timestamp.nullable(),
    /** When the operator pinned the thread; null when it is not pinned. */
    pinnedAt: timestamp.nullable(),
    /** Present while a watch homed here has a persistent gap: that watch and when it began. */
    watchGap: watchGapSchema.optional(),
    /** When a finding task now in the thread last asked a decision that is not withdrawn. */
    findingAskedAt: timestamp.optional(),
    messages: z.array(assistantMessageSchema),
    /** Every decision the thread's tasks asked, oldest first, including disposed ones. */
    decisions: z.array(assistantDecisionSchema),
    tasks: z.array(
      z
        .object({
          id: uuid,
          status: assistantTaskStatusSchema,
          /** Present when the operator stopped the task (its status is then `cancelled`). */
          stoppedAt: timestamp.optional(),
          /**
           * Present only with `stoppedAt`, while the agent is not confirmed stopped: `ending` while
           * cab ends its work, `unconfirmed` when cab could not confirm it ended, so it may still be
           * acting until the service stops. Absent once the agent stopped.
           */
          agentStop: z.enum(["ending", "unconfirmed"]).optional(),
          /** Present on a watch occurrence's task: the watch that started it. */
          watchId: uuid.optional(),
          /** Present on a task an agent created: the run, task and thread it came from. */
          origin: z
            .object({
              runId: z.string().min(1).max(512),
              taskId: uuid,
              threadId: uuid,
              /** Redacted like a thread title; null when it cannot be shown. */
              threadTitle: z.string().min(1).max(512).nullable(),
              /** The watch whose occurrence the run was. */
              watchId: uuid.optional(),
              /** When the run it came from was created. */
              runAt: timestamp,
            })
            .strict()
            .optional(),
          runs: z.array(
            z
              .object({
                id: z.string().min(1).max(512),
                status: assistantRunStatusSchema,
                /** Present on the run the operator stopped: `failed`, but never a failure. */
                stoppedAt: timestamp.optional(),
                startedAt: timestamp,
                /** Null while it is queued or running. */
                finishedAt: timestamp.nullable(),
                /** Present when the run created tasks: each in its own new thread, oldest first. */
                created: z.array(createdTaskSchema).optional(),
              })
              .strict(),
          ),
        })
        .strict(),
    ),
    context: assistantThreadContextSchema,
    /** Each task moved out of or into this thread, oldest first; kept as history. */
    moves: z.array(assistantTaskMoveEntrySchema),
  })
  .strict();
export type AssistantThread = z.infer<typeof assistantThreadSchema>;
export type AssistantTaskMoveEntry = z.infer<
  typeof assistantTaskMoveEntrySchema
>;

/** Moves one task, with its messages, to another thread or a new top-level one. */
export const assistantTaskMoveSchema = z
  .object({
    commandId: uuid,
    /** The source thread's `context.revision` as last read: a stale one conflicts. */
    revision: z.number().int().positive().safe(),
    to: z.union([
      z.object({ threadId: uuid }).strict(),
      z.object({ newThread: z.literal(true) }).strict(),
    ]),
  })
  .strict();
export type AssistantTaskMove = z.infer<typeof assistantTaskMoveSchema>;

export const assistantThreadStartSchema = z
  .object({
    commandId: uuid,
    text: z
      .string()
      .max(assistantMessageLimit)
      .refine((text) => text.trim().length > 0, "Enter a message"),
    /** Threads to link with the message; a request link binds to the task it starts. */
    context: z
      .array(contextEntrySchema)
      .max(8)
      .refine(
        (entries) =>
          new Set(entries.map((e) => e.threadId)).size === entries.length,
        "Link each thread once",
      )
      .optional(),
  })
  .strict();
export type AssistantThreadStart = z.infer<typeof assistantThreadStartSchema>;

export const assistantThreadResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    thread: assistantThreadSchema,
  })
  .strict();
export type AssistantThreadResponse = z.infer<
  typeof assistantThreadResponseSchema
>;

const inboxRow = {
  threadId: uuid,
  title: z.string().min(1).max(512),
  updatedAt: timestamp,
  /** When the operator pinned the thread; null when it is not pinned. */
  pinnedAt: timestamp.nullable(),
  openDecisions: z.number().int().nonnegative(),
  /** Present while a watch homed here has a persistent gap: which, and since when. */
  watchGap: watchGapSchema.optional(),
};

/** One Inbox row per thread, newest activity first. */
export const assistantInboxResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    rows: z.array(z.object(inboxRow).strict()),
  })
  .strict();
export type AssistantInboxResponse = z.infer<
  typeof assistantInboxResponseSchema
>;

/** The longest search query, in characters after trimming. */
export const assistantSearchQueryLimit = 200;
/** The most search results one query returns. */
export const assistantSearchResultLimit = 50;
/** The longest search excerpt, in characters. */
export const assistantSearchExcerptLimit = 160;

/**
 * Threads whose shown title or message text holds the query, newest activity first. Each
 * carries its Inbox row's fields, the shown text around its first message match (null for a
 * title-only match) and its parent threads, outermost first; that path is empty until threads
 * nest.
 */
export const assistantSearchResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    results: z
      .array(
        z
          .object({
            ...inboxRow,
            excerpt: z
              .string()
              .min(1)
              .max(2 * assistantSearchExcerptLimit)
              .nullable(),
            parentPath: z.array(
              z
                .object({ threadId: uuid, title: z.string().min(1).max(512) })
                .strict(),
            ),
          })
          .strict(),
      )
      .max(assistantSearchResultLimit),
  })
  .strict();
export type AssistantSearchResponse = z.infer<
  typeof assistantSearchResponseSchema
>;

/** Pins or unpins a thread: a state, safe to repeat, so it carries no `commandId`. */
export const assistantPinSchema = z.object({ pinned: z.boolean() }).strict();
export type AssistantPin = z.infer<typeof assistantPinSchema>;

export const assistantPinResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    threadId: uuid,
    pinnedAt: timestamp.nullable(),
  })
  .strict();
export type AssistantPinResponse = z.infer<typeof assistantPinResponseSchema>;

/**
 * Today: every open decision no snooze hides, oldest first, then those a snooze hides with
 * when they wake, the settled decisions whose reply failed and the operator has not yet marked
 * done, the recent answers, and a separate reading list that asks nothing.
 */
export const assistantTodayResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    decisions: z.array(assistantDecisionSchema),
    snoozed: z.array(
      z
        .object({ decision: assistantDecisionSchema, until: timestamp })
        .strict(),
    ),
    /** Settled outside decisions whose reply failed, oldest failure first, until acknowledged. */
    undelivered: z.array(assistantDecisionSchema),
    /**
     * Decisions answered in the last 24 hours, at most 20, newest answer first, across every
     * thread; one whose reply failed is in `undelivered` instead, and never returns here.
     */
    sent: z.array(assistantDecisionSchema),
    reading: z.array(
      z
        .object({
          threadId: uuid,
          title: z.string().min(1).max(512),
          messageId: uuid,
          text: z.string().max(assistantTextLimit),
          createdAt: timestamp,
          nextSteps: z.array(assistantNextStepSchema).min(1).max(3).optional(),
        })
        .strict(),
    ),
    /** The next configured check-in, or null when `config.json` sets none. */
    nextCheckInAt: timestamp.nullable(),
    /**
     * Each thread a listed or snoozed decision belongs to, by id: its title as the thread's own
     * read shows it, or null when it cannot be shown.
     */
    threadTitles: z.record(uuid, z.string().min(1).max(512).nullable()),
    /** Each repository the operator added, by name, with its tasks; absent when there is none. */
    repositories: z.array(assistantRepositoryTasksSchema).optional(),
    /** Set while `config.json` is unreadable or invalid: names the entry, never a value. */
    configWarning: z.string().min(1).optional(),
  })
  .strict();
export type AssistantTodayResponse = z.infer<
  typeof assistantTodayResponseSchema
>;

/** Links another thread; a request link binds to the thread's latest open task. */
export const assistantContextLinkCreateSchema = z
  .object({
    commandId: uuid,
    threadId: uuid,
    lifetime: assistantContextLifetimeSchema,
    /** For a request link: the task it is meant for, which must still be the one it binds to. */
    taskId: uuid.optional(),
  })
  .strict();
export type AssistantContextLinkCreate = z.infer<
  typeof assistantContextLinkCreateSchema
>;

export const assistantContextLinkRevokeSchema = z
  .object({ commandId: uuid })
  .strict();
export type AssistantContextLinkRevoke = z.infer<
  typeof assistantContextLinkRevokeSchema
>;

export const assistantDecisionAnswerSchema = z
  .object({
    commandId: uuid,
    expectedRevision: z.number().int().positive().safe(),
    answers: questionAnswersSchema,
  })
  .strict();
export type AssistantDecisionAnswer = z.infer<
  typeof assistantDecisionAnswerSchema
>;

export const assistantDecisionDismissSchema = z
  .object({
    commandId: uuid,
    expectedRevision: z.number().int().positive().safe(),
  })
  .strict();
export type AssistantDecisionDismiss = z.infer<
  typeof assistantDecisionDismissSchema
>;

export const assistantDecisionResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    decision: assistantDecisionSchema,
  })
  .strict();
export type AssistantDecisionResponse = z.infer<
  typeof assistantDecisionResponseSchema
>;

/** Archives or restores a thread. */
export const assistantThreadCommandSchema = z
  .object({ commandId: uuid })
  .strict();
export type AssistantThreadCommand = z.infer<
  typeof assistantThreadCommandSchema
>;

/** Snoozes a thread or decision until a later time, or ends its snooze (`until: null`). */
export const assistantSnoozeSchema = z
  .object({ commandId: uuid, until: timestamp.nullable() })
  .strict();
export type AssistantSnooze = z.infer<typeof assistantSnoozeSchema>;

/**
 * A decision's snooze or End snooze. With `expectedSnoozeRevision`, refused `conflict` when the
 * decision's snooze has changed since.
 */
export const assistantDecisionSnoozeSchema = assistantSnoozeSchema.extend({
  expectedSnoozeRevision: z.number().int().nonnegative().optional(),
});
export type AssistantDecisionSnooze = z.infer<
  typeof assistantDecisionSnoozeSchema
>;

/**
 * The service's VAPID public key, base64url, for `PushManager.subscribe`; null while push is
 * unconfigured (`config.json` sets no `attention.vapidSubject`).
 */
export const assistantPushKeyResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    publicKey: z
      .string()
      .regex(/^[A-Za-z0-9_-]{87}$/)
      .nullable(),
  })
  .strict();

const pushEndpoint = z.string().min(1).max(2048);

/**
 * A browser's push subscription, as `PushSubscription.toJSON()` gives it. Push requests are
 * keyed by endpoint and safe to repeat, so they carry no `commandId`.
 */
export const assistantPushSubscribeSchema = z
  .object({
    endpoint: pushEndpoint,
    keys: z
      .object({
        p256dh: z.string().min(1).max(128),
        auth: z.string().min(1).max(64),
      })
      .strict(),
  })
  .strict();
export type AssistantPushSubscribe = z.infer<
  typeof assistantPushSubscribeSchema
>;

/** A look at Today or at a thread opened from an alert; `commandId` makes a retry record it once. */
export const assistantLookSchema = z
  .object({
    commandId: uuid,
    page: z.enum(["today", "thread"]),
    alert: z.boolean(),
  })
  .strict();
export type AssistantLook = z.infer<typeof assistantLookSchema>;

export const assistantLookResponseSchema = z
  .object({ apiVersion: z.literal(assistantApiVersion), lookId: uuid })
  .strict();
export type AssistantLookResponse = z.infer<typeof assistantLookResponseSchema>;

/** Looks per local calendar day over the last 30 days, newest first; days without looks are left out. */
export const assistantLooksSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    days: z.array(
      z
        .object({
          day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          looks: z.number().int().positive(),
          alertLooks: z.number().int().nonnegative(),
        })
        .strict(),
    ),
  })
  .strict();
export type AssistantLooks = z.infer<typeof assistantLooksSchema>;

/** Names a browser's push subscription, to revoke it or ask whether it is active. */
export const assistantPushEndpointSchema = z
  .object({ endpoint: pushEndpoint })
  .strict();
export type AssistantPushEndpoint = z.infer<typeof assistantPushEndpointSchema>;

/** Whether alerts go to that endpoint: never the endpoint or keys themselves. */
export const assistantPushSubscriptionResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    subscription: z.object({ active: z.boolean() }).strict(),
  })
  .strict();
export type AssistantPushSubscriptionResponse = z.infer<
  typeof assistantPushSubscriptionResponseSchema
>;

/** Asks for the browsers alerts go to; `endpoint` is the asking browser's own, when it has one. */
export const assistantPushListSchema = assistantPushEndpointSchema.partial();

/** An opaque name for a subscription: its endpoint's SHA-256, base64url. */
export const assistantPushSubscriptionIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/);

/** The browsers alerts go to, newest first: never an endpoint or keys. */
export const assistantPushListResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    subscriptions: z.array(
      z
        .object({
          id: assistantPushSubscriptionIdSchema,
          /** The push service's host. */
          service: z.string().min(1).max(253),
          createdAt: timestamp,
          /** Its endpoint is the one asked with. */
          thisBrowser: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict();
export type AssistantPushListResponse = z.infer<
  typeof assistantPushListResponseSchema
>;

/** The Mac app's poll for alerts; `after` is the cursor its last poll answered with, if any. */
export const assistantAppAlertsRequestSchema = z
  .object({ after: z.number().int().nonnegative().optional() })
  .strict();

/** The alerts recorded after the cursor whose question still waits, oldest first, and the new cursor. */
export const assistantAppAlertsResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    cursor: z.number().int().nonnegative(),
    alerts: z.array(
      z
        .object({
          /** The decision's, so a later alert for the same question replaces the one before. */
          id: uuid,
          title: z.string().min(1),
          /** The same-origin page the alert opens. */
          path: z.string().regex(/^\/(?![/\\])/),
        })
        .strict(),
    ),
  })
  .strict();
export type AssistantAppAlertsResponse = z.infer<
  typeof assistantAppAlertsResponseSchema
>;

/** How often a watch runs, in minutes: every 5 minutes to once a week. */
export const watchIntervalLimits = { min: 5, max: 10080 } as const;
const watchInterval = z
  .number()
  .int()
  .min(watchIntervalLimits.min)
  .max(watchIntervalLimits.max);
/**
 * The IANA time zone `timeZone` names as `Intl` spells it, or undefined when it names none.
 * `Intl` also takes a numeric offset such as `+01:00`, which is no zone, so it is refused.
 */
export function canonicalTimeZone(timeZone: string): string | undefined {
  try {
    const resolved = new Intl.DateTimeFormat("en-US", {
      timeZone,
    }).resolvedOptions().timeZone;
    return /^[+-]/.test(resolved) ? undefined : resolved;
  } catch {
    return undefined;
  }
}
/**
 * An exact lowercase host name: dot-separated letter-digit-hyphen labels, at least two, the last
 * not all digits. No scheme, path, port, wildcard, IP address, `localhost` or trailing dot.
 */
const hostNamePattern =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?=[a-z0-9-]*[a-z-])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Hosts a run may reach, as `config.json`'s `network.allowedDomains` and a watch file name them. */
export const allowedDomainsSchema = z
  .array(
    z
      .string()
      // The WHATWG check refuses what a URL reads as another host, such as `0x7f.0x1`.
      .refine(
        (h) =>
          hostNamePattern.test(h) && URL.parse(`https://${h}`)?.hostname === h,
        { error: "is not a host name" },
      ),
  )
  .max(100);
/** A contact host a push service would accept: a host name, not a reserved `.localhost` or `.invalid` one. */
const contactHost = (host: string) =>
  hostNamePattern.test(host) &&
  URL.parse(`https://${host}`)?.hostname === host &&
  !/\.(localhost|invalid)$/.test(host);
/** A `mailto:` address: one dot-atom local part, nothing it would need percent-encoded, no hfields. */
const mailtoPattern =
  /^mailto:[A-Za-z0-9!$&'*+=^_`{|}~-]+(?:\.[A-Za-z0-9!$&'*+=^_`{|}~-]+)*@([^@]+)$/i;
/** An `https:` URL whose authority is a host and optional port: no userinfo, `\` or fragment. */
const httpsPattern = /^https:\/\/([^/?#@\\:]+)(?::\d*)?(?:[/?][^#\\]*)?$/i;
/**
 * `config.json`'s `attention.vapidSubject`, the RFC 8292 contact push services see: a `mailto:`
 * address or an `https:` URL without userinfo or fragment, on a host name (not an IP literal).
 * It is signed as written, so the raw text is checked, not only what a URL parser makes of it.
 */
export const vapidSubjectSchema = z.string().refine(
  (subject) => {
    if (/[\s\p{Cc}\p{Cf}]/u.test(subject)) return false;
    const mail = mailtoPattern.exec(subject);
    if (mail) return contactHost(mail[1] ?? "");
    const host = httpsPattern.exec(subject)?.[1];
    return (
      host !== undefined &&
      URL.parse(subject)?.hostname === host.toLowerCase() &&
      contactHost(host.toLowerCase())
    );
  },
  { error: "is not a mailto: or https: contact URI" },
);
/** A daily watch's local time of day, as `HH:MM` on a 24-hour clock. */
export const watchDailyTimePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
const checkInTimes = (min: number) =>
  z
    .array(
      z.string().regex(watchDailyTimePattern, {
        error: "is not an HH:MM time",
      }),
    )
    .min(min, { error: "needs at least one time" })
    .max(24, { error: "lists more than 24 times" })
    .refine((times) => new Set(times).size === times.length, {
      error: "lists a time twice",
    });
/**
 * `config.json`'s `attention.checkIns`: local check-in times, `weekdays` Monday to Friday and
 * `weekends` on Saturday and Sunday (the weekday times when omitted, none when `[]`), in
 * `timeZone` (the system's when omitted).
 */
export const checkInsSchema = z
  .object({
    weekdays: checkInTimes(1),
    weekends: checkInTimes(0).optional(),
    timeZone: z
      .string()
      .refine((zone) => canonicalTimeZone(zone) !== undefined, {
        error: "is not an IANA time zone",
      })
      .optional(),
  })
  .strict();
export type CheckIns = z.infer<typeof checkInsSchema>;
/** A daily watch's schedule: once a day at `time` in the IANA zone `timeZone`. */
const watchDaily = z
  .object({
    time: z.string().regex(watchDailyTimePattern, "Enter a time as HH:MM"),
    timeZone: z
      .string()
      .max(100)
      .refine(
        (zone) => canonicalTimeZone(zone) !== undefined,
        "Enter an IANA time zone",
      ),
  })
  .strict();
const watchInstruction = z
  .string()
  .max(assistantMessageLimit)
  .refine((text) => text.trim().length > 0, "Enter an instruction");

/** A watch is active (runs on schedule), paused (runs nothing) or removed (final). */
export const assistantWatchStateSchema = z.enum([
  "active",
  "paused",
  "removed",
]);
export type AssistantWatchState = z.infer<typeof assistantWatchStateSchema>;

const count = z.number().int().nonnegative();

/**
 * Tokens and cost a run's runtime reported. `inputTokens` counts every input token, cached or
 * not; `cachedInputTokens` is the part read from cache. Absent when the runtime reported none.
 */
export const runUsageSchema = z
  .object({
    inputTokens: count,
    outputTokens: count,
    cachedInputTokens: count.optional(),
    /** The runtime's estimate in US dollars, not a bill. */
    costUsd: z.number().nonnegative().optional(),
  })
  .strict();

/** An occurrence's outcome, from its task and latest run: derived on every read. */
export const assistantWatchOutcomeSchema = z.enum([
  "pending",
  "quiet",
  "failed",
  "cancelled",
]);
export type AssistantWatchOutcome = z.infer<typeof assistantWatchOutcomeSchema>;

const watchOccurrenceSchema = z
  .object({
    id: uuid,
    /** The slot it ran for. */
    occurrenceAt: timestamp,
    /** Slots skipped since the previous occurrence, as after sleep or downtime. */
    missedSlots: z.number().int().nonnegative(),
    /** Its task in the home thread. */
    taskId: uuid,
    outcome: assistantWatchOutcomeSchema,
    createdAt: timestamp,
    /** When its latest run finished; null while none has. */
    finishedAt: timestamp.nullable(),
    /**
     * Every run of its task, oldest first: its first turn, then one per answer carried, so an
     * attempt that failed stays listed after a later one succeeds.
     */
    attempts: z.array(
      z
        .object({
          state: z.enum(["queued", "running", "done", "failed"]),
          /** Present on the attempt the operator stopped: `failed`, but never a failure. */
          stoppedAt: timestamp.optional(),
          createdAt: timestamp,
          finishedAt: timestamp.nullable(),
          /** From handing over its prompt to finishing, at least 0; null until both happened. */
          durationMs: z.number().int().nonnegative().nullable(),
          /** What its runtime reported using; absent when it reported nothing. */
          usage: runUsageSchema.optional(),
          /** Present when the attempt created tasks: each in its own new thread, oldest first. */
          created: z.array(createdTaskSchema).optional(),
        })
        .strict(),
    ),
    /** A quiet occurrence that ended a run of unsuccessful ones, as it stood when it settled. */
    recovered: z.boolean(),
    /** Why its run said the check could not be made; agent text, redacted at read time. Present only then. */
    checkFailure: z.string().max(assistantTextLimit).optional(),
  })
  .strict();
export type AssistantWatchOccurrence = z.infer<typeof watchOccurrenceSchema>;

/** A quiet streak is counted over at most this many latest occurrences, so it saturates here. */
export const watchQuietStreakLimit = 1000;

/** A watch's proof of life and signal-to-noise, from every occurrence it has. */
const watchHealthSchema = z
  .object({
    /** The newest occurrence with an outcome, and when it got it; null while none has. */
    lastRun: z
      .object({
        occurrenceId: uuid,
        outcome: assistantWatchOutcomeSchema.exclude(["pending"]),
        at: timestamp,
      })
      .strict()
      .nullable(),
    /**
     * Newest occurrences with an outcome in a row that were quiet and raised and created nothing,
     * up to `watchQuietStreakLimit`.
     */
    quietStreak: count.max(watchQuietStreakLimit),
    /** The last 14 and 30 days, rolling back from the read. */
    windows: z.array(
      z
        .object({
          days: z.union([z.literal(14), z.literal(30)]),
          /** Occurrences in the window, each counted once under its outcome. */
          checks: count,
          quiet: count,
          failed: count,
          cancelled: count,
          pending: count,
          /** Raised in the window by its occurrences and the tasks they created. */
          decisions: z
            .object({
              raised: count,
              answered: count,
              dismissed: count,
              /** With a snooze recorded, current or past, that was not ended. */
              snoozed: count,
              unanswered: count,
            })
            .strict(),
          /** Its occurrences' finished runs, from handover to finishing. */
          runTimeMs: count,
          /**
           * Summed over its occurrences' runs that reported usage; `cachedInputTokens` and
           * `costUsd` only over those that reported them. Absent when none did.
           */
          usage: runUsageSchema.optional(),
        })
        .strict(),
    ),
  })
  .strict();

const watchSchema = z
  .object({
    id: uuid,
    homeThreadId: uuid,
    /** Redacted like a thread title; null when it cannot be shown. */
    homeThreadTitle: z.string().min(1).max(512).nullable(),
    /** Redacted at read time; null when it cannot be shown safely. */
    instruction: z.string().max(assistantTextLimit).nullable(),
    /** How often it runs; for a daily watch 1440, its overrun bound rather than its schedule. */
    intervalMinutes: watchInterval,
    /** Present on a daily watch: it runs once a day at `time` in `timeZone`. */
    daily: z
      .object({
        time: z.string().regex(watchDailyTimePattern),
        timeZone: z.string().min(1).max(100),
      })
      .strict()
      .nullable(),
    state: assistantWatchStateSchema,
    createdBy: z.enum(["operator", "agent"]),
    /** Changes with every edit, pause, resume or removal. */
    revision: z.number().int().positive().safe(),
    /** When it next runs; null unless active. */
    nextDueAt: timestamp.nullable(),
    createdAt: timestamp,
    removedAt: timestamp.nullable(),
    /** Present while it is active with a persistent gap: since when the gap was found. */
    gap: z.object({ since: timestamp }).strict().nullable(),
    health: watchHealthSchema,
    /** Newest first: the latest 10 in a list, every one in a watch's own read. */
    occurrences: z.array(watchOccurrenceSchema),
  })
  .strict();
export type AssistantWatch = z.infer<typeof watchSchema>;

export const assistantWatchListResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    watches: z.array(watchSchema),
  })
  .strict();
export type AssistantWatchListResponse = z.infer<
  typeof assistantWatchListResponseSchema
>;

/** One watch with every occurrence and what its runs may consult besides the home thread. */
export const assistantWatchResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    watch: watchSchema.extend({
      context: z
        .object({
          wiki: z
            .object({
              status: z.enum(["not-configured", "available", "unavailable"]),
            })
            .strict(),
          /**
           * The home thread's live kept links, which its runs get unless revoked for this watch
           * (`excluded`).
           */
          inherited: z.array(
            z
              .object({
                id: uuid,
                threadId: uuid,
                title: z.string().min(1).max(512).nullable(),
                createdAt: timestamp,
                usable: z.boolean(),
                reason: z
                  .enum(["redaction-unavailable", "too-large"])
                  .optional(),
                excluded: z.boolean(),
              })
              .strict(),
          ),
          /** Links kept for this watch's runs only; live ones: unrevoked. */
          links: z.array(
            z
              .object({
                id: uuid,
                threadId: uuid,
                title: z.string().min(1).max(512).nullable(),
                createdAt: timestamp,
                usable: z.boolean(),
                reason: z
                  .enum(["redaction-unavailable", "too-large"])
                  .optional(),
              })
              .strict(),
          ),
        })
        .strict(),
    }),
  })
  .strict();
export type AssistantWatchResponse = z.infer<
  typeof assistantWatchResponseSchema
>;
export type AssistantWatchDetail = AssistantWatchResponse["watch"];

/** Refuses a request that sets both an interval and a daily time, naming both fields. */
function oneSchedule(
  request: { intervalMinutes?: number | undefined; daily?: unknown },
  ctx: z.RefinementCtx,
) {
  if (request.intervalMinutes !== undefined && request.daily !== undefined)
    for (const field of ["intervalMinutes", "daily"])
      ctx.addIssue({
        code: "custom",
        message: "Choose an interval or a daily time, not both",
        path: [field],
      });
}

export const assistantWatchCreateSchema = z
  .object({
    commandId: uuid,
    homeThreadId: uuid,
    instruction: watchInstruction,
    /** Exactly one of `intervalMinutes` and `daily`. */
    intervalMinutes: watchInterval.optional(),
    daily: watchDaily.optional(),
  })
  .strict()
  .superRefine((create, ctx) => {
    if (create.intervalMinutes === undefined && create.daily === undefined)
      ctx.addIssue({
        code: "custom",
        message: "Choose an interval or a daily time",
        path: ["intervalMinutes"],
      });
    else oneSchedule(create, ctx);
  });
export type AssistantWatchCreate = z.infer<typeof assistantWatchCreateSchema>;

/** The largest watch file read: far above any real one, refused before it is parsed. */
export const watchFileLimit = 64 * 1024;
/** Unbounded here: the route's body limit bounds it, and the parser refuses an over-limit file in words. */
const watchFileText = z.string();

/** Shows what a watch file would import, or why it is refused. Writes nothing. */
export const assistantWatchFilePreviewSchema = z
  .object({ file: watchFileText })
  .strict();

/** Imports a watch file as a new watch in a new thread; paused unless `active`. */
export const assistantWatchFileImportSchema = z
  .object({
    commandId: uuid,
    file: watchFileText,
    active: z.boolean().optional(),
  })
  .strict();
export type AssistantWatchFileImport = z.infer<
  typeof assistantWatchFileImportSchema
>;

/** The bundled starter watch files, by id. */
export const assistantWatchStartersResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    starters: z.array(
      z
        .object({
          id: z.string().min(1).max(100),
          name: z.string().min(1).max(500),
          file: z.string().max(watchFileLimit),
        })
        .strict(),
    ),
  })
  .strict();
export type AssistantWatchStartersResponse = z.infer<
  typeof assistantWatchStartersResponseSchema
>;

const parsedWatchFile = z
  .object({
    name: z.string().min(1).max(500),
    intervalMinutes: watchInterval.optional(),
    daily: watchDaily.optional(),
    instruction: watchInstruction,
    requires: z.array(z.string().max(100)).max(20).optional(),
    allowedDomains: allowedDomainsSchema.optional(),
  })
  .strict();

/**
 * A preview: the parsed watch file, or the parser's refusal, which names the field.
 * `missingDomains` are the file's `allowedDomains` that `config.json` does not allow yet.
 */
export const assistantWatchFilePreviewResponseSchema = z.union([
  z
    .object({
      apiVersion: z.literal(assistantApiVersion),
      watchFile: parsedWatchFile,
      missingDomains: allowedDomainsSchema,
    })
    .strict(),
  z
    .object({
      apiVersion: z.literal(assistantApiVersion),
      refusal: z.string().max(2000),
    })
    .strict(),
]);
export type AssistantWatchFilePreviewResponse = z.infer<
  typeof assistantWatchFilePreviewResponseSchema
>;

/** Edits, pauses or resumes a watch at the revision the client last read. */
export const assistantWatchUpdateSchema = z
  .object({
    commandId: uuid,
    revision: z.number().int().positive().safe(),
    instruction: watchInstruction.optional(),
    /** At most one of `intervalMinutes` and `daily`; either switches the watch to that kind. */
    intervalMinutes: watchInterval.optional(),
    daily: watchDaily.optional(),
    state: z.enum(["active", "paused"]).optional(),
  })
  .strict()
  .refine(
    (update) =>
      update.instruction !== undefined ||
      update.intervalMinutes !== undefined ||
      update.daily !== undefined ||
      update.state !== undefined,
    "Change something",
  )
  .superRefine(oneSchedule);
export type AssistantWatchUpdate = z.infer<typeof assistantWatchUpdateSchema>;

export const assistantWatchRemoveSchema = z
  .object({
    commandId: uuid,
    revision: z.number().int().positive().safe(),
  })
  .strict();
export type AssistantWatchRemove = z.infer<typeof assistantWatchRemoveSchema>;

/**
 * A standing instruction the operator gave by accepting an agent's request. cab records it; it
 * neither interprets nor enforces it.
 */
export const assistantStandingInstructionSchema = z
  .object({
    id: uuid,
    scope: z.literal("assistant"),
    /** Redacted at read time; null when it cannot be shown safely. */
    text: z.string().min(1).max(standingInstructionLimit).nullable(),
    status: z.enum(["active", "withdrawn"]),
    /** `operator` for a browser session, `credential:<id>` for a bearer credential. */
    grantedBy: z.string().min(1).max(128),
    grantedAt: timestamp,
    withdrawnBy: z.string().min(1).max(128).nullable(),
    withdrawnAt: timestamp.nullable(),
    /** Changes when it is withdrawn. */
    revision: z.number().int().positive().safe(),
    /** The thread of the task that asked for it. */
    threadId: uuid,
  })
  .strict();
export type AssistantStandingInstruction = z.infer<
  typeof assistantStandingInstructionSchema
>;

/** Active first, then withdrawn; newest first within each. */
export const assistantStandingInstructionListResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    standingInstructions: z.array(assistantStandingInstructionSchema),
  })
  .strict();
export type AssistantStandingInstructionListResponse = z.infer<
  typeof assistantStandingInstructionListResponseSchema
>;

export const assistantStandingInstructionResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    standingInstruction: assistantStandingInstructionSchema,
  })
  .strict();
export type AssistantStandingInstructionResponse = z.infer<
  typeof assistantStandingInstructionResponseSchema
>;

export const assistantStandingInstructionWithdrawSchema = z
  .object({
    commandId: uuid,
    revision: z.number().int().positive().safe(),
  })
  .strict();
export type AssistantStandingInstructionWithdraw = z.infer<
  typeof assistantStandingInstructionWithdrawSchema
>;

/** Links a thread to one watch's runs; revoking and cancelling take only a `commandId`. */
export const assistantWatchLinkSchema = z
  .object({ commandId: uuid, threadId: uuid })
  .strict();
export type AssistantWatchLink = z.infer<typeof assistantWatchLinkSchema>;

/** The error body every refusal uses: `{error: {code, message, fieldPaths?}}`. */
export const apiErrorCodeSchema = z.enum([
  "unauthenticated",
  "forbidden",
  "not-found",
  "method-not-allowed",
  "invalid-input",
  "unsupported-media",
  "body-too-large",
  "conflict",
  "unavailable",
  "redaction-limit",
  "command-outcome-unknown",
  "credential-invalid",
  "insufficient-scope",
  "source-not-allowed",
  "config-invalid",
]);
export type ApiErrorCode = z.infer<typeof apiErrorCodeSchema>;
export const apiErrorSchema = z
  .object({
    error: z
      .object({
        code: apiErrorCodeSchema,
        message: z.string().max(256),
        fieldPaths: z.array(z.string().max(128)).optional(),
      })
      .strict(),
  })
  .strict();

/** The browser session a page holds: whether it is signed in, and its CSRF token. */
export const sessionSchema = z
  .object({
    authenticated: z.boolean(),
    csrfToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  })
  .strict();
export type Session = z.infer<typeof sessionSchema>;

/** The change stream: content-free `changed` events telling a client to read again. */
export const assistantEventsPath = `${assistantApiPrefix}/events`;
/** One `changed` event. A client treats any scope it does not know as `all`. */
export const assistantChangedEventSchema = z
  .object({
    scope: z.string().min(1).max(64),
    sequence: z.number().int().positive(),
  })
  .strict();

export const credentialScopeSchema = z.enum(["read", "read-write"]);
const credentialAppsSchema = z
  .array(outsideAppSchema)
  .max(outsideAppSchema.options.length)
  .refine((apps) => new Set(apps).size === apps.length, "lists an app twice");
export const credentialIssueRequestSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(64)
      .refine(
        (value) =>
          ![...value].some(
            (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127,
          ),
      ),
    scope: credentialScopeSchema,
    expiresInDays: z.number().int().min(1).max(90).optional(),
    /** The apps its asks may name as their source; none by default. */
    apps: credentialAppsSchema.default([]),
  })
  .strict();
/** Sets the apps an active credential's asks may name; its token is unchanged. */
export const credentialAppsUpdateSchema = z
  .object({ apps: credentialAppsSchema })
  .strict();
/**
 * How a credential's at-risk asks reach the operator: `time-sensitive` may push-alert;
 * `scheduled-summary` and `muted` never do, and their asks wait in Today for the check-in.
 */
export const credentialDeliverySchema = z.enum([
  "scheduled-summary",
  "time-sensitive",
  "muted",
]);
export type CredentialDelivery = z.infer<typeof credentialDeliverySchema>;
/** Sets an active credential's delivery; its token is unchanged. */
export const credentialDeliveryUpdateSchema = z
  .object({ delivery: credentialDeliverySchema })
  .strict();
/** Capture groups: credential id, secret. */
export const CREDENTIAL_TOKEN_PATTERN =
  /^ens_([0-9a-f-]{36})_([A-Za-z0-9_-]{43})$/;

/** Settings: the check-in times in `config.json`, or null when Attention uses its interval. */
export const assistantCheckInSettingsSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    checkIns: checkInsSchema.nullable(),
    /** The zone check-ins use when they name none. */
    systemTimeZone: z.string(),
  })
  .strict();
export type AssistantCheckInSettings = z.infer<
  typeof assistantCheckInSettingsSchema
>;
/** Sets the check-in times, or clears them (`null`) back to the interval. */
export const assistantCheckInUpdateSchema = z
  .object({ checkIns: checkInsSchema.nullable() })
  .strict();
export type AssistantCheckInUpdate = z.infer<
  typeof assistantCheckInUpdateSchema
>;

/** A bearer credential as Settings lists it: never its token or verifier. */
export const assistantCredentialSchema = z
  .object({
    id: uuid,
    name: z.string(),
    scope: credentialScopeSchema,
    apps: z.array(outsideAppSchema),
    delivery: credentialDeliverySchema,
    /**
     * Its asks' decisions that push-alerted, and of those how many were answered, dismissed
     * or snoozed.
     */
    interruptions: z
      .object({
        alerted: z.number().int().nonnegative(),
        answered: z.number().int().nonnegative(),
        dismissed: z.number().int().nonnegative(),
        snoozed: z.number().int().nonnegative(),
      })
      .strict(),
    createdAt: timestamp,
    expiresAt: timestamp,
    lastUsedAt: timestamp.nullable(),
    revokedAt: timestamp.nullable(),
    state: z.enum(["active", "expired", "revoked"]),
  })
  .strict();
export type AssistantCredential = z.infer<typeof assistantCredentialSchema>;
/** A coding agent cab connects, by the name `cab-assistant connect` takes. */
export const mcpClientSchema = z.enum(
  Object.keys(mcpClients) as [McpClient, ...McpClient[]],
);
export const assistantCredentialListResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    credentials: z.array(assistantCredentialSchema),
    /** The agents connected on cab's own host: each one's credential, read from its token file. */
    hostConnections: z.array(
      z.object({ client: mcpClientSchema, credentialId: uuid }).strict(),
    ),
  })
  .strict();
/** Connects an agent on cab's own host: the client is all the request carries. */
export const assistantHostConnectionRequestSchema = z
  .object({ client: mcpClientSchema })
  .strict();
/** Disconnects an agent on cab's own host: the client, and the credential the page showed for it. */
export const assistantHostDisconnectRequestSchema = z
  .object({ client: mcpClientSchema, credentialId: uuid })
  .strict();
/**
 * What connecting or disconnecting an agent on cab's host did, as the command line reports it.
 * `failed`: a step failed, as `steps` says; `command` finishes it. `not-found`: the agent's
 * executable isn't on the service's PATH, so nothing changed; `command` is what to run instead.
 */
export const assistantHostConnectionResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    client: mcpClientSchema,
    outcome: z.enum(["done", "failed", "not-found"]),
    steps: z.array(z.string()),
    command: z.string().optional(),
  })
  .strict();
export type AssistantHostConnection = z.infer<
  typeof assistantHostConnectionResponseSchema
>;
export const assistantCredentialResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    credential: assistantCredentialSchema,
  })
  .strict();
export type AssistantCredentialIssue = z.input<
  typeof credentialIssueRequestSchema
>;
/**
 * A new credential with its token, shown this once. A read-write one also carries where to save
 * the token and the setup that connects Claude Code and Codex to `cab-assistant mcp` with it.
 */
export const assistantCredentialIssueResponseSchema = z
  .object({
    apiVersion: z.literal(assistantApiVersion),
    credential: assistantCredentialSchema,
    token: z.string().regex(CREDENTIAL_TOKEN_PATTERN),
    setup: z
      .object({ tokenFile: z.string(), claude: z.string(), codex: z.string() })
      .strict()
      .optional(),
  })
  .strict();
export type AssistantCredentialIssued = z.infer<
  typeof assistantCredentialIssueResponseSchema
>;
