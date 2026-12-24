// Inline Markdown in agent-written text: `code`, **bold** and *emphasis*. Nothing else is
// interpreted, so links, images, HTML and block syntax stay as typed.

export type InlineSegment =
  | { kind: "text" | "code"; text: string }
  | { kind: "strong" | "em"; parts: InlineSegment[] };

// Code spans first, then bare web addresses and the stars of path globs, never markers.
const literals =
  /(?<!`)(`+)(?!`)([^\n]+?)(?<!`)\1(?!`)|https?:\/\/[^\s<>`]*[^\s<>`*_.,:;!?)\]'"]|\*+(?=\/)|(?<=\/)\*+/g;

// A marker opens before a non-space and closes after one, never inside a word or a longer run,
// and both are on one line.
const emphasis = new RegExp(
  (
    [
      ["\\*\\*", "\\*"],
      ["__", "_"],
      ["\\*", "\\*"],
      ["_", "_"],
    ] as const
  )
    .map(
      ([mark, c]) =>
        `(?<![\\p{L}\\p{N}${c}])${mark}(?![\\s${c}])([^\\n]*?[^\\s${c}])${mark}(?![\\p{L}\\p{N}${c}])`,
    )
    .join("|"),
  "gu",
);

/** The text as plain, code and emphasised parts, in order. */
export function parseInline(text: string): InlineSegment[] {
  const codes: { start: number; end: number; text: string }[] = [];
  // Literal runs are blanked with a non-space, non-word character, so markers can't pair inside.
  const masked = text.replace(
    literals,
    (
      match: string,
      ticks: string | undefined,
      code: string | undefined,
      at,
    ) => {
      if (ticks && code !== undefined)
        codes.push({ start: at, end: at + match.length, text: code });
      return "\uE000".repeat(match.length);
    },
  );
  const plain = (from: number, to: number) => {
    const parts: InlineSegment[] = [];
    let at = from;
    for (const code of codes) {
      if (code.start < from || code.end > to) continue;
      if (code.start > at)
        parts.push({ kind: "text", text: text.slice(at, code.start) });
      parts.push({ kind: "code", text: code.text });
      at = code.end;
    }
    if (to > at) parts.push({ kind: "text", text: text.slice(at, to) });
    return parts;
  };
  const walk = (from: number, to: number): InlineSegment[] => {
    const parts: InlineSegment[] = [];
    let at = from;
    for (const match of masked.slice(from, to).matchAll(emphasis)) {
      const start = from + match.index;
      const end = start + match[0].length;
      const strong = (match[1] ?? match[2]) !== undefined;
      const width = strong ? 2 : 1;
      parts.push(...plain(at, start), {
        kind: strong ? "strong" : "em",
        parts: walk(start + width, end - width),
      });
      at = end;
    }
    parts.push(...plain(at, to));
    return parts;
  };
  return walk(0, text.length);
}

const words = (parts: readonly InlineSegment[]): string =>
  parts
    .map((part) => ("parts" in part ? words(part.parts) : part.text))
    .join("");

/** The text without its recognised markers, for places that show only plain text. */
export const plainText = (text: string): string => words(parseInline(text));
