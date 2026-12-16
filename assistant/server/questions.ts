import { z } from "zod";

export const questionPayloadLimit = 256 * 1024;
const identity = z.string().min(1).max(512);
const prose = z.string().max(16000);
const count = z.number().int().min(0).max(101);
const option = z
  .object({ id: identity, label: identity, description: prose.optional() })
  .strict();
const common = {
  id: identity,
  label: identity,
  description: prose.optional(),
  required: z.boolean(),
  maxLength: z.number().int().min(0).max(16000).optional(),
  minLength: z.number().int().min(0).max(16000).optional(),
};
const choices = {
  options: z.array(option).min(1).max(100),
  customAllowed: z.boolean(),
  recommended: z.array(identity).max(100).optional(),
  preselected: z.array(identity).max(100).optional(),
};
export function canSupplyCustomText(question: {
  customAllowed: boolean;
  maxLength?: number | undefined;
  minLength?: number | undefined;
}) {
  return (
    question.customAllowed &&
    (question.maxLength ?? 16000) >= Math.max(1, question.minLength ?? 0)
  );
}
export const questionFormSchema = z
  .object({
    version: z.literal(1),
    questions: z
      .array(
        z.discriminatedUnion("kind", [
          z
            .object({
              ...common,
              kind: z.literal("free-text"),
              preselected: prose.optional(),
            })
            .strict(),
          z
            .object({ ...common, ...choices, kind: z.literal("single-choice") })
            .strict(),
          z
            .object({
              ...common,
              ...choices,
              kind: z.literal("multiple-choice"),
              minSelections: count.optional(),
              maxSelections: count.optional(),
            })
            .strict(),
        ]),
      )
      .min(1)
      .max(32),
  })
  .strict()
  .superRefine((form, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: "custom", path, message });
    const ids = new Set<string>();
    form.questions.forEach((q, i) => {
      const path = ["questions", i];
      if (ids.has(q.id)) issue([...path, "id"], "Duplicate question identity");
      ids.add(q.id);
      if ((q.minLength ?? 0) > (q.maxLength ?? 16000))
        issue(path, "Invalid text constraints");
      if (q.kind === "free-text") {
        if (q.required && (q.maxLength ?? 16000) === 0)
          issue(path, "Required text must allow a nonempty answer");
        return;
      }
      const options = new Set(q.options.map((o) => o.id));
      if (options.size !== q.options.length)
        issue([...path, "options"], "Duplicate option identity");
      for (const key of ["recommended", "preselected"] as const) {
        const values = q[key] ?? [];
        if (
          new Set(values).size !== values.length ||
          values.some((v) => !options.has(v)) ||
          (q.kind === "single-choice" && values.length > 1)
        )
          issue([...path, key], "Invalid option identities");
      }
      if (q.kind === "multiple-choice") {
        const customAvailable = canSupplyCustomText(q);
        const available = q.options.length + Number(customAvailable);
        const minimum = Math.max(
          Number(q.required),
          q.minSelections ?? Number(q.required),
        );
        if (
          minimum > (q.maxSelections ?? available) ||
          (q.maxSelections ?? available) > available
        )
          issue(path, "Invalid selection constraints");
      }
    });
    if (
      new TextEncoder().encode(JSON.stringify(form)).byteLength >
      questionPayloadLimit
    )
      issue([], "Question payload exceeds limit");
  });
export type QuestionForm = z.infer<typeof questionFormSchema>;
export const questionAnswerSchema = z
  .object({ optionIds: z.array(identity).max(100), text: prose })
  .strict();
// Parse own entries explicitly: Zod record intentionally omits __proto__, which
// is a supported literal question identity rather than a prototype operation.
export function ownEntriesRecord<V>(
  keySchema: z.ZodType<string>,
  valueSchema: z.ZodType<V>,
) {
  return z.unknown().transform((input, ctx): Record<string, V> => {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      ctx.addIssue({ code: "custom", message: "Expected answer dictionary" });
      return z.NEVER;
    }
    const entries: Array<[string, V]> = [];
    let invalid = false;
    for (const [id, value] of Object.entries(input)) {
      const key = keySchema.safeParse(id),
        answer = valueSchema.safeParse(value);
      if (!key.success) {
        invalid = true;
        for (const issue of key.error.issues)
          ctx.addIssue({ ...issue, path: [id, ...issue.path] });
      }
      if (!answer.success) {
        invalid = true;
        for (const issue of answer.error.issues)
          ctx.addIssue({ ...issue, path: [id, ...issue.path] });
      }
      if (key.success && answer.success) entries.push([key.data, answer.data]);
    }
    return invalid ? z.NEVER : Object.fromEntries(entries);
  });
}
/** A decision's answers by question identity, each entry checked by `entry`, within the payload limit. */
export const answersOf = <V>(entry: z.ZodType<V>) =>
  ownEntriesRecord(identity, entry).superRefine((answers, ctx) => {
    if (
      new TextEncoder().encode(JSON.stringify(answers)).byteLength >
      questionPayloadLimit
    )
      ctx.addIssue({ code: "custom", message: "Answer payload exceeds limit" });
  });
export const questionAnswersSchema = answersOf(questionAnswerSchema);
export type QuestionAnswers = z.infer<typeof questionAnswersSchema>;
export function validateQuestionAnswers(
  form: QuestionForm,
  input: unknown,
): QuestionAnswers {
  const answers = questionAnswersSchema.parse(input);
  const errors: z.core.$ZodIssue[] = [];
  const issue = (id: string, message: string) =>
    errors.push({ code: "custom", path: [id], message });
  if (
    Object.keys(answers).length !== form.questions.length ||
    Object.keys(answers).some((id) => !form.questions.some((q) => q.id === id))
  )
    issue("", "Incomplete or unknown answer identities");
  for (const q of form.questions) {
    const answer = Object.hasOwn(answers, q.id) ? answers[q.id] : undefined;
    if (!answer) {
      issue(
        q.id,
        "Answer is required (optional questions use an explicit empty answer)",
      );
      continue;
    }
    const { optionIds, text } = answer;
    const empty = !optionIds.length && !text.length;
    if (empty && !q.required) continue;
    if (q.required && empty) {
      issue(q.id, "Answer is required");
      continue;
    }
    if (
      text.length > (q.maxLength ?? 16000) ||
      (text.length > 0 && text.length < (q.minLength ?? 0))
    )
      issue(q.id, "Text length is outside the requested bounds");
    if (q.kind === "free-text") {
      if (optionIds.length || text.length < (q.minLength ?? 0))
        issue(q.id, "Invalid free-text answer");
    } else {
      if (
        new Set(optionIds).size !== optionIds.length ||
        optionIds.some((id) => !q.options.some((o) => o.id === id)) ||
        (text.length > 0 && !q.customAllowed)
      )
        issue(q.id, "Invalid selected option or custom text");
      const selections = optionIds.length + Number(text.length > 0);
      if (q.kind === "single-choice" && selections > 1)
        issue(q.id, "Choose one option or custom text");
      if (
        q.kind === "multiple-choice" &&
        (selections < (q.minSelections ?? Number(q.required)) ||
          selections >
            (q.maxSelections ??
              q.options.length + Number(canSupplyCustomText(q))))
      )
        issue(q.id, "Selection count is outside the requested bounds");
    }
  }
  if (errors.length) throw new z.ZodError(errors);
  return answers;
}
/** A deadline as the agent gives it: ISO 8601 with a UTC offset, after 1970 as reads require. */
const deadlineSchema = z.iso
  .datetime({ offset: true })
  .refine((value) => Date.parse(value) > 0, "Deadline must be after 1970");
const preparationMinutesSchema = z.number().int().min(0).max(10080);
/**
 * Optional on a question: when it must be settled by, how long the operator needs first, and when
 * it stops being actionable (it then reads withdrawn).
 */
const deadlineFields = {
  deadline: deadlineSchema.optional(),
  preparationMinutes: preparationMinutesSchema.optional(),
  expiresAt: deadlineSchema.optional(),
};

/**
 * Why a decision's expiry is refused, or null: it must be later than `now` and no earlier than
 * its deadline. Epoch milliseconds; null means none.
 */
export function expiryRefusal(
  deadline: number | null,
  expiresAt: number | null,
  now: number,
): string | null {
  if (expiresAt === null) return null;
  if (expiresAt <= now)
    return "Request refused. `expiresAt` must be later than now.";
  if (deadline !== null && expiresAt < deadline)
    return "Request refused. `expiresAt` must not be before `deadline`.";
  return null;
}

/**
 * What an agent checked before asking: a fact with an optional status and check time, or a source
 * with an optional http(s) link and quote. Display text only; cab fetches nothing.
 */
export const evidenceSchema = z
  .array(
    z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("fact"),
          label: z.string().min(1).max(120),
          value: z.string().min(1).max(500),
          checkedAt: z.iso.datetime({ offset: true }).optional(),
          status: z.enum(["ok", "warn", "fail"]).optional(),
        })
        .strict(),
      z
        .object({
          kind: z.literal("source"),
          label: z.string().min(1).max(120),
          url: z
            .string()
            .max(2048)
            .refine(isWebUrl, "A source link must be an http: or https: URL")
            .optional(),
          quote: z.string().min(1).max(500).optional(),
        })
        .strict(),
    ]),
  )
  .max(8);
export type Evidence = z.infer<typeof evidenceSchema>;
/**
 * A failed parse's issues with each union's own, from the branch nearest to matching, so a
 * refusal names the field to fix (`evidence.0.url`) rather than only `Invalid input`.
 */
export function refusalIssues(issues: z.core.$ZodIssue[]): z.core.$ZodIssue[] {
  return issues.flatMap((issue) => {
    if (issue.code !== "invalid_union" || !issue.errors.length) return [issue];
    const nearest = issue.errors.reduce((best, branch) =>
      branch.length < best.length ? branch : best,
    );
    return refusalIssues(
      nearest.map((inner) => ({
        ...inner,
        path: [...issue.path, ...inner.path],
      })),
    );
  });
}
function isWebUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

const evidenceField = { evidence: evidenceSchema.optional() };
export const questionToolArgumentsSchema = z.union([
  z
    .object({
      question: z.string().min(1).max(16000),
      context: z.string().min(1).max(16000).optional(),
      ...deadlineFields,
      ...evidenceField,
    })
    .strict(),
  z
    .object({ form: questionFormSchema, ...deadlineFields, ...evidenceField })
    .strict(),
]);

/**
 * `cab_set_deadline`: moves or clears (null) the deadline or expiry of one of the task's open
 * decisions. An omitted field is kept; at least one is given.
 */
export const setDeadlineToolArgumentsSchema = z
  .object({
    decisionId: z.string().min(1).max(64),
    deadline: deadlineSchema.nullable().optional(),
    preparationMinutes: preparationMinutesSchema.optional(),
    expiresAt: deadlineSchema.nullable().optional(),
  })
  .strict()
  .refine(
    (args) => args.deadline !== undefined || args.expiresAt !== undefined,
    "Pass `deadline`, `expiresAt` or both",
  );

// Request headline rules for agent-written questions and approvals. They apply
// at the cab tools only; stored forms and native runtime questions are not checked.
const lineBreak = /[\r\n\u2028\u2029]/u;
const identifierPatterns: ReadonlyArray<readonly [string, RegExp]> = [
  ["a UUID", /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i],
  [
    "a SHA (a hex run of 7–40 characters with a digit)",
    /(?<![0-9a-z])(?=[a-f]*[0-9])[0-9a-f]{7,40}(?![0-9a-z])/i,
  ],
  // cab's failure codes are provider-http-<status>, a few single words, or two or more
  // hyphenated words; prose such as "provider-neutral" is one word and passes.
  [
    "a provider failure code (provider-<code>)",
    /\bprovider-(?:http-\d{3}|error|failure|timeout|[a-z]+(?:-[a-z]+)+)\b/,
  ],
  // A typed prefix, then base64: PVTI_lAHO…, I_kwDO…, PR_kwDO…, R_kgDO….
  [
    "a GitHub node ID",
    /(?<![A-Za-z0-9_])[A-Z]{1,6}_[a-z](?=[A-Za-z0-9_-]*[A-Z0-9])[A-Za-z0-9_-]{7,}/,
  ],
];
export function headlineProblems(field: string, text: string, limit: number) {
  const problems: string[] = [];
  const length = [...text].length;
  if (length > limit)
    problems.push(
      `\`${field}\` is ${length} characters; the limit is ${limit}.`,
    );
  if (lineBreak.test(text))
    problems.push(`\`${field}\` contains a line break; keep it to one line.`);
  const identifier = identifierPatterns.find(([, pattern]) =>
    pattern.test(text),
  );
  if (identifier)
    problems.push(`\`${field}\` contains ${identifier[0]}; name it in words.`);
  return problems;
}
function headlineRefusal(problems: string[]) {
  if (!problems.length) return null;
  const text = `Request refused. ${problems.join(" ")} State the decision in one plain sentence without identifiers, put background in description or context, and say what each option causes.`;
  return text.length > 1000 ? `${text.slice(0, 997)}...` : text;
}
export function questionToolRefusal(
  args: z.infer<typeof questionToolArgumentsSchema>,
): string | null {
  if ("question" in args)
    return headlineRefusal(headlineProblems("question", args.question, 120));
  return headlineRefusal(
    args.form.questions.flatMap((q, i) => {
      const path = `form.questions[${i}]`;
      return [
        ...headlineProblems(`${path}.label`, q.label, 120),
        ...(q.kind === "free-text"
          ? []
          : q.options.flatMap((o, j) => [
              ...headlineProblems(`${path}.options[${j}].label`, o.label, 80),
              ...(o.description?.trim()
                ? []
                : [
                    `\`${path}.options[${j}].description\` is missing; say what choosing this option causes.`,
                  ]),
            ])),
      ];
    }),
  );
}
export function nativeQuestionForm(
  questions: StructuredQuestionSet,
): QuestionForm {
  return questionFormSchema.parse({
    version: 1,
    questions: questions.map((q) => ({
      id: q.id,
      kind: "single-choice",
      label: q.header,
      description: q.question,
      required: true,
      customAllowed: q.isOther,
      options: q.options.map((o, i) => ({
        id: String(i),
        label: o.label,
        description: o.description,
      })),
    })),
  });
}
export function nativeQuestionAnswers(
  form: QuestionForm,
  answers: QuestionAnswers,
): StructuredQuestionAnswers {
  validateQuestionAnswers(form, answers);
  return Object.fromEntries(
    form.questions.map((q) => {
      const answer = answers[q.id]!;
      return [
        q.id,
        {
          answers: [
            answer.text ||
              (q.kind !== "free-text"
                ? q.options.find((o) => o.id === answer.optionIds[0])?.label
                : undefined) ||
              "",
          ],
        },
      ];
    }),
  );
}

// Native runtime questions (Codex `request_user_input`), copied from the legacy structured questions.
export const questionIdentity = z.string().min(1).max(512);
const questionText = z.string().min(1).max(16000);
export const structuredQuestionSetSchema = z
  .array(
    z
      .object({
        id: questionIdentity,
        header: questionIdentity,
        question: questionText,
        isOther: z.boolean(),
        isSecret: z.literal(false),
        options: z
          .array(
            z
              .object({
                label: questionIdentity,
                description: z.string().max(16000),
              })
              .strict(),
          )
          .min(1)
          .max(100),
      })
      .strict(),
  )
  .min(1)
  .max(32)
  .superRefine((questions, ctx) => {
    const ids = new Set<string>();
    for (const q of questions) {
      if (ids.has(q.id))
        ctx.addIssue({
          code: "custom",
          message: "Duplicate question identity",
        });
      ids.add(q.id);
      const labels = new Set<string>();
      for (const option of q.options) {
        if (labels.has(option.label))
          ctx.addIssue({ code: "custom", message: "Duplicate option label" });
        labels.add(option.label);
      }
    }
  });
export type StructuredQuestionSet = z.infer<typeof structuredQuestionSetSchema>;
export type StructuredQuestionAnswers = Record<string, { answers: string[] }>;
