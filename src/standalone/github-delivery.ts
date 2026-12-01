import {
  issueChangedReason,
  projectFieldChangedReason,
} from "../operator/github-reasons.js";
import {
  isOperatorAction,
  isSubmittableAction,
  isOperatorDeliveryCaller,
  isOperatorPublicationCaller,
} from "../core/delivery.js";
import { hasLabelName } from "../core/github-source-contracts.js";
import { publicationMarker } from "../core/task-publication-contracts.js";
import { DomainPolicyError } from "../core/domain.js";
import { z } from "zod";
import {
  githubApi as api,
  githubFetch,
  githubGraphqlRateLimitResumeAt,
  githubPages,
  githubRateLimitResumeAt,
  nextPageLink,
} from "./github-http.js";
import {
  type AdoptFunction,
  type BranchFetch,
  type FetchBranchFunction,
  adoptOutsideHead,
  fetchBranchHead,
} from "./git-fetch.js";
import { type PushOutcome, pushTaskCommit } from "./git-push.js";
import type { CodeHostDeliveryProvider } from "./code-host.js";
import type { IssueTrackerWriter } from "./issue-tracker.js";
import {
  type BranchRemote,
  type BranchRemotes,
  PublicationRefusal,
  type PublicationTarget,
  adoptBranchHead,
  branchPreflight,
  inspectBranchHead,
  publishBranch,
} from "./branch-delivery.js";
import {
  actionObservationSchema,
  prObservationSchema,
  type DeliveryActionRecord,
  type DeliveryPolicy,
  type ExternalAction,
  type PrDeliveryObservation,
  type ProviderActionObservation,
  type RequiredCheck,
} from "../core/delivery.js";
export type {
  PrDeliveryObservation,
  ProviderActionObservation,
} from "../core/delivery.js";
export interface PrIdentity {
  repositoryId: string;
  prNumber: number;
  expectedPrNodeId: string;
  expectedHeadSha: string;
}
/** Fresh provider facts about an issue cab's delivery closed; classification is the caller's. */
export type ClosedIssueInspection =
  | { state: "open" }
  | {
      state: "closed";
      snapshot: import("../core/github-source.js").IssueSnapshot;
      /** GitHub's latest ClosedEvent, or null when it has none. */
      closedEvent: {
        id: string;
        closerKind: "none" | "pull-request" | "other";
        closerPrNodeId: string | null;
      } | null;
    };
/** Offline facts about a push's commit in the task worktree, established before any network call. */
export interface PushVerification {
  workspacePath: string;
  /** Changed or untracked worktree entries; they are never pushed. */
  uncommittedEntries: number;
  /** Whether the commit descends from the last commit cab pushed; null before the first push. */
  descendsFromLastPushed: boolean | null;
}
export interface PublicationContext extends PushVerification {
  /** The task's assigned branch, and the commit cab last pushed to it. */
  branch: string;
  lastPushedSha: string | null;
  /** The approved outside head an overwrite replaces (git's all-zero id for a deleted branch). */
  outsideHeadSha?: string;
  /** A later attempt of an operation whose earlier attempt may have landed late. */
  retry: boolean;
  /** Where the proposed commit's merge with its change request target is checked. */
  target: PublicationTarget;
}
/** Offline facts for adopting an outside head: the task's branch, last push, worktree and provisioned base. */
export interface AdoptionContext {
  branch: string;
  lastPushedSha: string | null;
  workspacePath: string;
  baseCommit: string;
}
export type { AdoptFunction } from "./git-fetch.js";
export { PublicationRefusal };
export type PushFunction = (
  request: Parameters<typeof pushTaskCommit>[0],
) => Promise<PushOutcome>;
/** An operator edit whose expected text is no longer what the issue shows on GitHub. */
export class IssueChangedRefusal extends Error {
  readonly reason = issueChangedReason;
  constructor() {
    super(issueChangedReason);
  }
}
/** A Project item whose Status is no longer what the write expected: nothing is written. */
export class ProjectFieldChangedRefusal extends Error {
  readonly reason = projectFieldChangedReason;
  constructor() {
    super(projectFieldChangedReason);
  }
}
/** An issue named to Link a publication: what GitHub shows, and whether it carries the create's marker. */
export interface PublishedIssueInspection {
  nodeId: string;
  number: number;
  title: string;
  body: string;
  labels: string[];
  /** Whether the credential user opened it. */
  byCredentialUser: boolean;
  hasMarker: boolean;
}
export const deliveryDocuments = {
  CabDeliveryPr: `query CabDeliveryPr($id:ID!,$after:String){node(id:$id){... on PullRequest{id number repository{id nameWithOwner} baseRefName headRefName headRefOid baseRefOid state isDraft merged mergeable mergeStateStatus reviewDecision isMergeQueueEnabled closingIssuesReferences(first:100){nodes{id state repository{id}} pageInfo{hasNextPage endCursor}} baseRef{target{oid} branchProtectionRule{requiresDeployments requiredDeploymentEnvironments requiresStrictStatusChecks}} reviewThreads(first:100,after:$after){nodes{id isResolved firstComment:comments(first:1){nodes{id}} latestComment:comments(last:1){nodes{id}}} pageInfo{hasNextPage endCursor}}}}}`,
  CabDeliveryRepository: `query CabDeliveryRepository($id:ID!){node(id:$id){... on Repository{id nameWithOwner}}}`,
  CabDeliveryClosure: `query CabDeliveryClosure($id:ID!){node(id:$id){... on Issue{id repository{id} timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{... on ClosedEvent{id closer{__typename ... on PullRequest{id}}}}}}}}`,
  CabDeliveryField: `query CabDeliveryField($item:ID!,$field:ID!,$after:String){node(id:$item){... on ProjectV2Item{id project{id} content{... on Issue{id repository{id}}} fieldValues(first:100,after:$after){nodes{__typename ... on ProjectV2ItemFieldSingleSelectValue{optionId field{... on ProjectV2SingleSelectField{id}}}} pageInfo{hasNextPage endCursor}}}} field:node(id:$field){... on ProjectV2SingleSelectField{id options{id} project{id}}}}`,
  CabDeliveryProject: `mutation CabDeliveryProject($project:ID!,$item:ID!,$field:ID!,$option:String!){updateProjectV2ItemFieldValue(input:{projectId:$project,itemId:$item,fieldId:$field,value:{singleSelectOptionId:$option}}){projectV2Item{id}}}`,
  CabDeliveryItemAdd: `mutation CabDeliveryItemAdd($project:ID!,$content:ID!){addProjectV2ItemById(input:{projectId:$project,contentId:$content}){item{id}}}`,
  CabDeliveryIssueItems: `query CabDeliveryIssueItems($id:ID!,$after:String){node(id:$id){... on Issue{id repository{id} projectItems(first:100,after:$after){nodes{id project{id}} pageInfo{hasNextPage endCursor}}}}}`,
} as const;
const name = z.string().min(1);
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const page = z.object({
  hasNextPage: z.boolean(),
  endCursor: z.string().nullable(),
});
const prQuery = deliveryDocuments.CabDeliveryPr;
const hasLabel = (labels: { name: string }[], name: string): boolean =>
  hasLabelName(
    labels.map((v) => v.name),
    name,
  );

class ProviderFailure extends Error {
  constructor(
    readonly status: number,
    /** Set when GitHub rate-limited the request: the epoch-ms time to resume. */
    readonly resumeAt?: number,
    /** A 405, 409 or 422's parsed JSON body (a merge-async conflict names the pending request); undefined otherwise. */
    readonly body?: unknown,
  ) {
    super(`provider-http-${status}`);
  }
}

export function mergeGateReasons(g: {
  draft: boolean;
  merged: boolean;
  state: string;
  mergeable: string;
  mergeStateStatus: string;
  queue: boolean;
  reviewDecision: string | null;
  unresolvedThreads: boolean;
  headSha: string;
  baseSha: string;
  strict: boolean;
  deployments: Array<{ environment: string; sha: string; success: boolean }>;
  requiredEnvironments: string[];
  checks: PrDeliveryObservation["checks"];
  /** What the code host requires; empty means nothing guards the merge. */
  hostChecks: RequiredCheck[];
  unsupportedRules: string[];
  allowedMethods: string[];
}): string[] {
  const reasons = [...g.unsupportedRules];
  if (g.state !== "OPEN" || g.merged) reasons.push("pr-not-open");
  if (g.draft) reasons.push("pr-draft");
  if (g.mergeable !== "MERGEABLE") reasons.push("mergeability-unproved");
  if (g.queue) reasons.push("merge-queue-required");
  if (g.strict && g.mergeStateStatus !== "CLEAN")
    reasons.push(
      g.mergeStateStatus === "BEHIND"
        ? "strict-head-behind"
        : "strict-head-current-unproved",
    );
  if (
    g.reviewDecision === "CHANGES_REQUESTED" ||
    g.reviewDecision === "REVIEW_REQUIRED"
  )
    reasons.push("review-not-satisfied");
  if (g.unresolvedThreads) reasons.push("unresolved-review-thread");
  if (!g.hostChecks.length) reasons.push("no-required-checks");
  for (const check of g.hostChecks)
    if (
      !g.checks.some(
        (c) =>
          c.name === check.name &&
          (check.appId === undefined || c.appId === check.appId) &&
          c.sha === g.headSha &&
          c.status === "success",
      )
    )
      reasons.push(`check-${check.name}-unproved`);
  for (const environment of g.requiredEnvironments)
    if (
      !g.deployments.some(
        (d) =>
          d.environment === environment && d.sha === g.headSha && d.success,
      )
    )
      reasons.push(`deployment-${environment}-unproved`);
  if (!g.allowedMethods.length) reasons.push("merge-method-unavailable");
  return [...new Set(reasons)];
}
/** The observation's record of the checks the gate required: the code host's own. */
export function requiredCheckSources(
  hostChecks: RequiredCheck[],
): NonNullable<PrDeliveryObservation["requiredChecks"]> {
  return hostChecks.map((c) => ({ ...c, source: "code-host" as const }));
}

export interface GitHubDeliveryRequest {
  readonly url: string;
  readonly method: string;
  readonly body: string;
  readonly version: string;
}

/** Qualification hooks run before secrets and again at each actual dispatch. */
export interface GitHubDeliveryRequestBoundary {
  readonly fixtureRole?: "script" | "service";
  assertCurrent?(request?: GitHubDeliveryRequest): void;
  readonly fixtureMergeApiVersion?: "2026-03-10" | undefined;
  afterGit?(
    operation: "prove" | "adopt",
    request: Readonly<Record<string, unknown>>,
    result: unknown,
  ): Promise<void>;
  beforeGit?(
    operation: "prove" | "adopt",
    request: Readonly<Record<string, unknown>>,
  ): Promise<{
    executable: string;
    maxFetchBytes: number;
    signal: AbortSignal;
    fixtureBoundary: import("./git-fetch.js").FixtureGitFetchBoundary;
  }>;
  afterResponse?(
    request: GitHubDeliveryRequest,
    response: Response,
  ): Promise<void>;
  beforeCredential(request: GitHubDeliveryRequest): Promise<void>;
  beforeCredentialLookup(): Promise<void>;
  beforeCredentialAccess?(): Promise<void>;
  afterCredentialLookup?(): Promise<void>;
  transportInvoked?(request: GitHubDeliveryRequest): Promise<void>;
  beforeDispatch(request: GitHubDeliveryRequest): Promise<void>;
}

/** Narrow GitHub.com transport; every effect is settled by an independent read. */
export class GitHubHttpDeliveryProvider
  implements CodeHostDeliveryProvider, IssueTrackerWriter
{
  constructor(
    credential: string | (() => Promise<string | undefined>),
    private readonly fetcher: typeof fetch = fetch,
    private readonly push: PushFunction = pushTaskCommit,
    private readonly adopt: AdoptFunction = adoptOutsideHead,
    private readonly host = "github.com",
    private readonly requestBoundary?: GitHubDeliveryRequestBoundary,
    private readonly fetchBranchFunction: FetchBranchFunction = fetchBranchHead,
  ) {
    this.resolveCredential =
      typeof credential === "string" ? async () => credential : credential;
  }
  private readonly resolveCredential: () => Promise<string | undefined>;
  private resolved?: Promise<string | undefined>;
  /** Resolved on first use and kept for this instance only; every delivery action builds its own provider. */
  private credential(): Promise<string | undefined> {
    if (this.requestBoundary) return this.fixtureCredential();
    this.resolved ??= this.resolveCredential().catch(() => undefined);
    return this.resolved;
  }
  private async fixtureCredential(): Promise<string | undefined> {
    await this.requestBoundary!.beforeCredentialAccess?.();
    this.requestBoundary!.assertCurrent?.();
    this.resolved ??= (async () => {
      await this.requestBoundary!.beforeCredentialLookup();
      this.requestBoundary!.assertCurrent?.();
      let pending: Promise<string | undefined>;
      try {
        pending = this.resolveCredential();
        void pending.catch(() => {});
      } finally {
        await this.requestBoundary!.afterCredentialLookup?.();
      }
      return pending;
    })().catch(() => undefined);
    return this.resolved;
  }
  private async request(
    path: string,
    method = "GET",
    body?: unknown,
    version = "2022-11-28",
    beforeSend?: () => void,
  ): Promise<{ json: unknown; response: Response }> {
    const url = new URL(path, api);
    if (url.origin !== api) throw new Error("provider-origin-mismatch");
    const request = Object.freeze({
      url: url.href,
      method,
      body: body === undefined ? "" : JSON.stringify(body),
      version,
    });
    if (this.requestBoundary)
      await this.requestBoundary.beforeCredential(request);
    const credential = await this.credential();
    if (!credential) throw new Error("provider-credential-unavailable");
    beforeSend?.();
    const response = await githubFetch(
      this.requestBoundary
        ? async (target, init) => {
            await this.requestBoundary!.beforeDispatch(
              Object.freeze({
                ...request,
                url: String(target),
              }),
            );
            this.requestBoundary!.assertCurrent?.(
              Object.freeze({ ...request, url: String(target) }),
            );
            beforeSend?.();
            let pending: Promise<Response>;
            try {
              pending = this.fetcher(target, init);
              void pending.catch(() => {});
            } finally {
              await this.requestBoundary!.transportInvoked?.(
                Object.freeze({ ...request, url: String(target) }),
              );
            }
            const response = await pending;
            if (
              response.redirected ||
              [301, 302, 303, 307, 308].includes(response.status) ||
              (response.url && response.url !== String(target))
            ) {
              await response.body?.cancel();
              throw Error("fixture-provider-redirect");
            }
            const reader = response.body?.getReader();
            const chunks: Uint8Array[] = [];
            let size = 0;
            if (reader) {
              try {
                for (;;) {
                  const part = await reader.read();
                  if (part.done) break;
                  size += part.value.byteLength;
                  if (size > 65536)
                    throw Error("fixture-provider-output-bound");
                  chunks.push(part.value);
                }
              } finally {
                await reader.cancel().catch(() => {});
                reader.releaseLock();
              }
            }
            const bytes = Buffer.concat(chunks, size);
            const checked = new Response(
              [204, 205, 304].includes(response.status)
                ? null
                : new Uint8Array(bytes),
              {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers,
              },
            );
            await this.requestBoundary!.afterResponse?.(
              Object.freeze({ ...request, url: String(target) }),
              checked.clone(),
            );
            return checked;
          }
        : this.fetcher,
      url.href,
      {
        method,
        signal: AbortSignal.timeout(15000),
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${credential}`,
          "X-GitHub-Api-Version": version,
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: request.body }),
      },
      () => new Error("provider-origin-mismatch"),
    );
    if (!response.ok)
      throw new ProviderFailure(
        response.status,
        await githubRateLimitResumeAt(response),
        response.status === 405 ||
          response.status === 409 ||
          response.status === 422
          ? await response.json().catch(() => undefined)
          : undefined,
      );
    return {
      json: response.status === 204 ? null : await response.json(),
      response,
    };
  }
  private async graph(query: string, variables: unknown): Promise<unknown> {
    const { json, response } = await this.request("/graphql", "POST", {
      query,
      variables,
    });
    const result = z
      .object({ data: z.unknown(), errors: z.array(z.unknown()).optional() })
      .parse(json);
    if (result.errors?.length) {
      // GraphQL reports a rate limit as HTTP 200, but GitHub did not apply the request.
      const resumeAt = githubGraphqlRateLimitResumeAt(response, result.errors, {
        typedOnly: true,
      });
      if (resumeAt !== undefined) throw new ProviderFailure(429, resumeAt);
      throw new Error("provider-graphql-incomplete");
    }
    return result.data;
  }
  private async pages(path: string): Promise<unknown[]> {
    const rows: unknown[] = [];
    const incomplete = () => new Error("provider-pagination-incomplete");
    for await (const value of githubPages(
      path,
      async (url) => {
        const { json, response } = await this.request(url);
        return { value: json, response };
      },
      (response) => nextPageLink(response, incomplete),
      incomplete,
    ))
      rows.push(...z.array(z.unknown()).parse(value));
    return rows;
  }
  private async repository(id: string) {
    const data = z
      .object({
        node: z.object({
          id: name,
          nameWithOwner: z.string().regex(/^[^/]+\/[^/]+$/),
        }),
      })
      .parse(await this.graph(deliveryDocuments.CabDeliveryRepository, { id }));
    if (data.node.id !== id) throw new Error("provider-repository-mismatch");
    const path = `/repos/${data.node.nameWithOwner.split("/").map(encodeURIComponent).join("/")}`;
    const repo = z
      .object({
        node_id: name,
        full_name: name,
        allow_merge_commit: z.boolean(),
        allow_squash_merge: z.boolean(),
        allow_rebase_merge: z.boolean(),
        default_branch: name.optional(),
      })
      .parse((await this.request(path)).json);
    if (repo.node_id !== id || repo.full_name !== data.node.nameWithOwner)
      throw new Error("provider-repository-mismatch");
    return {
      path,
      owner: data.node.nameWithOwner.split("/")[0] ?? "",
      defaultBranch: repo.default_branch,
      methods: [
        ...(repo.allow_merge_commit ? ["merge"] : []),
        ...(repo.allow_squash_merge ? ["squash"] : []),
        ...(repo.allow_rebase_merge ? ["rebase"] : []),
      ] as PrDeliveryObservation["allowedMethods"],
    };
  }
  private async issue(
    path: string,
    target: { nodeId: string; number: number },
  ) {
    const value = z
      .object({
        node_id: name,
        number: z.number().int().positive(),
        state: z.enum(["open", "closed"]),
        title: z.string(),
        body: z.string().nullable(),
        labels: z.array(z.object({ name })),
        pull_request: z.unknown().optional(),
      })
      .parse((await this.request(`${path}/issues/${target.number}`)).json);
    if (
      value.node_id !== target.nodeId ||
      value.number !== target.number ||
      value.pull_request
    )
      throw new Error("provider-issue-mismatch");
    return value;
  }
  private async ref(path: string, ref: string): Promise<string> {
    const value = z
      .object({ ref: name, object: z.object({ sha }) })
      .parse(
        (
          await this.request(
            `${path}/git/ref/heads/${ref.split("/").map(encodeURIComponent).join("/")}`,
          )
        ).json,
      );
    if (value.ref !== `refs/heads/${ref}`)
      throw new Error("provider-ref-mismatch");
    return value.object.sha;
  }
  /** The branch's head, or null when the branch does not exist. */
  private async optionalRef(path: string, ref: string): Promise<string | null> {
    try {
      return await this.ref(path, ref);
    } catch (error) {
      if (error instanceof ProviderFailure && error.status === 404) return null;
      throw error;
    }
  }
  async inspectClosedIssue(target: {
    repositoryId: string;
    nodeId: string;
    number: number;
  }): Promise<ClosedIssueInspection> {
    const repo = await this.repository(target.repositoryId),
      issue = await this.issue(repo.path, target);
    if (issue.state !== "closed") return { state: "open" };
    const data = z
      .object({
        node: z.object({
          id: name,
          repository: z.object({ id: name }),
          timelineItems: z.object({
            nodes: z
              .array(
                z.object({
                  id: name,
                  closer: z
                    .object({ __typename: name, id: name.optional() })
                    .nullable(),
                }),
              )
              .max(1),
          }),
        }),
      })
      .parse(
        await this.graph(deliveryDocuments.CabDeliveryClosure, {
          id: target.nodeId,
        }),
      );
    if (
      data.node.id !== target.nodeId ||
      data.node.repository.id !== target.repositoryId
    )
      throw new Error("provider-closure-identity-mismatch");
    const event = data.node.timelineItems.nodes[0];
    const closer = event?.closer ?? null;
    return {
      state: "closed",
      snapshot: {
        providerInstance: "github.com",
        nodeId: issue.node_id,
        repositoryId: target.repositoryId,
        repositoryName: repo.path.slice("/repos/".length),
        number: issue.number,
        title: issue.title,
        body: issue.body ?? "",
        state: "closed",
        labels: issue.labels.map((v) => v.name),
        projectFields: [],
      },
      closedEvent: event
        ? {
            id: event.id,
            closerKind:
              closer === null
                ? "none"
                : closer.__typename === "PullRequest"
                  ? "pull-request"
                  : "other",
            closerPrNodeId:
              closer?.__typename === "PullRequest" ? (closer.id ?? null) : null,
          }
        : null,
    };
  }
  /** The issue's item in the Project, or null; more than one is unproved. */
  private async projectItem(
    action: Extract<ExternalAction, { kind: "project.item.add" }>,
  ): Promise<string | null> {
    let cursor: string | null = null;
    const seen = new Set<string>();
    const items: string[] = [];
    for (let count = 0; count < 100; count++) {
      const data = z
        .object({
          node: z.object({
            id: name,
            repository: z.object({ id: name }),
            projectItems: z.object({
              nodes: z.array(
                z.object({ id: name, project: z.object({ id: name }) }),
              ),
              pageInfo: page,
            }),
          }),
        })
        .parse(
          await this.graph(deliveryDocuments.CabDeliveryIssueItems, {
            id: action.target.nodeId,
            after: cursor,
          }),
        );
      if (
        data.node.id !== action.target.nodeId ||
        data.node.repository.id !== action.target.repositoryId
      )
        throw new Error("provider-project-item-unproved");
      for (const item of data.node.projectItems.nodes)
        if (item.project.id === action.projectNodeId) items.push(item.id);
      if (!data.node.projectItems.pageInfo.hasNextPage) {
        if (items.length > 1) throw new Error("provider-project-item-unproved");
        return items[0] ?? null;
      }
      cursor = data.node.projectItems.pageInfo.endCursor;
      if (!cursor || seen.has(cursor)) break;
      seen.add(cursor);
    }
    throw new Error("provider-item-pagination-incomplete");
  }
  /** What GitHub shows for an issue the operator names to Link a publication, and whether it carries the marker. */
  async inspectPublishedIssue(
    target: { repositoryId: string; number: number },
    operationId: string,
  ): Promise<PublishedIssueInspection> {
    const repo = await this.repository(target.repositoryId);
    const me = z
      .object({ node_id: name })
      .parse((await this.request("/user")).json);
    const value = z
      .object({
        node_id: name,
        number: z.number().int().positive(),
        title: z.string(),
        body: z.string().nullable(),
        labels: z.array(z.object({ name })),
        user: z.object({ node_id: name }),
        pull_request: z.unknown().optional(),
      })
      .parse((await this.request(`${repo.path}/issues/${target.number}`)).json);
    if (value.number !== target.number || value.pull_request)
      throw new Error("provider-issue-mismatch");
    return {
      nodeId: value.node_id,
      number: value.number,
      title: value.title,
      body: value.body ?? "",
      labels: value.labels.map((l) => l.name),
      byCredentialUser: value.user.node_id === me.node_id,
      hasMarker: (value.body ?? "").includes(publicationMarker(operationId)),
    };
  }
  private async projectField(
    action: Extract<ExternalAction, { kind: "project.field" }>,
  ): Promise<string | null> {
    let cursor: string | null = null;
    const seen = new Set<string>();
    let option: string | null = null;
    let matches = 0;
    for (let count = 0; count < 100; count++) {
      const data = z
        .object({
          node: z.object({
            id: name,
            project: z.object({ id: name }),
            content: z.object({ id: name, repository: z.object({ id: name }) }),
            fieldValues: z.object({
              nodes: z.array(
                z.object({
                  __typename: name,
                  optionId: name.optional(),
                  field: z.object({ id: name }).optional(),
                }),
              ),
              pageInfo: page,
            }),
          }),
          field: z.object({
            id: name,
            options: z.array(z.object({ id: name })),
            project: z.object({ id: name }),
          }),
        })
        .parse(
          await this.graph(deliveryDocuments.CabDeliveryField, {
            item: action.itemNodeId,
            field: action.fieldNodeId,
            after: cursor,
          }),
        );
      if (
        data.node.id !== action.itemNodeId ||
        data.node.project.id !== action.projectNodeId ||
        data.node.content.id !== action.target.nodeId ||
        data.node.content.repository.id !== action.target.repositoryId ||
        data.field.id !== action.fieldNodeId ||
        data.field.project.id !== action.projectNodeId ||
        !data.field.options.some((o) => o.id === action.optionNodeId)
      )
        throw new Error("provider-project-field-unproved");
      for (const value of data.node.fieldValues.nodes)
        if (value.field?.id === action.fieldNodeId) {
          if (
            value.__typename !== "ProjectV2ItemFieldSingleSelectValue" ||
            !value.optionId ||
            ++matches > 1
          )
            throw new Error("provider-project-field-unproved");
          option = value.optionId;
        }
      if (!data.node.fieldValues.pageInfo.hasNextPage) return option;
      cursor = data.node.fieldValues.pageInfo.endCursor;
      if (!cursor || seen.has(cursor)) break;
      seen.add(cursor);
    }
    throw new Error("provider-field-pagination-incomplete");
  }

  /**
   * What `ref`'s rulesets and classic protection require. `approved` says whether the PR's review
   * is approved, and `classicAbsent` whether GraphQL showed no classic protection rule, so a 404 means none.
   */
  private async branchRequirements(
    repo: { path: string; methods: PrDeliveryObservation["allowedMethods"] },
    ref: string,
    approved: boolean,
    classicAbsent: boolean,
  ) {
    const hostChecks: RequiredCheck[] = [];
    let requireThreads = false;
    let allowedMethods = [...repo.methods];
    const unsupportedRules: string[] = [];
    let strict = false;
    const environments: string[] = [];
    const rules = z
      .array(z.object({ type: name, parameters: z.unknown().optional() }))
      .parse(
        (
          await this.request(
            `${repo.path}/rules/branches/${encodeURIComponent(ref)}`,
          )
        ).json,
      );
    for (const rule of rules) {
      if (rule.type === "required_status_checks") {
        const p = z
          .object({
            strict_required_status_checks_policy: z.boolean(),
            required_status_checks: z.array(
              z.object({
                context: name,
                integration_id: z.number().int().nullable().optional(),
              }),
            ),
          })
          .parse(rule.parameters);
        strict ||= p.strict_required_status_checks_policy;
        hostChecks.push(
          ...p.required_status_checks.map((c) => ({
            name: c.context,
            ...(c.integration_id && c.integration_id > 0
              ? { appId: c.integration_id }
              : {}),
          })),
        );
      } else if (rule.type === "pull_request") {
        const p = z
          .object({
            required_approving_review_count: z.number().int(),
            required_review_thread_resolution: z.boolean(),
            allowed_merge_methods: z
              .array(z.enum(["merge", "squash", "rebase"]))
              .min(1)
              .optional(),
            require_code_owner_review: z.boolean().optional(),
            require_last_push_approval: z.boolean().optional(),
            required_reviewers: z.array(z.unknown()).optional(),
          })
          .parse(rule.parameters);
        requireThreads ||= p.required_review_thread_resolution;
        if (p.allowed_merge_methods)
          allowedMethods = allowedMethods.filter((m) =>
            p.allowed_merge_methods?.includes(m),
          );
        if (p.required_reviewers?.length)
          unsupportedRules.push("required-reviewer-proof-unsupported");
        if (
          (p.required_approving_review_count > 0 ||
            p.require_code_owner_review ||
            p.require_last_push_approval) &&
          !approved
        )
          unsupportedRules.push("required-review-unproved");
      } else if (rule.type === "required_deployments")
        environments.push(
          ...z
            .object({ required_deployment_environments: z.array(name) })
            .parse(rule.parameters).required_deployment_environments,
        );
      else if (rule.type === "merge_queue")
        unsupportedRules.push("merge-queue-required");
      else if (
        !["deletion", "non_fast_forward", "creation"].includes(rule.type)
      )
        unsupportedRules.push(`unsupported-rule-${rule.type}`);
    }
    try {
      const protection = z
        .object({
          required_status_checks: z
            .object({
              strict: z.boolean(),
              checks: z.array(
                z.object({
                  context: name,
                  app_id: z.number().int().nullable(),
                }),
              ),
            })
            .nullable()
            .optional(),
          required_pull_request_reviews: z
            .object({
              required_approving_review_count: z.number().int(),
              require_code_owner_reviews: z.boolean().optional(),
              require_last_push_approval: z.boolean().optional(),
            })
            .nullable()
            .optional(),
          restrictions: z.object({}).passthrough().nullable().optional(),
          required_signatures: z.object({ enabled: z.boolean() }).optional(),
          required_linear_history: z
            .object({ enabled: z.boolean() })
            .optional(),
          lock_branch: z.object({ enabled: z.boolean() }).optional(),
          required_conversation_resolution: z
            .object({ enabled: z.boolean() })
            .optional(),
        })
        .parse(
          (
            await this.request(
              `${repo.path}/branches/${encodeURIComponent(ref)}/protection`,
            )
          ).json,
        );
      if (protection.restrictions)
        unsupportedRules.push("classic-update-restriction-unproved");
      if (protection.required_signatures?.enabled)
        unsupportedRules.push("classic-signature-proof-unsupported");
      if (protection.lock_branch?.enabled)
        unsupportedRules.push("classic-locked-branch");
      if (protection.required_linear_history?.enabled)
        allowedMethods = allowedMethods.filter((method) => method !== "merge");
      strict ||= protection.required_status_checks?.strict ?? false;
      requireThreads ||=
        protection.required_conversation_resolution?.enabled ?? false;
      hostChecks.push(
        ...(protection.required_status_checks?.checks ?? []).map((c) => ({
          name: c.context,
          ...(c.app_id && c.app_id > 0 ? { appId: c.app_id } : {}),
        })),
      );
      if (
        ((protection.required_pull_request_reviews
          ?.required_approving_review_count ?? 0) > 0 ||
          protection.required_pull_request_reviews
            ?.require_code_owner_reviews ||
          protection.required_pull_request_reviews
            ?.require_last_push_approval) &&
        !approved
      )
        unsupportedRules.push("required-review-unproved");
    } catch (error) {
      if (
        !(
          error instanceof ProviderFailure &&
          error.status === 404 &&
          classicAbsent
        )
      )
        unsupportedRules.push("classic-protection-unproved");
    }
    return {
      hostChecks,
      requireThreads,
      allowedMethods,
      unsupportedRules,
      strict,
      environments,
    };
  }
  async readFixtureIdentity(repositoryId: string): Promise<void> {
    if (!this.requestBoundary) throw Error("fixture-boundary-required");
    await this.request("/user");
    await this.repository(repositoryId);
  }
  async inspectPr(identity: PrIdentity): Promise<PrDeliveryObservation> {
    const repo = await this.repository(identity.repositoryId);
    const raw = z
      .object({
        node_id: name,
        number: z.number().int().positive(),
        head: z.object({ sha, ref: name, repo: z.object({ node_id: name }) }),
        base: z.object({ sha, ref: name, repo: z.object({ node_id: name }) }),
      })
      .parse(
        (
          await this.request(
            `${repo.path}/pulls/${identity.prNumber}`,
            "GET",
            undefined,
            "2026-03-10",
          )
        ).json,
      );
    if (
      raw.node_id !== identity.expectedPrNodeId ||
      raw.number !== identity.prNumber ||
      raw.head.repo.node_id !== identity.repositoryId ||
      raw.base.repo.node_id !== identity.repositoryId
    )
      throw new Error("provider-pr-mismatch");
    const graphSchema = z.object({
      node: z.object({
        id: name,
        number: z.number().int().positive(),
        repository: z.object({ id: name, nameWithOwner: name }),
        baseRefName: name,
        headRefName: name,
        headRefOid: sha,
        baseRefOid: sha,
        state: z.enum(["OPEN", "CLOSED", "MERGED"]),
        isDraft: z.boolean(),
        merged: z.boolean(),
        mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]),
        mergeStateStatus: name,
        reviewDecision: z
          .enum(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"])
          .nullable(),
        isMergeQueueEnabled: z.boolean(),
        closingIssuesReferences: z.object({
          nodes: z.array(
            z.object({
              id: name,
              state: z.enum(["OPEN", "CLOSED"]),
              repository: z.object({ id: name }),
            }),
          ),
          pageInfo: page,
        }),
        baseRef: z
          .object({
            target: z.object({ oid: sha }),
            branchProtectionRule: z
              .object({
                requiresDeployments: z.boolean(),
                requiredDeploymentEnvironments: z.array(name),
                requiresStrictStatusChecks: z.boolean(),
              })
              .nullable(),
          })
          .nullable(),
        reviewThreads: z.object({
          nodes: z.array(
            z.object({
              id: name,
              isResolved: z.boolean(),
              firstComment: z.object({
                nodes: z.array(z.object({ id: name })),
              }),
              latestComment: z.object({
                nodes: z.array(z.object({ id: name })),
              }),
            }),
          ),
          pageInfo: page,
        }),
      }),
    });
    let cursor: string | null = null;
    const seen = new Set<string>();
    let graph: ReturnType<typeof graphSchema.parse>["node"] | undefined;
    const reviewThreads: NonNullable<PrDeliveryObservation["reviewThreads"]> =
      [];
    for (let count = 0; count < 100; count++) {
      const value: z.output<typeof graphSchema>["node"] = graphSchema.parse(
        await this.graph(prQuery, {
          id: identity.expectedPrNodeId,
          after: cursor,
        }),
      ).node;
      if (
        value.id !== raw.node_id ||
        value.repository.id !== identity.repositoryId ||
        value.number !== raw.number ||
        value.headRefOid !== raw.head.sha ||
        value.baseRefOid !== raw.base.sha ||
        value.headRefName !== raw.head.ref ||
        value.baseRefName !== raw.base.ref
      )
        throw new Error("provider-pr-snapshot-changed");
      graph = value;
      for (const t of value.reviewThreads.nodes)
        reviewThreads.push({
          nodeId: t.id,
          isResolved: t.isResolved,
          firstCommentNodeId: t.firstComment.nodes[0]?.id ?? null,
          latestCommentNodeId: t.latestComment.nodes[0]?.id ?? null,
        });
      if (!value.reviewThreads.pageInfo.hasNextPage) break;
      cursor = value.reviewThreads.pageInfo.endCursor;
      if (!cursor || seen.has(cursor) || count === 99)
        throw new Error("provider-review-pagination-incomplete");
      seen.add(cursor);
    }
    if (!graph) throw new Error("provider-pr-unavailable");
    const checks: PrDeliveryObservation["checks"] = [];
    let next: string | null =
      `${repo.path}/commits/${raw.head.sha}/check-runs?per_page=100&filter=latest`;
    const checkPages = new Set<string>();
    while (next) {
      if (checkPages.size >= 100 || checkPages.has(next))
        throw new Error("provider-check-pagination-incomplete");
      checkPages.add(next);
      const result = await this.request(next);
      const runs = z
        .object({
          total_count: z.number().int(),
          check_runs: z.array(
            z.object({
              name,
              node_id: name,
              completed_at: name.nullable(),
              started_at: name.nullable(),
              head_sha: sha,
              status: name,
              conclusion: name.nullable(),
              app: z.object({ id: z.number().int() }).nullable(),
            }),
          ),
        })
        .parse(result.json);
      for (const run of runs.check_runs)
        checks.push({
          name: run.name,
          nodeId: run.node_id,
          updatedAt: run.completed_at ?? run.started_at ?? "unproved",
          appId: run.app?.id ?? null,
          sha: run.head_sha,
          status:
            run.status !== "completed"
              ? "pending"
              : ["success", "neutral", "skipped"].includes(run.conclusion ?? "")
                ? "success"
                : "failure",
        });
      next = nextPageLink(
        result.response,
        () => new Error("provider-check-pagination-incomplete"),
      );
      if (!next && checks.length < runs.total_count)
        throw new Error("provider-check-pagination-incomplete");
    }
    for (const value of await this.pages(
      `${repo.path}/commits/${raw.head.sha}/statuses?per_page=100`,
    )) {
      const status = z
        .object({
          context: name,
          node_id: name,
          updated_at: name,
          state: z.enum(["success", "pending", "failure", "error"]),
          sha: sha.optional(),
        })
        .parse(value);
      // Legacy status identities cannot impersonate a required GitHub App.
      if (!checks.some((c) => c.name === status.context && c.appId === null))
        checks.push({
          name: status.context,
          nodeId: status.node_id,
          updatedAt: status.updated_at,
          appId: null,
          sha: status.sha ?? raw.head.sha,
          status:
            status.state === "success"
              ? "success"
              : status.state === "pending"
                ? "pending"
                : "failure",
        });
    }
    reviewThreads.sort((a, b) => a.nodeId.localeCompare(b.nodeId));
    const unresolved = reviewThreads.some((t) => !t.isResolved);
    const branch = await this.branchRequirements(
      repo,
      raw.base.ref,
      graph.reviewDecision === "APPROVED",
      graph.baseRef?.branchProtectionRule === null,
    );
    const { hostChecks, requireThreads, allowedMethods } = branch;
    const unsupportedRules = [
      // A base that advanced is not itself a blocker; strict rules gate currency.
      ...(!graph.baseRef ? ["base-ref-missing"] : []),
      ...branch.unsupportedRules,
    ];
    const strict =
      (graph.baseRef?.branchProtectionRule?.requiresStrictStatusChecks ??
        false) ||
      branch.strict;
    const environments = [
      ...(graph.baseRef?.branchProtectionRule?.requiredDeploymentEnvironments ??
        []),
      ...branch.environments,
    ];
    if (
      graph.baseRef?.branchProtectionRule?.requiresDeployments &&
      !environments.length
    )
      unsupportedRules.push("deployment-requirements-unproved");
    const deployments: Array<{
      environment: string;
      sha: string;
      success: boolean;
    }> = [];
    if (environments.length)
      for (const value of await this.pages(
        `${repo.path}/deployments?sha=${raw.head.sha}&per_page=100`,
      )) {
        const d = z
          .object({ id: z.number().int(), environment: name, sha })
          .parse(value);
        const statuses = (
          await this.pages(
            `${repo.path}/deployments/${d.id}/statuses?per_page=100`,
          )
        ).map((v) => z.object({ state: name }).parse(v));
        deployments.push({
          environment: d.environment,
          sha: d.sha,
          success: statuses[0]?.state === "success",
        });
      }
    if (graph.closingIssuesReferences.pageInfo.hasNextPage)
      unsupportedRules.push("closing-issue-pagination-unproved");
    const mergeBlockers = mergeGateReasons({
      draft: graph.isDraft,
      merged: graph.merged,
      state: graph.state,
      mergeable: graph.mergeable,
      mergeStateStatus: graph.mergeStateStatus,
      queue: graph.isMergeQueueEnabled,
      reviewDecision: graph.reviewDecision,
      unresolvedThreads: requireThreads && unresolved,
      headSha: raw.head.sha,
      baseSha: raw.base.sha,
      strict,
      requiredEnvironments: [...new Set(environments)],
      deployments,
      checks,
      hostChecks,
      unsupportedRules,
      allowedMethods,
    });
    const feedback: NonNullable<PrDeliveryObservation["feedback"]> = [];
    for (const [kind, path] of [
      ["comment", `${repo.path}/issues/${raw.number}/comments?per_page=100`],
      ["review", `${repo.path}/pulls/${raw.number}/reviews?per_page=100`],
      [
        "review-comment",
        `${repo.path}/pulls/${raw.number}/comments?per_page=100`,
      ],
    ] as const) {
      for (const value of await this.pages(path)) {
        const entry = z
          .object({
            node_id: name,
            user: z.object({ node_id: name }),
            body: z.string().nullable(),
            updated_at: name.optional(),
            submitted_at: name.nullable().optional(),
            state: name.optional(),
            commit_id: sha.optional(),
          })
          .parse(value);
        const updatedAt = entry.updated_at ?? entry.submitted_at;
        if (!updatedAt) throw new Error("provider-feedback-incomplete");
        feedback.push({
          kind,
          nodeId: entry.node_id,
          author: entry.user.node_id,
          updatedAt,
          state: entry.state ?? "COMMENTED",
          body: (entry.body ?? "").slice(0, 2000),
          commitSha: entry.commit_id ?? null,
        });
      }
    }
    feedback.sort(
      (a, b) =>
        a.kind.localeCompare(b.kind) || a.nodeId.localeCompare(b.nodeId),
    );
    return prObservationSchema.parse({
      repositoryId: identity.repositoryId,
      nodeId: raw.node_id,
      number: raw.number,
      baseRef: raw.base.ref,
      headRef: raw.head.ref,
      headSha: raw.head.sha,
      baseSha: raw.base.sha,
      state: graph.state,
      draft: graph.isDraft,
      merged: graph.merged,
      reviewDecision: graph.reviewDecision,
      checks,
      feedback,
      reviewThreads,
      mergeBlockers,
      requiredChecks: requiredCheckSources(hostChecks),
      closedIssueNodeIds: graph.closingIssuesReferences.pageInfo.hasNextPage
        ? []
        : graph.closingIssuesReferences.nodes
            .filter(
              (i) =>
                i.state === "CLOSED" &&
                i.repository.id === identity.repositoryId,
            )
            .map((i) => i.id),
      allowedMethods,
    });
  }
  async fetchBranch(repositoryId: string, request: BranchFetch) {
    return (await this.branchRemotes.verified(repositoryId)).fetchBranch(
      request,
    );
  }
  async preflight(
    action: ExternalAction,
    _policy: DeliveryPolicy,
    publication?: PublicationContext,
    adoption?: AdoptionContext,
  ) {
    const repo = await this.repository(action.target.repositoryId);
    if (action.kind === "issue.create") return { repositoryPath: repo.path };
    if (
      action.kind === "branch.adopt" ||
      action.kind === "branch.push" ||
      action.kind === "branch.force-push"
    )
      return {
        repositoryPath: repo.path,
        ...(await branchPreflight(
          action,
          this.remoteAt(repo.path),
          publication && "branch" in publication ? publication : undefined,
          adoption,
        )),
      };
    if (!isSubmittableAction(action) || !("number" in action.target))
      throw new Error("provider-target-invalid");
    const issue = await this.issue(repo.path, action.target);
    if (action.kind === "project.item.add")
      return { repositoryPath: repo.path, nodeId: issue.node_id };
    if (action.kind === "project.field") {
      const optionId = await this.projectField(action);
      // The mutation is not conditional, so this read is the guard; a move after it is the accepted race.
      if (action.expected && action.expected.optionNodeId !== optionId)
        throw new ProjectFieldChangedRefusal();
      return { repositoryPath: repo.path, nodeId: issue.node_id, optionId };
    }
    // GitHub's issue PATCH is not conditional, so this read is the only guard against a stale edit.
    if (
      action.kind === "issue.edit" &&
      action.expected &&
      (issue.title !== action.expected.title ||
        (issue.body ?? "") !== action.expected.body)
    )
      throw new IssueChangedRefusal();
    return {
      repositoryPath: repo.path,
      nodeId: issue.node_id,
      state: issue.state,
      title: issue.title,
      body: issue.body,
      labels: issue.labels.map((v) => v.name),
    };
  }
  async performAction(
    record: DeliveryActionRecord,
  ): Promise<ProviderActionObservation> {
    if (
      isOperatorDeliveryCaller(record.binding) &&
      (!isOperatorAction(record.request.action) ||
        record.request.approval ||
        record.request.action.target.nodeId !== record.binding.sourceNodeId ||
        record.request.action.target.repositoryId !==
          record.binding.sourceRepositoryId)
    )
      throw new DomainPolicyError(
        "forbidden",
        "Operator delivery only permits the bound issue.comment",
      );
    const a = record.request.action;
    // Defence in depth behind `DeliveryStore.authorize`: only the publication creates or adds.
    if (
      isOperatorPublicationCaller(record.binding)
        ? !["issue.create", "project.item.add", "project.field"].includes(
            a.kind,
          ) || a.target.repositoryId !== record.binding.repositoryId
        : a.kind === "issue.create" || a.kind === "project.item.add"
    )
      throw new DomainPolicyError(
        "forbidden",
        "Publication delivery only permits its own issue.create, project.item.add and project.field",
      );
    if (a.kind === "branch.push" || a.kind === "branch.force-push")
      return publishBranch(record, a, this.branchRemotes);
    if (a.kind === "branch.adopt")
      return adoptBranchHead(record, a, this.branchRemotes);
    // A kind only an earlier build took is never sent.
    if (!isSubmittableAction(a)) throw new Error("provider-action-unsupported");
    try {
      const repo = {
        path: z
          .string()
          .regex(/^\/repos\/[^/]+\/[^/]+$/)
          .parse(record.beforeState?.repositoryPath),
      };
      const marker = `<!-- cab-operation:${record.operationId} -->`;
      switch (a.kind) {
        case "issue.create":
          await this.request(`${repo.path}/issues`, "POST", {
            title: a.title,
            body: `${a.body}\n\n${marker}`,
            labels: a.labels,
          });
          break;
        case "project.item.add":
          await this.graph(deliveryDocuments.CabDeliveryItemAdd, {
            project: a.projectNodeId,
            content: a.target.nodeId,
          });
          break;
        case "issue.comment":
          await this.request(
            `${repo.path}/issues/${a.target.number}/comments`,
            "POST",
            { body: `${a.body}\n\n${marker}` },
          );
          break;
        case "issue.edit":
          await this.request(
            `${repo.path}/issues/${a.target.number}`,
            "PATCH",
            a.fields,
          );
          break;
        case "project.field":
          await this.graph(deliveryDocuments.CabDeliveryProject, {
            project: a.projectNodeId,
            item: a.itemNodeId,
            field: a.fieldNodeId,
            option: a.optionNodeId,
          });
          break;
      }
      // The write response never establishes success.
      return await this.inspectAction(record);
    } catch (error) {
      // Only a single-request rejection is definitive.
      if (
        error instanceof ProviderFailure &&
        [400, 401, 403, 404, 405, 409, 422, 429].includes(error.status)
      )
        return {
          state: "confirmed-failure",
          reason: `provider-http-${error.status}`,
          receipt: null,
          ...(error.resumeAt === undefined
            ? {}
            : { retryable: true, resumeAt: error.resumeAt }),
        };
      return {
        state: "uncertain",
        reason: "provider-effect-unproved",
        receipt: null,
      };
    }
  }
  /** A branch remote for the repository at `path` (`/repos/owner/name`). */
  private remoteAt(path: string): BranchRemote {
    const nameWithOwner = path
      .slice("/repos/".length)
      .split("/")
      .map(decodeURIComponent)
      .join("/");
    return {
      readRef: (branch) => this.optionalRef(path, branch),
      push: async (request) => {
        if (this.requestBoundary) throw Error("fixture-git-publication-denied");
        return this.push({
          ...request,
          host: this.host,
          nameWithOwner,
          token: (await this.credential()) ?? "",
        });
      },
      fetchBranch: async (request) => {
        // Qualification fixtures grant no fetch scope; the check holds as unproved.
        if (this.requestBoundary) return { kind: "not-attempted" };
        return this.fetchBranchFunction({
          ...request,
          host: this.host,
          nameWithOwner,
          token: (await this.credential()) ?? "",
        });
      },
      adopt: async (request) => {
        if (this.requestBoundary && !this.requestBoundary.beforeGit)
          throw Error("fixture-git-scope-missing");
        const material = Object.freeze({
          ...request,
          host: this.host,
          nameWithOwner,
        });
        const scope = this.requestBoundary
          ? await this.requestBoundary.beforeGit!("adopt", material)
          : undefined;
        const pending = this.adopt({
          ...scope,
          ...request,
          host: this.host,
          nameWithOwner,
          token: (await this.credential()) ?? "",
        });
        if (!this.requestBoundary) return pending;
        const result = await pending;
        await this.requestBoundary.afterGit?.("adopt", material, result);
        return result;
      },
    };
  }
  private readonly branchRemotes: BranchRemotes = {
    recorded: (beforeState) =>
      this.remoteAt(
        z
          .object({
            repositoryPath: z.string().regex(/^\/repos\/[^/]+\/[^/]+$/),
          })
          .parse(beforeState).repositoryPath,
      ),
    verified: async (repositoryId) =>
      this.remoteAt((await this.repository(repositoryId)).path),
  };
  async inspectAction(
    record: DeliveryActionRecord,
  ): Promise<ProviderActionObservation> {
    try {
      const a = record.request.action;
      // An adoption left unsettled by a restart runs again from its recorded context; it needs no
      // repository read of its own, so an outage here can never leave it unproved.
      if (a.kind === "branch.adopt")
        return await adoptBranchHead(record, a, this.branchRemotes);
      const repo = await this.repository(a.target.repositoryId),
        marker = `<!-- cab-operation:${record.operationId} -->`;
      if (a.kind === "branch.push" || a.kind === "branch.force-push")
        return await inspectBranchHead(
          record,
          a,
          record.observation?.pushed === true,
          this.branchRemotes,
        );
      const user = z
        .object({ node_id: name, login: name.optional() })
        .parse((await this.request("/user")).json);
      let receipt: ProviderActionObservation["receipt"] = null;
      if (a.kind === "issue.create") {
        // The search index lags, so this lists the credential user's issues instead. A list that
        // shows no marker proves nothing: the outcome then stays unproved.
        if (!user.login) throw new Error("provider-user-unreadable");
        const since = new Date(record.createdAt - 60_000).toISOString();
        const issues = (
          await this.pages(
            `${repo.path}/issues?creator=${encodeURIComponent(user.login)}&state=all&since=${encodeURIComponent(since)}&per_page=100`,
          )
        )
          .filter((v) => {
            const row = z
              .object({
                body: z.string().nullable(),
                pull_request: z.unknown().optional(),
              })
              .safeParse(v).data;
            return row && !row.pull_request && row.body?.includes(marker);
          })
          .map((v) =>
            z
              .object({
                node_id: name,
                number: z.number().int().positive(),
                title: z.string(),
                body: z.string(),
                labels: z.array(z.object({ name })),
                user: z.object({ node_id: name }),
              })
              .parse(v),
          );
        const found = issues[0];
        if (
          issues.length === 1 &&
          found &&
          found.body === `${a.body}\n\n${marker}` &&
          found.title === a.title &&
          a.labels.every((l) => hasLabel(found.labels, l)) &&
          found.user.node_id === user.node_id
        )
          receipt = { nodeId: found.node_id, number: found.number };
      } else if (a.kind === "project.item.add") {
        const itemId = await this.projectItem(a);
        if (itemId) receipt = { nodeId: itemId };
      } else if (a.kind === "issue.comment") {
        await this.issue(repo.path, a.target);
        const comments = (
          await this.pages(
            `${repo.path}/issues/${a.target.number}/comments?per_page=100`,
          )
        ).map((v) =>
          z
            .object({
              node_id: name,
              body: z.string(),
              user: z.object({ node_id: name }),
            })
            .parse(v),
        );
        const matching = comments.filter((c) => c.body.includes(marker));
        if (
          matching.length === 1 &&
          matching[0]?.body === `${a.body}\n\n${marker}` &&
          matching[0].user.node_id === user.node_id
        )
          receipt = { nodeId: matching[0].node_id };
      } else if ("number" in a.target) {
        const issue = await this.issue(repo.path, a.target);
        let matches = false;
        if (a.kind === "issue.edit")
          matches =
            (a.fields.title === undefined || issue.title === a.fields.title) &&
            (a.fields.body === undefined || issue.body === a.fields.body);
        if (a.kind === "project.field")
          matches = (await this.projectField(a)) === a.optionNodeId;
        if (matches)
          receipt = {
            nodeId: issue.node_id,
            number: issue.number,
            issueClosed: issue.state === "closed",
          };
      }
      return actionObservationSchema.parse({
        state: receipt ? "confirmed-success" : "uncertain",
        reason: receipt ? null : "provider-effect-unproved",
        receipt,
      });
    } catch {
      return {
        state: "uncertain",
        reason: "provider-readback-unavailable",
        receipt: null,
        // A readback failure never forgets that Git reported the push done.
        ...(record.observation?.pushed ? { pushed: true } : {}),
        ...(record.observation?.rejected ? { rejected: true } : {}),
        ...(record.observation?.ambiguous ? { ambiguous: true } : {}),
      };
    }
  }
}
