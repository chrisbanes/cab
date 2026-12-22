import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { connect, createServer, type Server } from "node:net";
import { test } from "node:test";
import { servedOrigins } from "../server/auth.js";
import { AssistantHttp } from "../server/http.js";
import { createFixture } from "./fixtures.js";

const api = "/api/assistant/v1";
const a = "https://a.example.net";
const b = "https://b.example.net";

type Reply = { status: number; cookie?: string; secure: boolean; body: string };

/** A loopback port, on 127.0.0.1 unless an address is given. */
type Listener = number | { address: string; port: number };

/** A request to the loopback port carrying `host` as its Host header. */
function call(
  at: Listener,
  host: string,
  method: "GET" | "POST",
  path: string,
  headers: Record<string, string | string[]> = {},
  body?: unknown,
): Promise<Reply> {
  const { address, port } =
    typeof at === "number" ? { address: "127.0.0.1", port: at } : at;
  return new Promise((resolve, reject) => {
    const sent = request(
      { host: address, port, method, path, headers: { host, ...headers } },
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

/**
 * A browser at `origin`, reaching the server on loopback `port`: directly, or through a proxy
 * that sends `proxy.host` as Host and the browser's own host as X-Forwarded-Host.
 */
function browser(port: Listener, origin: string, proxy?: { host: string }) {
  const host = proxy?.host ?? new URL(origin).host;
  const forwarded: Record<string, string> = proxy
    ? { "x-forwarded-host": new URL(origin).host }
    : {};
  let cookie = "";
  let csrf = "";
  const post = (path: string, body: unknown, from = origin) =>
    call(
      port,
      host,
      "POST",
      path,
      {
        ...forwarded,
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
      const session = await call(port, host, "GET", "/api/session", forwarded);
      cookie = session.cookie ?? "";
      csrf = (JSON.parse(session.body) as { csrfToken: string }).csrfToken;
      const signedIn = await post("/api/login", { password });
      assert.equal(signedIn.status, 200, `${origin} sign-in`);
      cookie = signedIn.cookie ?? "";
      csrf = (JSON.parse(signedIn.body) as { csrfToken: string }).csrfToken;
      return signedIn;
    },
    get: (path: string) =>
      call(port, host, "GET", path, { ...forwarded, cookie }),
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

/** A server listening on `host`, or undefined when the host has no such address. */
async function listening(host: string, port = 0): Promise<Server | undefined> {
  const server = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, resolve);
    });
    return server;
  } catch {
    return undefined;
  }
}

/** Whether something accepts connections on `host:port`. */
function accepts(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, host);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

test("localhost reaching [::1] signs in, reads Today and answers as on 127.0.0.1", async (t) => {
  const probe = await listening("::1");
  if (!probe) return t.skip("this host has no IPv6 loopback");
  probe.close();
  const s = await started(t);
  const v6 = { address: "::1", port: s.port };
  const operator = browser(v6, `http://localhost:${s.port}`);
  await operator.signIn(s.fixture.password);
  const { decision } = await s.ask();
  assert.equal((await operator.get(`${api}/today`)).status, 200);
  assert.equal(
    (
      await operator.post(`${api}/decisions/${decision.id}/answer`, {
        commandId: randomUUID(),
        expectedRevision: decision.revision,
        answers: { answer: { optionIds: [], text: "Yes" } },
      })
    ).status,
    200,
  );
  // The same Host rules apply there: an unlisted one is refused.
  assert.equal(
    (await call(v6, "evil.example", "GET", "/api/session")).status,
    403,
  );
});

test("start refuses when another process holds [::1] on its port, leaving nothing on 127.0.0.1", async (t) => {
  const squatter = await listening("::1");
  if (!squatter) return t.skip("this host has no IPv6 loopback");
  t.after(() => squatter.close());
  const port = (squatter.address() as { port: number }).port;
  const fixture = await createFixture(t);
  await assert.rejects(
    fixture.startWeb(port),
    new RegExp(`\\[::1\\]:${port} \\(EADDRINUSE\\).*localhost session cookie`),
  );
  assert.equal(await accepts("127.0.0.1", port), false);
});

test("a host without IPv6 loopback serves on 127.0.0.1 alone", async (t) => {
  const fixture = await createFixture(t);
  // An address this host does not have fails to bind as an absent ::1 does.
  const http = await AssistantHttp.start(fixture.service, {
    port: 0,
    webDir: "/nonexistent",
    ipv6Loopback: "2001:db8::1",
  });
  t.after(() => http.close());
  const port = Number(new URL(http.origin).port);
  const session = await call(port, `localhost:${port}`, "GET", "/api/session");
  assert.equal(session.status, 200);
});

/** The Host values a proxy on this host sends when it rewrites Host to cab's loopback address. */
const proxyHosts = (port: number) => [`127.0.0.1:${port}`, `localhost:${port}`];

test("a proxy's loopback Host with a listed X-Forwarded-Host is served as that origin", async (t) => {
  const s = await started(t, [a, b]);
  for (const host of proxyHosts(s.port)) {
    const operator = browser(s.port, a, { host });
    const signedIn = await operator.signIn(s.fixture.password);
    assert.equal(signedIn.secure, true, host);
    assert.equal(operator.cookie.split("=")[0], "cab_assistant_session", host);
    const { decision } = await s.ask();
    assert.equal((await operator.get(`${api}/today`)).status, 200, host);
    const path = `${api}/decisions/${decision.id}/answer`;
    const answer = {
      commandId: randomUUID(),
      expectedRevision: decision.revision,
      answers: { answer: { optionIds: [], text: "Yes" } },
    };
    for (const other of [b, `http://${host}`, "https://evil.example"])
      assert.equal(
        (await operator.post(path, answer, other)).status,
        403,
        other,
      );
    const wrongToken = await call(
      s.port,
      host,
      "POST",
      path,
      {
        "x-forwarded-host": new URL(a).host,
        cookie: operator.cookie,
        origin: a,
        "x-csrf-token": "wrong",
        "content-type": "application/json",
      },
      answer,
    );
    assert.equal(wrongToken.status, 403, host);
    assert.equal((await operator.post(path, answer)).status, 200, host);
    const issued = await operator.post(`${api}/credentials`, {
      name: `proxied via ${host}`,
      scope: "read-write",
    });
    assert.equal(issued.status, 201, host);
    const { setup } = JSON.parse(issued.body) as { setup: { claude: string } };
    assert.ok(setup.claude.includes(`--url ${a}`), setup.claude);
  }
});

test("a session is the same through the proxy and at the listed Host", async (t) => {
  const s = await started(t, [a]);
  const [host] = proxyHosts(s.port);
  const proxied = browser(s.port, a, { host: host! });
  await proxied.signIn(s.fixture.password);
  assert.equal((await proxied.via(a).get(`${api}/today`)).status, 200);
  const direct = browser(s.port, a);
  await direct.signIn(s.fixture.password);
  const seen = await call(s.port, host!, "GET", `${api}/today`, {
    "x-forwarded-host": new URL(a).host,
    cookie: direct.cookie,
  });
  assert.equal(seen.status, 200);
});

test("an X-Forwarded-Host that does not name one listed origin leaves Host picking", async (t) => {
  const s = await started(t, [a]);
  const listed = new URL(a).host;
  for (const host of proxyHosts(s.port))
    for (const forwarded of [
      "evil.example",
      `127.0.0.1:${s.port}`,
      `localhost:${s.port}`,
      `${listed}, ${listed}`,
      [listed, listed],
      "",
      `${listed}:8443`,
      listed.toUpperCase(),
    ]) {
      const headers = { "x-forwarded-host": forwarded };
      const session = await call(s.port, host, "GET", "/api/session", headers);
      assert.equal(session.secure, false, String(forwarded));
      const refused = await call(
        s.port,
        host,
        "POST",
        "/api/login",
        {
          ...headers,
          cookie: session.cookie ?? "",
          origin: a,
          "x-csrf-token": (JSON.parse(session.body) as { csrfToken: string })
            .csrfToken,
          "content-type": "application/json",
        },
        { password: s.fixture.password },
      );
      assert.equal(refused.status, 403, `${host} ${String(forwarded)}`);
      const other = proxyHosts(s.port).find((name) => name !== host);
      if (forwarded !== other) continue;
      const own = await call(
        s.port,
        host,
        "POST",
        "/api/login",
        {
          ...headers,
          cookie: session.cookie ?? "",
          origin: `http://${host}`,
          "x-csrf-token": (JSON.parse(session.body) as { csrfToken: string })
            .csrfToken,
          "content-type": "application/json",
        },
        { password: s.fixture.password },
      );
      assert.equal(own.status, 200, `${host} ${forwarded}`);
    }
});

test("an X-Forwarded-Host naming a listed http loopback origin leaves Host picking", async (t) => {
  const listed = ["http://127.0.0.1:9", "http://localhost:9"];
  const s = await started(t, [a, ...listed]);
  for (const host of proxyHosts(s.port))
    for (const other of listed) {
      const headers = { "x-forwarded-host": new URL(other).host };
      const session = await call(s.port, host, "GET", "/api/session", headers);
      const signIn = (origin: string) =>
        call(
          s.port,
          host,
          "POST",
          "/api/login",
          {
            ...headers,
            cookie: session.cookie ?? "",
            origin,
            "x-csrf-token": (JSON.parse(session.body) as { csrfToken: string })
              .csrfToken,
            "content-type": "application/json",
          },
          { password: s.fixture.password },
        );
      assert.equal((await signIn(other)).status, 403, `${host} ${other}`);
      const own = await signIn(`http://${host}`);
      assert.equal(own.status, 200, `${host} ${other}`);
      assert.equal(own.secure, false, `${host} ${other}`);
    }
});

test("a listed Host is not overridden by an X-Forwarded-Host naming another", async (t) => {
  const s = await started(t, [a, b]);
  const headers = { "x-forwarded-host": new URL(b).host };
  const session = await call(
    s.port,
    new URL(a).host,
    "GET",
    "/api/session",
    headers,
  );
  const signIn = (origin: string) =>
    call(
      s.port,
      new URL(a).host,
      "POST",
      "/api/login",
      {
        ...headers,
        cookie: session.cookie ?? "",
        origin,
        "x-csrf-token": (JSON.parse(session.body) as { csrfToken: string })
          .csrfToken,
        "content-type": "application/json",
      },
      { password: s.fixture.password },
    );
  assert.equal((await signIn(b)).status, 403);
  assert.equal((await signIn(a)).status, 200);
});

test("X-Forwarded-Host rescues no unknown Host and does nothing without a listed origin", async (t) => {
  const s = await started(t, [a]);
  const refused = await call(s.port, "evil.example", "GET", "/api/session", {
    "x-forwarded-host": new URL(a).host,
  });
  assert.deepEqual([refused.status, refused.body], [403, "Request denied"]);

  const plain = await started(t);
  for (const host of proxyHosts(plain.port)) {
    const session = await call(plain.port, host, "GET", "/api/session", {
      "x-forwarded-host": new URL(a).host,
    });
    assert.equal(session.status, 200, host);
    assert.equal(session.secure, false, host);
  }
});
