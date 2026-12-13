import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  OperatorApiError,
  type OperatorApi,
  type OperatorReviewSessionContext,
} from "./operator-api.js";
import { operatorRouteAuthority } from "./operator-credentials.js";
import type { Readiness } from "./readiness.js";
import type { WorkspaceInspectionRequest } from "./workspace-inspection.js";
import { workspaceComparisonReadRequestSchema } from "../operator/contracts.js";
const mime: Record<string, string> = {
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  woff2: "font/woff2",
};
type WorkspaceInspectionQuery = Omit<WorkspaceInspectionRequest, "taskId">;
type WorkspaceComparisonQuery = z.infer<
  typeof workspaceComparisonReadRequestSchema
>;

function parseWorkspaceComparisonQuery(
  query: URLSearchParams,
): WorkspaceComparisonQuery {
  const allowed = new Set([
    "target",
    "comparisonId",
    "repositoryId",
    "baseBranch",
    "changeSet",
    "refresh",
  ]);
  for (const key of query.keys())
    if (!allowed.has(key) || query.getAll(key).length !== 1)
      throw new OperatorApiError(400, "invalid-input");
  const raw: Record<string, string | boolean> = Object.fromEntries(query);
  const refresh = query.get("refresh");
  if (refresh !== null) {
    if (refresh !== "true" && refresh !== "false")
      throw new OperatorApiError(400, "invalid-input");
    raw.refresh = refresh === "true";
  }
  const parsed = workspaceComparisonReadRequestSchema.safeParse(raw);
  if (!parsed.success) throw new OperatorApiError(400, "invalid-input");
  return parsed.data;
}

function parseWorkspaceInspectionQuery(
  query: URLSearchParams,
  rawSearch?: string,
): WorkspaceInspectionQuery {
  const allowed = new Set(["scope", "repositoryId", "path", "showIgnored"]);
  for (const key of query.keys())
    if (!allowed.has(key) || query.getAll(key).length !== 1)
      throw new OperatorApiError(400, "invalid-input");

  const decode = (value: string) => {
    try {
      return decodeURIComponent(value.replace(/\+/g, " "));
    } catch {
      throw new OperatorApiError(400, "invalid-input");
    }
  };
  if (rawSearch !== undefined) {
    const rawPathValues: string[] = [];
    for (const field of rawSearch.replace(/^\?/, "").split("&")) {
      if (!field) continue;
      const separator = field.indexOf("=");
      const key = decode(separator < 0 ? field : field.slice(0, separator));
      if (key !== "path") continue;
      const value = separator < 0 ? "" : field.slice(separator + 1);
      if (/%(?:0[0-9a-f]|1[0-9a-f]|2f|5c|7f)/i.test(value))
        throw new OperatorApiError(400, "invalid-input");
      rawPathValues.push(decode(value));
    }
    if (rawPathValues.length !== query.getAll("path").length)
      throw new OperatorApiError(400, "invalid-input");
  }

  const scope = query.get("scope");
  const repositoryId = query.get("repositoryId");
  const path = query.get("path");
  const showIgnoredValue = query.get("showIgnored");
  if (scope === "workspace") {
    if (repositoryId !== null) throw new OperatorApiError(400, "invalid-input");
  } else if (
    scope !== "repository" ||
    !repositoryId ||
    repositoryId.length > 512
  ) {
    throw new OperatorApiError(400, "invalid-input");
  }
  if (
    showIgnoredValue !== null &&
    showIgnoredValue !== "true" &&
    showIgnoredValue !== "false"
  )
    throw new OperatorApiError(400, "invalid-input");

  const inspectionScope: WorkspaceInspectionQuery["scope"] =
    scope === "workspace"
      ? { kind: "workspace" }
      : { kind: "repository", repositoryId: repositoryId ?? "" };
  return {
    scope: inspectionScope,
    ...(path === null ? {} : { path: path.split("/") }),
    showIgnored: showIgnoredValue === "true",
  };
}
export class OperatorWebBundle {
  private constructor(
    private readonly files: ReadonlyMap<string, { body: Buffer; type: string }>,
  ) {}
  static async open(directory: string) {
    const files = new Map<string, { body: Buffer; type: string }>();
    const root = await lstat(directory);
    if (!root.isDirectory() || root.isSymbolicLink())
      throw Error("Operator build unavailable");
    const indexPath = join(directory, "index.html"),
      index = await lstat(indexPath);
    if (!index.isFile() || index.isSymbolicLink())
      throw Error("Operator build unavailable");
    const html = await readFile(indexPath);
    files.set("/", { body: html, type: "text/html; charset=utf-8" });
    const assetPath = join(directory, "assets"),
      assets = await lstat(assetPath);
    if (!assets.isDirectory() || assets.isSymbolicLink())
      throw Error("Operator build unavailable");
    for (const name of await readdir(assetPath)) {
      if (!/^[A-Za-z0-9_.-]+\.(js|mjs|css|woff2)$/.test(name))
        throw Error("Unsupported operator build asset");
      const path = join(assetPath, name),
        stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink())
        throw Error("Unsafe operator build asset");
      const type = mime[name.split(".").at(-1) ?? ""];
      if (!type) throw Error("Unsupported operator build asset");
      files.set(`/assets/${name}`, { body: await readFile(path), type });
    }
    // The push worker is served at /service-worker.js so its scope is /. A build without
    // one serves none: the worker route answers 404 and turning notifications on fails in the browser.
    const workerPath = join(directory, "service-worker.js"),
      worker = await lstat(workerPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
    if (worker) {
      if (!worker.isFile() || worker.isSymbolicLink())
        throw Error("Unsafe operator build asset");
      files.set("/service-worker.js", {
        body: await readFile(workerPath),
        type: mime.js ?? "text/javascript; charset=utf-8",
      });
    }
    const faviconPath = join(directory, "favicon.svg");
    const favicon = await lstat(faviconPath).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      },
    );
    if (favicon) {
      if (!favicon.isFile() || favicon.isSymbolicLink())
        throw Error("Unsafe operator build asset");
      files.set("/favicon.svg", {
        body: await readFile(faviconPath),
        type: "image/svg+xml",
      });
    }
    for (const match of html
      .toString("utf8")
      .matchAll(/(?:src|href)="([^"]+)"/g)) {
      if (
        (!match[1]?.startsWith("/assets/") && match[1] !== "/favicon.svg") ||
        !files.has(match[1])
      )
        throw Error("Operator build references unavailable asset");
    }
    return new OperatorWebBundle(files);
  }
  asset(path: string) {
    return this.files.get(path);
  }
}
export class OperatorWebBoundary {
  constructor(
    readonly bundle: OperatorWebBundle,
    readonly api: OperatorApi,
    readonly readiness?: Pick<Readiness, "read" | "claudeToken">,
  ) {}
  shell(path: string) {
    return (
      path === "/" ||
      path === "/tasks" ||
      path === "/tasks/new" ||
      path === "/threads/new" ||
      path === "/threads" ||
      path === "/today" ||
      /^\/threads\/[a-f0-9-]{36}$/.test(path) ||
      path === "/inbox" ||
      path === "/search" ||
      path === "/getting-started" ||
      /^\/tasks\/[a-f0-9-]{36}$/.test(path) ||
      path === "/settings" ||
      /^\/assignments\/[a-f0-9-]{36}\/recovery$/.test(path) ||
      /^\/settings\/(?:projects\/new|profiles\/new)$/.test(path) ||
      // The nine section pages, listed so a misspelled section is not found.
      /^\/settings\/(?:projects|runtime|agents|routing|github-discovery|gitlab-credentials|cli-credentials|notifications|readiness)$/.test(
        path,
      ) ||
      /^\/(?:projects|profiles)\/[a-f0-9-]{36}\/settings$/.test(path) ||
      path === "/login" ||
      /^\/projects\/[a-f0-9-]{36}$/.test(path)
    );
  }
  owns(path: string) {
    return (
      this.shell(path) ||
      path === "/service-worker.js" ||
      path.startsWith("/assets/") ||
      path === "/api" ||
      path.startsWith("/api/")
    );
  }
  async read(
    path: string,
    query = new URLSearchParams(),
    rawSearch?: string,
    reviewSession?: OperatorReviewSessionContext,
  ) {
    if (path === "/api/operator/workspace") {
      for (const name of query.keys())
        if (name !== "includeArchived" || query.getAll(name).length !== 1)
          throw new OperatorApiError(400, "invalid-input");
      const include = query.get("includeArchived");
      if (include !== null && include !== "true" && include !== "false")
        throw new OperatorApiError(400, "invalid-input");
      return this.api.readWorkspace(include === "true");
    }
    if (path === "/api/operator/search") return this.api.readSearch(query);
    const thread = path.match(/^\/api\/assistant\/v1\/threads\/([^/]+)$/);
    if (thread) {
      if ([...query].length) throw new OperatorApiError(400, "invalid-input");
      return this.api.assistant().read(thread[1] ?? "");
    }
    if (
      path === "/api/assistant/v1/inbox" ||
      path === "/api/assistant/v1/today"
    ) {
      if ([...query].length) throw new OperatorApiError(400, "invalid-input");
      return path.endsWith("/inbox")
        ? this.api.assistant().inbox()
        : this.api.assistant().today();
    }
    if (path === "/api/operator/operations")
      return this.api.readOperation(query);
    const impact = path.match(
      /^\/api\/operator\/(projects|profiles)\/([^/]+)\/impact$/,
    );
    if (impact)
      return this.api.readConfigurationImpact(
        impact[1] === "projects" ? "project" : "profile",
        impact[2] ?? "",
        query,
      );
    if (path === "/api/operator/executions")
      return this.api.readExecutionList(query);
    const execution = path.match(
      /^\/api\/operator\/executions\/([^/]+)(?:\/(inputs|events))?$/,
    );
    if (execution) {
      let workId: string;
      try {
        workId = decodeURIComponent(execution[1] ?? "");
      } catch {
        throw new OperatorApiError(400, "invalid-input");
      }
      if (execution[2] === "inputs")
        return this.api.readExecutionInputs(workId, query);
      if (execution[2] === "events")
        return this.api.readExecutionEvents(workId, query);
      if ([...query].length) throw new OperatorApiError(400, "invalid-input");
      return this.api.readExecution(workId);
    }
    if (path === "/api/operator/inbox") return this.api.readInbox(query);
    if (path === "/api/operator/discovery/branches")
      return this.api.readDiscoveryBranches(query);
    if (path === "/api/operator/discovery/labels")
      return this.api.readDiscoveryLabels(query);
    if (path === "/api/operator/discovery/projects")
      return this.api.readDiscoveryProjects(query);
    if (path === "/api/operator/discovery/project-fields")
      return this.api.readDiscoveryProjectFields(query);
    if (path === "/api/operator/discovery/gitlab-projects")
      return this.api.readGitLabProjects(query);
    if (path === "/api/operator/jira/preview")
      return this.api.readJiraPreview(query);
    const reviewDraft = path.match(
      /^\/api\/operator\/tasks\/([^/]+)\/review-draft$/,
    );
    if (reviewDraft) {
      if ([...query].length) throw new OperatorApiError(400, "invalid-input");
      return this.api.readLocalReviewDraft(reviewDraft[1] ?? "", reviewSession);
    }
    const privateValues = path.match(
      /^\/api\/operator\/(projects|profiles)\/([^/]+)\/private-values$/,
    );
    if (privateValues) {
      if ([...query].length) throw new OperatorApiError(400, "invalid-input");
      return privateValues[1] === "projects"
        ? this.api.readProjectPrivateValues(
            privateValues[2] ?? "",
            reviewSession,
          )
        : this.api.readProfilePrivateValues(
            privateValues[2] ?? "",
            reviewSession,
          );
    }
    const localReviews = path.match(
      /^\/api\/operator\/tasks\/([^/]+)\/local-reviews$/,
    );
    if (localReviews) {
      if ([...query].length) throw new OperatorApiError(400, "invalid-input");
      return this.api.readLocalReviewList(localReviews[1] ?? "", reviewSession);
    }
    const localReview = path.match(
      /^\/api\/operator\/tasks\/([^/]+)\/local-reviews\/([^/]+)$/,
    );
    if (localReview) {
      if ([...query].length) throw new OperatorApiError(400, "invalid-input");
      return this.api.readLocalReviewOperation(
        localReview[1] ?? "",
        localReview[2] ?? "",
        reviewSession,
      );
    }
    const retainedAnchor = path.match(
      /^\/api\/operator\/tasks\/([^/]+)\/review-anchors\/([^/]+)$/,
    );
    if (retainedAnchor) {
      if ([...query].length) throw new OperatorApiError(400, "invalid-input");
      return this.api.readRetainedReviewAnchor(
        retainedAnchor[1] ?? "",
        retainedAnchor[2] ?? "",
      );
    }
    const workspaceFiles = path.match(
      /^\/api\/operator\/tasks\/([^/]+)\/files$/,
    );
    const workspacePreview = path.match(
      /^\/api\/operator\/tasks\/([^/]+)\/preview$/,
    );
    const workspaceComparisons = path.match(
      /^\/api\/operator\/tasks\/([^/]+)\/comparisons$/,
    );
    if (workspaceFiles) {
      const request = parseWorkspaceInspectionQuery(query, rawSearch);
      return this.api.readWorkspaceDirectory(workspaceFiles[1] ?? "", request);
    }
    if (workspacePreview) {
      const request = parseWorkspaceInspectionQuery(query, rawSearch);
      return this.api.readWorkspacePreview(workspacePreview[1] ?? "", request);
    }
    if (workspaceComparisons) {
      const request = parseWorkspaceComparisonQuery(query);
      return this.api.readWorkspaceComparison(
        workspaceComparisons[1] ?? "",
        request,
      );
    }
    const question = path.match(
      /^\/api\/operator\/tasks\/([^/]+)\/questions\/([^/]+)$/,
    );
    if (question) {
      if ([...query].length) throw new OperatorApiError(400, "invalid-input");
      return this.api.readQuestion(question[1] ?? "", question[2] ?? "");
    }
    if (path === "/api/operator/task-list")
      return this.api.readTaskListPage(query);
    const operatorFeedback = path.match(
      /^\/api\/operator\/projects\/([^/]+)\/operator-feedback$/,
    );
    if (operatorFeedback)
      return this.api.readOperatorFeedback(operatorFeedback[1] ?? "", query);
    const history = path.match(
      /^\/api\/operator\/assignments\/([^/]+)\/history$/,
    );
    if (history) {
      if (
        [...query.keys()].some(
          (k) =>
            !["beforeSequence", "beforeOmissionSequence", "limit"].includes(
              k,
            ) || query.getAll(k).length !== 1,
        )
      )
        throw new OperatorApiError(400, "invalid-input");
      const limitValue = query.get("limit");
      const limit = limitValue === null ? undefined : Number(limitValue);
      if (
        limit !== undefined &&
        (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)
      )
        throw new OperatorApiError(400, "invalid-input");
      const value = query.get("beforeSequence");
      const before = value === null ? undefined : Number(value);
      if (before !== undefined && (!Number.isSafeInteger(before) || before < 1))
        throw new OperatorApiError(400, "invalid-input");
      const omissionValue = query.get("beforeOmissionSequence");
      const beforeOmission =
        omissionValue === null ? undefined : Number(omissionValue);
      if (
        beforeOmission !== undefined &&
        (!Number.isSafeInteger(beforeOmission) || beforeOmission < 1)
      )
        throw new OperatorApiError(400, "invalid-input");
      return this.api.readAssignmentHistory(
        history[1] ?? "",
        before,
        beforeOmission,
        limit,
      );
    }
    const instructions = path.match(
      /^\/api\/operator\/(projects|profiles)\/([^/]+)\/instructions$/,
    );
    if (instructions)
      return instructions[1] === "projects"
        ? this.api.readProjectInstructions(instructions[2] ?? "", query)
        : this.api.readProfileInstructions(instructions[2] ?? "", query);
    const timeline = path.match(
      /^\/api\/operator\/tasks\/([^/]+)\/timeline(?:\/output\/([0-9]{1,16}))?$/,
    );
    if (timeline) {
      if (timeline[2] === undefined)
        return this.api.readTaskTimeline(timeline[1] ?? "", query);
      if ([...query].length) throw new OperatorApiError(400, "invalid-input");
      return this.api.readTaskToolOutput(
        timeline[1] ?? "",
        Number(timeline[2]),
      );
    }
    const records = path.match(
      /^\/api\/operator\/tasks\/([^/]+)\/(results|messages)$/,
    );
    if (records)
      return this.api.readTaskRecordPage(
        records[1] ?? "",
        records[2] === "results" ? "results" : "messages",
        query,
      );
    const selectedReview = path.match(
      /^\/api\/operator\/tasks\/([^/]+)(\/review)?$/,
    );
    if (selectedReview) {
      if ([...query.keys()].some((k) => k !== "resultId" && k !== "sourceId"))
        throw new OperatorApiError(400, "invalid-input");
      const parsed = z
        .object({
          resultId: z.uuid().optional(),
          sourceId: z.uuid().optional(),
        })
        .strict()
        .safeParse(Object.fromEntries(query));
      if (
        !parsed.success ||
        [...query.keys()].some((k) => query.getAll(k).length !== 1)
      )
        throw new OperatorApiError(400, "invalid-input");
      const selection = parsed.data;
      return selectedReview[2]
        ? this.api.readReview(selectedReview[1] ?? "", selection)
        : this.api.readTask(selectedReview[1] ?? "", selection);
    }
    if ([...query].length) throw new OperatorApiError(400, "invalid-input");
    if (path === "/api/operator/runtime") return this.api.readRuntimeSettings();
    if (path === "/api/operator/schedules") return this.api.readSchedules();
    if (path === "/api/operator/workspace-disk-use")
      return this.api.readWorkspaceDiskUse();
    if (path === "/api/operator/discovery")
      return this.api.readDiscoveryStatus();
    if (path === "/api/operator/claude-token")
      return this.api.readClaudeTokenStatus();
    if (path === "/api/operator/code-host-credentials")
      return this.api.readCodeHostCredentials();
    if (path === "/api/operator/issue-tracker-credentials")
      return this.api.readIssueTrackerCredentials();
    if (path === "/api/operator/setup/home")
      return this.api.readSetupHome(reviewSession);
    if (path === "/api/operator/readiness") return this.readiness?.read();
    if (path === "/api/operator/readiness/claude-token")
      return this.readiness?.claudeToken();
    if (path === "/api/operator/discovery/repositories")
      return this.api.readDiscoveryRepositories();
    if (path === "/api/operator/installed-plugins")
      return this.api.readInstalledPlugins();
    const recovery = path.match(
      /^\/api\/operator\/assignments\/([^/]+)\/recovery$/,
    );
    if (recovery) return this.api.readAssignmentRecovery(recovery[1] ?? "");
    const recoveryOptions = path.match(
      /^\/api\/operator\/assignments\/([^/]+)\/recovery-options$/,
    );
    if (recoveryOptions)
      return this.api.readRecoveryOptions(recoveryOptions[1] ?? "");
    const leftovers = path.match(
      /^\/api\/operator\/tasks\/([^/]+)\/leftover-execution$/,
    );
    if (leftovers) return this.api.readLeftoverExecution(leftovers[1] ?? "");
    const assignment = path.match(
      /^\/api\/operator\/assignments\/([^/]+)(\/instructions)?$/,
    );
    if (assignment)
      return assignment[2]
        ? this.api.readAssignmentInstructions(assignment[1] ?? "")
        : this.api.readAssignment(assignment[1] ?? "");
    let config = path.match(
      /^\/api\/operator\/projects\/([^/]+)\/configuration$/,
    );
    if (config) return this.api.readProjectConfiguration(config[1] ?? "");
    config = path.match(/^\/api\/operator\/profiles\/([^/]+)\/configuration$/);
    if (config) return this.api.readProfileConfiguration(config[1] ?? "");
    const options = path.match(
      /^\/api\/operator\/projects\/([^/]+)\/composer-options$/,
    );
    if (options) return this.api.readComposerOptions(options[1] ?? "");
    const draftingRun = path.match(/^\/api\/operator\/drafting-runs\/([^/]+)$/);
    if (draftingRun) return this.api.readDraftingRun(draftingRun[1] ?? "");
    if (path === "/api/operator/source-observations")
      return this.api.readSourceObservations();

    const deletionPreview = path.match(
      /^\/api\/operator\/projects\/([^/]+)\/delete-preview$/,
    );
    if (deletionPreview)
      return this.api.readProjectDeletePreview(deletionPreview[1] ?? "");
    const match = path.match(/^\/api\/operator\/projects\/([^/]+)$/);
    if (match) return this.api.readProject(match[1] ?? "");
    return undefined;
  }
  knownApi(path: string) {
    return (
      operatorRouteAuthority("GET", path) !== undefined ||
      operatorRouteAuthority("POST", path) !== undefined
    );
  }
}
