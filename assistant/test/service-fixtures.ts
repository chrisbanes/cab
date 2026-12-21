import { type ChildProcess, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  const { port } = server.address() as { port: number };
  await new Promise((done) => server.close(done));
  return port;
}

/** Whether this host has an IPv6 loopback to listen on. */
export async function hasIpv6Loopback(): Promise<boolean> {
  const server = createServer();
  return new Promise((done) => {
    server.once("error", () => done(false));
    server.listen(0, "::1", () => server.close(() => done(true)));
  });
}

export const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/**
 * Writes a build of the fixture package. It serves `/api/session` and holds `service.lock`;
 * `fails` exits at start instead, `lockless` serves without taking the lock, and `ipv6` also
 * serves on `[::1]`, as versions since #2252 do; the others serve on 127.0.0.1 only.
 */
export async function writeBuild(
  root: string,
  version: string,
  mode?: "fails" | "lockless" | "ipv6",
) {
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      name: "@chrisbanes/cab",
      version,
      dependencies: { dep: "1.0.0" },
    }),
  );
  await mkdir(join(root, "dist", "assistant", "server"), { recursive: true });
  await writeFile(
    join(root, "dist", "assistant", "server", "cli.js"),
    `import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
const args = process.argv.slice(2);
const get = (name) => args[args.indexOf(name) + 1];
if (${mode === "fails"}) {
  console.error("fixture ${version} refuses to start");
  process.exit(1);
}
if (${mode !== "lockless"}) {
  const lock = new DatabaseSync(join(get("--data-dir"), "service.lock"));
  lock.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");
  globalThis.lock = lock;
}
const handler = (request, response) => {
  // Like serve, which picks its origin by Host and accepts only 127.0.0.1 and localhost.
  if (!/^(127\\.0\\.0\\.1|localhost):/.test(request.headers.host ?? "")) {
    response.statusCode = 403;
    return response.end("Request denied");
  }
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({ version: ${JSON.stringify(version)} }));
};
const servers = [createServer(handler).listen(Number(get("--port")), "127.0.0.1")];
if (${mode === "ipv6"})
  servers.push(createServer(handler).listen(Number(get("--port")), "::1"));
process.on("SIGTERM", () =>
  Promise.all(servers.map((server) => new Promise((done) => server.close(done)))).then(() =>
    process.exit(0),
  ),
);
`,
  );
}

/**
 * An installed fixture package at version 1.0.0, a stand-in Node binary, and a data
 * directory with a password, all in a temporary directory removed after the test.
 */
export async function servicePackage(t: TestContext) {
  const temp = await mkdtemp(join(tmpdir(), "cab-service-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const packageRoot = join(temp, "lib", "node_modules", "@chrisbanes", "cab");
  await mkdir(join(packageRoot, "node_modules", "dep"), { recursive: true });
  await writeFile(
    join(packageRoot, "node_modules", "dep", "package.json"),
    '{"name":"dep","version":"1.0.0"}',
  );
  await writeBuild(packageRoot, "1.0.0");
  // A small stand-in for the Node binary, so staging does not copy the real one each time.
  const node = join(temp, "node");
  await writeFile(node, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
  await chmod(node, 0o755);
  const dataDir = join(temp, "data");
  await mkdir(dataDir);
  await writeFile(join(dataDir, "auth.json"), "{}", { mode: 0o600 });
  return { temp, packageRoot, node, dataDir };
}

export function spawnIdle(t: TestContext): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  t.after(() => {
    child.kill("SIGKILL");
  });
  return child;
}
