import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantThread } from "../server/contracts.js";
import {
  addedLink,
  appliesToNextRequest,
  nextRequestTask,
} from "../web/src/context-presentation.js";

const task1 = "00000000-0000-4000-8000-000000000001";
const task2 = "00000000-0000-4000-8000-000000000002";
const budget = "00000000-0000-4000-8000-000000000003";
const thread = {
  tasks: [
    { id: task1, status: "waiting", runs: [] },
    { id: task2, status: "running", runs: [] },
  ],
} satisfies Pick<AssistantThread, "tasks">;
type Link = AssistantThread["context"]["links"][number];
const link = (
  id: string,
  lifetime: Link["lifetime"],
  taskId: string | null,
): Link => ({
  id,
  threadId: budget,
  title: "Budget",
  lifetime,
  taskId,
  createdAt: 1,
  usable: true,
});

test("a request link is meant for the latest task, and only links that apply to it hide a thread", () => {
  assert.equal(nextRequestTask(thread), task2);
  assert.equal(
    appliesToNextRequest(link("a", "request", task1), thread),
    false,
  );
  assert.equal(appliesToNextRequest(link("b", "request", task2), thread), true);
  assert.equal(appliesToNextRequest(link("c", "thread", null), thread), true);
});

test("a confirmed add is matched by its task too, never to another task's link to the same thread", () => {
  const earlier = link("a", "request", task1);
  const added = link("b", "request", task2);
  const kept = link("c", "thread", null);
  const links = [earlier, added, kept];
  assert.equal(
    addedLink(links, { threadId: budget, lifetime: "request", taskId: task2 }),
    added,
  );
  assert.equal(
    addedLink(links, { threadId: budget, lifetime: "thread", taskId: null }),
    kept,
  );
  assert.equal(
    addedLink([earlier], {
      threadId: budget,
      lifetime: "request",
      taskId: task2,
    }),
    undefined,
  );
});
