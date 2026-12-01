import { randomUUID } from "node:crypto";
import {
  type ProfileSkills,
  profilePluginKey,
  profileRuntimeSchema,
} from "../core/execution-runtime.js";
import {
  executionHarnessLabels,
  profileConfigurationSchema,
  profileInstructionsSchema,
} from "../operator/contracts.js";
import {
  type AgentAvatar,
  agentAvatarColors,
  agentAvatarSchema,
} from "../core/agent-avatar.js";
import {
  connectorToolListSchema,
  sendOrDeleteRefusal,
  sendOrDeleteTools,
} from "../core/connector-tools.js";
import { type CoverageGap, uuidArg } from "./browse.js";
import {
  applyFile,
  boolFlag,
  type Change,
  checkExpected,
  consistentRead,
  inlineText,
  readImpact,
  readTextFile,
  checkOut,
  positiveIntFlag,
  writePrepared,
} from "./configure.js";
import { CliError } from "./connections.js";
import { lineDiff } from "./diff.js";
import type { ServiceClient } from "./transport.js";
import type { Values } from "./types.js";
import type { WriteCommand, WriteContext } from "./write.js";

const API = "/api/operator";

type Body = {
  state: "available" | "omitted";
  text: string | null;
  redacted: boolean;
};

/** Current instruction text for a diff, and the gap that applies when it is not exact. */
export function currentText(body: Body): {
  text: string | null;
  gaps: CoverageGap[];
  note?: string;
} {
  if (body.state === "omitted" || body.text === null)
    return {
      text: null,
      gaps: ["redaction-unavailable"],
      note: "The current instructions are not readable; the diff shows only the proposed text.",
    };
  if (body.redacted)
    return {
      text: body.text,
      gaps: ["content-redacted"],
      note: "The current instructions are shown redacted; the diff is approximate.",
    };
  return { text: body.text, gaps: [] };
}

/** Exact text of a retained revision, refusing sanitized or withheld text. */
export function restorable(body: Body, revision: number): string {
  if (body.state === "omitted" || body.text === null || body.redacted)
    throw new CliError(
      "invalid-input",
      `Revision ${revision}'s instructions are ${body.redacted ? "redacted" : "not available"}, so they cannot be restored exactly. Nothing was written.`,
    );
  return body.text;
}

/** Proposed instruction text: a restored revision, else the text `givenInstructions` read. */
export async function proposedInstructions(
  values: Values,
  restore: (revision: number) => Promise<Body>,
  given: string | undefined,
) {
  const revision = positiveIntFlag(
    values["restore-revision"],
    "restore-revision",
  );
  if (revision !== undefined)
    return restorable(await restore(revision), revision);
  return given;
}

/** `--instructions TEXT|-` or `--instructions-file`, read once; neither combines with a restore. */
export function givenInstructions(ctx: WriteContext) {
  const v = ctx.values;
  if (
    (v.instructions !== undefined || v["instructions-file"] !== undefined) &&
    v["restore-revision"] !== undefined
  )
    throw new CliError(
      "usage",
      "Use either --instructions or --instructions-file, or --restore-revision, not both.",
    );
  return inlineText(ctx, "instructions");
}

export function instructionChange(
  current: Body,
  proposed: string | undefined,
  changes: Change[],
  diff: string[],
  gaps: CoverageGap[],
  notes: string[],
) {
  if (proposed === undefined) return;
  const now = currentText(current);
  if (now.gaps.length === 0 && now.text === proposed)
    throw new CliError(
      "invalid-input",
      "No change: the proposed instructions equal the current instructions.",
    );
  gaps.push(...now.gaps);
  if (now.note) notes.push(now.note);
  changes.push({
    field: "instructions",
    from: now.text === null ? null : `${now.text.length} characters`,
    to: `${proposed.length} characters`,
  });
  diff.push(
    ...(now.text === null
      ? proposed.split("\n").map((l) => `+ ${l}`)
      : lineDiff(now.text, proposed)),
  );
}

/** `--avatar 🦊`, `--avatar MB:teal` or `--avatar none`; validated before connecting. */
export function avatarFlag(
  value: string | undefined,
): AgentAvatar | null | undefined {
  if (value === undefined) return undefined;
  const text = value.trim();
  if (text === "none") return null;
  const colon = text.lastIndexOf(":");
  const parsed = agentAvatarSchema.safeParse(
    colon < 0
      ? { emoji: text }
      : {
          initials: text.slice(0, colon).toLocaleUpperCase(),
          color: text.slice(colon + 1),
        },
  );
  if (!parsed.success)
    throw new CliError(
      "invalid-input",
      `--avatar takes one emoji, INITIALS:COLOUR (one or two letters or digits; colour ${agentAvatarColors.join(", ")}) or none.`,
    );
  return parsed.data;
}

/** `--connector-tools A,B` or `--connector-tools none`; validated before connecting. */
export function connectorToolsFlag(
  value: string | undefined,
): string[] | undefined {
  if (value === undefined) return undefined;
  const text = value.trim();
  const names =
    text === "none" ? [] : text.split(",").map((name) => name.trim());
  const refused = sendOrDeleteTools(names);
  if (refused.length > 0)
    throw new CliError("invalid-input", sendOrDeleteRefusal(refused));
  const parsed = connectorToolListSchema.safeParse(names);
  if (!parsed.success)
    throw new CliError(
      "invalid-input",
      `--connector-tools takes comma-separated names, each listed once: mcp__claude_ai_<connector>__<tool> for ${executionHarnessLabels.claude} turns, codex:<server> for a server from the service user's ${executionHarnessLabels.codex} configuration; or none.`,
    );
  return parsed.data;
}

export const connectorToolsText = (names: readonly string[]) =>
  names.length === 0 ? "none" : names.join(", ");

export const avatarText = (avatar: AgentAvatar | null) =>
  avatar === null
    ? "none"
    : "emoji" in avatar
      ? avatar.emoji
      : `${avatar.initials}:${avatar.color}`;

async function readProfile(client: ServiceClient, id: string) {
  return client.get(
    `${API}/profiles/${id}/configuration`,
    profileConfigurationSchema,
  );
}

export const describeSkills = (skills: ProfileSkills) =>
  [
    ...skills.plugins.map(
      (p) => `${profilePluginKey(p)} (${p.skills.join(", ")})`,
    ),
    ...(skills.global?.length ? [`Global (${skills.global.join(", ")})`] : []),
  ].join("; ") || "none";

const instructionsOf = (client: ServiceClient, id: string, revision?: number) =>
  client
    .get(
      `${API}/profiles/${id}/instructions${revision === undefined ? "" : `?revision=${revision}`}`,
      profileInstructionsSchema,
    )
    .then((r) => r.data.selected);

export const profileWriteCommands = new Map<string, WriteCommand>([
  [
    "profile prepare",
    {
      usage:
        "profile prepare PROFILE_ID [--out FILE] [--expected-version N] [--name S] [--summary S] [--instructions TEXT|- | --instructions-file PATH | --restore-revision N] [--capabilities-file PATH] [--revoked true|false] [--model NAME|default] [--effort NAME|default] [--avatar EMOJI|INITIALS:COLOUR|none] [--connector-tools TOOL|codex:SERVER[,...]|none]",
      positionals: 1,
      expects:
        "--expected-version: the profile's version ('cab profile get PROFILE_ID'); omitted, the version this command reads.",
      flags: [
        "out",
        "expected-version",
        "name",
        "summary",
        "instructions",
        "instructions-file",
        "restore-revision",
        "capabilities-file",
        "revoked",
        "model",
        "effort",
        "avatar",
        "connector-tools",
      ],
      async run(ctx) {
        const id = uuidArg(ctx.positionals[2] ?? "", "PROFILE_ID");
        const avatar = avatarFlag(ctx.values.avatar);
        const connectorTools = connectorToolsFlag(
          ctx.values["connector-tools"],
        );
        checkOut(ctx);
        const expected = positiveIntFlag(
          ctx.values["expected-version"],
          "expected-version",
        );
        const revoked = boolFlag(ctx.values.revoked, "revoked");
        const capabilities = await readTextFile(
          ctx.values["capabilities-file"],
          "capabilities-file",
        );
        // Read once before connecting: standard input cannot be read again on a retried read.
        const given = await givenInstructions(ctx);
        const session = await ctx.connect([
          "cli.identity",
          "workspace.read",
          "instructions.read",
          "configuration.impact",
        ]);
        const client = session.client;
        let current!: Body;
        let impact!: Awaited<ReturnType<typeof readImpact>>;
        let proposed: string | undefined;
        const config = await consistentRead(
          () => readProfile(client, id),
          (r) => r.data.profile.version,
          async () => {
            current = await instructionsOf(client, id);
            proposed = await proposedInstructions(
              ctx.values,
              (r) => instructionsOf(client, id, r),
              given,
            );
            impact = await readImpact(client, "profile", id, "profile");
          },
        );
        const p = config.data;
        checkExpected(p.profile.version, expected);
        const changes: Change[] = [],
          diff: string[] = [],
          notes: string[] = [],
          gaps: CoverageGap[] = [...impact.gaps];
        const command: Record<string, unknown> = {
          type: "profile.configure",
          profileId: id,
          expectedVersion: p.profile.version,
        };
        const field = (
          name: string,
          now: string | null,
          next: string | undefined,
          show = (v: string | null) => v,
        ) => {
          if (next === undefined || next === now) return;
          if (now === null) gaps.push("content-unavailable");
          command[name] = next;
          changes.push({ field: name, from: show(now), to: show(next) });
        };
        field("name", p.profile.name, ctx.values.name?.trim());
        field("summary", p.profile.summary, ctx.values.summary?.trim());
        field("capabilities", p.capabilities, capabilities, (v) =>
          v === null ? null : `${v.length} characters`,
        );
        if (capabilities !== undefined && capabilities !== p.capabilities)
          diff.push(
            ...(p.capabilities === null
              ? capabilities.split("\n").map((l) => `+ ${l}`)
              : lineDiff(p.capabilities, capabilities)),
          );
        if (revoked !== undefined && revoked !== p.profile.revoked) {
          command.revoked = revoked;
          changes.push({
            field: "revoked",
            from: String(p.profile.revoked),
            to: String(revoked),
          });
        }
        // `default` clears a setting; the profile keeps its current harness.
        const setting = (flag: string | undefined, now: string | null) =>
          flag === undefined ? now : flag === "default" ? null : flag.trim();
        const model = setting(ctx.values.model, p.runtime.model ?? null);
        const effort = setting(
          ctx.values.effort,
          p.runtime.reasoningEffort ?? null,
        );
        const modelChanged = model !== (p.runtime.model ?? null);
        const effortChanged = effort !== (p.runtime.reasoningEffort ?? null);
        if (modelChanged || effortChanged) {
          const next = profileRuntimeSchema.safeParse(
            p.runtime.harness === "codex" && model === null && effort === null
              ? { harness: "codex" }
              : { harness: p.runtime.harness, model, reasoningEffort: effort },
          );
          if (!next.success)
            throw new CliError(
              "invalid-input",
              "--model and --effort take a name without spaces, or default.",
            );
          command.runtime = next.data;
          notes.push(
            "A runtime change saves a new profile revision and affects new conversations only; existing conversations keep their runtime.",
          );
          const show = (v: string | null) => v ?? "default";
          if (modelChanged)
            changes.push({
              field: "runtime.model",
              from: show(p.runtime.model ?? null),
              to: show(model),
            });
          if (effortChanged)
            changes.push({
              field: "runtime.reasoningEffort",
              from: show(p.runtime.reasoningEffort ?? null),
              to: show(effort),
            });
        }
        if (
          avatar !== undefined &&
          JSON.stringify(avatar) !== JSON.stringify(p.profile.avatar)
        ) {
          command.avatar = avatar;
          changes.push({
            field: "avatar",
            from: avatarText(p.profile.avatar),
            to: avatarText(avatar),
          });
        }
        if (
          connectorTools !== undefined &&
          JSON.stringify(connectorTools) !== JSON.stringify(p.connectorTools)
        ) {
          command.connectorTools = connectorTools;
          command.expectedConnectorTools = p.connectorTools;
          changes.push({
            field: "connectorTools",
            from: connectorToolsText(p.connectorTools),
            to: connectorToolsText(connectorTools),
          });
          notes.push(
            `The connector tool list applies to the agent's ${executionHarnessLabels.claude} turns from its next turn; ${executionHarnessLabels.codex} turns don't use it.`,
          );
        }
        instructionChange(current, proposed, changes, diff, gaps, notes);
        if (proposed !== undefined) command.instructions = proposed;
        if (ctx.values["restore-revision"] !== undefined)
          notes.push(
            `Restores revision ${ctx.values["restore-revision"]}'s instructions as a new revision; history is unchanged.`,
          );
        return writePrepared(ctx, session, {
          kind: "profile.configure",
          command,
          changes,
          diff,
          impact: impact.impact,
          notes,
          gaps,
        });
      },
    },
  ],
  [
    "profile prepare-create",
    {
      usage:
        "profile prepare-create [--out FILE] --name S (--instructions TEXT|- | --instructions-file PATH) [--summary S] [--capabilities-file PATH] [--id UUID]",
      positionals: 0,
      flags: [
        "out",
        "name",
        "summary",
        "instructions",
        "instructions-file",
        "capabilities-file",
        "id",
      ],
      async run(ctx) {
        checkOut(ctx);
        const usage = new CliError(
          "usage",
          "--name and --instructions TEXT (or - for standard input, or --instructions-file PATH) are required.",
        );
        if (ctx.values.name === undefined) throw usage;
        const id =
          ctx.values.id === undefined
            ? randomUUID()
            : uuidArg(ctx.values.id, "--id");
        const instructions = await inlineText(ctx, "instructions");
        if (instructions === undefined) throw usage;
        const capabilities =
          (await readTextFile(
            ctx.values["capabilities-file"],
            "capabilities-file",
          )) ?? "";
        const session = await ctx.connect(["cli.identity", "workspace.read"]);
        return writePrepared(ctx, session, {
          kind: "profile.create",
          command: {
            type: "profile.create",
            profileId: id,
            name: ctx.values.name?.trim(),
            ...(ctx.values.summary === undefined
              ? {}
              : { summary: ctx.values.summary?.trim() }),
            instructions,
            capabilities,
          },
          changes: [
            { field: "profile", from: null, to: id },
            { field: "name", from: null, to: ctx.values.name?.trim() },
            {
              field: "instructions",
              from: null,
              to: `${instructions.length} characters`,
            },
          ],
          diff: instructions.split("\n").map((l) => `+ ${l}`),
          notes: [
            "Creation cannot be undone; a profile can later be revoked. The service default runtime applies.",
          ],
          gaps: [],
        });
      },
    },
  ],
  [
    "profile apply",
    {
      usage: "profile apply --file FILE [--dry-run | --request-id UUID]",
      positionals: 0,
      flags: ["file", "request-id", "dry-run"],
      run: (ctx) => applyFile(ctx, "profile"),
    },
  ],
]);
