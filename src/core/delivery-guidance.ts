import { type DeliveryPolicy, repositoryDeliverySettings } from "./delivery.js";
import { isCodeHostGrant, repositoryDeliveryLevel } from "./delivery-levels.js";

const mergeBlockers = "once the PR has no merge blockers";

// Advisory prompt text for the project lead; cab tools still enforce grants.
export function leadDeliveryGuidance(
  policy: Pick<DeliveryPolicy, "mode" | "grants"> &
    Partial<Pick<DeliveryPolicy, "repositories" | "requiredChecks">>,
  repositoryIds: readonly string[],
): string {
  const mergeCaveat =
    policy.mode !== "through-merge"
      ? " This project's delivery mode refuses pr.merge, so stop at a green PR."
      : "";
  const line = (repositoryId: string): string => {
    const method = repositoryDeliverySettings(policy, repositoryId).mergeMethod;
    const unset =
      " No merge method is configured, so pr.merge is held until the operator sets one.";
    const using = method ? ` with the ${method} method` : "";
    switch (repositoryDeliveryLevel(policy.grants, repositoryId)) {
      case "open-prs":
        return "Open PRs: stop at a green PR, because the operator merges. Do not request pr.merge.";
      case "merge-with-approval":
        return `Merge with my approval: ${mergeBlockers}, request pr.merge${using}, which waits for operator approval.${method ? "" : unset}${mergeCaveat}`;
      case "merge-when-ready":
        return `Merge when ready: ${mergeBlockers}, perform pr.merge${using}.${method ? "" : unset}${mergeCaveat}`;
      case "not-set-up":
        return "Not set up: cab grants no code-host actions here, so you deliver yourself. Push your branch with git push origin, open the change request with gh pr create --head <branch> or glab mr create --source-branch <branch>, and register it with cab_register_pr; cab completes the task once every change request you registered has merged.";
      case "custom": {
        const granted = policy.grants.filter(
          (g) => isCodeHostGrant(g) && g.repositoryId === repositoryId,
        );
        const caveat = granted.some((g) => g.action === "pr.merge")
          ? `${method ? ` Merge with the ${method} method.` : unset}${mergeCaveat}`
          : "";
        return `Custom: granted code-host actions are ${granted.map((g) => `${g.action} (${g.mode})`).join(", ")}.${caveat}`;
      }
    }
  };
  return [
    "Delivery levels for linked repositories:",
    ...(repositoryIds.length === 0
      ? ["No linked repositories."]
      : repositoryIds.map(
          (id) =>
            `- ${id}: ${line(id)}${
              policy.grants.some(
                (g) => g.action === "pr.update-branch" && g.repositoryId === id,
              )
                ? " If the PR is behind a base whose rules require an up-to-date branch, request pr.update-branch; once cab confirms it, fetch the task branch before further commits."
                : ""
            }`,
        )),
    "At every level, ask the operator through cab_ask_question after three unsuccessful repairs of the same failure, or when reviewers give conflicting direction. State the decision in one plain sentence, say what each option causes, and recommend one. Do not ask the operator to diagnose cab refusals; fix the input from the refusal message. This is guidance, not enforced; project instructions still apply in addition.",
    "Pass operatorReview with cab_report_result only when the result needs an operator decision or intervention: state the exact decision and your recommendation. Report routine completions without it.",
  ].join("\n");
}
