import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantThread } from "../server/contracts.js";
import {
  appliesToNextRequest,
  newerContext,
} from "../web/src/context-presentation.js";

const task1 = "00000000-0000-4000-8000-000000000001";
const task2 = "00000000-0000-4000-8000-000000000002";
const budget = "00000000-0000-4000-8000-000000000003";
type Context = AssistantThread["context"];
type Link = Context["links"][number];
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
const context = (revision: number, links: Link[]): Context => ({
  revision,
  requestTaskId: task2,
  wiki: { status: "not-configured" },
  links,
});

test("only links that apply to the server's request task hide a thread", () => {
  const next = { requestTaskId: task2 };
  assert.equal(appliesToNextRequest(link("a", "request", task1), next), false);
  assert.equal(appliesToNextRequest(link("b", "request", task2), next), true);
  assert.equal(appliesToNextRequest(link("c", "thread", null), next), true);
  assert.equal(
    appliesToNextRequest(link("d", "request", task2), { requestTaskId: null }),
    false,
  );
});

test("the newer context snapshot wins whole, and equal revisions keep the one shown", () => {
  const older = context(3, [link("a", "request", task2)]);
  const newer = context(4, [link("b", "thread", null)]);
  assert.equal(newerContext(older, newer), newer);
  assert.equal(newerContext(newer, older), newer);
  assert.equal(newerContext(older, null), older);
  assert.equal(newerContext(older, context(3, [])), older);
});
