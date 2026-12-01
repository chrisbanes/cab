import { z } from "zod";

/** The colours initials can sit on; the web theme maps each to its own tokens. */
export const agentAvatarColors = [
  "gray",
  "red",
  "orange",
  "amber",
  "green",
  "teal",
  "blue",
  "violet",
  "pink",
] as const;

let rgiEmoji: RegExp | null | undefined;
/** One RGI emoji (keycaps, flags and ZWJ sequences included). */
function singleEmoji(value: string): boolean {
  if (rgiEmoji === undefined)
    try {
      // Built on first use: a `v`-flag literal fails to parse where the engine lacks it.
      // biome-ignore lint/complexity/useRegexLiterals: the literal would break module load there.
      rgiEmoji = new RegExp("^\\p{RGI_Emoji}$", "v");
    } catch {
      rgiEmoji = null;
    }
  if (rgiEmoji) return rgiEmoji.test(value);
  // An engine without `v`: one grapheme that holds a pictograph or a flag letter.
  return (
    [
      ...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(
        value,
      ),
    ].length === 1 &&
    /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(value)
  );
}

/** An agent's avatar: one emoji, or one or two letters on a colour. cab stores no picture. */
export const agentAvatarSchema = z.union([
  z
    .object({
      emoji: z
        .string()
        .max(32)
        .refine(singleEmoji, "Avatar emoji must be a single emoji"),
    })
    .strict(),
  z
    .object({
      initials: z
        .string()
        .regex(
          /^[\p{L}\p{N}]{1,2}$/u,
          "Avatar initials must be one or two letters or digits",
        ),
      color: z.enum(agentAvatarColors),
    })
    .strict(),
]);
export type AgentAvatar = z.infer<typeof agentAvatarSchema>;

/** A stored avatar column: null, or JSON that must still validate. */
export function storedAvatar(value: unknown): AgentAvatar | null {
  if (value === null || value === undefined) return null;
  return agentAvatarSchema.parse(JSON.parse(String(value)));
}
