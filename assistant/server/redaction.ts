import type {
  Evidence,
  QuestionAnswers,
  QuestionForm,
  StructuredQuestionSet,
} from "./questions.js";

/** The installation-wide bound on the private values redaction excludes; reaching it fails closed with a named reason. */
export const redactionExclusionLimits = {
  values: 4096,
  bytes: 16 * 1024 * 1024,
  valueBytes: 64 * 1024,
} as const;

const maxTextBytes = 64 * 1024;

/** True when the distinct values fit the count and total UTF-8 size bounds. */
export function withinRedactionLimits(values: readonly string[]): boolean {
  const distinct = new Set(values);
  if (distinct.size > redactionExclusionLimits.values) return false;
  let bytes = 0;
  for (const value of distinct) {
    bytes += Buffer.byteLength(value);
    if (bytes > redactionExclusionLimits.bytes) return false;
  }
  return true;
}

const sensitiveAssignment =
  /((?:"?(?:password|passwd|token|api[_-]?key|secret)[\w-]*"?)\s*[:=]\s*)(?:"(?:\\.|[^"\\])*(?:"|\\?$)|'(?:\\.|[^'\\])*(?:'|\\?$)|([^\s,;]+))/gi;
const authorizationHeader = /\b(authorization\s*:\s*)[^\r\n]+/gi;
const bearerToken = /\b(bearer\s+)[^\s,;]+/gi;
// Long unfinished authorities can contain credentials beyond the bounded lookahead.
const urlCredentials =
  /\b([a-z][a-z0-9+.-]*:\/\/)(?:[^/?#\s]+(?=@)|[^/?#\s]{16000,}$)/gi;
/** Patterns redact what follows their first group. */
const patterns: readonly RegExp[] = [
  authorizationHeader,
  bearerToken,
  sensitiveAssignment,
  urlCredentials,
];

/** Validated, deduplicated exclusions, or undefined when they cannot be used safely. */
function validExclusions(
  excludedValues: readonly string[],
): string[] | undefined {
  const values = new Set<string>();
  for (const value of excludedValues) {
    if (
      typeof value !== "string" ||
      Buffer.byteLength(value, "utf8") > redactionExclusionLimits.valueBytes
    )
      return undefined;
    if (value.length > 0) values.add(value);
  }
  const list = [...values];
  return withinRedactionLimits(list) ? list : undefined;
}

/** Each redacted `[start, stop)` span of `text`, sorted by start. */
function redactionSpans(
  text: string,
  values: readonly string[],
): [start: number, stop: number][] {
  const spans: [number, number][] = [];
  for (const value of values)
    for (
      let at = text.indexOf(value);
      at !== -1;
      at = text.indexOf(value, at + value.length)
    )
      spans.push([at, at + value.length]);
  for (const pattern of patterns)
    for (const match of text.matchAll(pattern)) {
      const start = match.index + (match[1]?.length ?? 0);
      spans.push([start, match.index + match[0].length]);
    }
  return spans.sort((a, b) => a[0] - b[0]);
}

/**
 * `text` with every excluded value and credential pattern replaced by `[redacted]`, or undefined
 * when it cannot be redacted safely: the text is too large or the exclusions are invalid.
 */
export function sanitizeText(
  text: string,
  excludedValues: readonly string[],
): string | undefined {
  if (Buffer.byteLength(text, "utf8") > maxTextBytes) return undefined;
  const values = validExclusions(excludedValues);
  if (!values) return undefined;
  // Spans are found on the original text and merged, so neither an exact value nor
  // a pattern can rewrite the other's anchor (an instruction holding `token=…`).
  let result = "";
  let end = 0;
  for (const [start, stop] of redactionSpans(text, values)) {
    if (start < end) {
      if (stop > end) end = stop;
      continue;
    }
    result += `${text.slice(end, start)}[redacted]`;
    end = stop;
  }
  return result + text.slice(end);
}

/**
 * True when every string survives redaction unchanged, so it may be shown whole. Callers pass
 * only strings an agent or operator supplied, never cab's own schema names and literals.
 */
export function intact(
  strings: readonly string[],
  excluded: readonly string[] | undefined,
): boolean {
  return (
    !!excluded &&
    strings.every((s) => s.length <= 16000 && sanitizeText(s, excluded) === s)
  );
}

/** The id cab itself assigns the one question of a plain question with context. */
const cabAnswerId = "answer";

/** A form's agent-supplied strings: ids, labels, descriptions, option text. */
export function formStrings(form: QuestionForm): string[] {
  return form.questions.flatMap((q) => [
    ...(q.id === cabAnswerId ? [] : [q.id]),
    q.label,
    ...(q.description === undefined ? [] : [q.description]),
    ...(q.kind === "free-text"
      ? q.preselected === undefined
        ? []
        : [q.preselected]
      : // `recommended` and `preselected` repeat option ids.
        q.options.flatMap((o) => [
          o.id,
          o.label,
          ...(o.description === undefined ? [] : [o.description]),
        ])),
  ]);
}

/** A native request's agent-supplied strings. */
export function nativeStrings(questions: StructuredQuestionSet): string[] {
  return questions.flatMap((q) => [
    q.id,
    q.header,
    q.question,
    ...q.options.flatMap((o) => [o.label, o.description]),
  ]);
}

/** An answer set's strings: the operator's text and chosen ids, and keys that are question ids. */
export function answerStrings(answers: QuestionAnswers | null): string[] {
  return Object.entries(answers ?? {}).flatMap(([id, a]) => [
    ...(id === cabAnswerId ? [] : [id]),
    ...a.optionIds,
    a.text,
  ]);
}

/** A decision's evidence strings: every agent-supplied label, value, time, link and quote. */
export function evidenceStrings(evidence: Evidence): string[] {
  return evidence.flatMap((e) =>
    e.kind === "fact"
      ? [e.label, e.value, ...(e.checkedAt === undefined ? [] : [e.checkedAt])]
      : [
          e.label,
          ...(e.url === undefined ? [] : [e.url]),
          ...(e.quote === undefined ? [] : [e.quote]),
        ],
  );
}
