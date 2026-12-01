import { z } from "zod";

/** A task's priority, lowest first; it orders Needs you and never which turn runs next. */
export const taskPriorities = ["low", "normal", "high", "urgent"] as const;
export type TaskPriority = (typeof taskPriorities)[number];
export const taskPrioritySchema = z.enum(taskPriorities);
