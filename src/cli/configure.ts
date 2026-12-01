import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import {
  configurationImpactSchema,
  operatorCommandSchema,
  fitsTextField,
  textMaxLength,
} from "../operator/contracts.js";
import { type CoverageGap, coverage, uuidArg } from "./browse.js";
import {
  CHANGE_SCHEMA,
  type ChangeDocument,
  type ChangeKind,
  canonicalJson,
  changeKinds,
  openFailure,
  readChangeDocument,
  writeChangeDocument,
} from "./change-document.js";
import { CliError } from "./connections.js";
import { boundLines } from "./diff.js";
import { receiptLines } from "./operation.js";
import { shellWord } from "./remedy.js";
import { isoTime, keyValues } from "./render.js";
import type { ServiceClient } from "./transport.js";
import {
  checkCommandSize,
  optionalRequestId,
  type Session,
  sendCommand,
  type WriteContext,
  type WriteOutput,
} from "./write.js";

export type Change = { field: string; from: string | null; to: string | null };
export type Prepared = {
  kind: ChangeKind;
  /** Command without its key; validated and normalized here with the service schema. */
  command: Record<string, unknown>;
  changes: Change[];
  diff: string[];
  impact?: unknown;
  notes: string[];
  gaps: CoverageGap[];
};

const AREA: Record<ChangeKind, string> = {
  "profile.create": "profile",
  "profile.configure": "profile",
  "project.create": "project",
  "project.configure": "project",
  "permitted-agents.configure": "project",
  "delivery.configure": "project",
  "capacity.configure": "capacity",
  "github.configure": "project",
  "jira.configure": "project",
  "repositories.configure": "project",
};
/**
 * Per change kind, the command that prepares it and the one that reads its target.
 * Remedies take both from here, so they never name a command for the wrong kind.
 */
export const CHANGE_COMMANDS: Record<
  ChangeKind,
  { prepare: string; read: (targetId: string) => string }
> = {
  "profile.create": {
    prepare: "cab profile prepare-create",
    read: (id) => `cab profile get ${id}`,
  },
  "profile.configure": {
    prepare: "cab profile prepare",
    read: (id) => `cab profile get ${id}`,
  },
  "project.create": {
    prepare: "cab project prepare-create",
    read: (id) => `cab project get ${id}`,
  },
  "project.configure": {
    prepare: "cab project prepare",
    read: (id) => `cab project get ${id}`,
  },
  "permitted-agents.configure": {
    prepare: "cab project prepare-permitted-agents",
    read: (id) => `cab project get ${id}`,
  },
  "delivery.configure": {
    prepare: "cab delivery configure",
    read: (id) => `cab project get ${id}`,
  },
  "capacity.configure": {
    prepare: "cab capacity prepare",
    read: () => "cab capacity get",
  },
  "github.configure": {
    prepare: "cab project prepare-source",
    read: (id) => `cab project sources ${id}`,
  },
  "jira.configure": {
    prepare: "cab project prepare-source",
    read: (id) => `cab project sources ${id}`,
  },
  "repositories.configure": {
    prepare: "cab project prepare-repositories",
    read: (id) => `cab project get ${id}`,
  },
};
export const isCreation = (kind: ChangeKind) => kind.endsWith(".create");

/** Receipt scope and resource the command addresses. */
export function targetOf(command: Record<string, unknown>) {
  if (command.type === "capacity.configure")
    return { scope: "system:capacity", id: "system:capacity" };
  if (typeof command.profileId === "string")
    return { scope: `profile:${command.profileId}`, id: command.profileId };
  return {
    scope: `project:${String(command.projectId)}`,
    id: String(command.projectId),
  };
}

function expectedOf(command: Record<string, unknown>): Record<string, unknown> {
  if (command.type === "capacity.configure")
    return command.expectedCurrent === undefined
      ? {}
      : { capacity: command.expectedCurrent };
  return command.expectedVersion === undefined
    ? {}
    : { version: command.expectedVersion };
}

/** Parses the exact command the service will receive, as the service does. */
export function exactCommand(command: Record<string, unknown>, key: string) {
  const parsed = operatorCommandSchema.safeParse({ ...command, key });
  if (!parsed.success)
    throw new CliError(
      "invalid-input",
      `The change is not valid: ${[...new Set(parsed.error.issues.map((i) => i.path.join(".") || i.message))].join(", ")}.`,
    );
  return parsed.data as Record<string, unknown>;
}

export function boolFlag(value: string | undefined, flag: string) {
  if (value === undefined) return undefined;
  if (value !== "true" && value !== "false")
    throw new CliError("invalid-input", `--${flag} must be true or false.`);
  return value === "true";
}

export function positiveIntFlag(value: string | undefined, flag: string) {
  if (value === undefined) return undefined;
  if (!/^[1-9][0-9]{0,8}$/.test(value))
    throw new CliError(
      "invalid-input",
      `--${flag} must be a positive integer.`,
    );
  return Number(value);
}

export async function readTextFile(path: string | undefined, flag: string) {
  if (path === undefined) return undefined;
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    const { why, fix } = openFailure(
      error,
      path,
      `Check the path given to --${flag}.`,
    );
    throw new CliError(
      "invalid-input",
      `Cannot read --${flag} ${JSON.stringify(path)}: ${why}.`,
      {
        fix,
      },
    );
  }
}

/** A character takes at most 4 UTF-8 bytes, so more input is certainly over the field limit. */
const STDIN_LIMIT = textMaxLength * 4;
const tooLong = `longer than the ${textMaxLength} characters a field takes`;
const shorten = `Shorten the text to ${textMaxLength} characters or fewer.`;

/** All of standard input as UTF-8; Ctrl-C (the CLI's abort signal) ends a read that never closes. */
function readStdin(ctx: WriteContext, flag: string): Promise<string> {
  const { stdin, signal } = ctx.deps;
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const stop = (settle: () => void) => {
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
      stdin.pause();
      settle();
    };
    const fail = (why: string, fix: string) =>
      stop(() =>
        reject(
          new CliError(
            "invalid-input",
            `Cannot read --${flag} - from standard input: ${why}.`,
            { fix },
          ),
        ),
      );
    const onData = (chunk: Buffer | string) => {
      const buffer = Buffer.from(chunk);
      size += buffer.length;
      if (size > STDIN_LIMIT) fail(`it is ${tooLong}`, shorten);
      else chunks.push(buffer);
    };
    const onEnd = () =>
      stop(() => resolve(Buffer.concat(chunks).toString("utf8")));
    const onError = () =>
      fail("it could not be read", `Pass the text with --${flag} TEXT.`);
    const onAbort = () =>
      fail("it was interrupted", `Run the command again with the text.`);
    if (stdin.readableEnded)
      return fail("it was already read", `Pass the text with --${flag} TEXT.`);
    if (signal?.aborted) return onAbort();
    stdin.on("data", onData);
    stdin.once("end", onEnd);
    stdin.once("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * The text of `--NAME TEXT|-` or `--NAME-FILE FILE`; undefined when neither is given.
 * `-` reads standard input to its end before anything connects, and empty input is
 * refused. Text, never a token: credentials do not come from standard input.
 */
export async function inlineText(
  ctx: WriteContext,
  name: "outcome" | "instructions",
) {
  const inline = ctx.values[name];
  const file = ctx.values[`${name}-file`];
  if (inline !== undefined && file !== undefined)
    throw new CliError(
      "usage",
      `Use either --${name} or --${name}-file, not both.`,
    );
  const text =
    inline === "-"
      ? await readStdin(ctx, name)
      : (inline ?? (await readTextFile(file, `${name}-file`)));
  if (inline === "-" && !text?.trim())
    throw new CliError(
      "invalid-input",
      `Standard input for --${name} - was empty.`,
      { fix: `Pipe the text in, or pass it as --${name} TEXT.` },
    );
  // The service refuses longer text however it was given; say so before connecting.
  if (text !== undefined && !fitsTextField(text))
    throw new CliError(
      "invalid-input",
      `--${inline === undefined ? `${name}-file` : name} is ${[...text].length} characters, ${tooLong}.`,
      { fix: shorten },
    );
  return text;
}

export function requireOut(ctx: WriteContext): string {
  const out = ctx.values.out;
  if (!out) throw new CliError("usage", "--out FILE is required.");
  return out;
}

/** Refuses an `--out` that cannot name a change document, before anything connects. */
export function checkOut(ctx: WriteContext) {
  const { out } = ctx.values;
  if (out === "" || out === "-")
    throw new CliError(
      "usage",
      "A change document must be a file; omit --out to use ./cab-<kind>-<id8>.json.",
    );
}

/** Reads until the target version is stable across the other reads, retrying once. */
export async function consistentRead<T>(
  read: () => Promise<T>,
  version: (value: T) => number,
  rest: (value: T) => Promise<void>,
): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const first = await read();
    await rest(first);
    if (version(await read()) === version(first)) return first;
  }
  throw new CliError(
    "conflict",
    "The target kept changing while it was read. Prepare the change again.",
    {
      fix: "Prepare the change again once nothing else is editing the target.",
    },
  );
}

/** `again` is what to do next: prepare again, or for a send command, run it again. */
export function checkExpected(
  current: number,
  expected: number | undefined,
  again = "prepare again",
) {
  if (expected !== undefined && expected !== current)
    throw new CliError(
      "conflict",
      `The target is at version ${current}, not ${expected}. Review the current state and ${again}.`,
      {
        fix: `Review the target with its 'get' command, then ${again} with --expected-version ${current}.`,
      },
    );
}

/** Informational, preparation-time list of assignments the change may make stale. */
export async function readImpact(
  client: ServiceClient,
  kind: "project" | "profile",
  id: string,
  axis: "profile" | "instructions" | null,
) {
  const read = await client.get(
    `/api/operator/${kind}s/${id}/impact`,
    configurationImpactSchema,
  );
  const rows = read.data.assignments;
  const stale = (r: (typeof rows)[number]) =>
    r.stale.profile || r.stale.instructions;
  const impact = {
    label: "preparation-time, informational",
    observedAt: read.observedAt,
    total: read.data.total,
    listed: rows.length,
    wouldBecomeStale:
      axis === null
        ? 0
        : rows.filter((r) => r.state !== "completed" && !r.stale[axis]).length,
    alreadyStale: rows.filter(stale).length,
    held: rows.filter((r) => r.state === "held").length,
    completed: rows.filter((r) => r.state === "completed").length,
    assignmentIds: rows.slice(0, 20).map((r) => r.assignmentId),
    note: "Not an apply-time fence: assignments created after preparation may also become stale or held, and bound leads without an assignment row are not listed.",
  };
  return {
    impact,
    gaps: read.data.truncated ? (["item-omitted"] as CoverageGap[]) : [],
  };
}

const storedImpact = z.object({
  label: z.string(),
  observedAt: z.number(),
  total: z.number(),
  wouldBecomeStale: z.number(),
  alreadyStale: z.number(),
  held: z.number(),
  completed: z.number(),
  assignmentIds: z.array(z.string()),
  note: z.string(),
});

/** The affected-assignments lines of a stored impact; none when it is absent or unreadable. */
const impactLines = (impact: unknown): string[] => {
  const parsed = storedImpact.safeParse(impact);
  if (!parsed.success) return [];
  const i = parsed.data;
  return [
    "",
    `Affected assignments (${i.label}, observed ${isoTime(i.observedAt)}): ${i.total} bound; ${i.wouldBecomeStale} would become stale, ${i.alreadyStale} already stale, ${i.held} held, ${i.completed} completed.`,
    ...(i.assignmentIds.length ? [`  ${i.assignmentIds.join("\n  ")}`] : []),
    `  ${i.note}`,
  ];
};

/** What a change document says it will do, from its stored preview alone; prepare and `--dry-run` print it. */
function documentLines(document: ChangeDocument): string[] {
  const { changes, diff, impact, notes } = document.preview;
  const shown = boundLines(diff.lines, 200);
  return [
    "",
    "Changes:",
    ...changes.map(
      (c) =>
        `  ${c.field}: ${c.from === "" ? "(empty)" : (c.from ?? (isCreation(document.kind) ? "(new)" : "(unavailable)"))} -> ${c.to ?? "(none)"}`,
    ),
    ...(shown.lines.length ? ["", ...shown.lines] : []),
    ...(shown.truncated || diff.truncated ? ["(diff truncated)"] : []),
    ...impactLines(impact),
    ...notes.map((n) => `Note: ${n}`),
  ];
}

/** Validates, size-checks and writes the change document; nothing is sent. */
export async function writePrepared(
  ctx: WriteContext,
  session: Session,
  prepared: Prepared,
): Promise<WriteOutput> {
  if (prepared.changes.length === 0)
    throw new CliError(
      "invalid-input",
      "No change: nothing differs from the current state.",
    );
  const exact = exactCommand(prepared.command, randomUUID());
  checkCommandSize(JSON.stringify(exact));
  const { key: _key, ...command } = exact;
  const diff = boundLines(prepared.diff, 2000, 128 * 1024);
  const gaps = [
    ...prepared.gaps,
    ...(diff.truncated ? (["item-omitted"] as const) : []),
  ];
  const { path, document } = await writeChangeDocument(
    { out: ctx.values.out, cwd: ctx.deps.cwd ?? process.cwd() },
    {
      schema: CHANGE_SCHEMA,
      kind: prepared.kind,
      preparedAt: ctx.deps.now(),
      service: {
        installationId: session.identity.service.installationId,
        origin: session.identity.service.origin,
      },
      target: targetOf(command),
      expected: expectedOf(command),
      command,
      preview: {
        changes: prepared.changes,
        diff,
        impact: prepared.impact ?? null,
        notes: prepared.notes,
      },
    },
  );
  return {
    data: { file: path, document },
    coverage: coverage(ctx.deps.now(), gaps, prepared.notes),
    human: [
      `Prepared ${document.kind} for ${document.target.scope} on ${session.name} (${document.service.origin}, installation ${document.service.installationId}).`,
      `Wrote ${path} (digest ${document.digest}). Nothing was sent.`,
      ...documentLines(document),
      ...gaps.map((g) => `Gap: ${g}`),
      "",
      applyWith(document.kind, path),
    ].join("\n"),
  };
}

const applyWith = (kind: ChangeKind, path: string) =>
  `Apply with: cab ${AREA[kind]} apply --file ${shellWord(path)}`;

function effectNote(document: ChangeDocument): string[] {
  const c = document.command;
  const admits =
    c.revoked === false ||
    c.paused === false ||
    c.enabled === true ||
    c.type === "capacity.configure";
  if (c.type === "github.configure")
    return [
      "Source configuration saved; nothing was imported, dispatched or started.",
      "Every selection is now inactive until previewed again at the new version with 'cab project preview-source'; observations are incomplete until the next sync refresh.",
    ];
  if (c.type === "jira.configure")
    return [
      "Jira source saved; every selection is active, and nothing was dispatched or started.",
      "The next sync refresh imports the matching issues; they stay unadmitted until their blockers are read.",
    ];
  if (c.type === "delivery.configure")
    return [
      "Delivery policy saved; its grants authorize external actions from now on, and nothing was dispatched, started or cancelled.",
    ];
  if (c.type === "repositories.configure")
    return [
      "Repository links saved; nothing was dispatched, started, stopped or cancelled.",
      "Workspaces, delivery and setup read the saved links from now on; the GitHub source is unchanged.",
    ];
  return [
    "Configuration saved; nothing was dispatched, started, stopped or cancelled.",
    ...((c.type === "profile.configure" &&
      Object.keys(c).some(
        (k) =>
          ![
            "type",
            "key",
            "profileId",
            "expectedVersion",
            "avatar",
            "connectorTools",
          ].includes(k),
      )) ||
    (c.type === "project.configure" && c.instructions !== undefined)
      ? [
          "Existing assignments keep their bound revisions and may now be stale; adopt with 'cab assignment apply-current'. An active turn is never rewritten.",
        ]
      : []),
    ...(admits
      ? ["The scheduler may now admit waiting work under existing rules."]
      : []),
    ...(c.type === "capacity.configure"
      ? ["Lowering a limit does not stop active turns; new starts wait."]
      : []),
    ...(isCreation(document.kind)
      ? [
          "Creation cannot be undone; revoke a profile or pause a project instead.",
        ]
      : []),
  ];
}

/** Reads a change document and runs every local check `apply` makes; nothing connects. */
async function checkedDocument(file: string, area: string) {
  const prepares = [
    ...new Set(
      changeKinds
        .filter((kind) => AREA[kind] === area)
        .map((kind) => `'${CHANGE_COMMANDS[kind].prepare}'`),
    ),
  ];
  const document = await readChangeDocument(
    file,
    `Prepare it first with ${prepares.join(", ")} (see 'cab --help --all'), then apply the file it writes.`,
  );
  if (AREA[document.kind] !== area)
    throw new CliError(
      "change-document-invalid",
      `This is a ${document.kind} change; apply it with 'cab ${AREA[document.kind]} apply'.`,
      {
        fix: `Run 'cab ${AREA[document.kind]} apply --file ${shellWord(file)}'.`,
      },
    );
  let exact: Record<string, unknown>;
  try {
    exact = exactCommand(document.command, randomUUID());
  } catch {
    throw new CliError(
      "change-document-invalid",
      "Change document rejected: its command is not valid.",
    );
  }
  const { key: _key, ...command } = exact;
  if (
    command.type !== document.kind ||
    canonicalJson(command) !== canonicalJson(document.command) ||
    canonicalJson(targetOf(command)) !== canonicalJson(document.target) ||
    canonicalJson(expectedOf(command)) !== canonicalJson(document.expected)
  )
    throw new CliError(
      "change-document-invalid",
      "Change document rejected: its command, target and expected revisions disagree.",
    );
  return { document, command };
}

/** Revalidates a change document and sends exactly its command once. */
export async function applyFile(
  ctx: WriteContext,
  area: string,
): Promise<WriteOutput> {
  const { file } = ctx.values;
  if (!file) throw new CliError("usage", "--file FILE is required.");
  if (ctx.values["dry-run"]) {
    if (ctx.values["request-id"] !== undefined)
      throw new CliError(
        "usage",
        "--dry-run sends nothing, so it takes no --request-id.",
      );
    const { document } = await checkedDocument(file, area);
    return {
      data: { file: resolve(file), document },
      human: [
        `${document.kind} for ${document.target.scope}, prepared for ${document.service.origin} (installation ${document.service.installationId}). Nothing was sent.`,
        ...documentLines(document),
        "",
        "Not checked against the service; apply re-checks the version and installation.",
        applyWith(document.kind, resolve(file)),
      ].join("\n"),
    };
  }
  const requested = optionalRequestId(ctx.values);
  const { document, command } = await checkedDocument(file, area);
  const creation = isCreation(document.kind);
  const session = await ctx.connect([
    "cli.identity",
    "configuration.write",
    ...(creation ? ["workspace.read"] : []),
    ...(document.kind === "github.configure" ||
    document.kind === "jira.configure" ||
    document.kind === "repositories.configure"
      ? ["source.write"]
      : []),
  ]);
  if (
    session.identity.service.installationId !== document.service.installationId
  )
    throw new CliError(
      "wrong-service",
      `This change was prepared for installation ${document.service.installationId} (${document.service.origin}), not ${session.identity.service.installationId}. Nothing was sent.`,
    );
  const service = session.identity.service.installationId;
  const key =
    requested ??
    (await ctx.journal.find(service, document.digest)) ??
    randomUUID();
  const identity = {
    service,
    scope: document.target.scope,
    type: document.kind,
    key,
  };
  const prior = await ctx.journal.state(identity);
  // Only an attempt that may have reached the service can make an existing ID ours.
  if (creation && !prior?.reached) {
    // A duplicate ID with a fresh key is not yet a typed service error.
    const path = `/api/operator/${AREA[document.kind]}s/${document.target.id}/configuration`;
    const exists = await session.client
      .getBytes(path)
      .then(() => true)
      .catch((error: unknown) => {
        if (error instanceof CliError && error.extra.status === 404)
          return false;
        throw error;
      });
    if (exists)
      throw new CliError(
        "conflict",
        `${document.target.scope} already exists. Nothing was sent.`,
        {
          fix: `Prepare the creation again with a new ID ('${CHANGE_COMMANDS[document.kind].prepare}'), or change the existing one with '${CHANGE_COMMANDS[document.kind.replace(".create", ".configure") as ChangeKind].prepare}'.`,
        },
      );
  }
  const commands = CHANGE_COMMANDS[document.kind];
  const { receipt, request } = await sendCommand(ctx, session, {
    scope: document.target.scope,
    type: document.kind,
    key,
    digest: document.digest,
    resource: document.target.id,
    command: { ...command, key },
  }).catch((error: unknown) => {
    if (error instanceof CliError && error.code === "conflict")
      throw new CliError(
        "conflict",
        `${document.target.scope} changed since this document was prepared, or request ${key} was used with other material. Nothing was applied; review the current state and prepare again.`,
        {
          ...error.extra,
          fix: `Review ${document.target.scope} with '${commands.read(document.target.id)}', then run '${commands.prepare}' again.`,
        },
      );
    throw error;
  });
  // `true` only on this machine's own record of a receipt; `null` when the earlier attempt
  // (or a key given by hand) cannot be told from a first apply.
  const replayed =
    prior?.recorded === true
      ? true
      : prior?.reached || (requested !== undefined && !prior)
        ? null
        : false;
  const head = `Applied ${document.kind} to ${document.target.scope} (request ${key}).`;
  const receiptText = keyValues(receiptLines(receipt));
  return {
    request,
    data: { receipt, file, digest: document.digest, replayed },
    human: (replayed === true
      ? [
          "Already applied (replay); nothing changed.",
          `Request ${key} was recorded for ${document.kind} on ${document.target.scope}.`,
          receiptText,
        ]
      : [
          head,
          ...(replayed === null
            ? [
                prior
                  ? `An earlier attempt with request ${key} lost its reply; the change is applied once.`
                  : `If request ${key} was applied before, this is its recorded receipt; the change is applied once.`,
              ]
            : []),
          receiptText,
          ...effectNote(document),
        ]
    ).join("\n"),
  };
}

export const uuidOrNone = (value: string | undefined, flag: string) =>
  value === undefined
    ? undefined
    : value === "none"
      ? null
      : uuidArg(value, `--${flag}`);
