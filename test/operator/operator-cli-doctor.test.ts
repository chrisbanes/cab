import { seedLegacyCommand } from "../fixtures/legacy-harness-configuration.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readinessSchema } from "../../src/operator/readiness.js";
import { fakeServer, harness } from "../fixtures/cli-harness.js";
import { startCliService } from "../fixtures/operator-cli.js";
import { tmpdir } from "../fixtures/temp.js";

const CANARY = "doctor-canary-token-7742";

async function loggedIn(
  t: Parameters<typeof harness>[0],
  origin: string,
  token: string,
) {
  const h = harness(t);
  const login = await h.run([
    "auth",
    "login",
    "--connection",
    "home",
    "--url",
    origin,
    "--token-file",
    h.tokenFile(token),
  ]);
  assert.equal(login.code, 0, login.err);
  return h;
}

test("doctor reports the service's readiness checks, equal to the API read and without secrets", async (t) => {
  const s = await startCliService(t, {
    service: { runtimeHarnesses: ["codex", "claude"] },
  });
  const root = mkdtempSync(join(tmpdir(), "cab-doctor-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tokenPath = join(root, "claude-token");
  writeFileSync(tokenPath, `${CANARY}\n`);
  chmodSync(tokenPath, 0o644);
  seedLegacyCommand(s.f.service.domain(), {
    type: "claude-token.configure",
    key: randomUUID(),
    actor: "operator",
    credentialRef: `file:${tokenPath}`,
  });
  const read = await s.issue("read", "doctor");
  const h = await loggedIn(t, s.origin, read.token);

  const json = await h.run(["doctor", "--output", "json"]);
  assert.equal(json.code, 0, json.err);
  const envelope = json.json();
  assert.equal(envelope.schema, "cab.cli/v1");
  const api = readinessSchema.parse(
    await (await s.bearer(read.token, "/api/operator/readiness")).json(),
  );
  assert.deepEqual(envelope.data, api.data);
  const claude = envelope.data.checks.find(
    (c: { id: string }) => c.id === "claude-token",
  );
  assert.equal(claude.status, "fail");
  assert.equal(
    claude.reason,
    "Claude native subscription login is unavailable",
  );

  const human = await h.run(["doctor"]);
  assert.equal(human.code, 0, "a failing check does not fail the command");
  for (const check of api.data.checks)
    assert.ok(human.out.includes(check.label));
  assert.match(
    human.out,
    /Claude native login\s+Fail\s+Claude native subscription login is unavailable/,
  );
  assert.match(
    human.out,
    /Fix Claude native login: Sign in to Claude Code as the service user/,
  );
  assert.match(human.out, /GitHub discovery\s+Not configured/);
  assert.match(human.out, /GitLab credentials\s+Not configured/);
  assert.ok(api.data.checks.some((c) => c.status === "pass"));
  assert.ok(!human.out.includes("(unavailable)"), "a pass has no reason");

  const everything = [json.out, json.err, human.out, human.err].join("\n");
  for (const secret of [CANARY, tokenPath, root, s.f.directory])
    assert.ok(!everything.includes(secret), secret);
  // With no runtime enabled the first row fails with its Settings fix.
  for (const harness of ["codex", "claude"] as const)
    await s.f.service.configureRuntime({
      key: randomUUID(),
      harness,
      enabled: false,
    });
  const none = await h.run(["doctor"]);
  assert.match(
    none.out,
    /An execution runtime is enabled\s+Fail\s+No execution runtime is enabled/,
  );
  assert.match(
    none.out,
    /Fix An execution runtime is enabled: Enable a runtime in Settings → Runtime/,
  );
  assert.match(none.out, /Codex login\s+Not configured\s+Disabled in Settings/);
});

test("doctor warns when GITLAB_TOKEN overrides a configured glab login", async (t) => {
  const previous = process.env.GITLAB_TOKEN;
  t.after(() => {
    if (previous === undefined) delete process.env.GITLAB_TOKEN;
    else process.env.GITLAB_TOKEN = previous;
  });
  process.env.GITLAB_TOKEN = "glpat-doctor-override-canary";
  const s = await startCliService(t);
  s.f.service.domain().execute({
    type: "code-host-credential.configure",
    key: randomUUID(),
    actor: "operator",
    codeHost: "gitlab",
    host: "gitlab.example.com",
    credentialRef: "glab:gitlab.example.com",
  });
  const h = await loggedIn(
    t,
    s.origin,
    (await s.issue("read", "doctor")).token,
  );
  const human = await h.run(["doctor"]);
  assert.equal(human.code, 0, human.err);
  assert.match(
    human.out,
    /GitLab credentials\s+Fail\s+A glab login is overridden by GITLAB_TOKEN in the service environment/,
  );
  assert.match(human.out, /Fix GitLab credentials: Unset GITLAB_TOKEN/);
  assert.ok(!human.out.includes("glpat-doctor-override-canary"));
});

test("doctor exits 5 when the service is unavailable and takes no arguments", async (t) => {
  const identity = {
    apiVersion: 1,
    capabilities: ["cli.identity", "diagnostics.read"],
    service: {
      installationId: randomUUID(),
      origin: "https://ensemble.example",
    },
    credential: {
      id: randomUUID(),
      name: "fake",
      scope: "read",
      createdAt: 1,
      expiresAt: Date.now() + 86_400_000,
    },
  };
  const fake = await fakeServer(t, (request, response) => {
    if (request.url?.startsWith("/api/operator/cli"))
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(identity));
    else response.writeHead(503).end();
  });
  // Any well-formed token logs in; only the identity request reaches the fake.
  const s = await startCliService(t);
  const h = await loggedIn(t, fake.origin, (await s.issue("read")).token);
  const down = await h.run(["doctor", "--output", "json"]);
  assert.equal(down.code, 5);
  assert.equal(down.json().error.code, "unavailable");
  const extra = await h.run(["doctor", "extra"]);
  assert.equal(extra.code, 2);
});

/**
 * A temporary HOME, with an install record under the default state directory when asked: a
 * LaunchDaemon record as an earlier release wrote it, or a LaunchAgent's.
 */
function daemonHome(
  t: Parameters<typeof harness>[0],
  mode: "daemon" | "agent" | null,
) {
  const home = mkdtempSync(join(tmpdir(), "cab-doctor-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  if (mode) {
    const launchd = join(
      home,
      "Library",
      "Application Support",
      "cab",
      "launchd",
    );
    mkdirSync(launchd, { recursive: true });
    writeFileSync(
      join(launchd, "local.cab.service.json"),
      JSON.stringify({
        schema: "cab.service/v1",
        mode,
        label: "local.cab.service",
        version: "0.1.0",
        plistSha256: "0".repeat(64),
        configuration: {
          label: "local.cab.service",
          nodePath: "/n",
          cliPath: "/c",
          dataDirectory: "/d",
          authFile: "/a",
          origin: "http://127.0.0.1:8787",
          port: 8787,
          stdoutPath: "/o",
          stderrPath: "/e",
          ...(mode === "daemon" ? { userName: "operator", home } : {}),
        },
      }),
    );
  }
  return home;
}

test("doctor refuses a LaunchDaemon install from an earlier release with the steps that remove it", async (t) => {
  const s = await startCliService(t);
  const read = await s.issue("read", "doctor");
  const h = await loggedIn(t, s.origin, read.token);
  const env = {
    CAB_CLI_CONFIG_DIR: h.configDir,
    HOME: daemonHome(t, "daemon"),
  };
  const json = await h.run(["doctor", "--output", "json"], { env });
  assert.equal(json.code, 7, json.err);
  assert.equal(json.json().error.code, "unsupported-service");
  const { message } = json.json().error;
  assert.match(message, /LaunchDaemon install from an earlier release/);
  // The human form shows the same steps, with no doctor data.
  const human = await h.run(["doctor"], { env });
  assert.equal(human.code, 7, human.err);
  assert.equal(human.out, "");
  assert.match(human.err, /^Fix: Run those steps in order\.$/m);
  for (const step of [
    "sudo /bin/launchctl bootout system/local.cab.service",
    "sudo /bin/rm -f /Library/LaunchDaemons/local.cab.service.plist",
    "cab service uninstall",
    "cab service install",
  ]) {
    assert.ok(message.includes(step), step);
    assert.ok(human.err.includes(step), step);
  }
});

test("doctor reads readiness as usual without a LaunchDaemon record", async (t) => {
  const s = await startCliService(t);
  const read = await s.issue("read", "doctor");
  const h = await loggedIn(t, s.origin, read.token);
  const api = readinessSchema.parse(
    await (await s.bearer(read.token, "/api/operator/readiness")).json(),
  );
  for (const mode of ["agent", null] as const) {
    const result = await h.run(["doctor", "--output", "json"], {
      env: { CAB_CLI_CONFIG_DIR: h.configDir, HOME: daemonHome(t, mode) },
    });
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(result.json().data, api.data, String(mode));
  }
});
