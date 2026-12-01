import type { DeliveryPolicy } from "./delivery.js";

type Grant = DeliveryPolicy["grants"][number];

/** The mode a new grant of each kind starts in (ADR-1032): reversible, cab-owned actions are allowed. */
export const defaultGrantModes: Record<Grant["action"], "allow" | "approval"> =
  {
    "branch.push": "allow",
    "issue.comment": "allow",
    "project.item.add": "allow",
    "project.field": "allow",
    "issue.edit": "approval",
    "issue.create": "approval",
    "branch.force-push": "approval",
    "branch.adopt": "approval",
  };

export const defaultGrantMode = (action: Grant["action"]) =>
  defaultGrantModes[action];
