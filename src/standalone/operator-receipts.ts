import type { DomainCommandOutcome } from "../core/command-results.js";
import {
  type CommandReceipt,
  commandReceiptSchema,
} from "../operator/contracts.js";

/** A stored result that lacks a field the requested receipt type needs. */
export class ReceiptShapeError extends Error {
  constructor() {
    super("Stored result does not match the command type");
    this.name = "ReceiptShapeError";
  }
}

/**
 * Projects a validated domain result into its public receipt. Private text is never
 * copied into a receipt; each command variant names the fields it exposes.
 */
export function commandReceipt(
  outcome: DomainCommandOutcome,
  key: string,
  resourceId: string,
): CommandReceipt {
  const result = (() => {
    switch (outcome.type) {
      case "assignment.apply":
        return {
          kind: "domain" as const,
          key,
          recorded: true as const,
          result: {
            id: outcome.result.id,
            taskId: outcome.result.taskId,
            projectId: outcome.result.projectId,
            version: outcome.result.version,
            profileRevision: outcome.result.profileRevision,
            instructionsRevision: outcome.result.instructionsRevision,
          },
        };
      case "project.create":
      case "project.configure":
      case "project.reasoning.delete":
        return {
          kind: "configuration" as const,
          key,
          recorded: true as const,
          result: {
            commandType: outcome.type,
            resourceId: outcome.result.id,
            version: outcome.result.version,
            paused: outcome.result.paused === 1,
            leadProfileId: outcome.result.leadProfileId,
            instructionsRevision: outcome.result.instructionsRevision,
          },
        };
      case "project.archive":
      case "project.restore":
        return {
          kind: "configuration" as const,
          key,
          recorded: true as const,
          result: {
            commandType: outcome.type,
            resourceId: outcome.result.id,
            version: outcome.result.version,
            archived: outcome.result.archived === 1,
            paused: outcome.result.paused === 1,
          },
        };
      case "project.delete":
        return {
          kind: "configuration" as const,
          key,
          recorded: true as const,
          result: {
            commandType: outcome.type,
            resourceId: outcome.result.projectId,
            deletedAt: outcome.result.deletedAt,
          },
        };
      case "profile.create":
      case "profile.configure":
        return {
          kind: "configuration" as const,
          key,
          recorded: true as const,
          result: {
            commandType: outcome.type,
            resourceId: outcome.result.id,
            version: outcome.result.version,
            revoked: outcome.result.revoked === 1,
            ...(outcome.result.avatarOnly || outcome.result.unrevised
              ? { unrevised: true as const }
              : {}),
          },
        };
      case "permitted-agents.configure":
        return {
          kind: "configuration" as const,
          key,
          recorded: true as const,
          result: {
            commandType: outcome.type,
            resourceId,
            version: outcome.result.version,
          },
        };
      case "delivery.configure":
        return {
          kind: "configuration" as const,
          key,
          recorded: true as const,
          result: {
            commandType: outcome.type,
            resourceId,
            version: outcome.result.version,
            credentialConfigured: outcome.result.credentialConfigured,
          },
        };
      case "status-mapping.configure":
        return {
          kind: "configuration" as const,
          key,
          recorded: true as const,
          result: {
            commandType: outcome.type,
            resourceId,
            version: outcome.result.version,
            mappedEventCount: Object.values(
              outcome.result.mapping?.events ?? {},
            ).filter((option) => option !== null).length,
          },
        };
      case "github.configure":
        return {
          kind: "configuration" as const,
          key,
          recorded: true as const,
          result: {
            commandType: outcome.type,
            resourceId,
            version: outcome.result.version,
            credentialConfigured: outcome.result.credentialRef !== null,
            selectionCount: outcome.result.selections.length,
            ...(outcome.result.repositories === undefined
              ? {}
              : { repositoryCount: outcome.result.repositories.length }),
          },
        };
      case "jira.configure":
        return {
          kind: "configuration" as const,
          key,
          recorded: true as const,
          result: {
            commandType: outcome.type,
            resourceId,
            version: outcome.result.version,
            selectionCount: outcome.result.selections.length,
          },
        };
      case "repositories.configure":
        return {
          kind: "configuration" as const,
          key,
          recorded: true as const,
          result: {
            commandType: outcome.type,
            resourceId,
            version: outcome.result.version,
            repositoryCount: outcome.result.repositories.length,
          },
        };
      case "github.activate":
        return {
          kind: "configuration" as const,
          key,
          recorded: true as const,
          result: {
            commandType: "github.preview" as const,
            resourceId: outcome.result.projectId,
            selectionId: outcome.result.selectionId,
            configVersion: outcome.result.configVersion,
            active: outcome.result.active,
            ...(outcome.result.alreadyActive === undefined
              ? {}
              : { alreadyActive: outcome.result.alreadyActive }),
          },
        };
      case "capacity.configure":
        return {
          kind: "configuration" as const,
          key,
          recorded: true as const,
          result: {
            commandType: outcome.type,
            resourceId: "system:capacity" as const,
            globalLimit: outcome.result.globalLimit,
            projectOverrides: outcome.result.projectOverrides,
            ...("minimumLeadSlots" in outcome.result
              ? {
                  minimumLeadSlots: outcome.result.minimumLeadSlots,
                  agentOverrides: outcome.result.agentOverrides,
                }
              : {}),
          },
        };
      case "getting-started.configure":
        return {
          kind: "configuration" as const,
          key,
          recorded: true as const,
          result: {
            commandType: outcome.type,
            resourceId: "system:getting-started" as const,
            dismissed: outcome.result.dismissed,
          },
        };
      case "runtime.configure":
        return {
          kind: "configuration" as const,
          key,
          recorded: true as const,
          result: {
            commandType: outcome.type,
            resourceId: `system:runtime:${outcome.result.harness}` as const,
            harness: outcome.result.harness,
            enabled: outcome.result.enabled,
          },
        };
      case "code-host-credential.configure":
        return {
          kind: "configuration" as const,
          key,
          recorded: true as const,
          result: {
            commandType: outcome.type,
            resourceId:
              resourceId as `system:code-host-credential:gitlab:${string}`,
            configured: outcome.result.configured,
          },
        };
      case "issue-tracker-credential.configure":
        return {
          kind: "configuration" as const,
          key,
          recorded: true as const,
          result: {
            commandType: outcome.type,
            resourceId:
              resourceId as `system:issue-tracker-credential:jira:${string}`,
            configured: outcome.result.configured,
          },
        };
      case "discovery.configure":
      case "claude-token.configure":
        return {
          kind: "configuration" as const,
          key,
          recorded: true as const,
          result: {
            commandType: outcome.type,
            resourceId:
              outcome.type === "discovery.configure"
                ? ("system:discovery" as const)
                : ("system:claude-token" as const),
            configured: outcome.result.configured,
          },
        };
      case "github.place":
        return {
          kind: "configuration" as const,
          key,
          recorded: true as const,
          result: {
            commandType: outcome.type,
            resourceId: outcome.result.id,
            projectId: outcome.result.projectId,
            version: outcome.result.version,
          },
        };
      case "task.create":
      case "task.configure":
      case "task.snooze":
      case "task.priority.set":
      case "source.review":
      case "dependency.add":
      case "dependency.remove":
      case "imported-blockers.set":
        return {
          kind: "domain" as const,
          key,
          recorded: true as const,
          result: {
            id: outcome.result.id,
            projectId: outcome.result.projectId,
            version: outcome.result.version,
            state: outcome.result.state,
            ready: outcome.result.ready === 1,
          },
        };
      case "schedule.create":
      case "schedule.configure":
      case "schedule.delete":
        return {
          kind: "schedule" as const,
          key,
          recorded: true as const,
          scheduleId: outcome.result.id,
          projectId: outcome.result.projectId,
          version: outcome.result.version,
          state: outcome.result.deleted
            ? ("deleted" as const)
            : outcome.result.paused
              ? ("paused" as const)
              : ("active" as const),
        };
      case "assignment.create":
        // These domain commands have no public operator receipt contract here yet.
        throw new ReceiptShapeError();
      default: {
        const exhaustive: never = outcome;
        throw exhaustive;
      }
    }
  })();
  switch (outcome.type) {
    case "project.create":
      if (outcome.result.version !== 1) throw new ReceiptShapeError();
      break;
    case "profile.create":
      if (
        outcome.result.version !== 1 ||
        outcome.result.avatarOnly ||
        outcome.result.unrevised
      )
        throw new ReceiptShapeError();
      break;
    case "profile.configure":
      // An unrevised change keeps the version, so its marker identifies it.
      if (
        outcome.result.version === 1 &&
        !outcome.result.avatarOnly &&
        !outcome.result.unrevised
      )
        throw new ReceiptShapeError();
      break;
    case "project.configure":
    case "project.reasoning.delete":
    case "assignment.apply":
      if (outcome.result.version === 1) throw new ReceiptShapeError();
      break;
    default:
      break;
  }
  const parsed = commandReceiptSchema.safeParse(result);
  if (!parsed.success) throw new ReceiptShapeError();
  return parsed.data;
}
