import {
  claudePolicyDisclosure as claudeDisclosure,
  codexPolicyDisclosure as codexDisclosure,
} from "../operator/policy-disclosure.js";

export type { PolicyDisclosure } from "../operator/policy-disclosure.js";

/** The service writes the disclosure with task; the web says it again with item. */
export const codexPolicyDisclosure = () => codexDisclosure("task");
export const claudePolicyDisclosure = (input: unknown, workspace: string) =>
  claudeDisclosure(input, workspace, "task");
