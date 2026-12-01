import { resolveGitHubSourceCredential } from "./github-source-credential.js";
import type { GhOptions } from "./gh-credential.js";
import { credentialFreeEnvironment } from "../core/child-environment.js";
import {
  absentBranchHead,
  acceptableBaseRefs,
  isIssueTrackerAction,
  isOperatorAction,
  isRecoveryAction,
  isOperatorDeliveryCaller,
  isOperatorPublicationCaller,
  isRuntimeDeliveryCaller,
  isServiceDeliveryCaller,
} from "../core/delivery.js";
import { DomainPolicyError } from "../core/domain.js";
import { repositoryDeliveryLevel } from "../core/delivery-levels.js";
import { mergeBlockerSentence } from "../operator/delivery-action-copy.js";
import {
  DeliveryActionHeldError,
  DeliveryApprovalRequiredError,
  DeliveryHoldError,
  DomainConflictError,
} from "../core/domain-errors.js";
import type { z } from "zod";
import {
  type DeliveryStore,
  externalActionArgumentsSchema,
  registerPrArgumentsSchema,
  handbackSettlementSchema,
  HandbackSettlementRefusedError,
  materialDigest,
  type AgentChangeRequest,
  type DeliveryActionRecord,
  type DeliveryCaller,
  type ExternalActionArguments,
  type DeliveryPolicy,
  type PrDeliveryBinding,
  type PrDeliveryObservation,
  type ProviderActionObservation,
  type StackCreateIdentity,
} from "../core/delivery.js";
import type { PushWorkspace } from "./push-verification.js";
import {
  type AdoptFunction,
  type AdoptionContext,
  GitHubHttpDeliveryProvider,
  IssueChangedRefusal,
  ProjectFieldChangedRefusal,
  PublicationRefusal,
  type CreateContext,
  type PublicationContext,
  type PushFunction,
  type PushVerification,
} from "./github-delivery.js";
import {
  PublicationConflictRefusal,
  PublicationConflictUnproved,
} from "./branch-delivery.js";
import type {
  BranchFetch,
  FetchBranchFunction,
  FetchBranchResult,
} from "./git-fetch.js";
import type {
  CodeHost,
  CodeHostDeliveryProvider,
  CodeHostProviderFactories,
  RepositoryRequirements,
} from "./code-host.js";
import {
  type IssueTracker,
  type IssueTrackerWriter,
  type IssueTrackerWriterFactories,
  StatusSkipRefusal,
} from "./issue-tracker.js";

/** The wake-up text for a changed agent-owned change request; `open` counts the task's open ones. */
function changeRequestFeedback(o: PrDeliveryObservation, open: number): string {
  const state = o.merged
    ? `merged. ${open} other registered change request${open === 1 ? " is" : "s are"} still open; cab completes the task once the last one merges`
    : o.state === "CLOSED"
      ? "closed without a merge, so it is withdrawn"
      : "open";
  return `Change request #${o.number} in repository ${o.repositoryId} changed: ${state}. Checks: ${o.checks.map((c) => `${c.name}: ${c.status}`).join("; ") || "none"}. ${(
    o.feedback ?? []
  )
    .slice(-10)
    .map((f) => `${f.kind} ${f.nodeId} (${f.state}): ${f.body}`)
    .join("\n")}\n${unresolvedThreadSummary(o)}`.trimEnd();
}
/** What the lead needs to know while the delivery's base change is held. */
function baseSummary(binding: PrDeliveryBinding): string {
  return binding.baseChange
    ? `\nPR base change held: the code host shows base ${binding.baseChange.observedRef} but the delivery's accepted base is ${binding.acceptedBaseRef} (${binding.baseChange.reason}); edit, ready, merge and thread actions are refused until it is accepted or restored on the code host.`
    : "";
}
/** Each merge blocker about the PR's base branch, in the words the CLI and Delivery tab use. */
function mergeBaseSummary(
  observation: PrDeliveryObservation,
  codeHost: CodeHost,
): string {
  return observation.mergeBlockers
    .map((code) =>
      mergeBlockerSentence(code, { codeHost, baseRef: observation.baseRef }),
    )
    .filter((sentence) => sentence !== undefined)
    .map((sentence) => `\n${sentence}`)
    .join("");
}
/** The unresolved review threads a lead can reply to or resolve, capped with an omitted count. */
export function unresolvedThreadSummary(
  observation: PrDeliveryObservation,
): string {
  const open = (observation.reviewThreads ?? []).filter((t) => !t.isResolved);
  return [
    ...open
      .slice(0, 20)
      .map(
        (t) =>
          `review-thread ${t.nodeId} latest ${t.latestCommentNodeId ?? "none"}`,
      ),
    ...(open.length > 20
      ? [`${open.length - 20} more unresolved review threads omitted`]
      : []),
  ].join("\n");
}

/** Only provider inspection failures are recoverable per-binding read holds. */
class DeliveryReadUnavailable extends Error {
  constructor() {
    super("Delivery provider inspection unavailable");
  }
}

export interface DeliveryCoordinatorOptions {
  fetcher?: typeof fetch;
  /** How a `gh:github.com` delivery credential is read; resolved on each use. */
  gh?: GhOptions | (() => GhOptions);
  providerFactories?: CodeHostProviderFactories;
  issueTrackerFactories?: IssueTrackerWriterFactories;
  /** The issue tracker the project's task source names, or null when the project has no task source. */
  issueTrackerOf?: (
    projectId: string,
  ) => { issueTracker: IssueTracker; instance: string } | null;
  /** The code host the project's repository link names, or null when the repository is not linked. */
  codeHostOf?: (
    projectId: string,
    repositoryId: string,
  ) => { codeHost: CodeHost; host: string; ref?: string } | null;
  authorize: (
    caller: DeliveryCaller,
    exceptOperationId?: string,
    request?: ExternalActionArguments,
  ) => void;
  approved: (
    request: ExternalActionArguments,
    caller: DeliveryCaller,
  ) => boolean;
  taskVersion?: (taskId: string) => number;
  postMergeRebase?: (
    taskId: string,
    provider: CodeHostDeliveryProvider,
  ) => Promise<void>;
  projectWrite?: <T>(
    taskId: string,
    run: (current: () => boolean) => Promise<T>,
  ) => Promise<T>;
  leadAssignmentId?: (taskId: string) => string;
  observedPr?: (taskId: string, observation: PrDeliveryObservation) => void;
  /** Return false when no new notice was recorded (for example, a duplicate). */
  feedback?: (taskId: string, reason: string, identity: string) => unknown;
  failedStackedDependents?: (blockerTaskId: string) => string[];
  /** Offline check of a push's commit in the task worktree; null when it cannot be verified. */
  verifyPush?: (input: {
    taskId: string;
    repositoryId: string;
    commitSha: string;
    lastPushedSha: string | null;
  }) => Promise<PushVerification | null>;
  /**
   * A stacked dependent's current parent head in the repository, the base its branch proofs use;
   * null when the task does not stack there. Read synchronously so the final pre-push check
   * can refuse a push whose proof base moved during the awaits.
   */
  stackedBase?: (taskId: string, repositoryId: string) => string | null;
  /** Recorded dependency and blocker branch; null only for a non-stacked task. */
  stackedPrBase?: (
    taskId: string,
    repositoryId: string,
  ) => {
    blockerTaskId: string;
    repositoryId: string;
    branch: string | null;
    blockerPrNodeId?: string;
    blockerPrNumber?: number;
    blockerHeadSha?: string;
  } | null;
  /**
   * The branch a task's workspace resolved its remote base to, or null for an explicit ref; read
   * synchronously so a stack retarget is judged against the base the work started from.
   */
  remoteBaseBranch?: (taskId: string, repositoryId: string) => string | null;
  /** The repository's task worktree and the base it was provisioned at; null when unavailable. */
  taskWorkspace?: (
    taskId: string,
    repositoryId: string,
  ) => Promise<PushWorkspace | null>;
  /** Test seam for the HTTPS push; production uses `pushTaskCommit`. */
  push?: PushFunction;
  /** Test seam for the HTTPS fetch of an adopted head; production uses `adoptOutsideHead`. */
  adopt?: AdoptFunction;
  /** Test seam for the HTTPS fetch of a branch; production uses `fetchBranchHead`. */
  fetchBranch?: FetchBranchFunction;
  activationAllowed?: (policy: DeliveryPolicy) => boolean;
  /** How long a status-mapping write's provider call may take before it is given up as unproved. */
  statusWriteTimeoutMs?: number;
}
function actionKeys(record: {
  binding: DeliveryCaller;
  request: ExternalActionArguments;
}): string[] {
  // A status-mapping write has its own queue, so a slow provider never delays the task's work.
  if (isServiceDeliveryCaller(record.binding))
    return [`status:${record.binding.taskId}`];
  const target = record.request.action.target;
  return [
    `task:${record.binding.taskId}`,
    `target:${target.repositoryId}:${"number" in target ? target.number : "headRef" in target ? target.headRef : "branch"}`,
  ];
}
/** A confirmed no-effect failure the provider allows retrying, once its resume time has passed. */
function retryDue(record: DeliveryActionRecord): boolean {
  return (
    record.state === "confirmed-failure" &&
    record.observation?.retryable === true &&
    record.attempts < 3 &&
    (record.observation.resumeAt ?? 0) <= Date.now()
  );
}
/** The gates a held completion action names, kept on its refused operation. */
const heldReasons = (error: unknown) =>
  error instanceof DeliveryActionHeldError
    ? { refusalReasons: [...error.reasons] }
    : {};
/** The agent's own tool arguments failed validation; a provider payload's `ZodError` is never one. */
export class DeliveryArgumentsError extends Error {
  constructor(override readonly cause: z.ZodError) {
    super("Invalid delivery tool arguments");
    this.name = "DeliveryArgumentsError";
  }
}
/** Checks a delivery tool call's arguments, marking a failure as the agent's to fix. */
export function assertDeliveryArguments(
  schema: z.ZodType,
  input: unknown,
): void {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new DeliveryArgumentsError(parsed.error);
}
export const deliveryInternalFailureText =
  "Delivery request failed inside cab; report it to the operator rather than retrying";
/**
 * What an agent is told when a delivery tool fails, chosen by error type and never by message.
 * Typed refusals carry cab-authored reasons; validation names key paths, never argument values;
 * anything else, including provider failures, gets fixed text.
 */
export function deliveryToolFailureText(error: unknown): string {
  if (error instanceof DeliveryArgumentsError)
    return `Invalid arguments: ${error.cause.issues
      .slice(0, 3)
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ")}`.slice(0, 500);
  if (error instanceof DeliveryApprovalRequiredError)
    return `Approval required: ${error.message}. Request approval with cab_request_approval, then send the action again with its approval and a new operationId.`;
  if (error instanceof DeliveryHoldError && error.attentionCode)
    return `Held: ${error.attentionCode === "stacked-blocker-failed" ? "Stacked blocker failed; Unstack or Cancel this task" : "External action outcome is unknown; Refresh delivery or check the action"}. The operator was notified in the Inbox. Stop and do not raise a question.`;
  if (error instanceof DeliveryHoldError)
    return `Held: ${error.message}. Once it clears, send the action again with a new operationId; the operator resolves a task hold.`;
  if (
    error instanceof DomainPolicyError ||
    error instanceof DomainConflictError
  )
    return `Refused by policy: ${error.message}`;
  return deliveryInternalFailureText;
}
/** Serializes a task and exact target; awaits provider I/O outside SQLite transactions. */
export class DeliveryCoordinator {
  private readonly tails = new Map<string, Promise<unknown>>();
  private stopped = false;
  constructor(
    private readonly store: DeliveryStore,
    private readonly options: DeliveryCoordinatorOptions,
    private readonly projectWrite?: <T>(
      taskId: string,
      run: () => Promise<T>,
    ) => Promise<T>,
  ) {}
  private codeHost(
    projectId: string,
    repositoryId: string,
  ): { codeHost: CodeHost; host: string; ref?: string } {
    // shortcut: an unlinked target defaults to GitHub on github.com, replace when every delivery target has a repository link
    return (
      this.options.codeHostOf?.(projectId, repositoryId) ?? {
        codeHost: "github",
        host: "github.com",
      }
    );
  }
  private provider(
    projectId: string,
    repositoryId: string,
    policy = this.store.configuration(projectId),
    resolved = this.codeHost(projectId, repositoryId),
  ): CodeHostDeliveryProvider {
    const { codeHost, host } = resolved;
    const factory = this.options.providerFactories?.[codeHost];
    if (factory) return factory(projectId, policy, host);
    if (codeHost !== "github")
      throw new Error("Code host delivery unavailable");
    return this.githubProvider(policy, host);
  }
  private githubProvider(policy: DeliveryPolicy, host: string) {
    // Resolved on the provider's first request, so every action reads the credential afresh.
    const credential = async () => {
      const resolved = await resolveGitHubSourceCredential(
        policy.credentialRef,
        { ...(this.options.gh ? { gh: this.options.gh } : {}) },
      );
      return "token" in resolved ? resolved.token : undefined;
    };
    return new GitHubHttpDeliveryProvider(
      credential,
      this.options.fetcher,
      this.options.push,
      this.options.adopt,
      host,
      undefined,
      this.options.fetchBranch,
    );
  }
  /**
   * Fetches a repository's branch through its code host's isolated transport, for a workspace's
   * remote base; a code host without the fetch is not attempted.
   */
  async fetchBranch(
    projectId: string,
    repositoryId: string,
    request: BranchFetch,
  ): Promise<FetchBranchResult> {
    try {
      const provider = this.provider(projectId, repositoryId);
      return provider.fetchBranch
        ? await provider.fetchBranch(repositoryId, request)
        : { kind: "not-attempted" };
    } catch (error) {
      // An unusable credential is the operator's to fix; any other failure is the fetch's.
      return {
        kind:
          error instanceof Error && error.message.includes("credential")
            ? "not-attempted"
            : "fetch-failed",
      };
    }
  }
  /**
   * The repository base a stacked change request may be retargeted to: the branch the task's
   * remote base resolved to (the code host's default may differ from the saved ref), else the
   * repository link's ref.
   */
  private repositoryBase(
    taskId: string,
    projectId: string,
    observation: { repositoryId: string },
  ): string | null | undefined {
    return (
      this.options.remoteBaseBranch?.(taskId, observation.repositoryId) ??
      this.codeHost(projectId, observation.repositoryId).ref
    );
  }
  /**
   * The change request target a publication is checked against: the bound change request's
   * accepted base, else the stacked blocker's branch, else the branch the workspace started from.
   * Null when none names a branch, such as an explicit commit.
   */
  private publicationTargetBranch(
    taskId: string,
    repositoryId: string,
    baseBranch: string | null,
  ): string | null {
    const bound = this.store.delivery(taskId);
    if (bound?.observation.repositoryId === repositoryId)
      return bound.acceptedBaseRef;
    const stacked = this.options.stackedPrBase?.(taskId, repositoryId);
    if (stacked?.repositoryId === repositoryId) return stacked.branch;
    // Never the link's current ref: a bound workspace's target does not move with settings.
    return baseBranch;
  }
  /** Internal service wiring; the operator journal owns Unstack authority and every send. */
  unstackProviderFor(taskId: string): CodeHostDeliveryProvider {
    const binding = this.store.delivery(taskId);
    if (!binding) throw new DomainConflictError("Unstack delivery unavailable");
    return this.provider(binding.projectId, binding.observation.repositoryId);
  }
  private issueTrackerFor(projectId: string): {
    issueTracker: IssueTracker;
    instance: string;
  } {
    // shortcut: a project without a task source resolves to GitHub on github.com, revisit when #1318 adds a second issue tracker
    return (
      this.options.issueTrackerOf?.(projectId) ?? {
        issueTracker: "github",
        instance: "github.com",
      }
    );
  }
  private issueTracker(
    projectId: string,
    policy = this.store.configuration(projectId),
    resolved = this.issueTrackerFor(projectId),
  ): IssueTrackerWriter {
    const { issueTracker, instance } = resolved;
    const factory = this.options.issueTrackerFactories?.[issueTracker];
    if (factory) return factory(projectId, policy, instance);
    if (issueTracker !== "github")
      throw new Error("Issue tracker delivery unavailable");
    return this.githubProvider(policy, instance);
  }
  /**
   * A status-mapping write's provider call gives up after a time; other callers wait as before. The
   * limit exceeds the provider's 15 s request limit, so the mutation, the first request of a write,
   * has finished or been aborted before the write is given up and the next one can start. The timer
   * stays referenced: it is the only handle that can settle a call that never does.
   */
  private bounded<T>(caller: DeliveryCaller, call: Promise<T>): Promise<T> {
    if (!isServiceDeliveryCaller(caller)) return call;
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      call,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("status-write-timeout")),
          this.options.statusWriteTimeoutMs ?? 30_000,
        );
      }),
    ]).finally(() => clearTimeout(timer));
  }
  /** Wakes the lead when a push found, or the PR shows, a branch head cab did not push. */
  private outsidePush(
    taskId: string,
    repositoryId: string,
    sha: string | null,
  ) {
    try {
      // The recovery's approval binds exactly these values, so the lead gets them as recorded.
      const recorded = this.store.taskBranch(taskId, repositoryId);
      const material = `branch ${recorded?.branch ?? "unknown"}, outsideHeadSha ${sha ?? absentBranchHead}, lastPushedSha ${recorded?.lastPushedSha ?? "null"}`;
      return (
        this.options.feedback?.(
          taskId,
          sha
            ? `The task branch changed outside cab (head ${sha}). Review it, then request branch.adopt to keep that head or branch.force-push naming it to overwrite it. Both need the operator's approval of exactly this material: ${material}.`
            : `The task branch was deleted outside cab. Request branch.force-push to recreate it, with the operator's approval of exactly this material: ${material}. A deleted branch cannot be adopted.`,
          `outside-push:${repositoryId}:${sha ?? "absent"}`,
        ) !== false
      );
    } catch {
      // The outside head is already recorded; a task without a lead has nobody to wake.
      return false;
    }
  }
  private serialize<T>(keys: string[], run: () => Promise<T>): Promise<T> {
    const prior = [
      ...new Set(
        keys
          .map((k) => this.tails.get(k))
          .filter((p): p is Promise<unknown> => p !== undefined),
      ),
    ];
    const taskKey = keys.find((key) => /^(?:task|status):[^:]+$/.test(key));
    const invoke = () =>
      this.projectWrite && taskKey
        ? this.projectWrite(taskKey.slice(taskKey.indexOf(":") + 1), run)
        : run();
    const promise = Promise.allSettled(prior).then(invoke);
    for (const key of keys) this.tails.set(key, promise);
    void promise
      .finally(() => {
        for (const key of keys)
          if (this.tails.get(key) === promise) this.tails.delete(key);
      })
      .catch(() => {});
    return promise;
  }
  submit(
    input: unknown,
    caller: DeliveryCaller,
    onRefused?: (error: unknown) => void,
  ): Promise<DeliveryActionRecord> {
    const request = externalActionArgumentsSchema.parse(input);
    if (
      isOperatorDeliveryCaller(caller) &&
      (!isOperatorAction(request.action) || request.approval)
    )
      throw new DomainPolicyError(
        "forbidden",
        "Operator delivery only permits issue.comment",
      );
    if (
      isOperatorPublicationCaller(caller) &&
      (request.approval || request.operatorReviewId)
    )
      throw new DomainPolicyError(
        "forbidden",
        "A publication is approved by its own confirmed review",
      );
    return this.serialize(
      actionKeys({ binding: caller, request }),
      async () => {
        if (this.stopped) throw new Error("Delivery coordinator stopped");
        const prior = this.store
          .actions(caller.taskId)
          .find((r) => r.operationId === request.operationId);

        const record = this.store.prepareAction(
          request,
          caller,
          this.options.approved(request, caller),
          () => {
            // An operator edit is authorized by its own gate, so that gate needs the action.
            if (!prior)
              this.options.authorize(
                caller,
                undefined,
                isOperatorDeliveryCaller(caller) ||
                  isOperatorPublicationCaller(caller)
                  ? request
                  : undefined,
              );
          },
          onRefused,
        );
        if (record.state !== "prepared") return record;
        return this.attempt(record, onRefused);
      },
    );
  }
  /**
   * Records the operator's resolution of an unproved action under the action's own queue, so a
   * read-back already in flight cannot overwrite it; refused unless the action is still unproved.
   */
  resolveUnproved(
    operationId: string,
    observation: ProviderActionObservation,
    within?: (record: DeliveryActionRecord) => void,
  ): Promise<DeliveryActionRecord> {
    return this.serialize(
      actionKeys(this.store.action(operationId)),
      async () => {
        if (this.store.action(operationId).state !== "uncertain")
          throw new DomainConflictError(
            "The action does not have an unknown outcome",
          );
        const current = this.store.action(operationId);
        return this.store.recordObservation(
          operationId,
          observation,
          (record) => {
            within?.(record);
            this.actionResolved(current, record);
          },
        );
      },
    );
  }
  /**
   * A fresh read of what the repository's code host requires, bounded so a settings read never waits
   * long. Failures are fixed codes: no provider text is disclosed.
   */
  async repositoryRequirements(
    projectId: string,
    repositoryId: string,
    timeoutMs = 5000,
  ): Promise<
    | ({ status: "live" } & RepositoryRequirements)
    | {
        status: "unavailable";
        reason:
          | "credential-missing"
          | "provider-error"
          | "timeout"
          | "unsupported";
      }
  > {
    let provider: CodeHostDeliveryProvider;
    try {
      provider = this.provider(projectId, repositoryId);
    } catch {
      return { status: "unavailable", reason: "unsupported" };
    }
    if (!provider.repositoryRequirements)
      return { status: "unavailable", reason: "unsupported" };
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    try {
      const result = await Promise.race([
        provider.repositoryRequirements(repositoryId),
        timeout,
      ]);
      return result === "timeout"
        ? { status: "unavailable", reason: "timeout" }
        : { status: "live", ...result };
    } catch (error) {
      return {
        status: "unavailable",
        reason:
          error instanceof Error &&
          error.message === "provider-credential-unavailable"
            ? "credential-missing"
            : "provider-error",
      };
    } finally {
      clearTimeout(timer);
    }
  }
  /** What GitHub shows for an issue named to Link a publication; the caller judges it. */
  inspectPublishedIssue(
    projectId: string,
    target: { repositoryId: string; number: number },
    operationId: string,
  ) {
    return this.serialize([`task:${projectId}:${operationId}`], async () => {
      return this.issueTracker(projectId).inspectPublishedIssue(
        target,
        operationId,
      );
    });
  }
  private async attempt(
    record: DeliveryActionRecord,
    onRefused?: (error: unknown) => void,
  ): Promise<DeliveryActionRecord> {
    const caller = record.binding,
      policy = this.store.configuration(caller.projectId);
    const action = record.request.action;
    const target = action.target.repositoryId;
    // GitLab has no stack object: the merge request's target branch is its stack membership.
    const mergeHost =
      action.kind === "pr.merge"
        ? this.codeHost(caller.projectId, target)
        : null;
    // The base retarget acceptance resolves, so both agree after the remote default moves.
    const linkBases =
      mergeHost?.codeHost === "gitlab"
        ? acceptableBaseRefs(
            this.repositoryBase(caller.taskId, caller.projectId, {
              repositoryId: target,
            }),
          )
        : undefined;
    const lowerChain =
      action.kind === "pr.merge"
        ? this.store.stackMergeGuard(caller.taskId, target, linkBases)
        : null;
    // GitLab retargets the next merge request only when the merged branch is removed.
    const stackedDependent =
      action.kind === "pr.merge" && linkBases
        ? this.store.stackedDependentOf(caller.taskId, target)
        : null;
    if (lowerChain?.reason)
      return this.store.recordObservation(record.operationId, {
        state: "confirmed-failure",
        reason: lowerChain.reason,
        receipt: null,
      });
    const stackedPrBase = () =>
      this.options.stackedPrBase?.(caller.taskId, target) ?? null;
    // Only provably unsent/rejected creates may enter preparation again. Recovery with
    // a receipt or any possibly sent attempt belongs to reconcile's readback path.
    if (
      action.kind === "pr.create" &&
      (record.stackLink ||
        record.observation?.receipt ||
        this.store.mayHaveLanded(record.operationId))
    )
      return this.store.recordObservation(record.operationId, {
        ...record.observation,
        state: "uncertain",
        reason: "provider-effect-unproved",
        receipt: record.observation?.receipt ?? null,
      });
    let validationRefused: { error: unknown } | undefined;
    const validatePreparation = <T>(validate: () => T): T => {
      try {
        return validate();
      } catch (error) {
        // Storage faults remain errors, including faults raised by authority reads.
        if (
          (error &&
            typeof error === "object" &&
            "code" in error &&
            /^(?:ERR_SQLITE|SQLITE_)/.test(String(error.code))) ||
          (error instanceof Error &&
            /^(?:Invalid persisted|Missing persisted column)/.test(
              error.message,
            ))
        )
          throw error;
        validationRefused = { error };
        throw error;
      }
    };
    let createBase: ReturnType<typeof stackedPrBase> = null;
    let reused: PrDeliveryObservation | undefined;
    try {
      if (action.kind !== "pr.create")
        validatePreparation(() => {
          this.options.authorize(caller, record.operationId, record.request);
        });
      createBase =
        action.kind === "pr.create" ? validatePreparation(stackedPrBase) : null;
      if (record.stackCreate)
        validatePreparation(() =>
          this.validateStackAuthority(record, record.stackCreate!),
        );
      if (
        action.kind === "pr.create" &&
        createBase &&
        (createBase.repositoryId !== target ||
          createBase.branch === null ||
          action.target.baseRef !== createBase.branch)
      )
        return this.store.recordObservation(record.operationId, {
          state: "confirmed-failure",
          reason: "stacked-pr-base-must-match-blocker-branch",
          receipt: null,
        });
      try {
        if (action.kind === "pr.create") {
          const bound = this.store.delivery(caller.taskId);
          const candidates = [
            ...(bound?.observation.repositoryId === target &&
            bound.observation.headRef === action.target.headRef
              ? [
                  {
                    nodeId: bound.observation.nodeId,
                    number: bound.observation.number,
                  },
                ]
              : []),
            ...this.store.actions(caller.taskId).flatMap((prior) => {
              const a = prior.request.action,
                receipt = prior.observation?.receipt;
              return prior.state === "confirmed-success" &&
                a.kind === "pr.create" &&
                a.target.repositoryId === target &&
                a.target.headRef === action.target.headRef &&
                receipt?.number
                ? [{ nodeId: receipt.nodeId, number: receipt.number }]
                : [];
            }),
          ];
          for (const candidate of candidates) {
            const observed = await this.bounded(
              caller,
              this.provider(caller.projectId, target, policy).inspectPr(
                {
                  repositoryId: target,
                  prNumber: candidate.number,
                  expectedPrNodeId: candidate.nodeId,
                  expectedHeadSha: action.target.expectedHeadSha,
                  ...(bound ? { recordedBaseRef: bound.acceptedBaseRef } : {}),
                },
                policy,
              ),
            );
            if (
              observed.repositoryId !== target ||
              observed.nodeId !== candidate.nodeId ||
              observed.number !== candidate.number
            )
              throw new Error("Existing PR identity changed");
            if (observed.state !== "OPEN") continue;
            if (
              observed.headRef !== action.target.headRef ||
              observed.headSha !== action.target.expectedHeadSha
            )
              throw new Error("Existing PR identity changed");
            if (observed.baseRef !== action.target.baseRef)
              throw new Error("Existing PR base changed");
            reused = observed;
            break;
          }
        }
      } catch {
        return this.store.recordObservation(record.operationId, {
          state: "confirmed-failure",
          reason: "provider-preflight-held",
          receipt: null,
        });
      }
      if (
        !reused &&
        action.kind === "pr.create" &&
        createBase &&
        this.codeHost(caller.projectId, target).codeHost === "github"
      ) {
        if (
          !createBase.branch ||
          !createBase.blockerPrNodeId ||
          !createBase.blockerPrNumber ||
          !createBase.blockerHeadSha
        )
          return this.store.recordObservation(record.operationId, {
            state: "confirmed-failure",
            reason: "stacked-blocker-identity-unproved",
            receipt: null,
          });
        const identity: StackCreateIdentity = {
          blockerTaskId: createBase.blockerTaskId,
          repositoryId: createBase.repositoryId,
          blockerBranch: createBase.branch,
          blockerPrNodeId: createBase.blockerPrNodeId,
          blockerPrNumber: createBase.blockerPrNumber,
          blockerHeadSha: createBase.blockerHeadSha,
        };
        record = this.store.prepareStackCreate(
          record.operationId,
          identity,
          () => {
            validatePreparation(() =>
              this.validateStackAuthority(record, identity),
            );
          },
        );
      }
    } catch (error) {
      // Catch only the side-effect-free authority callbacks above, never a failed
      // journal read/write or an unexpected prepareStackCreate persistence error.
      if (!validationRefused || error !== validationRefused.error) throw error;
      const refused = this.store.recordObservation(record.operationId, {
        state: "confirmed-failure",
        reason: "delivery-authority-stale-or-held",
        receipt: null,
        ...heldReasons(error),
      });
      onRefused?.(error);
      return refused;
    }
    // Refused before any provider, preflight or Git transport runs for the target.
    // GitHub has a built-in provider; any other host or tracker needs an injected factory.
    let provider: CodeHostDeliveryProvider | IssueTrackerWriter;
    if (isIssueTrackerAction(action.kind)) {
      const resolved = this.issueTrackerFor(caller.projectId);
      if (
        resolved.issueTracker !== "github" &&
        !this.options.issueTrackerFactories?.[resolved.issueTracker]
      )
        return this.store.recordObservation(record.operationId, {
          state: "confirmed-failure",
          reason: "issue-tracker-delivery-unavailable",
          receipt: null,
        });
      provider = this.issueTracker(caller.projectId, policy, resolved);
      // A writer that implements only some actions refuses the rest the same way.
      if (provider.supportsAction?.(action.kind) === false)
        return this.store.recordObservation(record.operationId, {
          state: "confirmed-failure",
          reason: "issue-tracker-delivery-unavailable",
          receipt: null,
        });
    } else {
      const resolved = mergeHost ?? this.codeHost(caller.projectId, target);
      if (
        resolved.codeHost !== "github" &&
        !this.options.providerFactories?.[resolved.codeHost]
      )
        return this.store.recordObservation(record.operationId, {
          state: "confirmed-failure",
          reason: "code-host-delivery-unavailable",
          receipt: null,
        });
      provider = this.provider(caller.projectId, target, policy, resolved);
      // A provider that implements only some actions refuses the rest the same way.
      if (provider.supportsAction?.(action.kind) === false)
        return this.store.recordObservation(record.operationId, {
          state: "confirmed-failure",
          reason: "code-host-delivery-unavailable",
          receipt: null,
        });
    }
    if (
      record.stackCreate &&
      (!("prepareStackLink" in provider) ||
        !provider.prepareStackLink ||
        !("performStackLink" in provider) ||
        !provider.performStackLink ||
        !("inspectStackLink" in provider) ||
        !provider.inspectStackLink)
    )
      return this.store.recordObservation(record.operationId, {
        state: "confirmed-failure",
        reason: "code-host-stacking-unavailable",
        receipt: null,
      });
    let publication: PublicationContext | undefined;
    let adoption: AdoptionContext | undefined;
    const assigned = action.kind.startsWith("branch.")
      ? this.store.taskBranch(caller.taskId, action.target.repositoryId)
      : null;
    // Read before any proof: a proof made against a base that has since moved is refused below.
    const stackedBase = () =>
      this.options.stackedBase?.(caller.taskId, action.target.repositoryId) ??
      null;
    const provedBase = assigned ? stackedBase() : null;
    let baseMoved = false;
    if (action.kind === "branch.adopt" && assigned) {
      const workspace = await this.options
        .taskWorkspace?.(caller.taskId, action.target.repositoryId)
        .catch(() => null);
      if (!workspace?.baseCommit)
        return this.store.recordObservation(record.operationId, {
          state: "confirmed-failure",
          reason: "branch-adopt-workspace-unavailable",
          receipt: null,
        });
      adoption = {
        branch: assigned.branch,
        lastPushedSha: assigned.lastPushedSha,
        workspacePath: workspace.workspacePath,
        baseCommit: workspace.baseCommit,
      };
    }
    if (
      (action.kind === "branch.push" || action.kind === "branch.force-push") &&
      assigned
    ) {
      // A retry of an older operation must not rewrite a branch a newer push has moved on.
      const first =
        record.attempts > 0
          ? this.store.firstAttemptLastPushed(record.operationId)
          : undefined;
      if (first !== undefined && first !== assigned.lastPushedSha)
        return this.store.recordObservation(record.operationId, {
          state: "confirmed-failure",
          reason: "push-superseded",
          receipt: null,
        });
      // Offline first: a commit that is not the task's own work never reaches a provider.
      const verified = await this.options
        .verifyPush?.({
          taskId: caller.taskId,
          repositoryId: action.target.repositoryId,
          commitSha: action.commitSha,
          lastPushedSha: assigned.lastPushedSha,
        })
        .catch(() => null);
      if (!verified)
        return this.store.recordObservation(record.operationId, {
          state: "confirmed-failure",
          reason: "push-commit-not-verified",
          receipt: null,
        });
      const workspace = await this.options
        .taskWorkspace?.(caller.taskId, action.target.repositoryId)
        .catch(() => null);
      publication = {
        ...verified,
        branch: assigned.branch,
        lastPushedSha: assigned.lastPushedSha,
        ...(action.kind === "branch.force-push" &&
        action.outsideHeadSha !== undefined
          ? { outsideHeadSha: action.outsideHeadSha }
          : {}),
        // Only an earlier attempt that may have pushed can have landed late.
        retry: this.store.mayHaveLanded(record.operationId),
        // Without a workspace the provider's check holds as `target-unavailable`.
        target: {
          branch: workspace
            ? this.publicationTargetBranch(
                caller.taskId,
                action.target.repositoryId,
                workspace.baseBranch,
              )
            : null,
          commonDirectory: workspace?.commonDirectory ?? null,
          managed: workspace?.managed ?? false,
        },
      };
    }
    let create: CreateContext | undefined;
    if (action.kind === "pr.create" && !reused) {
      const workspace = await this.options
        .taskWorkspace?.(caller.taskId, action.target.repositoryId)
        .catch(() => null);
      create = {
        target: {
          commonDirectory: workspace?.commonDirectory ?? null,
          managed: workspace?.managed ?? false,
        },
      };
    }
    let before: Record<string, z.output<ReturnType<typeof z.json>>>;
    try {
      before = reused
        ? { nodeId: reused.nodeId }
        : await this.bounded(
            caller,
            provider.preflight(
              action,
              policy,
              publication ?? create,
              adoption,
              stackedDependent ? { removeSourceBranch: true } : undefined,
            ),
          );
    } catch (error) {
      // The issue no longer shows the text the operator edit replaces, or the item the Status
      // the mapped write expected: nothing is written.
      if (
        error instanceof IssueChangedRefusal ||
        error instanceof ProjectFieldChangedRefusal ||
        error instanceof StatusSkipRefusal
      )
        return this.store.recordObservation(record.operationId, {
          state: "confirmed-failure",
          reason: error.reason,
          receipt: null,
        });
      // Both are refused before any external write; the lead integrates the target and retries.
      if (error instanceof PublicationConflictRefusal)
        return this.store.recordObservation(record.operationId, {
          state: "confirmed-failure",
          reason: error.reason,
          receipt: null,
          conflict: error.conflict,
        });
      if (error instanceof PublicationConflictUnproved)
        return this.store.recordObservation(record.operationId, {
          state: "confirmed-failure",
          reason: error.reason,
          receipt: null,
          conflictCheck: error.conflictCheck,
        });
      if (error instanceof PublicationRefusal) {
        const outside = error.reason === "branch-outside-change";
        if (error.reason === "branch-outside-cleared" && assigned)
          return this.recordPublicationAware(record, {
            state: "confirmed-failure",
            reason: error.reason,
            receipt: null,
          });
        return this.store.recordObservation(
          record.operationId,
          {
            state: "confirmed-failure",
            reason: error.reason,
            receipt:
              outside && error.outsideHeadSha && assigned
                ? {
                    nodeId: action.target.repositoryId,
                    ref: assigned.branch,
                    headSha: error.outsideHeadSha,
                  }
                : null,
          },
          () =>
            outside &&
            this.outsidePush(
              caller.taskId,
              action.target.repositoryId,
              error.outsideHeadSha,
            ),
        );
      }
      return this.store.recordObservation(record.operationId, {
        state: "confirmed-failure",
        reason: "provider-preflight-held",
        receipt: null,
      });
    }
    if (
      assigned?.outsideHeadSha &&
      !isRecoveryAction(action) &&
      before.beforeHead !== undefined &&
      before.beforeHead === assigned.lastPushedSha
    )
      this.store.clearOutsideHead(caller.taskId, assigned.repositoryId);
    // Reuse final-completion evidence under the already-held task serialization.
    // The action's own prepared intent is the only delivery effect excluded.
    const closureGuard =
      record.request.action.kind === "issue.close"
        ? await this.qualifyCompletionWithinTask(
            caller.taskId,
            record.operationId,
          )
        : undefined;
    // All new authority is checked synchronously after the final provider await.
    let attempting: DeliveryActionRecord;
    try {
      const validate = () =>
        validatePreparation(() => {
          if (
            action.kind === "pr.create" &&
            materialDigest(stackedPrBase()) !== materialDigest(createBase)
          )
            throw new Error("Stacked PR dependency changed during preflight");
          if (lowerChain) {
            const current = this.store.stackMergeGuard(
              caller.taskId,
              target,
              linkBases,
            );
            if (
              current.reason ||
              current.material !== lowerChain.material ||
              (linkBases &&
                this.store.stackedDependentOf(caller.taskId, target) !==
                  stackedDependent)
            )
              throw new Error(
                "Lower stack chain changed during merge preflight",
              );
          }
          if (closureGuard?.().length)
            throw new Error("PR delivery boundary held");
          if (assigned) {
            // The branch and the last push must be what preflight saw after the final await.
            const current = this.store.taskBranch(
              caller.taskId,
              assigned.repositoryId,
            );
            if (
              current?.branch !== assigned.branch ||
              current.lastPushedSha !== assigned.lastPushedSha
            )
              throw new Error("Task branch changed during publication");
            if (stackedBase() !== provedBase) {
              baseMoved = true;
              throw new Error("Stacked parent head moved during publication");
            }
          }
          if (
            this.stopped ||
            this.options.activationAllowed?.(policy) === false
          )
            throw new Error(
              "Delivery credential activation requires safe runtime restart",
            );
          this.options.authorize(caller, record.operationId, record.request);
          this.store.authorize(
            record.request,
            caller,
            this.options.approved(record.request, caller),
            record.policyVersion,
          );
        });
      // Reuse has no send boundary: persist its verified receipt and authority check atomically.
      attempting = reused
        ? this.store.recordObservation(
            record.operationId,
            {
              state: "confirmed-success",
              reason: null,
              receipt: {
                nodeId: reused.nodeId,
                number: reused.number,
                headSha: reused.headSha,
              },
            },
            validate,
          )
        : this.store.beginAttempt(record.operationId, before, validate);
    } catch (error) {
      if (!validationRefused || validationRefused.error !== error) throw error;
      // Nothing was sent; a retry proves the commit against the new parent head.
      const refused = this.store.recordObservation(
        record.operationId,
        baseMoved
          ? {
              state: "confirmed-failure",
              reason: "push-base-moved",
              receipt: null,
              retryable: true,
            }
          : {
              state: "confirmed-failure",
              reason: "delivery-authority-stale-or-held",
              receipt: null,
              ...heldReasons(error),
            },
      );
      onRefused?.(error);
      return refused;
    }
    if (reused) {
      await this.bindCreatedPr(attempting);
      return attempting;
    }
    let observation: ProviderActionObservation;
    try {
      observation = await this.bounded(
        caller,
        provider.performAction(attempting),
      );
    } catch {
      observation = {
        state: "uncertain" as const,
        reason: "provider-effect-unproved",
        receipt: null,
      };
    }
    // A retryable failure waits for reconcile() once its resume time passes.
    const recorded = record.stackCreate
      ? await this.continueStackCreate(
          attempting,
          provider as CodeHostDeliveryProvider,
          observation,
        )
      : this.recordPublicationAware(record, observation);
    // The PR head moved with the push or the host's update: observe it now, under the task's serialization.
    if (
      (assigned || action.kind === "pr.update-branch") &&
      recorded.state === "confirmed-success" &&
      this.store.delivery(caller.taskId)
    )
      await this.inspectBinding(caller.taskId).catch(() => {});
    await this.bindCreatedPr(recorded);
    return recorded;
  }
  /** All second-effect sends recheck the original authority and the frozen blocker. */
  private validateStackAuthority(
    record: DeliveryActionRecord,
    identity: StackCreateIdentity,
  ): void {
    if (this.stopped) throw new Error("Delivery coordinator stopped");
    const policy = this.store.configuration(record.binding.projectId);
    if (this.options.activationAllowed?.(policy) === false)
      throw new Error(
        "Delivery credential activation requires safe runtime restart",
      );
    this.options.authorize(record.binding, record.operationId, record.request);
    this.store.authorize(
      record.request,
      record.binding,
      this.options.approved(record.request, record.binding),
      record.policyVersion,
    );
    const current = this.options.stackedPrBase?.(
      record.binding.taskId,
      identity.repositoryId,
    );
    if (
      !current ||
      current.blockerTaskId !== identity.blockerTaskId ||
      current.repositoryId !== identity.repositoryId ||
      current.branch !== identity.blockerBranch ||
      current.blockerPrNodeId !== identity.blockerPrNodeId ||
      current.blockerPrNumber !== identity.blockerPrNumber ||
      current.blockerHeadSha !== identity.blockerHeadSha
    )
      throw new Error("Stacked blocker identity changed");
  }
  private async continueStackCreate(
    record: DeliveryActionRecord,
    provider: CodeHostDeliveryProvider,
    created?: ProviderActionObservation,
  ): Promise<DeliveryActionRecord> {
    const identity = record.stackCreate!;
    try {
      if (!record.stackLink) {
        const observation =
          created ??
          (await this.bounded(record.binding, provider.inspectAction(record)));
        if (observation.state !== "confirmed-success" || !observation.receipt)
          return this.recordPublicationAware(record, observation);
        const receipt = observation.receipt;
        if (!receipt.number) throw new Error("Created PR number is unproved");
        record = this.store.recordStackReceipt(
          record.operationId,
          {
            blockerTaskId: identity.blockerTaskId,
            repositoryId: identity.repositoryId,
            blockerBranch: identity.blockerBranch,
            blockerPrNodeId: identity.blockerPrNodeId,
            blockerPrNumber: identity.blockerPrNumber,
            dependentPrNodeId: receipt.nodeId,
            dependentPrNumber: receipt.number,
          },
          receipt,
          () => {
            // Receipt persistence does not authorize a send. Retain it even if authority moved.
          },
        );
      }
      if (
        !provider.prepareStackLink ||
        !provider.performStackLink ||
        !provider.inspectStackLink
      )
        throw new Error("Stack provider unavailable");
      if (record.stackLink!.phase === "receipt-recorded") {
        this.validateStackAuthority(record, identity);
        const target = await this.bounded(
          record.binding,
          provider.prepareStackLink(record),
        );
        record = this.store.beginStackLink(
          record.operationId,
          () => this.validateStackAuthority(record, identity),
          target,
        );
        // The persisted link-attempting state precedes the only POST. A crash, timeout or
        // rejected response from this point can only lead to readback, including on restart.
        let sent: ProviderActionObservation;
        try {
          sent = await this.bounded(
            record.binding,
            provider.performStackLink(record),
          );
        } catch {
          sent = {
            state: "uncertain",
            reason: "stack-link-effect-unproved",
            receipt: null,
          };
        }
        record = this.recordPublicationAware(record, sent);
      }
      return this.recordPublicationAware(
        record,
        await this.bounded(record.binding, provider.inspectStackLink(record)),
      );
    } catch {
      return this.recordPublicationAware(record, {
        state: "uncertain",
        reason: "stack-link-held-or-readback-unavailable",
        receipt: null,
      });
    }
  }
  private actionResolved(
    before: DeliveryActionRecord,
    after: DeliveryActionRecord,
  ) {
    if (
      before.state === "uncertain" &&
      !isServiceDeliveryCaller(before.binding) &&
      ["confirmed-success", "confirmed-failure"].includes(after.state) &&
      !this.store.hasUncertainAction(before.binding.taskId)
    )
      this.options.feedback?.(
        before.binding.taskId,
        `The unknown outcome of ${before.request.action.kind} (${before.operationId}) was resolved: ${after.state}. The external action uncertainty hold cleared.`,
        `external-action-resolved:${before.operationId}:${before.attempts}`,
      );
  }
  private recordPublicationAware(
    record: DeliveryActionRecord,
    observation: ProviderActionObservation,
  ): DeliveryActionRecord {
    const action = record.request.action,
      outside =
        observation.outsideHeadSha ??
        (observation.reason === "branch-outside-change"
          ? (observation.receipt?.headSha ?? null)
          : observation.outsideDeleted
            ? null
            : undefined);
    return this.store.recordObservation(
      record.operationId,
      observation,
      (updated) => {
        let outsideNotified = false;
        if (observation.reason === "branch-outside-cleared") {
          // The branch is back at cab's own push: only the head this recovery named is obsolete.
          const named = isRecoveryAction(action) ? action.outsideHeadSha : null;
          if (
            this.store.taskBranch(
              record.binding.taskId,
              action.target.repositoryId,
            )?.outsideHeadSha === named
          )
            this.store.clearOutsideHead(
              record.binding.taskId,
              action.target.repositoryId,
            );
        } else if (action.kind.startsWith("branch.") && outside !== undefined)
          outsideNotified = this.outsidePush(
            record.binding.taskId,
            action.target.repositoryId,
            outside,
          );
        // A historical outside notice cannot replace this uncertainty episode's clearance.
        if (!outsideNotified) this.actionResolved(record, updated);
      },
    );
  }
  async registerPr(input: unknown, caller: DeliveryCaller) {
    if (!isRuntimeDeliveryCaller(caller))
      throw Error("Only an agent caller can register a PR");
    const identity = registerPrArgumentsSchema.parse(input);
    return this.serialize(
      [`task:${caller.taskId}`],
      (): Promise<PrDeliveryBinding | AgentChangeRequest> =>
        !this.store.delivery(caller.taskId) &&
        this.agentOwned(caller.projectId, identity.repositoryId)
          ? this.registerChangeRequestWithinTask(identity, caller)
          : this.registerPrWithinTask(identity, caller),
    );
  }
  /**
   * A repository with no code-host grants is delivered by the agent itself, and must be one of
   * the project's linked repositories; guarded delivery keeps the others, and every
   * registration of a task that already has a guarded binding.
   */
  private agentOwned(projectId: string, repositoryId: string): boolean {
    if (
      !this.options.codeHostOf ||
      repositoryDeliveryLevel(
        this.store.configuration(projectId).grants,
        repositoryId,
      ) !== "not-set-up"
    )
      return false;
    if (!this.options.codeHostOf(projectId, repositoryId))
      throw new DomainPolicyError(
        "forbidden",
        `Repository ${repositoryId} is not one of this project's linked repositories`,
      );
    return true;
  }
  private async registerChangeRequestWithinTask(
    identity: z.output<typeof registerPrArgumentsSchema>,
    caller: Extract<DeliveryCaller, { assignmentId: string }>,
  ): Promise<AgentChangeRequest> {
    const lead = () => {
      this.options.authorize(caller);
      if (
        (this.options.leadAssignmentId?.(caller.taskId) ??
          caller.assignmentId) !== caller.assignmentId
      )
        throw new DomainPolicyError(
          "forbidden",
          "Only the task's agent may register its change request",
        );
    };
    lead();
    const policy = this.store.configuration(caller.projectId);
    const observation = await this.provider(
      caller.projectId,
      identity.repositoryId,
      policy,
    ).inspectPr(identity, policy);
    return this.store.transaction(() => {
      lead();
      if (
        observation.repositoryId !== identity.repositoryId ||
        observation.number !== identity.prNumber ||
        observation.nodeId !== identity.expectedPrNodeId ||
        observation.headSha !== identity.expectedHeadSha
      )
        throw new DomainConflictError(
          "Change request registration material changed",
        );
      return this.store.observeChangeRequestWithinTransaction(
        caller.taskId,
        caller.projectId,
        observation,
        caller,
      ).record;
    });
  }
  /**
   * Reads the open agent-owned change requests of every open task, or of one task; a changed
   * request wakes its agent. A closed task's requests are no longer read: they are withdrawn.
   * A read for the agent's completion request wakes it only for a request still open, since a
   * wake would hold the completion it is making.
   */
  async refreshChangeRequests(
    taskId?: string,
    completing = false,
  ): Promise<void> {
    const taskIds = new Set(
      this.store.changeRequests(taskId).map((r) => r.taskId),
    );
    for (const id of taskIds)
      await this.serialize([`task:${id}`], () =>
        this.readChangeRequests(id, completing),
      ).catch((error) => {
        if (this.store.isTaskWritable(id)) throw error;
      });
  }
  private readChangeRequests(
    taskId: string,
    completing = false,
  ): Promise<void> {
    // Most tasks have none open: they take no project-write lease.
    if (
      !this.store
        .changeRequests(taskId)
        .some((r) => r.observation.state === "OPEN" && !r.settled)
    )
      return Promise.resolve();
    const run = async (current: () => boolean) => {
      for (const request of this.store.changeRequests(taskId)) {
        if (
          this.stopped ||
          request.observation.state !== "OPEN" ||
          request.settled ||
          !this.store.isTaskWritable(taskId)
        )
          continue;
        const p = request.observation,
          policy = this.store.configuration(request.projectId);
        let observation: PrDeliveryObservation;
        try {
          observation = await this.provider(
            request.projectId,
            p.repositoryId,
            policy,
          ).inspectPr(
            {
              repositoryId: p.repositoryId,
              prNumber: p.number,
              expectedPrNodeId: p.nodeId,
              expectedHeadSha: p.headSha,
            },
            policy,
          );
        } catch {
          // An unread request keeps its last observation, which still holds completion.
          this.store.transaction(() => {
            if (current())
              this.store.recordChangeRequestReadFailureWithinTransaction(
                taskId,
                p,
                "provider-read-unavailable",
              );
          });
          continue;
        }
        this.store.transaction(() => {
          if (!current()) return;
          const { record, changed } =
            this.store.observeChangeRequestWithinTransaction(
              taskId,
              request.projectId,
              observation,
            );
          const open = this.store
            .changeRequests(taskId)
            .filter((r) => r.observation.state === "OPEN" && !r.settled).length;
          // The last merge completes the task instead, and the agent's own completion needs no wake;
          // a request a concurrent reopen withdrew wakes nobody.
          if (
            changed &&
            !record.settled &&
            !(observation.merged && open === 0) &&
            (!completing || observation.state === "OPEN")
          )
            this.options.feedback?.(
              taskId,
              changeRequestFeedback(record.observation, open),
              `change-request:${p.repositoryId}:${p.number}:${record.revision}:${record.observationDigest}`,
            );
        });
      }
    };
    return this.options.projectWrite
      ? this.options.projectWrite(taskId, run)
      : run(() => true);
  }
  private async registerPrWithinTask(
    identity: z.output<typeof registerPrArgumentsSchema>,
    caller: Extract<DeliveryCaller, { assignmentId: string }>,
  ) {
    this.options.authorize(caller);
    const registrationLead = () => {
      const lead =
        this.options.leadAssignmentId?.(caller.taskId) ?? caller.assignmentId;
      if (
        lead !== caller.assignmentId &&
        !this.store
          .actions(caller.taskId)
          .some(
            (record) =>
              record.state === "confirmed-success" &&
              isRuntimeDeliveryCaller(record.binding) &&
              record.binding.assignmentId === caller.assignmentId &&
              record.request.action.kind === "pr.create" &&
              record.request.action.target.repositoryId ===
                identity.repositoryId &&
              record.observation?.receipt?.number === identity.prNumber &&
              record.observation.receipt.nodeId === identity.expectedPrNodeId,
          )
      )
        throw new DomainPolicyError(
          "forbidden",
          "Only the task lead or the same-task assignment whose confirmed pr.create produced this exact PR may register PR delivery",
        );
      return lead;
    };
    registrationLead();
    const policy = this.store.configuration(caller.projectId),
      taskVersion =
        this.options.taskVersion?.(caller.taskId) ?? caller.taskVersion;
    const bound = this.store.delivery(caller.taskId);
    const observation = await this.provider(
      caller.projectId,
      identity.repositoryId,
      policy,
    ).inspectPr(
      {
        ...identity,
        ...(bound ? { recordedBaseRef: bound.acceptedBaseRef } : {}),
      },
      policy,
    );
    return this.store.transaction(() => {
      this.options.authorize(caller);
      if (
        policy.version !== this.store.configuration(caller.projectId).version ||
        taskVersion !==
          (this.options.taskVersion?.(caller.taskId) ?? caller.taskVersion) ||
        observation.headSha !== identity.expectedHeadSha ||
        observation.repositoryId !== identity.repositoryId ||
        observation.number !== identity.prNumber ||
        observation.nodeId !== identity.expectedPrNodeId
      )
        throw new DomainConflictError("PR registration material changed");
      const lead = registrationLead();
      // Recorded before registration so an existing binding's own observation cannot swallow it.
      const outside = this.store.outsideHeadWithinTransaction(
        caller.taskId,
        observation,
      );
      const failedDependents =
        this.options.failedStackedDependents?.(caller.taskId) ?? [];
      const registered = this.store.registerPrWithinTransaction(
        caller,
        observation,
        lead,
        this.repositoryBase(caller.taskId, caller.projectId, observation),
      );
      this.failedBlockerCleared(caller.taskId, failedDependents);
      if (outside)
        this.outsidePush(
          caller.taskId,
          observation.repositoryId,
          observation.headSha,
        );
      return registered;
    });
  }
  private async bindCreatedPr(record: DeliveryActionRecord): Promise<void> {
    const action = record.request.action,
      receipt = record.observation?.receipt;
    if (
      action.kind !== "pr.create" ||
      record.state !== "confirmed-success" ||
      !receipt?.number ||
      !isRuntimeDeliveryCaller(record.binding)
    )
      return;
    try {
      if (this.store.delivery(record.binding.taskId)) return;
      await this.registerPrWithinTask(
        {
          repositoryId: action.target.repositoryId,
          prNumber: receipt.number,
          expectedPrNodeId: receipt.nodeId,
          expectedHeadSha: receipt.headSha ?? action.target.expectedHeadSha,
        },
        record.binding,
      );
    } catch {
      // Creation is already confirmed; its receipt remains the manual registration recovery path.
    }
  }
  /**
   * Classifies a fresh read of an issue the task's confirmed delivery closed: `reopened`
   * supersedes that own closure, `proved` pins its ClosedEvent, and `attribution-unproved`
   * is a deterministic mismatch. A read failure throws.
   */
  async inspectOwnClosure(
    taskId: string,
    target: { repositoryId: string; nodeId: string; number: number },
    stored?: { operationId: string; closedEventId: string | null },
  ): Promise<
    | { kind: "reopened"; operationId: string }
    | { kind: "attribution-unproved"; operationId: string }
    | {
        kind: "proved";
        operationId: string;
        snapshot: import("../core/github-source.js").IssueSnapshot;
        closerPrNodeId: string | null;
        closedEventId: string;
      }
  > {
    const record = this.store.ownClosureOperation(taskId, target.nodeId);
    if (!record) throw new Error("Closure is not attributed to this task");
    const { operationId } = record;
    return this.serialize(
      [`task:${taskId}`, `target:${target.repositoryId}:${target.number}`],
      async () => {
        const provider = this.issueTracker(record.binding.projectId);
        const closerPrNodeId =
          record.request.action.kind === "pr.merge"
            ? record.request.action.target.nodeId
            : null;
        const inspection = await provider.inspectClosedIssue(target);
        if (inspection.state === "open")
          return { kind: "reopened", operationId };
        const event = inspection.closedEvent;
        const pinned =
          stored?.operationId === operationId ? stored.closedEventId : null;
        // A different later ClosedEvent exists only after a reopen.
        if (pinned !== null && event !== null && event.id !== pinned)
          return { kind: "reopened", operationId };
        const attributed =
          event !== null &&
          (pinned !== null ||
            (closerPrNodeId
              ? event.closerPrNodeId === closerPrNodeId
              : event.closerKind === "none"));
        return attributed
          ? {
              kind: "proved",
              operationId,
              snapshot: inspection.snapshot,
              closerPrNodeId,
              closedEventId: event.id,
            }
          : { kind: "attribution-unproved", operationId };
      },
    );
  }
  async refresh(): Promise<void> {
    await this.reconcile();
    await this.refreshChangeRequests();
    for (const binding of this.store
      .deliveries()
      .filter((binding) => this.store.isTaskWritable(binding.taskId)))
      await this.serialize([`task:${binding.taskId}`], async () => {
        if (this.stopped) return;
        try {
          await this.inspectBinding(binding.taskId);
        } catch (error) {
          if (
            !(error instanceof DeliveryReadUnavailable) &&
            !(error instanceof DomainConflictError)
          )
            throw error;
        }
      }).catch((error) => {
        if (this.store.isTaskWritable(binding.taskId)) throw error;
      });
  }
  private inspectBinding(taskId: string): Promise<PrDeliveryBinding> {
    const run = (current: () => boolean) =>
      this.inspectBindingWithinLease(taskId, current);
    return this.options.projectWrite
      ? this.options.projectWrite(taskId, run)
      : run(() => true);
  }
  private async inspectBindingWithinLease(
    taskId: string,
    lifecycleCurrent: () => boolean,
  ) {
    const binding = this.store.delivery(taskId);
    if (!binding) throw new Error("Unknown PR delivery");
    if (this.store.unstackPending(taskId)) return binding;
    const policy = this.store.configuration(binding.projectId),
      p = binding.observation,
      provider = this.provider(binding.projectId, p.repositoryId, policy);
    // ProjectWrites tracks lifetime; it does not serialize an Unstack against
    // this provider await. Renew the journal and CAS fences in each write transaction.
    const inspectionCurrent = () => {
      const current = this.store.delivery(taskId);
      if (!current)
        throw new DomainConflictError(
          "PR delivery disappeared during inspection",
        );
      if (this.store.unstackPending(taskId)) return null;
      if (!lifecycleCurrent() || current.revision !== binding.revision)
        throw new DomainConflictError("PR delivery changed during inspection");
      return current;
    };
    let observation: PrDeliveryObservation;
    try {
      observation = await provider.inspectPr(
        {
          repositoryId: p.repositoryId,
          prNumber: p.number,
          expectedPrNodeId: p.nodeId,
          expectedHeadSha: p.headSha,
          recordedBaseRef: binding.acceptedBaseRef,
        },
        policy,
      );
    } catch {
      const failed = this.store.transaction(() => {
        if (!inspectionCurrent()) return false;
        const failedDependents =
          this.options.failedStackedDependents?.(taskId) ?? [];
        this.store.recordPrReadFailureWithinTransaction(taskId);
        this.failedBlockerCleared(taskId, failedDependents);
        return true;
      });
      if (!failed) return this.store.delivery(taskId) ?? binding;
      throw new DeliveryReadUnavailable();
    }
    const updated = this.store.transaction(() => {
      const current = inspectionCurrent();
      if (!current) return null;
      const failedDependents =
        this.options.failedStackedDependents?.(taskId) ?? [];
      const result = this.store.observePrWithinTransaction(
        taskId,
        observation,
        this.repositoryBase(taskId, current.projectId, observation),
      );
      this.failedBlockerCleared(taskId, failedDependents);
      this.options.observedPr?.(taskId, observation);
      // One event: an outside head is the more specific notice for a changed PR.
      if (result.outsideHead)
        this.outsidePush(taskId, observation.repositoryId, observation.headSha);
      else if (result.changed)
        this.options.feedback?.(
          taskId,
          `PR delivery feedback changed: ${observation.checks.map((c) => `${c.name}: ${c.status}`).join("; ")}. ${(
            observation.feedback ?? []
          )
            .slice(-10)
            .map((f) => `${f.kind} ${f.nodeId} (${f.state}): ${f.body}`)
            .join(
              "\n",
            )}\n${unresolvedThreadSummary(observation)}${baseSummary(result.binding)}${mergeBaseSummary(observation, this.codeHost(current.projectId, observation.repositoryId).codeHost)}`.trimEnd(),
          `${result.binding.revision}:${result.binding.observationDigest}`,
        );
      return result.binding;
    });
    if (!updated) return this.store.delivery(taskId) ?? binding;
    await this.options.postMergeRebase?.(taskId, provider);
    return this.store.delivery(taskId) ?? updated;
  }
  private failedBlockerCleared(blockerTaskId: string, before: string[]) {
    const remaining =
      this.options.failedStackedDependents?.(blockerTaskId) ?? [];
    const binding = this.store.delivery(blockerTaskId)!;
    for (const taskId of before)
      if (!remaining.includes(taskId))
        this.options.feedback?.(
          taskId,
          `The stacked blocker no longer has a confirmed failure (current state: ${binding.readError ? "unknown" : binding.observation.state}). The failed stacked blocker hold cleared; other admission holds still apply.`,
          `stacked-blocker-cleared:${blockerTaskId}:${binding.revision}`,
        );
  }
  async settleHandback(input: unknown) {
    const command = handbackSettlementSchema.parse(input);
    return this.serialize([`task:${command.taskId}`], async () => {
      const receipt = this.store.settlementReceipt(command);
      if (receipt) return receipt;
      const prior = this.store.delivery(command.taskId);
      if (!prior)
        throw new HandbackSettlementRefusedError("Unknown PR delivery");
      const taskVersion =
          this.options.taskVersion?.(command.taskId) ??
          command.expectedTaskVersion,
        policy = this.store.configuration(prior.projectId);
      if (
        prior.observation.repositoryId !== command.repositoryId ||
        prior.observation.nodeId !== command.expectedPrNodeId ||
        prior.observation.number !== command.prNumber
      )
        throw new HandbackSettlementRefusedError("Handback target changed");
      // Source facts can change under the await without moving the task version.
      const inputs = this.store.readinessMaterial(command.taskId);
      const observed = await this.inspectBinding(command.taskId);
      // Changed observations and their durable feedback survive a rejected command.
      return this.store.transaction(() => {
        if (
          this.store.readinessMaterial(command.taskId) !== inputs ||
          taskVersion !== command.expectedTaskVersion ||
          (this.options.taskVersion?.(command.taskId) ?? taskVersion) !==
            taskVersion ||
          policy.version !== command.expectedPolicyVersion ||
          this.store.configuration(prior.projectId).version !==
            policy.version ||
          prior.revision !== command.expectedDeliveryRevision ||
          observed.revision !== prior.revision ||
          observed.observation.headSha !== command.expectedHeadSha
        )
          throw new HandbackSettlementRefusedError(
            "Handback material changed during fresh inspection",
          );
        const result = this.store.settleHandbackWithinTransaction(command);
        this.options.feedback?.(
          command.taskId,
          "Operator handback settled",
          `settlement:${command.key}`,
        );
        return result;
      });
    });
  }
  async qualifyCompletion(taskId: string): Promise<() => string[]> {
    return this.serialize([`task:${taskId}`], () =>
      this.qualifyCompletionWithinTask(taskId),
    );
  }
  private async qualifyCompletionWithinTask(
    taskId: string,
    exceptOperationId?: string,
  ): Promise<() => string[]> {
    await this.readChangeRequests(taskId, true);
    const binding = this.store.delivery(taskId),
      taskVersion = this.options.taskVersion?.(taskId);
    if (!binding)
      return () =>
        this.store.delivery(taskId)
          ? ["delivery-completion-evidence-changed"]
          : this.store.completionBlockers(
              taskId,
              taskVersion,
              exceptOperationId,
            );
    const policyVersion = this.store.configuration(binding.projectId).version;
    let observed: PrDeliveryBinding;
    try {
      observed = await this.inspectBinding(taskId);
    } catch (error) {
      if (!(error instanceof DeliveryReadUnavailable)) throw error;
      return () => ["delivery-provider-read-unavailable"];
    }
    const revision = observed.revision,
      digest = materialDigest(observed.observation);
    return () => {
      const current = this.store.delivery(taskId);
      if (
        !current ||
        current.revision !== revision ||
        materialDigest(current.observation) !== digest ||
        this.store.configuration(binding.projectId).version !== policyVersion ||
        this.options.taskVersion?.(taskId) !== taskVersion
      )
        return ["delivery-completion-evidence-changed"];
      if (revision !== binding.revision)
        return ["delivery-changed-before-completion"];
      return this.store.completionBlockers(
        taskId,
        taskVersion,
        exceptOperationId,
      );
    };
  }
  async reconcile(): Promise<void> {
    if (this.stopped) return;
    for (const record of this.store.actions()) {
      if (!this.store.isTaskWritable(record.binding.taskId)) continue;
      if (
        !["prepared", "attempting", "uncertain"].includes(record.state) &&
        !retryDue(record)
      )
        continue;
      await this.serialize(actionKeys(record), async () => {
        const current = this.store.action(record.operationId);
        if (current.state === "prepared" || retryDue(current)) {
          await this.attempt(current);
          return;
        }
        if (!["attempting", "uncertain"].includes(current.state)) return;
        // An older unproved status write is not inspected again once a newer one has been sent: the
        // newer write re-read the Status, and re-inspecting history would grow without end. It stays
        // uncertain, since its effect may have landed.
        if (
          current.state === "uncertain" &&
          isServiceDeliveryCaller(current.binding) &&
          this.store.latestSentServiceOperation(current.binding.taskId) !==
            current.operationId
        ) {
          return;
        }
        if (current.stackCreate) {
          const confirmed = await this.continueStackCreate(
            current,
            this.provider(
              current.binding.projectId,
              current.request.action.target.repositoryId,
            ),
          );
          await this.bindCreatedPr(confirmed);
          return;
        }
        let observation: ProviderActionObservation;
        try {
          observation = await this.bounded(
            current.binding,
            (isIssueTrackerAction(current.request.action.kind)
              ? this.issueTracker(current.binding.projectId)
              : this.provider(
                  current.binding.projectId,
                  current.request.action.target.repositoryId,
                )
            ).inspectAction(current),
          );
        } catch {
          observation = {
            state: "uncertain" as const,
            reason: "provider-readback-unavailable",
            receipt: null,
            ...(current.observation?.pushed ? { pushed: true } : {}),
            ...(current.observation?.rejected ? { rejected: true } : {}),
            ...(current.observation?.ambiguous ? { ambiguous: true } : {}),
          };
        }
        await this.bindCreatedPr(
          this.recordPublicationAware(current, observation),
        );
      }).catch((error) => {
        if (this.store.isTaskWritable(record.binding.taskId)) throw error;
      });
    }
  }
  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.allSettled([...new Set(this.tails.values())]);
  }
}

/** Spawn snapshot only: accepted host reads and ordinary Codex login remain available. */
export function deliveryRuntimeEnvironment(
  environment: NodeJS.ProcessEnv,
  policies: readonly DeliveryPolicy[],
): NodeJS.ProcessEnv {
  return credentialFreeEnvironment(
    environment,
    policies.flatMap((p) =>
      p.credentialRef?.startsWith("env:") ? [p.credentialRef.slice(4)] : [],
    ),
  );
}
