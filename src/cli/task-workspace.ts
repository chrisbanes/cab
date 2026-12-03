import {
  type CommandReceipt,
  operationReadSchema,
  type TaskRead,
} from "../operator/contracts.js";
import {
  removalEvidenceText,
  removalRecordText,
  trimRecordText,
} from "../operator/workspace-maintenance-copy.js";
import { optionalUuid, uuidArg } from "./browse.js";
import { CliError } from "./connections.js";
import { shellWord } from "./remedy.js";
import { exactCommand } from "./configure.js";
import {
  connectWrite,
  readAfter,
  readTask,
  TASK_WRITE,
  writeOutput,
} from "./task-write.js";
import {
  carryRetryFlags,
  chooseKey,
  optionalRequestId,
  sendCommand,
  type WriteCommand,
} from "./write.js";

const iso = (at: number) => new Date(at).toISOString();

/** The task read's latest trim and removal, with each repository's evidence, for `task get` and `task show`. */
export function workspaceRecordLines(data: TaskRead["data"]): string[] {
  const records = data.workspace;
  if (!records) return [];
  const names = new Map(
    (data.repositoryNames ?? []).map((r) => [r.repositoryId, r.name]),
  );
  return [
    ...(records.heldRemoval
      ? [
          `Workspace: removal held part way (operation ${records.heldRemoval.operationId}); reconcile with cab task workspace-reconcile ${data.task.id}`,
        ]
      : []),
    ...(records.removal
      ? [
          `Workspace: ${removalRecordText(records.removal, iso(records.removal.at))}`,
          ...records.removal.repositories.map(
            (r) =>
              `  ${removalEvidenceText(r, names.get(r.repositoryId) ?? r.repositoryId, "task")}`,
          ),
        ]
      : []),
    ...(records.trim
      ? [`Workspace: ${trimRecordText(records.trim, iso(records.trim.at))}`]
      : []),
  ];
}

export const taskWorkspaceCommands = new Map<string, WriteCommand>([
  [
    "task workspace-recheck",
    {
      usage: "task workspace-recheck TASK_ID [--request-id UUID]",
      positionals: 1,
      flags: ["request-id"],
      async run(ctx) {
        const taskId = uuidArg(ctx.positionals[2] ?? "", "TASK_ID");
        const type = "task.workspace.recheck";
        const command = { type, taskId };
        // No pre-read: the service reruns the identity check and says what it found.
        const session = await connectWrite(ctx, TASK_WRITE);
        const scope = `task:${taskId}`;
        const { key, digest, reused } = await chooseKey(
          ctx,
          session,
          { scope, type },
          command,
        );
        const { receipt, request } = await sendCommand(ctx, session, {
          scope,
          type,
          key,
          digest,
          resource: taskId,
          command: exactCommand(command, key),
          match: (r) => r.kind === "workspace-recheck" && r.taskId === taskId,
        });
        const released =
          receipt.kind === "workspace-recheck" && receipt.released;
        return writeOutput({
          request,
          receipt,
          reused,
          effect: released ? "saved" : "none",
          summary: `Rechecked the workspace of task ${taskId}`,
          lines: [["Released", released ? "yes" : "no"]],
          notes: [
            released
              ? "Admission and other holds still decide when the queued turn starts."
              : "The workspace was not held; nothing changed.",
          ],
        });
      },
    },
  ],
  [
    "task workspace-maintenance-retry",
    {
      usage:
        "task workspace-maintenance-retry TASK_ID [--workspace-id UUID] [--request-id UUID]",
      positionals: 1,
      flags: ["request-id", "workspace-id"],
      async run(ctx) {
        const taskId = uuidArg(ctx.positionals[2] ?? "", "TASK_ID");
        const type = "task.workspace.maintenance.retry";
        optionalRequestId(ctx.values);
        // A retry of an unknown outcome names the generation it sent, so a replaced one still replays.
        const sent = optionalUuid(ctx.values["workspace-id"], "--workspace-id");
        const session = await connectWrite(ctx, TASK_WRITE);
        // The read only names the current generation; the next pass re-derives every check.
        const workspaceId =
          sent ?? (await readTask(session, taskId)).data.workspace?.workspaceId;
        if (!workspaceId)
          throw new CliError(
            "conflict",
            "This task has no workspace to retry; nothing was sent.",
          );
        const command = { type, taskId, workspaceId };
        const scope = `task:${taskId}`;
        const { key, digest, reused } = await chooseKey(
          ctx,
          session,
          { scope, type },
          command,
        );
        const { receipt, request } = await sendCommand(ctx, session, {
          scope,
          type,
          key,
          digest,
          resource: taskId,
          command: exactCommand(command, key),
          match: (r) =>
            r.kind === "workspace-maintenance-retry" &&
            r.taskId === taskId &&
            r.workspaceId === workspaceId,
        }).catch((error: unknown) =>
          carryRetryFlags(error, key, `--workspace-id ${workspaceId}`),
        );
        return writeOutput({
          request,
          receipt,
          reused,
          effect: "saved",
          summary: `Asked automatic maintenance to retry the workspace of task ${taskId}`,
          lines: [["Workspace", workspaceId]],
          notes: [
            "The next maintenance pass tries it again, ignoring its backoff once, and decides from current facts.",
          ],
        });
      },
    },
  ],
  [
    "task workspace-remove",
    {
      usage:
        "task workspace-remove TASK_ID [--discard-unpushed REPOSITORY=HEAD ...] [--request-id UUID]",
      positionals: 1,
      flags: ["request-id", "discard-unpushed"],
      async run(ctx) {
        const taskId = uuidArg(ctx.positionals[2] ?? "", "TASK_ID");
        const type = "task.workspace.remove";
        optionalRequestId(ctx.values);
        const session = await connectWrite(ctx, TASK_WRITE);
        // The read only names the workspace to remove; the service derives every safety check.
        const workspaceId = (await readTask(session, taskId)).data.workspace
          ?.workspaceId;
        if (!workspaceId)
          throw new CliError(
            "conflict",
            "This task has no workspace to remove; nothing was sent.",
          );
        // Only the HEADs a refusal listed: committed work no registered change request holds is
        // lost for good, and the service refuses if any other is unpushed now.
        const discard = (ctx.values["discard-unpushed"] ?? []).map((value) => {
          const at = value.lastIndexOf("=");
          const repositoryId = value.slice(0, at),
            head = value.slice(at + 1);
          if (at < 1 || !/^[0-9a-f]{40}$/.test(head))
            throw new CliError(
              "usage",
              "--discard-unpushed takes REPOSITORY=HEAD, with the full HEAD a refusal listed.",
            );
          return { repositoryId, head };
        });
        const command = {
          type,
          taskId,
          workspaceId,
          ...(discard.length ? { discardUnpushed: discard } : {}),
        };
        const scope = `task:${taskId}`;
        // Keyed by task and workspace: an unresolved attempt for this workspace is reused, and a
        // new workspace generation gets a new key.
        const { key, digest, reused } = await chooseKey(
          ctx,
          session,
          { scope, type },
          command,
        );
        const isReceipt = (
          r: CommandReceipt,
        ): r is Extract<CommandReceipt, { kind: "workspace-remove" }> =>
          r.kind === "workspace-remove" &&
          r.key === key &&
          r.taskId === taskId &&
          r.workspaceId === workspaceId;
        // An attempt that may have applied is read back first; only an unrecorded one is resent,
        // and the service never repeats a deletion for it.
        const recorded = reused
          ? await session.client
              .get(
                `/api/operator/operations?${new URLSearchParams({ scope, type, key })}`,
                operationReadSchema,
              )
              .then((read) =>
                read.data.state === "recorded" && isReceipt(read.data.receipt)
                  ? read.data.receipt
                  : undefined,
              )
          : undefined;
        const identity = {
          service: session.identity.service.installationId,
          scope,
          type,
          key,
        };
        if (recorded)
          await ctx.journal
            .append(identity, digest, "recorded")
            .catch(() => undefined);
        const sent = recorded
          ? { receipt: recorded, request: identity }
          : await sendCommand(ctx, session, {
              scope,
              type,
              key,
              digest,
              resource: taskId,
              command: exactCommand(command, key),
              freezeBody: true,
              match: isReceipt,
            }).catch((error: unknown) => {
              // A refusal for unpushed work names the exact discard of what it listed.
              if (error instanceof CliError && error.extra.unpushed?.length)
                error.extra.fix ??= `To discard the listed work for good, run: cab task workspace-remove ${taskId} ${error.extra.unpushed
                  .map(
                    (u) =>
                      `--discard-unpushed ${shellWord(`${u.repositoryId}=${u.head}`)}`,
                  )
                  .join(" ")}`;
              throw error;
            });
        const { request } = sent;
        // sendCommand accepted it only through `isReceipt`.
        const receipt = sent.receipt as Extract<
          CommandReceipt,
          { kind: "workspace-remove" }
        >;
        const after = await readAfter(session, taskId);
        // The task read names branches; without it, the receipt's commits in the same format.
        const evidence =
          after?.workspace?.removal?.workspaceId === workspaceId
            ? workspaceRecordLines(after).filter((line) =>
                line.startsWith("  "),
              )
            : receipt.repositories.map(
                (r) =>
                  `  ${removalEvidenceText({ ...r, branch: null }, r.repositoryId, "task")}`,
              );
        return writeOutput({
          request,
          receipt,
          reused,
          effect: "completed",
          summary: `Removed the workspace of task ${taskId}`,
          lines: [
            ["Workspace", workspaceId],
            ["Removed", iso(receipt.removedAt)],
            ["Operation", receipt.operationId],
          ],
          notes: [
            ...(evidence.length ? ["Evidence:", ...evidence] : []),
            "Pushed branches, change requests, results and conversations remain. A later turn gets a new workspace.",
          ],
        });
      },
    },
  ],
  [
    "task workspace-reconcile",
    {
      usage: "task workspace-reconcile TASK_ID [--request-id UUID]",
      positionals: 1,
      flags: ["request-id"],
      async run(ctx) {
        const taskId = uuidArg(ctx.positionals[2] ?? "", "TASK_ID");
        const type = "task.workspace.reconcile";
        optionalRequestId(ctx.values);
        const session = await connectWrite(ctx, TASK_WRITE);
        // The read names the workspace; the service re-derives every check from its journal.
        const workspace = (await readTask(session, taskId)).data.workspace;
        const workspaceId = workspace?.workspaceId;
        const refuse = () =>
          new CliError(
            "conflict",
            "This task's workspace has no held removal to reconcile; nothing was sent.",
          );
        if (!workspaceId) throw refuse();
        const command = { type, taskId, workspaceId };
        const scope = `task:${taskId}`;
        const { key, digest, reused } = await chooseKey(
          ctx,
          session,
          { scope, type },
          command,
        );
        // A reused key may already have finished the removal, so only a new one needs it held.
        if (!reused && !workspace?.heldRemoval) throw refuse();
        const isReceipt = (
          r: CommandReceipt,
        ): r is Extract<CommandReceipt, { kind: "workspace-reconcile" }> =>
          r.kind === "workspace-reconcile" &&
          r.key === key &&
          r.taskId === taskId &&
          r.workspaceId === workspaceId;
        // An attempt that may have applied is read back first; only an unrecorded one is resent.
        const recorded = reused
          ? await session.client
              .get(
                `/api/operator/operations?${new URLSearchParams({ scope, type, key })}`,
                operationReadSchema,
              )
              .then((read) =>
                read.data.state === "recorded" && isReceipt(read.data.receipt)
                  ? read.data.receipt
                  : undefined,
              )
          : undefined;
        const identity = {
          service: session.identity.service.installationId,
          scope,
          type,
          key,
        };
        if (recorded)
          await ctx.journal
            .append(identity, digest, "recorded")
            .catch(() => undefined);
        const sent = recorded
          ? { receipt: recorded, request: identity }
          : await sendCommand(ctx, session, {
              scope,
              type,
              key,
              digest,
              resource: taskId,
              command: exactCommand(command, key),
              freezeBody: true,
              match: isReceipt,
            });
        // sendCommand accepted it only through `isReceipt`.
        const receipt = sent.receipt as Extract<
          CommandReceipt,
          { kind: "workspace-reconcile" }
        >;
        const completed = receipt.outcome === "completed";
        return writeOutput({
          request: sent.request,
          receipt,
          reused,
          effect: "completed",
          summary: completed
            ? `Finished removing the workspace of task ${taskId}`
            : `Released the held removal of task ${taskId}; nothing had been deleted`,
          lines: [
            ["Workspace", workspaceId],
            ["Outcome", receipt.outcome],
            ["At", iso(receipt.at)],
            ["Operation", receipt.operationId],
          ],
          notes: completed
            ? [
                ...(receipt.repositories.length
                  ? [
                      "Evidence:",
                      ...receipt.repositories.map(
                        (r) =>
                          `  ${removalEvidenceText({ ...r, branch: null }, r.repositoryId, "task")}`,
                      ),
                    ]
                  : []),
                "Pushed branches, change requests, results and conversations remain. A later turn gets a new workspace.",
              ]
            : [
                "The workspace is ready again; remove it with cab task workspace-remove when you choose.",
              ],
        });
      },
    },
  ],
]);
