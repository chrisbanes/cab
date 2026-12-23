import {
  type QuestionAnswers,
  type QuestionForm,
  validateQuestionAnswers,
} from "../../server/questions.js";

/** Validation issues by question id (`""` for the form), empty when the answers are valid. */
function answerIssues(form: QuestionForm, answers: QuestionAnswers) {
  const errors: Record<string, string> = Object.create(null);
  try {
    validateQuestionAnswers(form, answers);
  } catch (error) {
    const parsed = error as {
      issues?: Array<{ path: PropertyKey[]; message: string }>;
    };
    for (const issue of parsed.issues ?? [])
      errors[String(issue.path[0] ?? "")] = issue.message;
    if (!Object.keys(errors).length) errors[""] = "Answer validation failed";
  }
  return errors;
}

/** Questions whose current answer is valid; an empty optional question counts as complete. */
export function completedQuestionCount(
  form: QuestionForm,
  answers: QuestionAnswers,
) {
  const errors = answerIssues(form, answers);
  return form.questions.filter((q) => !(q.id in errors)).length;
}

/**
 * What the operator selected per question ("Q1 · Red + Home", or "Red + Home" when the ask had one
 * question), and the numbers that still need an answer.
 */
export function answerSummary(form: QuestionForm, answers: QuestionAnswers) {
  const errors = answerIssues(form, answers),
    lines: string[] = [],
    missing: string[] = [];
  form.questions.forEach((q, index) => {
    const answer = answers[q.id],
      parts = [
        ...(q.kind === "free-text"
          ? []
          : (answer?.optionIds ?? []).map(
              (id) => q.options.find((o) => o.id === id)?.label ?? id,
            )),
        ...(answer?.text ? [answer.text] : []),
      ];
    const chosen = parts.join(" + ");
    if (parts.length)
      lines.push(
        form.questions.length === 1 ? chosen : `Q${index + 1} · ${chosen}`,
      );
    if (q.id in errors) missing.push(`Q${index + 1}`);
  });
  return { lines, missing };
}
