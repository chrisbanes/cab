import { z } from "zod";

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

export const assistantMessageSchema = z
  .object({
    id: uuid,
    author: z.enum(["operator", "agent"]),
    /** Redacted at read time; null when it cannot be shown safely or exceeds the limit. */
    text: z.string().max(assistantTextLimit).nullable(),
    createdAt: timestamp,
    taskId: uuid,
    runId: z.string().min(1).max(512).nullable(),
  })
  .strict();
export type AssistantMessage = z.infer<typeof assistantMessageSchema>;

export const assistantThreadSchema = z
  .object({
    id: uuid,
    title: z.string().min(1).max(512),
    createdAt: timestamp,
    messages: z.array(assistantMessageSchema),
    tasks: z.array(
      z
        .object({
          id: uuid,
          status: assistantTaskStatusSchema,
          runs: z.array(
            z
              .object({
                id: z.string().min(1).max(512),
                status: assistantRunStatusSchema,
              })
              .strict(),
          ),
        })
        .strict(),
    ),
  })
  .strict();
export type AssistantThread = z.infer<typeof assistantThreadSchema>;

export const assistantThreadStartSchema = z
  .object({
    commandId: uuid,
    text: z
      .string()
      .max(assistantMessageLimit)
      .refine((text) => text.trim().length > 0, "Enter a message"),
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
