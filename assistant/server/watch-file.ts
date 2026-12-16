import { readdir, readFile } from "node:fs/promises";
import { parseDocument, Scalar, stringify } from "yaml";
import { z } from "zod";
import {
  type AssistantWatchFilePreviewResponse,
  type AssistantWatchStartersResponse,
  allowedDomainsSchema,
  assistantApiVersion,
  assistantWatchCreateSchema,
  assistantWatchFilePreviewResponseSchema,
  assistantWatchFilePreviewSchema,
  assistantWatchStartersResponseSchema,
  canonicalTimeZone,
  watchFileLimit,
} from "./contracts.js";

export { watchFileLimit };

/** What a watch file holds: a title, one schedule, and the instruction. */
export interface WatchFile {
  name: string;
  intervalMinutes?: number;
  daily?: { time: string; timeZone: string };
  instruction: string;
  /** Import-time notes only: printed by the CLI, never stored. */
  requires?: string[];
  /** Hosts its runs need in `config.json`'s `network.allowedDomains`; import-time only, never stored. */
  allowedDomains?: string[];
}

/** A file the format refuses; the message names the field. */
export class WatchFileError extends Error {}

// The schedule and instruction rules are the API's own, so a file and a request agree.
const { instruction, intervalMinutes, daily } =
  assistantWatchCreateSchema.shape;
const { time } = daily.unwrap().shape;

/** The host's IANA time zone, or UTC when the host reports none `Intl` knows. */
export function hostTimeZone(
  reported: string = Intl.DateTimeFormat().resolvedOptions().timeZone,
): string {
  return canonicalTimeZone(reported) ?? "UTC";
}

const frontmatterSchema = z
  .object({
    // The rule a thread title keeps: one trimmed line of at most 120 characters.
    name: z
      .string()
      .refine((name) => name.length > 0, "Enter a name")
      .refine((name) => !/[\r\n]/.test(name), "Use a single line")
      .refine((name) => name === name.trim(), "Remove surrounding spaces")
      .refine((name) => [...name].length <= 120, "Use at most 120 characters"),
    intervalMinutes,
    // An omitted zone, or `local`, is the host's zone when the file is read.
    daily: z
      .object({
        time,
        timeZone: z
          .string()
          .max(100)
          .refine(
            (zone) => zone === "local" || canonicalTimeZone(zone) !== undefined,
            "Enter an IANA time zone",
          )
          .optional(),
      })
      .strict()
      .optional(),
    requires: z.array(z.string().min(1).max(100)).max(20).optional(),
    allowedDomains: allowedDomainsSchema.optional(),
  })
  .strict()
  .superRefine((front, ctx) => {
    if ((front.intervalMinutes === undefined) === (front.daily === undefined))
      ctx.addIssue({
        code: "custom",
        message:
          front.daily === undefined
            ? "Choose intervalMinutes or daily"
            : "Choose intervalMinutes or daily, not both",
        path: ["intervalMinutes"],
      });
  });

const fence =
  /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n([\s\S]*))?$/;

/** Parses and validates a watch file, or throws a `WatchFileError` naming the field. */
export function parseWatchFile(text: string): WatchFile {
  if (Buffer.byteLength(text) > watchFileLimit)
    throw new WatchFileError(
      `The file is larger than ${watchFileLimit / 1024} KiB`,
    );
  const match = fence.exec(text.replace(/^﻿/, ""));
  if (!match)
    throw new WatchFileError(
      "The file must start with a --- line, the settings, and a closing --- line",
    );
  // No custom tags, no aliases, no duplicate keys; a tag the schema lacks is only a warning.
  const doc = parseDocument(match[1] ?? "", {
    schema: "core",
    uniqueKeys: true,
    prettyErrors: true,
  });
  const problem = doc.errors[0] ?? doc.warnings[0];
  if (problem) throw new WatchFileError(problem.message);
  let data: unknown;
  try {
    data = doc.toJS({ maxAliasCount: 0 });
  } catch (error) {
    throw new WatchFileError(
      error instanceof Error ? error.message : String(error),
    );
  }
  const body = (match[2] ?? "").trim();
  const front = frontmatterSchema.safeParse(data);
  const checked = instruction.safeParse(body);
  const issues = [
    ...(front.success ? [] : front.error.issues),
    ...(checked.success
      ? []
      : checked.error.issues.map((issue) => ({
          ...issue,
          path: ["instruction"],
        }))),
  ];
  if (!front.success || !checked.success)
    throw new WatchFileError(
      issues
        .map((issue) =>
          issue.path.length
            ? `${issue.path.join(".")}: ${issue.message}`
            : issue.message,
        )
        .join("\n"),
    );
  const { name, requires, allowedDomains, intervalMinutes, daily } = front.data;
  return {
    name,
    ...(intervalMinutes !== undefined
      ? { intervalMinutes }
      : {
          daily: {
            time: daily!.time,
            timeZone:
              daily!.timeZone === undefined || daily!.timeZone === "local"
                ? hostTimeZone()
                : daily!.timeZone,
          },
        }),
    instruction: body,
    ...(requires ? { requires } : {}),
    ...(allowedDomains ? { allowedDomains } : {}),
  };
}

/** The file's `allowedDomains` that `allowed` lacks. */
export function missingDomains(file: WatchFile, allowed: string[]): string[] {
  return (file.allowedDomains ?? []).filter((d) => !allowed.includes(d));
}

/** What to add to `config.json` so runs reach `missing`, for an operator to do by hand. */
export function missingDomainsNote(missing: string[]): string {
  return `Runs need ${missing.join(", ")}, which config.json does not allow yet. Add them to its network.allowedDomains: "network": { "allowedDomains": ${JSON.stringify(missing)} }`;
}

/** A watch file's text: the settings as frontmatter, then the instruction. */
export function formatWatchFile(file: WatchFile): string {
  const front = stringify({
    name: file.name,
    ...(file.daily
      ? {
          daily: {
            // Quoted, so a reader that takes 08:30 as a base-60 number still reads text.
            time: Object.assign(new Scalar(file.daily.time), {
              type: "QUOTE_DOUBLE" as const,
            }),
            timeZone: file.daily.timeZone,
          },
        }
      : { intervalMinutes: file.intervalMinutes }),
  });
  return `---\n${front}---\n\n${file.instruction}\n`;
}

/** Where the bundled starters sit, the same relative path from `dist/` in a checkout and in the package. */
const startersDirectory = new URL(
  "../../../assistant/starters/",
  import.meta.url,
);

/** The bundled starter watch files, sorted by id; a starter the parser refuses is a fault. */
export async function readStarters(): Promise<AssistantWatchStartersResponse> {
  const names = (await readdir(startersDirectory))
    .filter((name) => name.endsWith(".md"))
    .sort();
  const starters = await Promise.all(
    names.map(async (name) => {
      const file = await readFile(new URL(name, startersDirectory), "utf8");
      try {
        return { id: name.slice(0, -3), name: parseWatchFile(file).name, file };
      } catch (error) {
        // A broken bundled file is a service fault, not the caller's invalid input.
        throw new Error(
          `Starter ${name} is invalid: ${error instanceof Error ? error.message : error}`,
        );
      }
    }),
  );
  return assistantWatchStartersResponseSchema.parse({
    apiVersion: assistantApiVersion,
    starters,
  });
}

/** What a request's file would import, or the parser's refusal; nothing is written. */
export function previewWatchFile(
  input: unknown,
  allowed: string[],
): AssistantWatchFilePreviewResponse {
  const { file } = assistantWatchFilePreviewSchema.parse(input);
  try {
    const watchFile = parseWatchFile(file);
    return assistantWatchFilePreviewResponseSchema.parse({
      apiVersion: assistantApiVersion,
      watchFile,
      missingDomains: missingDomains(watchFile, allowed),
    });
  } catch (error) {
    if (!(error instanceof WatchFileError)) throw error;
    return assistantWatchFilePreviewResponseSchema.parse({
      apiVersion: assistantApiVersion,
      refusal: error.message.slice(0, 2000),
    });
  }
}
