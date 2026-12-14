import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../server/assistant.js";
import { createFixture, sessionClient, type Fixture } from "./fixtures.js";

const inbox = "/api/assistant/v1/inbox";

/** Runs `during` inside the service's inbox read, after authority was checked and before the reply. */
function duringInboxRead(fixture: Fixture, during: () => Promise<unknown>) {
  const assistant = fixture.service.assistant;
  const read = assistant.inbox.bind(assistant);
  assistant.inbox = (async (...args: Parameters<typeof read>) => {
    const result = await read(...args);
    await during();
    return result;
  }) as typeof assistant.inbox;
}

async function errorCode(response: Response) {
  return ((await response.json()) as { error: { code: string } }).error.code;
}

test("a bearer credential revoked during a read gets no data", async (t) => {
  const fixture = await createFixture(t);
  const web = await fixture.startWeb();
  const credentials = fixture.service.credentials;
  const issued = credentials.issue({ name: "reader", scope: "read" });
  duringInboxRead(fixture, async () =>
    credentials.revoke(issued.credential.id),
  );
  const response = await fetch(`${web.origin}${inbox}`, {
    headers: { authorization: `Bearer ${issued.token}` },
  });
  assert.equal(response.status, 401);
  assert.equal(await errorCode(response), "credential-invalid");
});

test("a browser session logged out during a read gets no data", async (t) => {
  const fixture = await createFixture(t);
  const web = await fixture.startWeb();
  const client = await sessionClient(web);
  duringInboxRead(fixture, async () => {
    assert.equal((await client.post("/api/logout", {})).status, 200);
  });
  const response = await client.get(inbox);
  assert.equal(response.status, 401);
  assert.equal(await errorCode(response), "unauthenticated");
});

test("a bearer credential revoked during a read that then fails gets 401, not the read's error", async (t) => {
  const fixture = await createFixture(t);
  const web = await fixture.startWeb();
  const credentials = fixture.service.credentials;
  const issued = credentials.issue({ name: "reader", scope: "read" });
  duringInboxRead(fixture, async () => {
    credentials.revoke(issued.credential.id);
    throw new ApiError(404, "not-found");
  });
  const response = await fetch(`${web.origin}${inbox}`, {
    headers: { authorization: `Bearer ${issued.token}` },
  });
  assert.equal(response.status, 401);
  assert.equal(await errorCode(response), "credential-invalid");
});

test("a browser session logged out during a read that then fails gets 401, not the read's error", async (t) => {
  const fixture = await createFixture(t);
  const web = await fixture.startWeb();
  const client = await sessionClient(web);
  duringInboxRead(fixture, async () => {
    assert.equal((await client.post("/api/logout", {})).status, 200);
    throw new ApiError(404, "not-found");
  });
  const response = await client.get(inbox);
  assert.equal(response.status, 401);
  assert.equal(await errorCode(response), "unauthenticated");
});
