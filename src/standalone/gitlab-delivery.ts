import { z } from "zod";
import { DomainPolicyError, type DomainStore } from "../core/domain.js";
import {
  type DeliveryActionRecord,
  type DeliveryPolicy,
  type ExternalAction,
  type PrDeliveryObservation,
  type ProviderActionObservation,
  isRuntimeDeliveryCaller,
  prObservationSchema,
} from "../core/delivery.js";
import { isGitLabProjectPath } from "../core/github-source.js";
import {
  type BranchRemote,
  type BranchRemotes,
  adoptBranchHead,
  branchPreflight,
  isBranchAction,
  isBranchKind,
  inspectBranchHead,
  publishBranch,
} from "./branch-delivery.js";
import type {
  CodeHostDeliveryProvider,
  CodeHostProviderFactory,
  RepositoryRequirements,
} from "./code-host.js";
import {
  type AdoptFunction,
  type BranchFetch,
  type FetchBranchFunction,
  adoptOutsideHead,
  fetchBranchHead,
} from "./git-fetch.js";
import { pushTaskCommit } from "./git-push.js";
import {
  type AdoptionContext,
  type PrIdentity,
  type PublicationContext,
  type PushFunction,
  mergeGateReasons,
  requiredCheckSources,
} from "./github-delivery.js";
import { type GitLabSeams, codeHostToken } from "./gitlab-credentials.js";
import {
  type RateLimitPolicy,
  TtlCache,
  cacheTtlMs,
  fetchRateLimited,
  readJson,
} from "./gitlab-http.js";

/** A non-2xx response. Only the status is kept: never a body or a header. */
class GitLabFailure extends Error {
  constructor(readonly status: number) {
    super(`provider-http-${status}`);
  }
}

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const userId = z.object({ id: z.number().int() });
const mergeRequestFields = {
  id: z.number().int().positive(),
  iid: z.number().int().positive(),
  source_project_id: z.number().int(),
  target_project_id: z.number().int(),
  source_branch: z.string().min(1),
  target_branch: z.string().min(1),
  sha,
  title: z.string(),
  description: z.string().nullable(),
  draft: z.boolean(),
  author: userId,
};
const mergeRequestSchema = z.object({
  ...mergeRequestFields,
  state: z.enum(["opened", "locked", "merged", "closed"]),
  diff_refs: z.object({ base_sha: sha.nullable() }).nullable(),
  detailed_merge_status: z.string().nullish(),
  merge_when_pipeline_succeeds: z.boolean().nullish(),
  head_pipeline: z
    .object({
      id: z.number().int(),
      sha: z.string(),
      status: z.string(),
      started_at: z.string().nullable(),
      finished_at: z.string().nullable(),
    })
    .nullish(),
});
const noteSchema = z.object({
  id: z.number().int(),
  type: z.string().nullable(),
  system: z.boolean(),
  body: z.string(),
  author: userId,
  updated_at: z.string().min(1),
  resolvable: z.boolean(),
  resolved: z.boolean().optional(),
  resolved_by: userId.nullish(),
  resolved_at: z.string().nullish(),
  position: z.object({ head_sha: z.string().nullish() }).nullish(),
});
const discussionSchema = z.object({
  id: z.string().min(1),
  individual_note: z.boolean(),
  notes: z.array(noteSchema).min(1),
});
/** The project settings that decide how a merge request may merge. */
const projectSchema = z.object({
  id: z.number().int(),
  path_with_namespace: z.string(),
  squash_option: z.string().nullish(),
  merge_trains_enabled: z.boolean().nullish(),
  /** "Pipelines must succeed": GitLab then requires the pipeline before merging. */
  only_allow_merge_if_pipeline_succeeds: z.boolean().nullish(),
});
/** What the project's settings require before a merge, and which merge methods they allow. */
function projectRequirements(
  project: z.output<typeof projectSchema>,
): RepositoryRequirements {
  return {
    hostChecks: project.only_allow_merge_if_pipeline_succeeds
      ? [{ name: "pipeline" }]
      : [],
    // The project's merge method decides the commit shape; rebase is a separate API cab does not call.
    allowedMethods: [
      ...(project.squash_option === "always" ? [] : (["merge"] as const)),
      ...(project.squash_option === "never" ? [] : (["squash"] as const)),
    ],
  };
}
type Discussion = z.output<typeof discussionSchema>;
type MergeRequest = z.output<typeof mergeRequestSchema>;

const pipelineStatus = (status: string) =>
  status === "success" || status === "skipped"
    ? "success"
    : status === "failed" || status === "canceled"
      ? "failure"
      : "pending";

/** A resolvable thread's identity and state, from its non-system notes; null for any other discussion. */
function threadOf(d: Discussion) {
  const notes = d.notes.filter((n) => !n.system);
  const first = notes[0];
  const last = notes[notes.length - 1];
  if (d.individual_note || !first?.resolvable || !last) return null;
  return {
    nodeId: d.id,
    isResolved: notes.filter((n) => n.resolvable).every((n) => n.resolved),
    firstCommentNodeId: String(first.id),
    latestCommentNodeId: String(last.id),
  };
}

export interface GitLabDeliveryOptions {
  /** The lowercase DNS name of the GitLab instance. */
  host: string;
  /** The project's linked GitLab project on `host` for a numeric ID, or null when it is not linked. */
  link: (repositoryId: string) => { projectPath: string } | null;
  /** The host's code-host credential; null when it is unusable. A `glab:` login's token is kept briefly by the service. */
  token: () => Promise<string | null>;
  fetcher?: typeof fetch | undefined;
  push?: PushFunction | undefined;
  adopt?: AdoptFunction | undefined;
  fetchBranch?: FetchBranchFunction | undefined;
  /** How a request waits out a 429; see `RateLimitPolicy`. */
  rateLimit?: RateLimitPolicy | undefined;
  /** What the service reuses between its providers: the project's settings. */
  cache?: TtlCache | undefined;
  /**
   * Called when GitLab answers 401, to forget a credential it kept. When it returns true the request is sent
   * once more with a fresh credential.
   */
  reauthenticate?: (() => boolean) | undefined;
}

/**
 * Branch delivery, and reads of the merge requests agents register, on a GitLab project. Every request goes to `https://<host>` with the host
 * credential as a bearer token and refuses redirects. The project is verified against the link
 * (numeric ID and path) before any push or fetch, and Git uses the path the API reports. The token
 * goes only to the request header and the Git child's environment.
 */
export class GitLabHttpDeliveryProvider implements CodeHostDeliveryProvider {
  private readonly origin: string;
  constructor(private readonly options: GitLabDeliveryOptions) {
    this.origin = `https://${options.host}`;
  }
  supportsAction(kind: ExternalAction["kind"]): boolean {
    return isBranchKind(kind);
  }
  private async token(): Promise<string> {
    const token = await this.options.token();
    // Printable ASCII only: anything else cannot be a token, and an invalid header value would be echoed in the error.
    if (!token || !/^[\x21-\x7e]+$/.test(token))
      throw new Error("provider-credential-unavailable");
    return token;
  }
  /** For Git: a credential that vanished after preflight is an empty token, which the transport reports as not attempted. */
  private transportToken(): Promise<string> {
    return this.token().catch(() => "");
  }
  /** One request to the instance; a redirect, another origin or a non-2xx status is a failure. */
  private async send(
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: unknown,
    /** Runs synchronously just before each request leaves; throwing sends nothing. */
    beforeSend?: () => void,
  ): Promise<Response> {
    const url = new URL(path, this.origin);
    if (url.origin !== this.origin) throw new Error("provider-origin-mismatch");
    let response: Response;
    for (let reauthenticated = false; ; ) {
      const token = await this.token();
      beforeSend?.();
      // A 429 was not processed, so even a write is sent again once the limit clears.
      response = await fetchRateLimited(
        this.options.fetcher ?? fetch,
        url.href,
        () => ({
          method,
          redirect: "manual",
          signal: AbortSignal.timeout(15_000),
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/json",
            ...(body === undefined
              ? {}
              : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        this.options.rateLimit,
      );
      // A credential kept from before may have been revoked or have expired: resolve it again, once.
      if (
        response.status !== 401 ||
        reauthenticated ||
        !this.options.reauthenticate?.()
      )
        break;
      reauthenticated = true;
      await response.body?.cancel().catch(() => {});
    }
    // A redirect could carry the token to another origin.
    if (
      response.redirected ||
      (response.status >= 300 && response.status < 400) ||
      (response.url && new URL(response.url).origin !== this.origin)
    ) {
      await response.body?.cancel().catch(() => {});
      throw new Error("provider-origin-mismatch");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new GitLabFailure(response.status);
    }
    return response;
  }
  private async get(path: string): Promise<unknown> {
    return readJson(await this.send("GET", `/api/v4${path}`));
  }
  /** Every row of a list, following `x-next-page` up to a fixed bound; an incomplete list is a failure. */
  private async pages(path: string): Promise<unknown[]> {
    const rows: unknown[] = [];
    let next: string | null = "1";
    for (let count = 0; count < 20 && next; count++) {
      const response: Response = await this.send(
        "GET",
        `/api/v4${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${next}`,
      );
      rows.push(...z.array(z.unknown()).parse(await readJson(response)));
      next = response.headers.get("x-next-page") || null;
      if (next !== null && !/^[1-9][0-9]{0,5}$/.test(next))
        throw new Error("provider-pages-unreadable");
    }
    if (next) throw new Error("provider-pages-incomplete");
    return rows;
  }
  /** The project the link names, confirmed by the API; its path is the one Git uses. */
  private async project(repositoryId: string) {
    return (await this.projectInfo(repositoryId)).path_with_namespace;
  }
  /** `fresh` reads the project again: a merge decides on its settings as they are now, not as they were. */
  private async projectInfo(repositoryId: string, fresh = false) {
    const link = this.options.link(repositoryId);
    if (!link) throw new Error("provider-repository-mismatch");
    const key = `project|${this.options.host}|${repositoryId}`;
    if (fresh) this.options.cache?.delete(key);
    const load = async () =>
      projectSchema.parse(await this.get(`/projects/${repositoryId}`));
    // The link is compared on every use, so a cached read can never stand in for another project.
    const value = this.options.cache
      ? await this.options.cache.get(key, cacheTtlMs.project, load)
      : await load();
    if (
      String(value.id) !== repositoryId ||
      value.path_with_namespace.toLowerCase() !==
        link.projectPath.toLowerCase() ||
      !isGitLabProjectPath(value.path_with_namespace)
    )
      throw new Error("provider-repository-mismatch");
    return value;
  }
  private remoteFor(repositoryId: string, projectPath: string): BranchRemote {
    return {
      readRef: async (branch) => {
        try {
          const value = z
            .object({
              name: z.string(),
              commit: z.object({ id: z.string().regex(/^[0-9a-f]{40}$/) }),
            })
            .parse(
              await this.get(
                `/projects/${repositoryId}/repository/branches/${encodeURIComponent(branch)}`,
              ),
            );
          if (value.name !== branch) throw new Error("provider-ref-mismatch");
          return value.commit.id;
        } catch (error) {
          // A 404 means no such branch only while the project itself still reads.
          if (!(error instanceof GitLabFailure) || error.status !== 404)
            throw error;
          await this.project(repositoryId);
          return null;
        }
      },
      push: async (request) => {
        const outcome = await (this.options.push ?? pushTaskCommit)({
          ...request,
          host: this.options.host,
          codeHost: "gitlab",
          nameWithOwner: projectPath,
          token: await this.transportToken(),
        });
        // Git does not say why it failed: resolve the credential again for the next attempt.
        if (["not-attempted", "rejected-remote", "uncertain"].includes(outcome))
          this.options.reauthenticate?.();
        return outcome;
      },
      fetchBranch: async (request) => {
        const result = await (this.options.fetchBranch ?? fetchBranchHead)({
          ...request,
          host: this.options.host,
          codeHost: "gitlab",
          nameWithOwner: projectPath,
          token: await this.transportToken(),
        });
        if (result.kind === "not-attempted" || result.kind === "fetch-failed")
          this.options.reauthenticate?.();
        return result;
      },
      adopt: async (request) => {
        const outcome = await (this.options.adopt ?? adoptOutsideHead)({
          ...request,
          host: this.options.host,
          codeHost: "gitlab",
          nameWithOwner: projectPath,
          token: await this.transportToken(),
        });
        if (["not-attempted", "fetch-failed"].includes(outcome))
          this.options.reauthenticate?.();
        return outcome;
      },
    };
  }
  private readonly remotes: BranchRemotes = {
    recorded: (beforeState) => {
      const recorded = z
        .object({
          repositoryPath: z.string().regex(/^\/projects\/[1-9][0-9]{0,18}$/),
          projectPath: z.string().refine(isGitLabProjectPath),
        })
        .parse(beforeState);
      return this.remoteFor(
        recorded.repositoryPath.slice("/projects/".length),
        recorded.projectPath,
      );
    },
    verified: async (repositoryId) =>
      this.remoteFor(repositoryId, await this.project(repositoryId)),
  };
  async fetchBranch(repositoryId: string, request: BranchFetch) {
    return (await this.remotes.verified(repositoryId)).fetchBranch(request);
  }
  /** The merge request a target names: the same instance-wide ID and IID, and never a fork. */
  private async boundMergeRequest(target: {
    repositoryId: string;
    nodeId: string;
    number: number;
  }): Promise<MergeRequest> {
    const mr = mergeRequestSchema.parse(
      await this.get(
        `/projects/${target.repositoryId}/merge_requests/${target.number}`,
      ),
    );
    if (
      String(mr.id) !== target.nodeId ||
      mr.iid !== target.number ||
      String(mr.source_project_id) !== target.repositoryId ||
      String(mr.target_project_id) !== target.repositoryId
    )
      throw new Error("provider-pr-mismatch");
    return mr;
  }
  async preflight(
    action: ExternalAction,
    _policy: DeliveryPolicy,
    publication?: PublicationContext,
    adoption?: AdoptionContext,
  ): ReturnType<CodeHostDeliveryProvider["preflight"]> {
    if (!isBranchAction(action)) throw new Error("provider-action-unsupported");
    const repositoryId = action.target.repositoryId;
    const project = await this.projectInfo(repositoryId);
    const projectPath = project.path_with_namespace;
    return {
      repositoryPath: `/projects/${repositoryId}`,
      projectPath,
      ...(await branchPreflight(
        action,
        this.remoteFor(repositoryId, projectPath),
        publication && "branch" in publication ? publication : undefined,
        adoption,
      )),
    };
  }
  async performAction(
    record: DeliveryActionRecord,
  ): Promise<ProviderActionObservation> {
    const a = record.request.action;
    if (!isRuntimeDeliveryCaller(record.binding) || !isBranchAction(a))
      throw new DomainPolicyError(
        "forbidden",
        "GitLab delivery only permits a task's branch actions",
      );
    return a.kind === "branch.adopt"
      ? adoptBranchHead(record, a, this.remotes)
      : publishBranch(record, a, this.remotes);
  }
  async inspectAction(
    record: DeliveryActionRecord,
  ): Promise<ProviderActionObservation> {
    const a = record.request.action;
    if (!isBranchAction(a)) throw new Error("provider-action-unsupported");
    // An adoption left unsettled by a restart runs again from its recorded context.
    return a.kind === "branch.adopt"
      ? adoptBranchHead(record, a, this.remotes)
      : inspectBranchHead(
          record,
          a,
          record.observation?.pushed === true,
          this.remotes,
        );
  }
  async inspectPr(identity: PrIdentity): Promise<PrDeliveryObservation> {
    return this.observe(
      await this.projectInfo(identity.repositoryId),
      identity,
    );
  }
  private async observe(
    project: z.output<typeof projectSchema>,
    identity: PrIdentity,
  ): Promise<PrDeliveryObservation> {
    const id = identity.repositoryId;
    const mr = await this.boundMergeRequest({
      repositoryId: id,
      nodeId: identity.expectedPrNodeId,
      number: identity.prNumber,
    });
    if (!mr.diff_refs?.base_sha) throw new Error("provider-pr-unreadable");
    // GitLab clears `head_pipeline` when it retargets a merge request whose target branch was removed,
    // so the merge request's newest pipeline at its head stands in for it.
    const pipeline = mr.head_pipeline
      ? mr.head_pipeline.sha === mr.sha
        ? {
            ...mr.head_pipeline,
            updatedAt:
              mr.head_pipeline.finished_at ??
              mr.head_pipeline.started_at ??
              "unproved",
          }
        : null
      : await this.headPipeline(id, mr);
    const feedback: NonNullable<PrDeliveryObservation["feedback"]> = [];
    const reviewThreads: NonNullable<PrDeliveryObservation["reviewThreads"]> =
      [];
    for (const value of await this.pages(
      `/projects/${id}/merge_requests/${mr.iid}/discussions`,
    )) {
      const discussion = discussionSchema.parse(value);
      // A push or a label change adds system notes; they are not feedback.
      for (const n of discussion.notes)
        if (!n.system)
          feedback.push({
            kind: n.type === "DiffNote" ? "review-comment" : "comment",
            nodeId: String(n.id),
            author: String(n.author.id),
            updatedAt: n.updated_at,
            state: "COMMENTED",
            body: n.body.slice(0, 2000),
            commitSha: n.position?.head_sha ?? null,
          });
      const thread = threadOf(discussion);
      if (thread) reviewThreads.push(thread);
    }
    // Nothing volatile and a fixed order: an unchanged merge request has an unchanged digest.
    feedback.sort(
      (a, b) =>
        a.kind.localeCompare(b.kind) || a.nodeId.localeCompare(b.nodeId),
    );
    reviewThreads.sort((a, b) => a.nodeId.localeCompare(b.nodeId));
    const checks: PrDeliveryObservation["checks"] = pipeline
      ? [
          {
            name: "pipeline",
            appId: null,
            sha: pipeline.sha,
            status: pipelineStatus(pipeline.status),
            nodeId: String(pipeline.id),
            updatedAt: pipeline.updatedAt,
          },
        ]
      : [];
    const { hostChecks, allowedMethods } = projectRequirements(project);
    // GitLab's own verdict covers approvals, discussions and pipelines.
    const mergeBlockers = mergeGateReasons({
      draft: mr.draft,
      merged: mr.state === "merged",
      state: mr.state === "opened" ? "OPEN" : "CLOSED",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      queue: false,
      reviewDecision: null,
      unresolvedThreads: false,
      headSha: mr.sha,
      baseSha: mr.diff_refs.base_sha,
      strict: false,
      deployments: [],
      requiredEnvironments: [],
      checks,
      hostChecks,
      unsupportedRules: [],
      allowedMethods,
    });
    if (mr.detailed_merge_status !== "mergeable")
      mergeBlockers.push(
        `merge-status-${mr.detailed_merge_status ?? "unproved"}`,
      );
    return prObservationSchema.parse({
      repositoryId: id,
      nodeId: String(mr.id),
      number: mr.iid,
      baseRef: mr.target_branch,
      headRef: mr.source_branch,
      headSha: mr.sha,
      baseSha: mr.diff_refs.base_sha,
      state:
        mr.state === "merged"
          ? "MERGED"
          : mr.state === "closed"
            ? "CLOSED"
            : "OPEN",
      draft: mr.draft,
      merged: mr.state === "merged",
      reviewDecision: null,
      checks,
      feedback,
      reviewThreads,
      mergeBlockers,
      requiredChecks: requiredCheckSources(hostChecks),
      closedIssueNodeIds: [],
      allowedMethods,
    });
  }
  /** The merge request's newest pipeline at its head; null when there is none or it cannot be read. */
  private async headPipeline(id: string, mr: MergeRequest) {
    try {
      const latest = z
        .array(
          z.object({
            id: z.number().int(),
            sha: z.string(),
            status: z.string(),
            updated_at: z.string().nullish(),
          }),
        )
        .parse(
          await this.get(`/projects/${id}/merge_requests/${mr.iid}/pipelines`),
        )
        // The newest by id, whatever order GitLab lists them in.
        .sort((a, b) => b.id - a.id)
        .find((p) => p.sha === mr.sha);
      return latest
        ? { ...latest, updatedAt: latest.updated_at ?? "unproved" }
        : null;
    } catch {
      return null;
    }
  }
}

/**
 * Builds the GitLab provider for a project's repository link on `host`. The credential is the
 * installation's code-host credential for that host (an `env:` variable read on every use, a `glab:` login's
 * token kept for a few minutes, see `cacheTtlMs`); it is only the
 * identity that acts, and the project's delivery grants still decide what may be done.
 */
export function gitLabDeliveryFactory(
  domain: Pick<DomainStore, "repositoryLinks" | "codeHostCredentials"> &
    Partial<Pick<DomainStore, "codeHostCredentialEpoch">> &
    Parameters<typeof codeHostToken>[0],
  seams: GitLabSeams & {
    fetcher?: typeof fetch | undefined;
    push?: PushFunction | undefined;
    adopt?: AdoptFunction | undefined;
    fetchBranch?: FetchBranchFunction | undefined;
    rateLimit?: RateLimitPolicy | undefined;
    /** Test-only: the clock the service's GitLab reads are kept by. */
    now?: (() => number) | undefined;
  },
): CodeHostProviderFactory {
  // One memory for the service: each action builds its own provider, and these reads outlive it.
  const cache = new TtlCache(seams.now);
  return (projectId, _policy, host) =>
    new GitLabHttpDeliveryProvider({
      host,
      link: (repositoryId) => {
        const link = domain
          .repositoryLinks(projectId)
          .links.find(
            (l) =>
              l.codeHost === "gitlab" &&
              l.host === host &&
              l.repositoryId === repositoryId,
          );
        return link?.codeHost === "gitlab"
          ? { projectPath: link.projectPath }
          : null;
      },
      // A `glab` login is resolved by running glab, which asks GitLab to check the token, so it is kept
      // for a few minutes (and dropped on a 401). An `env:` variable is read as it is, every time.
      token: () => {
        const ref = domain
          .codeHostCredentials()
          .find((c) => c.host === host)?.credentialRef;
        return ref?.startsWith("glab:")
          ? cache.get(
              // A credential configured again, even to the same reference, is resolved again.
              `token|${host}|${ref}|${domain.codeHostCredentialEpoch?.() ?? 0}`,
              cacheTtlMs.token,
              () => codeHostToken(domain, seams, host),
              (token) => token !== null,
            )
          : codeHostToken(domain, seams, host);
      },
      reauthenticate: () => cache.drop(`token|${host}|`),
      fetcher: seams.fetcher,
      push: seams.push,
      adopt: seams.adopt,
      fetchBranch: seams.fetchBranch,
      rateLimit: seams.rateLimit,
      cache,
    });
}
