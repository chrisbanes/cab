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

const sameSet = (a: string[], b: string[]) =>
  a.length === b.length && [...a].sort().join() === [...b].sort().join();

const preparePermittedAgents: WriteCommand = {
  usage:
    "project prepare-permitted-agents PROJECT_ID [--out FILE] [--expected-version N] [--permitted-agents ID,ID|none]",
  positionals: 1,
  expects:
    "--expected-version: the Permitted agents configuration's version (permittedAgents.version in 'cab project get PROJECT_ID --output json'); omitted, the version this command reads.",
  flags: ["out", "expected-version", "permitted-agents"],
  async run(ctx) {
    const id = uuidArg(ctx.positionals[2] ?? "", "PROJECT_ID");
    checkOut(ctx);
    const expected = positiveIntFlag(
      ctx.values["expected-version"],
      "expected-version",
    );
    const raw = ctx.values["permitted-agents"];
    const requested =
      raw === undefined
        ? undefined
        : raw === "none"
          ? []
          : raw.split(",").map((c) => uuidArg(c.trim(), "--permitted-agents"));
    const session = await ctx.connect(["cli.identity", "workspace.read"]);
    const config = await readProject(session.client, id);
    const { permittedAgents, profiles } = config.data;
    checkExpected(permittedAgents.version, expected);
    const active = new Set(profiles.filter((p) => !p.revoked).map((p) => p.id));
    for (const candidate of requested ?? [])
      if (!active.has(candidate))
        throw new CliError(
          "invalid-input",
          `--permitted-agents ${candidate} is not an active (non-revoked) profile.`,
        );
    const current = permittedAgents.candidateProfileIds;
    const dropped = current.filter((c) => !active.has(c));
    const candidates = requested ?? current.filter((c) => active.has(c));
    const changes: Change[] = [];
    const notes: string[] = [];
    if (!sameSet(candidates, current))
      changes.push({
        field: "candidateProfileIds",
        from: current.join(",") || "none",
        to: candidates.join(",") || "none",
      });
    if (dropped.length && requested === undefined)
      notes.push(
        `Revoked agents dropped from the saved set: ${dropped.join(", ")}.`,
      );
    return writePrepared(ctx, session, {
      kind: "permitted-agents.configure",
      command: {
        type: "permitted-agents.configure",
        projectId: id,
        expectedVersion: permittedAgents.version,
        candidateProfileIds: candidates,
      },
      changes,
      diff: [],
      notes,
      gaps: [],
    });
  },
};

export const permittedAgentsWriteCommands = new Map<string, WriteCommand>([
  ["project prepare-permitted-agents", preparePermittedAgents],
]);
