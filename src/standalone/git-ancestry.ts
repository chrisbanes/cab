import { createHash } from "node:crypto";
import { runGit } from "./git-process.js";
import type { GitChildObserver } from "./git-process.js";

const bounds = {
  timeoutMs: 30_000,
  terminationGraceMs: 2_000,
  observationMs: 2_000,
  maxOutputBytes: 1024 * 1024,
};
/** Commits walked per ancestry proof; a longer history is unproved, never assumed. */
const maxWalkedCommits = 5_000;
const maxCommitObjectBytes = 64 * 1024 * 1024;
const oid = /^[0-9a-f]{40}$/;

export type Git = (
  args: string[],
  options?: { input?: Buffer; maxOutputBytes?: number },
) => ReturnType<typeof runGit>;

/**
 * Whether `older` is an ancestor of `newer` (or equal), proved from the commit objects themselves:
 * every commit on the walk is read raw and rehashed, so a forged commit-graph, a replace ref, a graft
 * or a loose object that lies about its content cannot manufacture ancestry. True or false is a proof;
 * null is "could not prove" (a missing or forged object, a failed command or a history beyond the bound).
 */
export async function provedAncestor(
  git: Git,
  older: string,
  newer: string,
): Promise<boolean | null> {
  if (!oid.test(older) || !oid.test(newer)) return null;
  const listed = await git([
    "rev-list",
    "--parents",
    `--max-count=${maxWalkedCommits + 1}`,
    newer,
    `^${older}`,
  ]);
  if (listed.status !== "ok") return null;
  const lines = listed.stdout.toString("utf8").split("\n").filter(Boolean);
  if (lines.length > maxWalkedCommits) return null;
  const ids = new Set<string>([older, newer]);
  for (const line of lines)
    for (const id of line.split(" ")) {
      if (!oid.test(id)) return null;
      ids.add(id);
    }
  const read = await git(["cat-file", "--batch"], {
    input: Buffer.from(`${[...ids].join("\n")}\n`),
    maxOutputBytes: maxCommitObjectBytes,
  });
  if (read.status !== "ok") return null;
  // Parents of each commit, keyed by the id its raw content hashes to.
  const parents = new Map<string, string[]>();
  const out = read.stdout;
  let at = 0;
  while (at < out.length) {
    const newline = out.indexOf(0x0a, at);
    if (newline < 0) return null;
    const [id, type, sizeText] = out.toString("utf8", at, newline).split(" ");
    const size = Number(sizeText);
    if (!id || type !== "commit" || !Number.isInteger(size) || size < 0)
      return null;
    const body = out.subarray(newline + 1, newline + 1 + size);
    if (body.length !== size) return null;
    const hash = createHash("sha1")
      .update(`commit ${size}\0`)
      .update(body)
      .digest("hex");
    if (hash !== id) return null;
    const header = body.toString("utf8").split("\n\n", 1)[0] ?? "";
    parents.set(
      id,
      header
        .split("\n")
        .filter((l) => l.startsWith("parent "))
        .map((l) => l.slice(7)),
    );
    at = newline + 1 + size + 1;
  }
  if (!parents.has(older) || !parents.has(newer)) return null;
  const seen = new Set<string>();
  const queue = [newer];
  while (queue.length) {
    const next = queue.pop() as string;
    if (next === older) return true;
    if (seen.has(next)) continue;
    seen.add(next);
    for (const parent of parents.get(next) ?? []) queue.push(parent);
  }
  return false;
}

/** Git for the verifier: object reads hardened against everything the agent can write in the repository. */
export function verifierGit(
  workspacePath: string,
  signal?: AbortSignal,
  executable?: string,
  observer?: GitChildObserver,
): Git {
  // Replace refs, grafts and the commit-graph live in the agent-writable repository and could fake
  // ancestry that the push (which reads none of them) would not send; these overrides only harden
  // object reads, never allow a transport.
  const execute: Git = (args, options) =>
    runGit({
      ...(observer ? { observeSettlement: true } : {}),
      args: [
        "--no-replace-objects",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.commitGraph=false",
        ...args,
      ],
      cwd: workspacePath,
      ...(executable ? { executable } : {}),
      ...bounds,
      ...(options?.maxOutputBytes
        ? { maxOutputBytes: options.maxOutputBytes }
        : {}),
      ...(options?.input ? { input: options.input } : {}),
      environmentOverrides: {
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_GRAFT_FILE: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ATTR_NOSYSTEM: "1",
      },
      ...(signal ? { signal } : {}),
    });
  if (!observer) return execute;
  return async (args, options) => {
    const sequence = await observer.beforeChild();
    const result = await execute(args, options);
    await observer.afterChild(sequence, result);
    return result;
  };
}
