import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { builtInProject } from "../../src/core/project-names.js";
import type {
  RuntimeConversationEvent,
  RuntimeTurnPolicy,
  RuntimeTurnSettings,
} from "../../src/standalone/codex.js";
import type { StandaloneService } from "../../src/standalone/service.js";
import { OperatorFixtureRuntime } from "./operator-web.js";
import { until } from "./until.js";

/** The fake host, able to say something in a turn as an agent would before it ends. */
export class ReplyingFixtureRuntime extends OperatorFixtureRuntime {
  private conversation: ((event: RuntimeConversationEvent) => void) | undefined;
  private readonly turnThreads = new Map<number, string>();
  onConversationEvent(listener: (event: RuntimeConversationEvent) => void) {
    this.conversation = listener;
  }
  override async startTurn(
    thread: string,
    workspace: string,
    prompt: string,
    settings?: RuntimeTurnSettings,
    policy?: RuntimeTurnPolicy,
  ) {
    const turn = await super.startTurn(
      thread,
      workspace,
      prompt,
      settings,
      policy,
    );
    this.turnThreads.set(this.turns, thread);
    return turn;
  }
  /** Sends the turn's agent items in order, then completes the turn; a string is a message. */
  reply(
    turn: number,
    ...items: (
      | string
      | {
          omitted: Extract<
            RuntimeConversationEvent,
            { kind: "omitted" }
          >["reason"];
        }
    )[]
  ) {
    const threadId = this.turnThreads.get(turn);
    assert.ok(threadId, `turn ${turn} started`);
    for (const item of items) {
      const at = {
        threadId,
        turnId: `fixture-turn-${turn}`,
        itemId: randomUUID(),
      };
      this.conversation?.(
        typeof item === "object"
          ? { ...at, kind: "omitted", reason: item.omitted }
          : { ...at, kind: "completed", text: item },
      );
    }
    this.complete(turn);
  }
}

/** Gives the built-in project a default agent, so a thread's task runs. */
export function configureBuiltInAgent(service: StandaloneService) {
  const domain = service.domain(),
    profileId = randomUUID();
  domain.execute({
    type: "profile.create",
    actor: "operator",
    key: randomUUID(),
    profileId,
    name: "Helper",
    instructions: "Help",
    capabilities: "Coordination",
  });
  domain.execute({
    type: "project.configure",
    actor: "operator",
    key: randomUUID(),
    projectId: builtInProject.id,
    expectedVersion: Number(domain.project(builtInProject.id).version),
    leadProfileId: profileId,
  });
  return profileId;
}

/** Pauses the built-in project, so a finished turn leaves its task waiting with no new run. */
export function pauseBuiltIn(service: StandaloneService) {
  const domain = service.domain();
  domain.execute({
    type: "project.configure",
    actor: "operator",
    key: randomUUID(),
    projectId: builtInProject.id,
    expectedVersion: Number(domain.project(builtInProject.id).version),
    paused: true,
  });
}

/** Waits until the work bound to the task has finished. */
export async function untilTaskWorkSettles(
  service: StandaloneService,
  taskId: string,
) {
  await until(() => {
    const work = service
      .turnRequests()
      .filter((request) => request.taskId === taskId)
      .map((request) => request.workId);
    return (
      work.length > 0 &&
      service
        .list()
        .filter((item) => work.includes(item.workId))
        .every((item) => item.state === "completed")
    );
  });
}

/** A signed-in browser session for HTTP calls: cookie, Origin and CSRF token. */
export async function sessionClient(web: { origin: string; password: string }) {
  let response = await fetch(`${web.origin}/api/operator/session`);
  let cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
  let csrf = ((await response.json()) as { csrfToken: string }).csrfToken;
  response = await fetch(`${web.origin}/api/operator/login`, {
    method: "POST",
    headers: {
      cookie,
      origin: web.origin,
      "x-csrf-token": csrf,
      "content-type": "application/json",
    },
    body: JSON.stringify({ password: web.password }),
  });
  assert.equal(response.status, 200);
  cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
  csrf = ((await response.json()) as { csrfToken: string }).csrfToken;
  return {
    cookie,
    csrf,
    get: (path: string) =>
      fetch(`${web.origin}${path}`, { headers: { cookie } }),
    post: (path: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${web.origin}${path}`, {
        method: "POST",
        headers: {
          cookie,
          origin: web.origin,
          "x-csrf-token": csrf,
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
      }),
  };
}
