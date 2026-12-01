import { sourceCredentialReference } from "../core/credential-reference.js";
import { validBranchPrefix } from "../core/delivery.js";
import { uuidArg } from "./browse.js";
import {
  type Change,
  checkExpected,
  checkOut,
  positiveIntFlag,
  writePrepared,
} from "./configure.js";
import { readProject } from "./configure-project.js";
import { CliError } from "./connections.js";
import type { WriteCommand } from "./write.js";

/** A saved row the read withheld stays as it is: the service keeps it by its opaque reference. */
const keep = <T extends object>(row: T) =>
  "savedRow" in row
    ? { savedRow: (row as { savedRow: unknown }).savedRow, keep: true as const }
    : row;

export const deliveryConfigureCommands = new Map<string, WriteCommand>([
  [
    "delivery configure",
    {
      usage:
        "delivery configure PROJECT_ID [--out FILE] [--expected-version N] [--credential-ref env:NAME|gh:github.com|none] [--branch-prefix PREFIX | --branch-prefix-default]",
      positionals: 1,
      expects:
        "--expected-version: the delivery policy's version (delivery.version in 'cab project get PROJECT_ID --output json'); omitted, the version this command reads.",
      flags: [
        "out",
        "expected-version",
        "credential-ref",
        "branch-prefix",
        "branch-prefix-default",
      ],
      async run(ctx) {
        const id = uuidArg(ctx.positionals[2] ?? "", "PROJECT_ID");
        checkOut(ctx);
        const expected = positiveIntFlag(
          ctx.values["expected-version"],
          "expected-version",
        );
        const ref = ctx.values["credential-ref"];
        if (
          ref !== undefined &&
          ref !== "none" &&
          !sourceCredentialReference.safeParse(ref).success
        )
          throw new CliError(
            "invalid-input",
            "--credential-ref must be env:NAME, gh:github.com or none.",
          );
        const prefix = ctx.values["branch-prefix"];
        if (prefix !== undefined && ctx.values["branch-prefix-default"])
          throw new CliError(
            "usage",
            "Use either --branch-prefix or --branch-prefix-default, not both.",
          );
        if (prefix !== undefined && !validBranchPrefix(prefix))
          throw new CliError("invalid-input", "--branch-prefix is not valid.");

        const session = await ctx.connect(["cli.identity", "workspace.read"]);
        const { delivery } = (await readProject(session.client, id)).data;
        if (!delivery)
          throw new CliError(
            "unsupported-service",
            "This service does not report delivery configuration.",
          );
        checkExpected(delivery.version, expected);

        const changes: Change[] = [];
        const notes: string[] = [];
        const command: Record<string, unknown> = {
          type: "delivery.configure",
          projectId: id,
          expectedVersion: delivery.version,
          grants: delivery.grants.map(keep),
        };
        if (ref !== undefined) {
          const from = delivery.credentialConfigured
            ? delivery.credential?.source === "gh"
              ? "gh:github.com"
              : "configured"
            : "none";
          command.credentialRef = ref === "none" ? null : ref;
          if (from !== ref)
            changes.push({ field: "credentialRef", from, to: ref });
          if (ref === "gh:github.com")
            notes.push(
              "Agents running as the same OS user can reach this host's GitHub CLI login.",
            );
        }
        if (prefix !== undefined) command.branchPrefix = prefix;
        else if (!ctx.values["branch-prefix-default"]) {
          if (delivery.branchPrefix === null)
            command.preserveBranchPrefix = true;
          else if (delivery.branchPrefix !== undefined)
            command.branchPrefix = delivery.branchPrefix;
        }
        const wanted = prefix ?? undefined;
        if (
          (prefix !== undefined && prefix !== delivery.branchPrefix) ||
          (ctx.values["branch-prefix-default"] &&
            delivery.branchPrefix !== undefined)
        )
          changes.push({
            field: "branchPrefix",
            from:
              delivery.branchPrefix === undefined
                ? "none"
                : (delivery.branchPrefix ?? "(withheld)"),
            to: wanted ?? "none",
          });
        return writePrepared(ctx, session, {
          kind: "delivery.configure",
          command,
          changes,
          diff: [],
          notes,
          gaps: [],
        });
      },
    },
  ],
]);
