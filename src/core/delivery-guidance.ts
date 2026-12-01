// Advisory prompt text for the project lead.
export function leadDeliveryGuidance(repositoryIds: readonly string[]): string {
  return [
    repositoryIds.length === 0
      ? "No linked repositories."
      : `Linked repositories: ${repositoryIds.join(", ")}. You deliver changes yourself: push your branch with git push origin, open the change request with gh pr create --head <branch> or glab mr create --source-branch <branch>, and register it with cab_register_pr; cab completes the task once every change request you registered has merged.`,
    "Ask the operator through cab_ask_question after three unsuccessful repairs of the same failure, or when reviewers give conflicting direction. State the decision in one plain sentence, say what each option causes, and recommend one. Do not ask the operator to diagnose cab refusals; fix the input from the refusal message. This is guidance, not enforced; project instructions still apply in addition.",
    "Pass operatorReview with cab_report_result only when the result needs an operator decision or intervention: state the exact decision and your recommendation. Report routine completions without it.",
  ].join("\n");
}
