import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { mkdir, readFile, writeFile, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  OperatorWebBundle,
  OperatorWebBoundary,
} from "../../src/standalone/operator-web.js";
import { OperatorApi } from "../../src/standalone/operator-api.js";
import { OperatorAuth } from "../../src/standalone/operator-auth.js";
import { LocalOperatorHttp } from "../../src/standalone/operator.js";
import { seedReviewTask } from "../fixtures/task-review.js";
import { testLanAddress } from "../fixtures/operator-network.js";
import { createOperatorFixture } from "../fixtures/operator-web.js";
import { createControlledPasswordDeriver } from "../fixtures/operator-auth-concurrency.js";
test("one guarded listener serves shell and authenticated JSON with rotated CSRF", async (t) => {
  const f = await createOperatorFixture();
  t.after(() => f.close());
  const bundlePath = join(f.directory, "bundle");
  await mkdir(join(bundlePath, "assets"), { recursive: true });
  await writeFile(
    join(bundlePath, "index.html"),
    '<html><link rel="icon" href="/favicon.svg"><link rel="stylesheet" href="/assets/main.css"><script src="/assets/main.js"></script><script type="module" src="/assets/pdf.worker.mjs"></script></html>',
  );
  await writeFile(join(bundlePath, "assets/main.js"), 'console.log("static");');
  await writeFile(
    join(bundlePath, "assets/pdf.worker.mjs"),
    'export const workerFixture = "same-origin";',
  );
  await writeFile(
    join(bundlePath, "assets/main.css"),
    "body { color: white; }",
  );
  await writeFile(
    join(bundlePath, "favicon.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg"/>',
  );
  const authFile = join(f.directory, "auth");
  await OperatorAuth.initialize(authFile, "fixture-password");
  let now = 100;
  const auth = await OperatorAuth.open({
    authFile,
    origin: "http://127.0.0.1:8787",
    now: () => now,
    idleTimeoutMs: 1000,
    absoluteTimeoutMs: 3000,
  });
  t.after(() => auth.close());
  const bundle = await OperatorWebBundle.open(bundlePath);
  assert.equal(bundle.asset("/favicon.svg")?.type, "image/svg+xml");
  const http = new LocalOperatorHttp(auth, {
    web: new OperatorWebBoundary(
      bundle,
      new OperatorApi(f.service, [f.directory]),
    ),
  });
  const port = await http.start();
  t.after(() => http.stop());
  const origin = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(`${origin}/`)).status, 200);
  const stylesheet = await fetch(`${origin}/assets/main.css`);
  assert.equal(stylesheet.status, 200);
  assert.match(stylesheet.headers.get("content-type") ?? "", /text\/css/);
  assert.equal(await stylesheet.text(), "body { color: white; }");
  const worker = await fetch(`${origin}/assets/pdf.worker.mjs`);
  assert.equal(worker.status, 200);
  assert.match(
    worker.headers.get("content-type") ?? "",
    /^text\/javascript; charset=utf-8$/,
  );
  assert.equal(
    await worker.text(),
    'export const workerFixture = "same-origin";',
  );
  assert.match(
    worker.headers.get("content-security-policy") ?? "",
    /worker-src 'self'/,
  );
  assert.equal((await fetch(`${origin}/api/operator/workspace`)).status, 401);
  for (const path of [
    "/api/operator/task-list",
    `/api/operator/projects/${randomUUID()}/composer-options`,
  ])
    assert.equal((await fetch(origin + path)).status, 401);
  let r = await fetch(`${origin}/api/operator/session`);
  let cookie = r.headers.get("set-cookie")?.split(";")[0] ?? "";
  let session = (await r.json()) as { csrfToken: string };
  const post = (
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) =>
    fetch(`${origin}${path}`, {
      method: "POST",
      headers: {
        cookie,
        origin: "http://127.0.0.1:8787",
        "x-csrf-token": session.csrfToken,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    });
  assert.equal(
    (await post("/api/operator/login", { password: "wrong" })).status,
    401,
  );
  const oldCookie = cookie;
  const oldToken = session.csrfToken;
  r = await post("/api/operator/login", { password: "fixture-password" });
  assert.equal(r.status, 200);
  cookie = r.headers.get("set-cookie")?.split(";")[0] ?? "";
  session = (await r.json()) as { csrfToken: string };
  assert.notEqual(cookie, oldCookie);
  assert.notEqual(session.csrfToken, oldToken);
  assert.equal(
    (await fetch(`${origin}/api/operator/workspace`, { headers: { cookie } }))
      .status,
    200,
  );
  const projectId = randomUUID();
  f.service.domain().execute({
    type: "project.create",
    key: randomUUID(),
    actor: "operator",
    projectId,
    name: "Private project",
    leadProfileId: null,
  });
  const create = {
    type: "task.create",
    key: randomUUID(),
    projectId,
    taskId: randomUUID(),
    title: "Task",
    outcome: "Complete",
    ready: false,
  };
  const receipt = await (await post("/api/operator/commands", create)).json();
  const reads = [
    "/api/operator/task-list",
    `/api/operator/projects/${projectId}/composer-options`,
  ];
  for (const path of reads)
    assert.equal(
      (await fetch(origin + path, { headers: { cookie } })).status,
      200,
    );
  for (const query of [
    "limit=0",
    "limit=101",
    "limit=1&limit=2",
    "authority=agent",
    "cursor=bad",
  ])
    assert.equal(
      (
        await fetch(`${origin}/api/operator/task-list?${query}`, {
          headers: { cookie },
        })
      ).status,
      400,
    );
  const enriched = {
    ...create,
    key: randomUUID(),
    taskId: randomUUID(),
    blockerTaskIds: [create.taskId],
  };
  for (const body of [
    { ...enriched, actor: "operator" },
    { ...enriched, repositoryAccess: true },
    {
      ...enriched,
      initialAssignment: {
        assignmentId: randomUUID(),
        profileId: randomUUID(),
        resultDestination: "operator",
      },
    },
  ])
    assert.equal((await post("/api/operator/commands", body)).status, 400);
  assert.deepEqual(
    await (await post("/api/operator/commands", create)).json(),
    receipt,
  );
  assert.equal(
    (
      await fetch(`${origin}/api/operator/workspace`, {
        method: "PUT",
        headers: { cookie },
      })
    ).status,
    405,
  );
  assert.equal(
    (
      await fetch(`${origin}/api/operator/workspace`, {
        headers: { cookie: oldCookie },
      })
    ).status,
    401,
  );
  for (const originValue of ["null", "http://foreign.test", ""])
    assert.equal(
      (await post("/api/operator/commands", enriched, { origin: originValue }))
        .status,
      403,
    );
  assert.equal(
    (
      await fetch(`${origin}/api/operator/commands`, {
        method: "POST",
        headers: {
          cookie,
          origin: "http://127.0.0.1:8787",
          "x-csrf-token": session.csrfToken,
          "content-type": "application/json",
        },
        body: '{"unterminated"',
      })
    ).status,
    400,
  );
  assert.equal(
    (await post("/api/operator/commands", { text: "x".repeat(66000) })).status,
    413,
  );
  const spoof = await new Promise<number>((resolve) => {
    const req = httpRequest(
      `${origin}/api/operator/workspace`,
      {
        headers: {
          host: "evil.test",
          "x-forwarded-host": "127.0.0.1:8787",
          "x-forwarded-proto": "http",
        },
      },
      (r) => {
        r.resume();
        resolve(r.statusCode ?? 0);
      },
    );
    req.end();
  });
  assert.equal(spoof, 403);
  assert.equal(f.service.domain().tasks(projectId).length, 1);
  assert.equal(
    (
      await post("/api/operator/commands", enriched, {
        "x-csrf-token": "wrong",
      })
    ).status,
    403,
  );

  assert.equal(
    (await post("/api/operator/commands", {}, { origin: "null" })).status,
    403,
  );
  assert.equal(
    (await post("/api/operator/commands", {}, { "x-csrf-token": "wrong" }))
      .status,
    403,
  );
  assert.equal(
    (await post("/api/operator/commands", {}, { "content-type": "text/plain" }))
      .status,
    415,
  );
  assert.equal(
    (await post("/api/operator/commands", { actor: "agent" })).status,
    400,
  );
  assert.equal(
    (
      await fetch(`${origin}/api/operator/commands`, {
        method: "POST",
        headers: {
          cookie,
          origin: "http://127.0.0.1:8787",
          "x-csrf-token": session.csrfToken,
          "content-type": "application/json",
        },
        body: Buffer.from([0x7b, 0xc3, 0x28]),
      })
    ).status,
    400,
  );
  for (const path of [
    "/assets/no.js",
    "/assets/main.js/extra",
    "/api/not-real",
  ]) {
    const missing = await fetch(`${origin}${path}`, { headers: { cookie } });
    assert.equal(missing.status, 404);
    assert.match(missing.headers.get("content-type") ?? "", /json/);
  }
  // An unknown address gets the public shell with 404 so the client renders "Page not found".
  const shell = await fetch(`${origin}/`);
  const shellBody = await shell.text();
  for (const path of [
    "/unknown",
    "/tasks/not-a-uuid",
    "/robots.txt",
    "/favicon.ico",
  ]) {
    const unknown = await fetch(`${origin}${path}`, { headers: { cookie } });
    assert.equal(unknown.status, 404, path);
    assert.match(unknown.headers.get("content-type") ?? "", /^text\/html/);
    assert.equal(
      unknown.headers.get("content-security-policy"),
      shell.headers.get("content-security-policy"),
    );
    assert.equal(await unknown.text(), shellBody);
  }
  const unknownHead = await fetch(`${origin}/unknown`, { method: "HEAD" });
  assert.equal(unknownHead.status, 404);
  assert.equal(await unknownHead.text(), "");
  now += 1001;
  for (const path of reads)
    assert.equal(
      (await fetch(origin + path, { headers: { cookie } })).status,
      401,
    );
  assert.equal(
    (await fetch(`${origin}/api/operator/workspace`, { headers: { cookie } }))
      .status,
    401,
  );
  assert.equal((await post("/api/operator/commands", create)).status, 401);
  r = await fetch(`${origin}/api/operator/session`);
  cookie = r.headers.get("set-cookie")?.split(";")[0] ?? "";
  session = (await r.json()) as { csrfToken: string };
  r = await post("/api/operator/login", { password: "fixture-password" });
  cookie = r.headers.get("set-cookie")?.split(";")[0] ?? "";
  session = (await r.json()) as { csrfToken: string };
  assert.equal((await post("/api/operator/logout", {})).status, 200);
  assert.equal(
    (await fetch(`${origin}/api/operator/workspace`, { headers: { cookie } }))
      .status,
    401,
  );
});
test("bundle denies symlinks, unsupported assets and missing emitted references", async (t) => {
  const f = await createOperatorFixture();
  t.after(() => f.close());
  const path = join(f.directory, "bundle");
  await mkdir(join(path, "assets"), { recursive: true });
  await writeFile(
    join(path, "index.html"),
    '<script src="/assets/missing.js"></script>',
  );
  await assert.rejects(OperatorWebBundle.open(path));
  await writeFile(
    join(path, "index.html"),
    '<link rel="icon" href="/favicon.svg">',
  );
  await assert.rejects(OperatorWebBundle.open(path));
  await writeFile(
    join(path, "favicon.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg"/>',
  );
  assert.equal(
    (await OperatorWebBundle.open(path)).asset("/favicon.svg")?.type,
    "image/svg+xml",
  );
  await unlink(join(path, "favicon.svg"));
  await symlink(join(path, "index.html"), join(path, "favicon.svg"));
  await assert.rejects(OperatorWebBundle.open(path));
  await unlink(join(path, "favicon.svg"));
  await writeFile(join(path, "index.html"), "<html></html>");
  await writeFile(join(path, "assets/source.map"), "sensitive");
  await assert.rejects(OperatorWebBundle.open(path));
  await unlink(join(path, "assets/source.map"));
  await writeFile(join(f.directory, "private.txt"), "FIXTURE SECRET");
  await symlink(
    join(f.directory, "private.txt"),
    join(path, "assets/linked.js"),
  );
  await assert.rejects(OperatorWebBundle.open(path));
});
test("HTTPS configured origin retains Secure host-only cookie and rejects loopback Origin", async (t) => {
  const f = await createOperatorFixture();
  t.after(() => f.close());
  const path = join(f.directory, "https-bundle");
  await mkdir(join(path, "assets"), { recursive: true });
  await writeFile(join(path, "index.html"), "<html></html>");
  const authFile = join(f.directory, "https-auth");
  await OperatorAuth.initialize(authFile, "fixture password");
  const configured = "https://ensemble.fixture.ts.net";
  const auth = await OperatorAuth.open({ authFile, origin: configured });
  t.after(() => auth.close());
  const http = new LocalOperatorHttp(auth, {
    web: new OperatorWebBoundary(
      await OperatorWebBundle.open(path),
      new OperatorApi(f.service, [f.directory]),
    ),
  });
  const port = await http.start();
  t.after(() => http.stop());
  const origin = `http://127.0.0.1:${port}`;
  const response = await fetch(`${origin}/api/operator/session`);
  const setCookie = response.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Secure/);
  assert.doesNotMatch(setCookie, /Domain=/);
  const session = (await response.json()) as { csrfToken: string };
  for (const requestOrigin of [origin, configured]) {
    const login = await fetch(`${origin}/api/operator/login`, {
      method: "POST",
      headers: {
        cookie: setCookie.split(";")[0] ?? "",
        origin: requestOrigin,
        "x-csrf-token": session.csrfToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ password: "fixture password" }),
    });
    assert.equal(login.status, requestOrigin === configured ? 200 : 403);
  }
});

test("JSON login settles concurrent, duplicate, and stale attempts with generic responses", async (t) => {
  const f = await createOperatorFixture();
  t.after(() => f.close());
  const bundlePath = join(f.directory, "auth-concurrency-bundle");
  await mkdir(join(bundlePath, "assets"), { recursive: true });
  await writeFile(join(bundlePath, "index.html"), "<html></html>");
  const authFile = join(f.directory, "auth-concurrency.json");
  const configuredOrigin = "https://ensemble.fixture.ts.net";
  const correctPassword = "JSON-PASSWORD-SENTINEL";
  await OperatorAuth.initialize(authFile, correctPassword);
  const record = JSON.parse(await readFile(authFile, "utf8")) as {
    verifier: string;
  };
  const deriver = createControlledPasswordDeriver(
    correctPassword,
    Buffer.from(record.verifier, "base64url"),
  );
  let now = 1_000;
  const auth = await OperatorAuth.open({
    authFile,
    origin: configuredOrigin,
    now: () => now,
    idleTimeoutMs: 1_000,
    absoluteTimeoutMs: 5_000,
    loginFailureLimit: 1,
    loginLockoutMs: 1_000,
    derivePassword: deriver.derivePassword,
  });
  const bundle = await OperatorWebBundle.open(bundlePath);
  const http = new LocalOperatorHttp(auth, {
    web: new OperatorWebBoundary(
      bundle,
      new OperatorApi(f.service, [f.directory]),
    ),
  });
  const pendingRequests: Promise<Response>[] = [];
  try {
    const port = await http.start();
    const localOrigin = `http://127.0.0.1:${port}`;
    const anonymous = async () => {
      const response = await fetch(`${localOrigin}/api/operator/session`);
      assert.equal(response.status, 200);
      const setCookie = response.headers.get("set-cookie") ?? "";
      assert.match(setCookie, /HttpOnly/);
      assert.match(setCookie, /SameSite=Strict/);
      assert.match(setCookie, /Secure/);
      assert.doesNotMatch(setCookie, /Domain=/i);
      const session = (await response.json()) as { csrfToken: string };
      return {
        cookie: setCookie.split(";", 1)[0] ?? "",
        csrfToken: session.csrfToken,
      };
    };
    const postLogin = (
      session: { cookie: string; csrfToken: string },
      password: string,
      requestOrigin: string | null = configuredOrigin,
      csrfToken: string = session.csrfToken,
    ) => {
      const headers: Record<string, string> = {
        cookie: session.cookie,
        "content-type": "application/json",
        "x-csrf-token": csrfToken,
      };
      if (requestOrigin !== null) headers.origin = requestOrigin;
      const request = fetch(`${localOrigin}/api/operator/login`, {
        method: "POST",
        headers,
        body: JSON.stringify({ password }),
        signal: AbortSignal.timeout(10_000),
      });
      pendingRequests.push(request);
      return request;
    };
    const assertGenericFailure = async (response: Response) => {
      assert.equal(response.status, 401);
      const body = await response.text();
      assert.match(body, /unauthenticated/);
      assert.equal(response.headers.get("set-cookie"), null);
      assert.doesNotMatch(body, /JSON-PASSWORD-SENTINEL|WRONG-JSON-PASSWORD/);
      assert.doesNotMatch(body, new RegExp(record.verifier));
      return body;
    };

    const guarded = await anonymous();
    for (const [requestOrigin, csrfToken] of [
      ["https://foreign.fixture.ts.net", guarded.csrfToken],
      [configuredOrigin, "wrong-csrf-sentinel"],
    ] as const) {
      const denied = await postLogin(
        guarded,
        "JSON-PASSWORD-SENTINEL",
        requestOrigin,
        csrfToken,
      );
      assert.equal(denied.status, 403);
      await denied.text();
      assert.equal(deriver.calls.length, 0, "guards run before derivation");
    }

    const wrong = await anonymous();
    const correct = await anonymous();
    const wrongResponse = postLogin(wrong, "WRONG-JSON-PASSWORD");
    await deriver.waitForCalls(1);
    const correctResponse = postLogin(correct, correctPassword);
    await deriver.waitForCalls(2);
    deriver.release(0);
    await assertGenericFailure(await wrongResponse);
    deriver.release(1);
    await assertGenericFailure(await correctResponse);

    now += 1_001;
    const duplicate = await anonymous();
    const first = postLogin(duplicate, correctPassword);
    await deriver.waitForCalls(3);
    await assertGenericFailure(await postLogin(duplicate, correctPassword));
    assert.equal(deriver.calls.length, 3, "same-cookie duplicate is rejected");
    deriver.release(2);
    const success = await first;
    assert.equal(success.status, 200);
    const rotatedCookie = success.headers.get("set-cookie") ?? "";
    assert.match(rotatedCookie, /HttpOnly/);
    assert.match(rotatedCookie, /SameSite=Strict/);
    assert.match(rotatedCookie, /Secure/);
    assert.doesNotMatch(rotatedCookie, /Domain=/i);
    const session = (await success.json()) as {
      authenticated: boolean;
      csrfToken: string;
    };
    assert.equal(session.authenticated, true);
    assert.notEqual(session.csrfToken, duplicate.csrfToken);
    const rotatedPair = rotatedCookie.split(";", 1)[0] ?? "";
    const rotatedId = rotatedPair.split("=", 2)[1] ?? "";
    const oldId = duplicate.cookie.split("=", 2)[1] ?? "";
    assert.notEqual(rotatedPair, duplicate.cookie);
    assert.equal(auth.getSession(rotatedId)?.authenticated, true);
    assert.equal(auth.getSession(oldId), undefined);
    const replay = await postLogin(duplicate, correctPassword);
    assert.equal(replay.status, 403);
    await replay.text();
    assert.equal(deriver.calls.length, 3, "rotated session cannot replay");

    const loggedOut = await anonymous();
    const logoutPending = postLogin(loggedOut, correctPassword);
    await deriver.waitForCalls(4);
    auth.logout(loggedOut.cookie.split("=", 2)[1] ?? "");
    deriver.release(3);
    await assertGenericFailure(await logoutPending);

    const expired = await anonymous();
    const expiryPending = postLogin(expired, correctPassword);
    await deriver.waitForCalls(5);
    now += 1_001;
    deriver.release(4);
    await assertGenericFailure(await expiryPending);

    const closed = await anonymous();
    const closePending = postLogin(closed, correctPassword);
    await deriver.waitForCalls(6);
    auth.close();
    deriver.release(5);
    await assertGenericFailure(await closePending);
  } finally {
    deriver.releaseAll();
    await Promise.allSettled(pendingRequests);
    await http.stop();
    auth.close();
  }
});

test("only sign-in surfaces start a session: favicon and unknown paths never mint or replace the cookie", async (t) => {
  const f = await createOperatorFixture();
  t.after(() => f.close());
  const web = await f.startWeb();
  // Chrome fetches /favicon.ico while /api/operator/session is still in flight, so the
  // request carries no cookie yet and arrives before the SPA's sign-in.
  const opened = await fetch(`${web.origin}/api/operator/session`);
  const cookie = opened.headers.get("set-cookie")!.split(";")[0]!;
  const { csrfToken } = (await opened.json()) as { csrfToken: string };
  for (const path of [
    "/favicon.ico",
    "/robots.txt",
    "/no-such-page",
    "/project",
    "/projectx",
  ]) {
    const response = await fetch(`${web.origin}${path}`);
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get("set-cookie"), null, path);
    await response.text();
  }
  const login = await fetch(`${web.origin}/api/operator/login`, {
    method: "POST",
    headers: {
      cookie,
      origin: web.origin,
      "content-type": "application/json",
      "x-csrf-token": csrfToken,
    },
    body: JSON.stringify({ password: web.password }),
  });
  assert.equal(login.status, 200);
});

async function webLogin(web: { origin: string; password: string }) {
  const anonymous = await fetch(`${web.origin}/api/operator/session`);
  const anon = (await anonymous.json()) as { csrfToken: string };
  const response = await fetch(`${web.origin}/api/operator/login`, {
    method: "POST",
    headers: {
      cookie: anonymous.headers.get("set-cookie")!.split(";")[0]!,
      origin: web.origin,
      "content-type": "application/json",
      "x-csrf-token": anon.csrfToken,
    },
    body: JSON.stringify({ password: web.password }),
  });
  assert.equal(response.status, 200);
  return {
    cookie: response.headers.get("set-cookie")!.split(";")[0]!,
    csrfToken: ((await response.json()) as { csrfToken: string }).csrfToken,
  };
}
async function webLogout(
  web: { origin: string },
  session: { cookie: string; csrfToken: string },
) {
  const response = await fetch(`${web.origin}/api/operator/logout`, {
    method: "POST",
    headers: {
      cookie: session.cookie,
      origin: web.origin,
      "content-type": "application/json",
      "x-csrf-token": session.csrfToken,
    },
    body: "{}",
  });
  assert.equal(response.status, 200);
}

test("old /app addresses redirect permanently to the root path with their query", async (t) => {
  const f = await createOperatorFixture();
  t.after(() => f.close());
  const web = await f.startWeb();
  const { cookie } = await webLogin(web);
  const id = randomUUID();
  const redirects: Array<[string, string]> = [
    ["/app", "/"],
    ["/app/", "/"],
    ["/app?x=1", "/?x=1"],
    ["/app/inbox?task=T&request=Q", "/inbox?task=T&request=Q"],
    [`/app/tasks/${id}?section=execution`, `/tasks/${id}?section=execution`],
    ["/app/settings/runtime", "/settings/runtime"],
    ["/app/settings/notifications?x=1", "/settings/notifications?x=1"],
    ["/app/settings?from=mail", "/settings?from=mail"],
    [
      `/app/projects/${id}/settings?tab=delivery`,
      `/projects/${id}/settings?tab=delivery`,
    ],
    ["/app/does-not-exist", "/does-not-exist"],
    ["/app/service-worker.js", "/service-worker.js"],
    ["/app//evil.example/x?y=1", "/evil.example/x?y=1"],
  ];
  for (const headers of [{}, { cookie }])
    for (const method of ["GET", "HEAD"])
      for (const [from, to] of redirects) {
        const response = await fetch(`${web.origin}${from}`, {
          method,
          headers,
          redirect: "manual",
        });
        assert.equal(response.status, 308, `${method} ${from}`);
        assert.equal(response.headers.get("location"), to, from);
        assert.equal(response.headers.get("set-cookie"), null, from);
        assert.equal(response.headers.get("cache-control"), "no-store", from);
        await response.text();
      }
  const post = await fetch(`${web.origin}/app/inbox`, {
    method: "POST",
    headers: { cookie, origin: web.origin },
    redirect: "manual",
  });
  assert.equal(post.status, 404);
  assert.equal(await post.text(), "Not found");
  for (const path of ["/apps", "/appx/inbox"]) {
    const response = await fetch(`${web.origin}${path}`, {
      redirect: "manual",
    });
    assert.equal(response.status, 404, path);
    assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
    await response.text();
  }
});

test("every app view is served at its root path", async (t) => {
  const f = await createOperatorFixture();
  t.after(() => f.close());
  const web = await f.startWeb();
  const id = randomUUID();
  const shell = await (await fetch(`${web.origin}/`)).text();
  for (const path of [
    "/",
    "/tasks",
    "/tasks/new",
    `/tasks/${id}`,
    "/inbox",
    "/search",
    "/getting-started",
    "/settings",
    "/settings/projects",
    "/settings/runtime",
    "/settings/agents",
    "/settings/github-discovery",
    "/settings/gitlab-credentials",
    "/settings/cli-credentials",
    "/settings/notifications",
    "/settings/readiness",
    "/settings/projects/new",
    "/settings/profiles/new",
    `/projects/${id}`,
    `/projects/${id}/settings`,
    `/profiles/${id}/settings`,
    `/assignments/${id}/recovery`,
    "/login",
  ]) {
    const response = await fetch(`${web.origin}${path}`, {
      redirect: "manual",
    });
    assert.equal(response.status, 200, path);
    assert.equal(await response.text(), shell, path);
  }
});

test("only the nine Settings section pages are served under Settings", async (t) => {
  const f = await createOperatorFixture();
  t.after(() => f.close());
  const web = await f.startWeb();
  // The old Agents id, a misspelling and a path below a section are not pages.
  for (const path of [
    "/settings/profiles",
    "/settings/nope",
    "/settings/projects/x",
    "/settings/",
  ]) {
    const response = await fetch(`${web.origin}${path}`, {
      redirect: "manual",
    });
    assert.equal(response.status, 404, path);
    await response.text();
  }
});

test("every shared curated publication rechecks exact session after actual private reads on logout and expiry", async (t) => {
  const f = await createOperatorFixture();
  t.after(() => f.close());
  const a = await seedReviewTask(
    f,
    "Session projection",
    "Retained session private title",
  );
  const result = a.result("Retained private result");
  const web = await f.startWeb();
  const routes = [
    `/api/operator/tasks/${a.taskId}`,
    `/api/operator/tasks/${a.taskId}/review?resultId=${result.resultId}`,
    `/api/operator/assignments/${a.assignmentId}/history`,
    `/api/operator/task-list`,
    `/api/operator/projects/${a.projectId}/composer-options`,
    `/api/operator/runtime`,
  ];
  const original = OperatorWebBoundary.prototype.read;
  t.after(() => {
    OperatorWebBoundary.prototype.read = original;
  });
  for (const route of routes)
    for (const mode of ["logout", "expiry"]) {
      const session = await webLogin(web);
      const valid = await fetch(web.origin + route, {
        headers: { cookie: session.cookie },
      });
      assert.equal(valid.status, 200);
      await valid.arrayBuffer();
      let release!: () => void, entered!: () => void;
      const gate = new Promise<void>((r) => (release = r)),
        arrival = new Promise<void>((r) => (entered = r));
      OperatorWebBoundary.prototype.read = async function (path, query) {
        const data = await original.call(this, path, query);
        entered();
        await gate;
        return data;
      };
      const pending = fetch(web.origin + route, {
        headers: { cookie: session.cookie },
      });
      try {
        await arrival;
        if (mode === "logout") await webLogout(web, session);
        else f.advanceClock(60000);
        release();
        const response = await pending;
        assert.equal(response.status, 401, route);
        const body = await response.text();
        assert.match(body, /unauthenticated/);
        assert.doesNotMatch(
          body,
          /Retained session private title|Retained private result|sourceId|assignmentId/,
        );
      } finally {
        release();
        await pending;
        OperatorWebBoundary.prototype.read = original;
      }
    }
});

test("private command acknowledgement withholds its receipt after logout without replaying a recorded effect", async (t) => {
  const f = await createOperatorFixture();
  t.after(() => f.close());
  const a = await seedReviewTask(f);
  const result = a.result("Exact retained result");
  const web = await f.startWeb();
  const session = await webLogin(web);
  const command = {
    type: "review.view",
    key: randomUUID(),
    taskId: a.taskId,
    sourceId: a.source.sourceId,
    resultIds: [result.resultId],
  };
  const original = OperatorApi.prototype.execute;
  t.after(() => {
    OperatorApi.prototype.execute = original;
  });
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((r) => (release = r)),
    arrival = new Promise<void>((r) => (entered = r));
  OperatorApi.prototype.execute = async function (body) {
    const receipt = await original.call(this, body);
    entered();
    await gate;
    return receipt;
  };
  const pending = fetch(`${web.origin}/api/operator/commands`, {
    method: "POST",
    headers: {
      cookie: session.cookie,
      origin: web.origin,
      "content-type": "application/json",
      "x-csrf-token": session.csrfToken,
    },
    body: JSON.stringify(command),
  });
  let saved: unknown;
  try {
    await arrival;
    saved = f.service.taskReview().read(a.taskId).viewed;
    assert.ok(saved);
    await webLogout(web, session);
    release();
    const response = await pending;
    assert.equal(response.status, 401);
    assert.doesNotMatch(await response.text(), new RegExp(command.key));
  } finally {
    release();
    await pending;
    OperatorApi.prototype.execute = original;
  }
  const current = await webLogin(web);
  const replay = await fetch(`${web.origin}/api/operator/commands`, {
    method: "POST",
    headers: {
      cookie: current.cookie,
      origin: web.origin,
      "content-type": "application/json",
      "x-csrf-token": current.csrfToken,
    },
    body: JSON.stringify(command),
  });
  assert.equal(replay.status, 200);
  assert.equal(((await replay.json()) as { key: string }).key, command.key);
  assert.deepEqual(f.service.taskReview().read(a.taskId).viewed, saved);
});

test("source refresh acknowledgement rechecks exact session after completed actual service refresh", async (t) => {
  const f = await createOperatorFixture();
  t.after(() => f.close());
  await seedReviewTask(f);
  const web = await f.startWeb();
  const original = OperatorApi.prototype.refreshSources;
  t.after(() => {
    OperatorApi.prototype.refreshSources = original;
  });
  for (const mode of ["logout", "expiry"]) {
    const session = await webLogin(web);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((r) => (release = r)),
      arrival = new Promise<void>((r) => (entered = r));
    OperatorApi.prototype.refreshSources = async function () {
      const data = await original.call(this);
      entered();
      await gate;
      return data;
    };
    const pending = fetch(`${web.origin}/api/operator/source-refresh`, {
      method: "POST",
      headers: {
        cookie: session.cookie,
        origin: web.origin,
        "content-type": "application/json",
        "x-csrf-token": session.csrfToken,
      },
      body: "{}",
    });
    try {
      await arrival;
      if (mode === "logout") await webLogout(web, session);
      else f.advanceClock(60000);
      release();
      const response = await pending;
      assert.equal(response.status, 401);
      assert.match(await response.text(), /unauthenticated/);
    } finally {
      release();
      await pending;
      OperatorApi.prototype.refreshSources = original;
    }
  }
});

test("HTTP rejects a session bound to another origin without deleting it", async (t) => {
  const f = await createOperatorFixture();
  t.after(() => f.close());
  const task = await seedReviewTask(f, "Origin-bound review");
  const web = await f.startWeb();
  const other = "http://192.0.2.10:8787";
  const anonymous = web.auth.createAnonymousSession(other);
  const deniedLogin = await fetch(`${web.origin}/api/operator/login`, {
    method: "POST",
    headers: {
      cookie: `cab_operator_session=${anonymous.id}`,
      origin: web.origin,
      "x-csrf-token": anonymous.csrfToken,
      "content-type": "application/json",
    },
    body: JSON.stringify({ password: web.password }),
  });
  assert.equal(deniedLogin.status, 403);
  assert.equal(web.auth.getSession(anonymous.id, other)?.authenticated, false);
  const session = await web.auth.authenticate(
    anonymous.id,
    web.password,
    other,
  );
  assert.ok(session);
  const cookie = `cab_operator_session=${session.id}`;
  const ownerKey = web.auth.reviewOwnerKey(session.id, other);
  assert.ok(ownerKey);
  const owner = {
    ownerKey,
    current: () => web.auth.reviewOwnerKey(session.id, other) === ownerKey,
  };
  const api = new OperatorApi(f.service, []);
  await api.execute(
    {
      type: "review.draft.save",
      key: randomUUID(),
      taskId: task.taskId,
      expectedDraftVersion: 0,
      draft: { summary: "Private origin draft", comments: [] },
    },
    owner,
  );
  const deniedDraft = await fetch(
    `${web.origin}/api/operator/tasks/${task.taskId}/review-draft`,
    { headers: { cookie } },
  );
  assert.equal(deniedDraft.status, 401);
  assert.equal(
    (
      await fetch(`${web.origin}/api/operator/workspace`, {
        headers: { cookie },
      })
    ).status,
    401,
  );
  const replacement = await fetch(`${web.origin}/api/operator/session`, {
    headers: { cookie },
  });
  assert.equal(
    ((await replacement.json()) as { authenticated: boolean }).authenticated,
    false,
  );
  assert.notEqual(replacement.headers.get("set-cookie")?.split(";")[0], cookie);
  const logout = await fetch(`${web.origin}/api/operator/logout`, {
    method: "POST",
    headers: {
      cookie,
      origin: web.origin,
      "x-csrf-token": session.csrfToken,
      "content-type": "application/json",
    },
    body: "{}",
  });
  assert.equal(logout.status, 401);
  assert.equal(web.auth.getSession(session.id, other)?.authenticated, true);
  const retained = await api.readLocalReviewDraft(task.taskId, owner);
  assert.equal(retained.data.draft.summary, "Private origin draft");
});

test("explicit LAN listener shares the port and isolates browser sessions", async (t) => {
  const address = testLanAddress();
  const f = await createOperatorFixture();
  t.after(() => f.close());
  const bundlePath = join(f.directory, "lan-bundle");
  await mkdir(join(bundlePath, "assets"), { recursive: true });
  await writeFile(join(bundlePath, "index.html"), "<html></html>");
  const authFile = join(f.directory, "lan-auth");
  await OperatorAuth.initialize(authFile, "fixture-password");
  const auth = await OperatorAuth.open({
    authFile,
    origin: "https://127.0.0.1",
  });
  t.after(() => auth.close());
  const web = new OperatorWebBoundary(
    await OperatorWebBundle.open(bundlePath),
    new OperatorApi(f.service, [f.directory]),
  );
  const http = new LocalOperatorHttp(auth, { web, lan: { address } });
  t.after(() => http.stop());
  const port = await http.start();
  const loopback = `http://127.0.0.1:${port}`;
  const lan = `http://${address}:${port}`;
  const request = (
    url: string,
    headers: Record<string, string> = {},
    body?: string,
  ) =>
    new Promise<{
      status: number;
      headers: import("node:http").IncomingHttpHeaders;
      body: string;
    }>((resolve, reject) => {
      const req = httpRequest(
        url,
        { headers, method: body === undefined ? "GET" : "POST" },
        (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            body += chunk;
          });
          response.on("end", () =>
            resolve({
              status: response.statusCode ?? 0,
              headers: response.headers,
              body,
            }),
          );
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  const local = await request(`${loopback}/api/operator/session`);
  const remote = await request(`${lan}/api/operator/session`);
  assert.equal(local.status, 200);
  assert.equal(remote.status, 200);
  const proxy = await request(`${loopback}/api/operator/session`, {
    host: "127.0.0.1",
  });
  assert.match(proxy.headers["set-cookie"]?.[0] ?? "", /Secure/);
  const remoteCookie = remote.headers["set-cookie"]?.[0]?.split(";")[0];
  assert.ok(remoteCookie);
  const remoteToken = (JSON.parse(remote.body) as { csrfToken: string })
    .csrfToken;
  const remoteLogin = await request(
    `${lan}/api/operator/login`,
    {
      cookie: remoteCookie,
      origin: lan,
      "x-csrf-token": remoteToken,
      "content-type": "application/json",
    },
    JSON.stringify({ password: "fixture-password" }),
  );
  assert.equal(remoteLogin.status, 200);
  const localCookie = local.headers["set-cookie"]?.[0]?.split(";")[0];
  assert.ok(localCookie);
  const proxyCookie = proxy.headers["set-cookie"]?.[0]?.split(";")[0];
  assert.ok(proxyCookie);
  assert.notEqual(localCookie.split("=")[0], proxyCookie.split("=")[0]);
  const token = (JSON.parse(local.body) as { csrfToken: string }).csrfToken;
  const signedIn = await request(
    `${loopback}/api/operator/login`,
    {
      cookie: localCookie,
      origin: loopback,
      "x-csrf-token": token,
      "content-type": "application/json",
    },
    JSON.stringify({ password: "fixture-password" }),
  );
  assert.equal(signedIn.status, 200);
  const signedCookie = signedIn.headers["set-cookie"]?.[0]?.split(";")[0];
  assert.ok(signedCookie);
  const proxyToken = (JSON.parse(proxy.body) as { csrfToken: string })
    .csrfToken;
  const proxyLogin = await request(
    `${loopback}/api/operator/login`,
    {
      host: "127.0.0.1",
      cookie: proxyCookie,
      origin: "https://127.0.0.1",
      "x-csrf-token": proxyToken,
      "content-type": "application/json",
    },
    JSON.stringify({ password: "fixture-password" }),
  );
  assert.equal(proxyLogin.status, 200);
  assert.match(proxyLogin.headers["set-cookie"]?.[0] ?? "", /Secure/);
  const proxySignedCookie =
    proxyLogin.headers["set-cookie"]?.[0]?.split(";")[0];
  assert.ok(proxySignedCookie);
  const bothCookies = `${signedCookie}; ${proxySignedCookie}`;
  const localAgain = await request(`${loopback}/api/operator/session`, {
    cookie: bothCookies,
  });
  const proxyAgain = await request(`${loopback}/api/operator/session`, {
    host: "127.0.0.1",
    cookie: bothCookies,
  });
  assert.equal(
    (JSON.parse(localAgain.body) as { authenticated: boolean }).authenticated,
    true,
  );
  assert.equal(
    (JSON.parse(proxyAgain.body) as { authenticated: boolean }).authenticated,
    true,
  );
  const crossed = await request(`${lan}/api/operator/session`, {
    cookie: signedCookie,
  });
  assert.notEqual(
    crossed.headers["set-cookie"]?.[0]?.split(";")[0],
    signedCookie,
  );
  assert.equal(
    (JSON.parse(crossed.body) as { authenticated: boolean }).authenticated,
    false,
  );
  const signedToken = (JSON.parse(signedIn.body) as { csrfToken: string })
    .csrfToken;
  const deniedLogout = await request(
    `${lan}/api/operator/logout`,
    {
      cookie: signedCookie,
      origin: lan,
      "x-csrf-token": signedToken,
      "content-type": "application/json",
    },
    "{}",
  );
  assert.equal(deniedLogout.status, 401);
  const retained = await request(`${loopback}/api/operator/session`, {
    cookie: signedCookie,
  });
  assert.equal(
    (JSON.parse(retained.body) as { authenticated: boolean }).authenticated,
    true,
  );
  assert.equal(
    (
      await request(`${lan}/api/operator/session`, {
        host: `127.0.0.1:${port}`,
      })
    ).status,
    403,
  );
  await http.stop();
  const { createServer } = await import("node:net");
  const { LocalAccess, readLocalAccess } = await import(
    "../../src/operator/local-access.js"
  );
  const dataDir = join(f.directory, "failure-state");
  const localAccess = await LocalAccess.create(dataDir, randomUUID());
  const blocker = createServer();
  await new Promise<void>((resolve, reject) => {
    blocker.once("error", reject);
    blocker.listen(port, address, resolve);
  });
  t.after(() => new Promise<void>((resolve) => blocker.close(() => resolve())));
  let pushStarts = 0;
  let pushStops = 0;
  let failStop = false;
  const push = {
    start() {
      pushStarts++;
    },
    async stop() {
      pushStops++;
      if (failStop) throw new Error("fixture push stop");
    },
  } as unknown as import("../../src/standalone/operator-push.js").OperatorPush;
  const retry = new LocalOperatorHttp(auth, {
    web,
    lan: { address },
    localAccess,
    push,
  });
  t.after(() => retry.stop());
  await assert.rejects(
    retry.start(port),
    /Could not bind configured operator LAN address/,
  );
  await assert.rejects(readLocalAccess(dataDir), /not published/);
  assert.equal(pushStarts, 0);
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(port, "127.0.0.1", resolve);
  });
  await new Promise<void>((resolve, reject) =>
    probe.close((error) => (error ? reject(error) : resolve())),
  );
  await new Promise<void>((resolve, reject) =>
    blocker.close((error) => (error ? reject(error) : resolve())),
  );
  assert.equal(await retry.start(port), port);
  assert.equal((await readLocalAccess(dataDir)).origin, loopback);
  assert.equal(pushStarts, 1);
  failStop = true;
  await assert.rejects(retry.stop(), /fixture push stop/);
  assert.equal(pushStops, 2);
  for (const host of ["127.0.0.1", address]) {
    const after = createServer();
    await new Promise<void>((resolve, reject) => {
      after.once("error", reject);
      after.listen(port, host, resolve);
    });
    await new Promise<void>((resolve, reject) =>
      after.close((error) => (error ? reject(error) : resolve())),
    );
  }
  failStop = false;
  assert.equal(await retry.start(port), port);
  const loopbackServer = (
    retry as unknown as { server: import("node:http").Server }
  ).server;
  const close = loopbackServer.close.bind(loopbackServer);
  loopbackServer.close = ((callback?: (error?: Error) => void) =>
    close(() =>
      callback?.(new Error("fixture close failure")),
    )) as typeof loopbackServer.close;
  await assert.rejects(retry.stop(), /fixture close failure/);
  for (const host of ["127.0.0.1", address]) {
    const after = createServer();
    await new Promise<void>((resolve, reject) => {
      after.once("error", reject);
      after.listen(port, host, resolve);
    });
    await new Promise<void>((resolve, reject) =>
      after.close((error) => (error ? reject(error) : resolve())),
    );
  }
  const collisionAuth = await OperatorAuth.open({
    authFile,
    origin: `https://127.0.0.1:${port}`,
  });
  t.after(() => collisionAuth.close());
  const collision = new LocalOperatorHttp(collisionAuth, {
    web,
    lan: { address },
  });
  t.after(() => collision.stop());
  await assert.rejects(
    collision.start(port),
    /distinct HTTPS proxy Host or disable LAN/,
  );
  const afterCollision = createServer();
  await new Promise<void>((resolve, reject) => {
    afterCollision.once("error", reject);
    afterCollision.listen(port, "127.0.0.1", resolve);
  });
  await new Promise<void>((resolve, reject) =>
    afterCollision.close((error) => (error ? reject(error) : resolve())),
  );
  const namedOrigin = `http://cab.example.test:${port}`;
  const named = new LocalOperatorHttp(auth, {
    web,
    lan: { address, origin: namedOrigin },
  });
  t.after(() => named.stop());
  assert.equal(await named.start(port), port);
  assert.equal((await request(`${lan}/api/operator/session`)).status, 403);
  const namedSession = await request(`${lan}/api/operator/session`, {
    host: `cab.example.test:${port}`,
  });
  assert.equal(namedSession.status, 200);
  const namedCookie = namedSession.headers["set-cookie"]?.[0]?.split(";")[0];
  assert.ok(namedCookie);
  const namedToken = (JSON.parse(namedSession.body) as { csrfToken: string })
    .csrfToken;
  const namedLogin = await request(
    `${lan}/api/operator/login`,
    {
      host: `cab.example.test:${port}`,
      cookie: namedCookie,
      origin: namedOrigin,
      "x-csrf-token": namedToken,
      "content-type": "application/json",
    },
    JSON.stringify({ password: "fixture-password" }),
  );
  assert.equal(namedLogin.status, 200);
});

test("LAN Host selects one origin and rejects renamed foreign session cookies", async (t) => {
  const { createHash } = await import("node:crypto");
  const f = await createOperatorFixture();
  t.after(() => f.close());
  const task = await seedReviewTask(f, "LAN private review");
  const probe = await f.startWeb();
  let port = Number(new URL(probe.origin).port);
  await probe.close();
  const address = testLanAddress();
  const origins = [
    `http://${address}:${port}`,
    `http://cab.test:${port}`,
    `http://localhost:${port}`,
  ];
  const web = await f.startWeb(undefined, undefined, undefined, undefined, {
    address,
    origins,
    port,
  });
  const cookieName = (origin: string) =>
    `cab_operator_session_lan_${createHash("sha256").update(origin).digest("hex")}`;
  const call = (
    origin: string,
    path: string,
    headers: Record<string, string> = {},
    body?: unknown,
  ) =>
    new Promise<{
      status: number;
      body: string;
      cookie: string;
      setCookie: string;
    }>((resolve, reject) => {
      const req = httpRequest(
        `http://${address}:${port}${path}`,
        {
          method: body === undefined ? "GET" : "POST",
          setHost: false,
          headers: { host: new URL(origin).host, ...headers },
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            text += chunk;
          });
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              body: text,
              cookie: res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "",
              setCookie: res.headers["set-cookie"]?.[0] ?? "",
            }),
          );
        },
      );
      req.on("error", reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  for (const origin of origins) {
    assert.equal((await call(origin, "/")).status, 200);
    const session = await call(origin, "/api/operator/session", {
      "x-forwarded-host": "evil.test",
      "x-forwarded-proto": "https",
    });
    assert.equal(session.status, 200);
    assert.equal(session.cookie.split("=")[0], cookieName(origin));
    assert.match(session.setCookie, /Path=\/; HttpOnly; SameSite=Strict/);
    assert.doesNotMatch(session.setCookie, /Domain=|Secure/);
  }
  for (const host of [
    "evil.test",
    `cab.test:${port + 1}`,
    `suffix.cab.test:${port}`,
    "",
  ]) {
    const denied = await call(origins[0]!, "/api/operator/session", {
      host,
      "x-forwarded-host": new URL(origins[0]!).host,
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.cookie, "");
  }
  const login = async (origin: string) => {
    const anonymous = await call(origin, "/api/operator/session");
    const response = await call(
      origin,
      "/api/operator/login",
      {
        cookie: anonymous.cookie,
        origin,
        "x-csrf-token": JSON.parse(anonymous.body).csrfToken,
        "content-type": "application/json",
      },
      { password: web.password },
    );
    assert.equal(response.status, 200);
    assert.notEqual(response.cookie, anonymous.cookie);
    return {
      cookie: response.cookie,
      session: JSON.parse(response.body) as { csrfToken: string },
    };
  };
  const a = origins[0]!,
    b = origins[1]!;
  const signedA = await login(a),
    signedB = await login(b);
  const id = signedA.cookie.slice(signedA.cookie.indexOf("=") + 1);
  const ownerKey = web.auth.reviewOwnerKey(id, a);
  assert.ok(ownerKey);
  const owner = {
    ownerKey,
    current: () => web.auth.reviewOwnerKey(id, a) === ownerKey,
  };
  const api = new OperatorApi(f.service, []);
  await api.execute(
    {
      type: "review.draft.save",
      key: randomUUID(),
      taskId: task.taskId,
      expectedDraftVersion: 0,
      draft: { summary: "Private LAN draft", comments: [] },
    },
    owner,
  );
  const crossedCookie = `${cookieName(b)}=${id}`;
  for (const path of [
    "/api/operator/workspace",
    `/api/operator/tasks/${task.taskId}/review-draft`,
  ]) {
    const crossed = await call(b, path, { cookie: crossedCookie });
    assert.equal(crossed.status, 401);
    assert.doesNotMatch(crossed.body, /Private LAN draft/);
  }
  const headers = (cookie: string, origin: string, csrf: string) => ({
    cookie,
    origin,
    "x-csrf-token": csrf,
    "content-type": "application/json",
  });
  assert.equal(
    (
      await call(
        b,
        "/api/operator/logout",
        headers(crossedCookie, b, signedA.session.csrfToken),
        {},
      )
    ).status,
    401,
  );
  const anonymousB = await call(b, "/api/operator/session", {
    cookie: crossedCookie,
  });
  assert.equal(JSON.parse(anonymousB.body).authenticated, false);
  assert.equal(
    (
      await call(
        b,
        "/api/operator/logout",
        headers(signedB.cookie, a, signedB.session.csrfToken),
        {},
      )
    ).status,
    403,
  );
  for (const [origin, signed] of [
    [a, signedA],
    [b, signedB],
  ] as const)
    assert.equal(
      JSON.parse(
        (await call(origin, "/api/operator/session", { cookie: signed.cookie }))
          .body,
      ).authenticated,
      true,
    );
  assert.equal(
    (await api.readLocalReviewDraft(task.taskId, owner)).data.draft.summary,
    "Private LAN draft",
  );
  assert.equal(
    (
      await call(
        b,
        "/api/operator/logout",
        headers(signedB.cookie, b, signedB.session.csrfToken),
        {},
      )
    ).status,
    200,
  );
  await web.close();
  const hostnameOnly = [b, origins[2]!];
  const restarted = await f.startWeb(
    undefined,
    undefined,
    undefined,
    undefined,
    { address, origins: hostnameOnly, port },
  );
  // Caller mutation cannot change the trusted Host map, including after construction.
  hostnameOnly.push(a);
  assert.equal((await call(a, "/api/operator/session")).status, 403);
  assert.equal(
    (await call(b, "/api/operator/session")).cookie.split("=")[0],
    cookieName(b),
  );
  await restarted.close();
  const reordered = await f.startWeb(
    undefined,
    undefined,
    undefined,
    undefined,
    { address, origins: [...origins].reverse(), port },
  );
  assert.equal(
    (await call(b, "/api/operator/session")).cookie.split("=")[0],
    cookieName(b),
  );
  const secondProbe = await f.startWeb();
  const secondPort = Number(new URL(secondProbe.origin).port);
  assert.notEqual(secondPort, port);
  await secondProbe.close();
  await reordered.close();
  port = secondPort;
  const otherPortOrigin = `http://cab.test:${port}`;
  const otherPort = await f.startWeb(
    undefined,
    undefined,
    undefined,
    undefined,
    { address, origins: [otherPortOrigin], port },
  );
  const otherCookieName = (
    await call(otherPortOrigin, "/api/operator/session")
  ).cookie.split("=")[0];
  assert.equal(otherCookieName, cookieName(otherPortOrigin));
  assert.notEqual(otherCookieName, cookieName(b));
  await otherPort.close();
});

test("wildcard LAN listener admits configured hostnames and keeps loopback unchanged", async (t) => {
  const address = testLanAddress();
  const f = await createOperatorFixture();
  t.after(() => f.close());
  const bundlePath = join(f.directory, "wildcard-bundle");
  await mkdir(join(bundlePath, "assets"), { recursive: true });
  await writeFile(join(bundlePath, "index.html"), "<html></html>");
  const authFile = join(f.directory, "wildcard-auth");
  await OperatorAuth.initialize(authFile, "fixture-password");
  const { createServer } = await import("node:net");
  const listen = (port: number, host: string) =>
    new Promise<import("node:net").Server>((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(port, host, () => resolve(server));
    });
  const close = (server: import("node:net").Server) =>
    new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  const probe = await listen(0, "0.0.0.0");
  const port = (probe.address() as import("node:net").AddressInfo).port;
  await close(probe);
  const auth = await OperatorAuth.open({
    authFile,
    origin: `http://127.0.0.1:${port}`,
  });
  t.after(() => auth.close());
  const web = new OperatorWebBoundary(
    await OperatorWebBundle.open(bundlePath),
    new OperatorApi(f.service, [f.directory]),
  );
  const named = `cab.example.test:${port}`;
  const http = new LocalOperatorHttp(auth, {
    web,
    lan: { address: "0.0.0.0", origin: `http://${named}` },
  });
  t.after(() => http.stop());
  assert.equal(await http.start(port), port);
  const request = (url: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; cookie: string }>((resolve, reject) => {
      const req = httpRequest(url, { headers }, (response) => {
        response.resume();
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            cookie: response.headers["set-cookie"]?.[0] ?? "",
          }),
        );
      });
      req.on("error", reject);
      req.end();
    });
  const session = "/api/operator/session";
  // The configured hostname is served whatever address the host has.
  const lan = await request(`http://${address}:${port}${session}`, {
    host: named,
  });
  assert.equal(lan.status, 200);
  assert.match(lan.cookie, /^cab_operator_session_lan_[0-9a-f]{64}=/);
  assert.doesNotMatch(lan.cookie, /Secure/);
  for (const host of [`${address}:${port}`, `other.test:${port}`])
    assert.equal(
      (await request(`http://${address}:${port}${session}`, { host })).status,
      403,
      host,
    );
  const loopback = await request(`http://127.0.0.1:${port}${session}`);
  assert.equal(loopback.status, 200);
  assert.match(loopback.cookie, /^cab_operator_session_loopback=/);
  // Loopback connections keep loopback Host rules, not the LAN allowlist.
  assert.equal(
    (await request(`http://127.0.0.1:${port}${session}`, { host: named }))
      .status,
    403,
  );
  // Both routes are tracked by a listening server: partial headers time out.
  const server = (http as unknown as { server: import("node:http").Server })
    .server;
  server.headersTimeout = 200;
  server.requestTimeout = 300;
  // Untyped Server property that sets how often Node checks connection timeouts.
  (
    server as unknown as { connectionsCheckingInterval: number }
  ).connectionsCheckingInterval = 50;
  // Node fixes the checker interval at listen time and offers no public re-arm.
  server.emit("listening");
  const { connect } = await import("node:net");
  for (const host of [address, "127.0.0.1"]) {
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, host);
      let data = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        data += chunk;
      });
      const deadline = setTimeout(() => {
        socket.destroy();
        reject(new Error(`partial headers via ${host} did not time out`));
      }, 3000);
      socket.on("error", reject);
      socket.on("close", () => {
        clearTimeout(deadline);
        resolve(data);
      });
      socket.write(`GET ${session} HTTP/1.1\r\nHost: ${named}\r\n`);
    });
    assert.match(reply, /^HTTP\/1\.1 408/, host);
  }
  // stop() closes an idle keep-alive client instead of waiting for it.
  const { Agent } = await import("node:http");
  const agent = new Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  const idle = await new Promise<import("node:net").Socket>(
    (resolve, reject) => {
      const req = httpRequest(
        `http://${address}:${port}${session}`,
        { agent, headers: { host: named } },
        (response) => {
          response.resume();
          response.on("end", () => resolve(req.socket!));
        },
      );
      req.on("error", reject);
      req.end();
    },
  );
  const idleClosed = new Promise((resolve) => idle.once("close", resolve));
  const stopping = Date.now();
  let deadline: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.all([http.stop(), idleClosed]),
      new Promise((_, reject) => {
        deadline = setTimeout(() => {
          idle.destroy();
          reject(new Error("stop() did not close the idle keep-alive socket"));
        }, 3000);
      }),
    ]);
  } finally {
    clearTimeout(deadline);
  }
  assert.ok(Date.now() - stopping < 2000, "stop() waited for keep-alive");
  await close(await listen(port, "0.0.0.0"));

  // A single configured address that the host lacks still refuses to start.
  const single = new LocalOperatorHttp(auth, {
    web,
    lan: { address: "192.0.2.123" },
  });
  t.after(() => single.stop());
  await assert.rejects(
    single.start(port),
    /Could not bind configured operator LAN address/,
  );
  await close(await listen(port, "127.0.0.1"));
});
