import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { connect } from "node:net";
import { test } from "node:test";
import { servedOrigins } from "../server/auth.js";
import { createFixture } from "./fixtures.js";

const api = "/api/assistant/v1";
const a = "https://a.example.net";
const b = "https://b.example.net";

type Reply = { status: number; cookie?: string; secure: boolean; body: string };

/** A request to the loopback port carrying `host` as its Host header. */
function call(
  port: number,
  host: string,
  method: "GET" | "POST",
  path: string,
  headers: Record<string, string> = {},
  body?: unknown,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const sent = request(
      { host: "127.0.0.1", port, method, path, headers: { host, ...headers } },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (text += chunk));
        response.on("end", () => {
          const set = response.headers["set-cookie"]?.[0];
          resolve({
            status: response.statusCode ?? 0,
            ...(set ? { cookie: set.split(";")[0]! } : {}),
            secure: /; Secure/.test(set ?? ""),
            body: text,
          });
        });
      },
    );
    sent.on("error", reject);
    sent.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/** A browser at `origin`, reaching the server on loopback `port`. */
function browser(port: number, origin: string) {
  const host = new URL(origin).host;
  let cookie = "";
  let csrf = "";
  const post = (path: string, body: unknown, from = origin) =>
    call(
      port,
      host,
      "POST",
      path,
      {
        cookie,
        origin: from,
        "x-csrf-token": csrf,
        "content-type": "application/json",
      },
      body,
    );
  return {
    get cookie() {
      return cookie;
    },
    get csrf() {
      return csrf;
    },
    /** Starts an anonymous session, then signs it in; returns the sign-in reply. */
    async signIn(password: string) {
      const session = await call(port, host, "GET", "/api/session");
      cookie = session.cookie ?? "";
      csrf = (JSON.parse(session.body) as { csrfToken: string }).csrfToken;
      const signedIn = await post("/api/login", { password });
      assert.equal(signedIn.status, 200, `${origin} sign-in`);
      cookie = signedIn.cookie ?? "";
      csrf = (JSON.parse(signedIn.body) as { csrfToken: string }).csrfToken;
      return signedIn;
    },
    get: (path: string) => call(port, host, "GET", path, { cookie }),
    post,
    /** Same cookie and token, sent through another origin's Host. */
    via: (other: string) => ({
      get: (path: string) =>
        call(port, new URL(other).host, "GET", path, { cookie }),
      post: (path: string, body: unknown) =>
        call(
          port,
          new URL(other).host,
          "POST",
          path,
          {
            cookie,
            origin: other,
            "x-csrf-token": csrf,
            "content-type": "application/json",
          },
          body,
        ),
    }),
  };
}

async function started(
  t: Parameters<typeof createFixture>[0],
  origins?: string[],
) {
  const fixture = await createFixture(t);
  const web = await fixture.startWeb(0, origins);
  const port = Number(new URL(web.origins.at(-1)!).port);
  const { token } = fixture.service.credentials.issue({
    name: "Build bot",
    scope: "read-write",
  });
  /** Asks a decision through the bearer API, as an outside agent does. */
  const ask = async () => {
    const asked = await fetch(`http://127.0.0.1:${port}${api}/decisions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ commandId: randomUUID(), question: "Ship it?" }),
    });
    assert.equal(asked.status, 201);
    return (await asked.json()) as {
      decision: { id: string; revision: number };
    };
  };
  return { fixture, web, port, ask };
}

test("every configured origin and both loopback origins sign in, read Today and answer, each with its own cookie", async (t) => {
  for (const listed of [[a, b], undefined]) {
    const s = await started(t, listed);
    const loopback = [
      `http://127.0.0.1:${s.port}`,
      `http://localhost:${s.port}`,
    ];
    assert.deepEqual(s.web.origins, [...(listed ?? []), ...loopback]);
    for (const origin of s.web.origins) {
      const anonymous = await call(
        s.port,
        new URL(origin).host,
        "GET",
        "/api/session",
      );
      assert.equal(anonymous.secure, origin.startsWith("https:"), origin);
      const operator = browser(s.port, origin);
      const signedIn = await operator.signIn(s.fixture.password);
      assert.equal(signedIn.secure, origin.startsWith("https:"), origin);
      const { decision } = await s.ask();
      const today = await operator.get(`${api}/today`);
      assert.equal(today.status, 200, origin);
      assert.ok(
        (
          JSON.parse(today.body) as { decisions: { id: string }[] }
        ).decisions.some((d) => d.id === decision.id),
        origin,
      );
      const answered = await operator.post(
        `${api}/decisions/${decision.id}/answer`,
        {
          commandId: randomUUID(),
          expectedRevision: decision.revision,
          answers: { answer: { optionIds: [], text: "Yes" } },
        },
      );
      assert.equal(answered.status, 200, origin);
    }
  }
});

test("a session from one origin authenticates nothing through another", async (t) => {
  const s = await started(t, [a, b]);
  const pairs = [
    [a, b],
    [`http://127.0.0.1:${s.port}`, `http://localhost:${s.port}`],
    [`http://localhost:${s.port}`, a],
  ] as const;
  for (const [from, to] of pairs) {
    const operator = browser(s.port, from);
    await operator.signIn(s.fixture.password);
    const { decision } = await s.ask();
    const elsewhere = operator.via(to);
    assert.equal((await elsewhere.get(`${api}/today`)).status, 401, to);
    assert.equal((await elsewhere.get(`${api}/events`)).status, 401, to);
    const seen = await elsewhere.get("/api/session");
    assert.equal(
      (JSON.parse(seen.body) as { authenticated: boolean }).authenticated,
      false,
      to,
    );
    assert.ok(seen.cookie && seen.cookie !== operator.cookie, to);
    const answer = {
      commandId: randomUUID(),
      expectedRevision: decision.revision,
      answers: { answer: { optionIds: [], text: "Yes" } },
    };
    assert.equal(
      (await elsewhere.post(`${api}/decisions/${decision.id}/answer`, answer))
        .status,
      401,
      to,
    );
    // The other origin's own anonymous session refuses this origin's CSRF token.
    const session = await call(s.port, new URL(to).host, "GET", "/api/session");
    const refused = await call(
      s.port,
      new URL(to).host,
      "POST",
      "/api/login",
      {
        cookie: session.cookie ?? "",
        origin: to,
        "x-csrf-token": operator.csrf,
        "content-type": "application/json",
      },
      { password: s.fixture.password },
    );
    assert.equal(refused.status, 403, to);
    assert.equal((await elsewhere.post("/api/logout", {})).status, 401, to);
    // Through its own Host, the session still answers only with its own Origin.
    assert.equal(
      (
        await operator.post(
          `${api}/decisions/${decision.id}/answer`,
          answer,
          to,
        )
      ).status,
      403,
    );
    assert.equal(
      (await operator.post(`${api}/decisions/${decision.id}/answer`, answer))
        .status,
      200,
    );
  }
});

test("a Host or Origin neither listed nor loopback is refused", async (t) => {
  const s = await started(t, [a]);
  for (const host of [
    "evil.example",
    `evil.example:${s.port}`,
    `localhost.evil.example:${s.port}`,
    `127.0.0.1.evil:${s.port}`,
    "a.example.net.evil.example",
    `[::1]:${s.port}`,
    `LOCALHOST:${s.port}`,
    `localhost.:${s.port}`,
    `localhost:${s.port + 1}`,
    `127.0.0.1:${s.port + 1}`,
    "a.example.net:443",
  ]) {
    const refused = await call(s.port, host, "GET", "/api/session");
    assert.deepEqual(
      [refused.status, refused.body],
      [403, "Request denied"],
      host,
    );
  }
  // HTTP/1.0 allows a request without a Host, which names no origin.
  const socket = connect(s.port, "127.0.0.1");
  socket.end("GET /api/session HTTP/1.0\r\n\r\n");
  let raw = "";
  for await (const chunk of socket) raw += String(chunk);
  assert.match(raw, /^HTTP\/1\.1 403 [^\r]*\r\n[\s\S]*\r\n\r\nRequest denied$/);
  const operator = browser(s.port, a);
  await operator.signIn(s.fixture.password);
  const { decision } = await s.ask();
  for (const origin of ["https://evil.example", b, "null"])
    assert.equal(
      (
        await operator.post(
          `${api}/decisions/${decision.id}/dismiss`,
          { commandId: randomUUID(), expectedRevision: decision.revision },
          origin,
        )
      ).status,
      403,
      origin,
    );
});

test("the credential setup names the origin the request came through", async (t) => {
  const s = await started(t, [a, b]);
  for (const origin of s.web.origins) {
    const operator = browser(s.port, origin);
    await operator.signIn(s.fixture.password);
    const issued = await operator.post(`${api}/credentials`, {
      name: `via ${origin}`,
      scope: "read-write",
    });
    assert.equal(issued.status, 201, origin);
    const { setup } = JSON.parse(issued.body) as {
      setup: { claude: string; codex: string };
    };
    assert.ok(setup.claude.includes(`--url ${origin}`), setup.claude);
    assert.ok(setup.codex.includes(JSON.stringify(origin)), setup.codex);
  }
});

test("the served origins add both loopback origins once and refuse two sharing a host", async (t) => {
  assert.deepEqual(servedOrigins([], 80), [
    "http://127.0.0.1",
    "http://localhost",
  ]);
  assert.deepEqual(servedOrigins([a, a, "http://localhost:8788"], 8788), [
    a,
    "http://localhost:8788",
    "http://127.0.0.1:8788",
  ]);
  for (const listed of [["https://localhost:8788"], ["https://127.0.0.1:8788"]])
    assert.throws(() => servedOrigins(listed, 8788), /share the host/);
  for (const invalid of [
    "http://a.example.net",
    `${a}/`,
    "https://A.example.net",
  ])
    assert.throws(() => servedOrigins([invalid], 8788), /Invalid origin/);
  const fixture = await createFixture(t);
  await assert.rejects(
    fixture.startWeb(0, ["http://localhost:9000", "https://localhost:9000"]),
    /share the host localhost:9000/,
  );
});

test("origins sharing a hostname on different ports get their own cookie names, so both stay signed in", async (t) => {
  const box = "https://box.example.net";
  const boxAlt = "https://box.example.net:8443";
  const localTls = "https://localhost:9443";
  const s = await started(t, [box, boxAlt, localTls]);
  const names = new Map([
    [box, "cab_assistant_session_443"],
    [boxAlt, "cab_assistant_session_8443"],
    [localTls, "cab_assistant_session_9443"],
    [`http://localhost:${s.port}`, `cab_assistant_session_${s.port}`],
    [`http://127.0.0.1:${s.port}`, "cab_assistant_session"],
  ]);
  const signedIn = new Map<string, string>();
  for (const [origin, name] of names) {
    const operator = browser(s.port, origin);
    await operator.signIn(s.fixture.password);
    assert.equal(operator.cookie.split("=")[0], name, origin);
    signedIn.set(origin, operator.cookie);
  }
  // A browser sends every cookie for the hostname, whichever port it asks.
  const jar = [...signedIn.values()].join("; ");
  for (const origin of names.keys())
    assert.equal(
      (
        await call(s.port, new URL(origin).host, "GET", `${api}/today`, {
          cookie: jar,
        })
      ).status,
      200,
      origin,
    );
});
