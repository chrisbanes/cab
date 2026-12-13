import assert from "node:assert/strict";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("network settings default off and persist an explicit address", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cab-network-"));
  await chmod(directory, 0o700);
  try {
    const modulePath = "../../src/operator/network-access.js";
    const { readNetworkSettings, writeNetworkSettings } = await import(
      modulePath
    );
    const dataDir = join(directory, "data");
    assert.deepEqual(await readNetworkSettings(dataDir, 8787), {
      schema: "cab.operator-network/v1",
      lan: null,
    });
    const settings = {
      schema: "cab.operator-network/v1",
      lan: { address: "192.0.2.10" },
    };
    await writeNetworkSettings(dataDir, 8787, settings);
    assert.deepEqual(await readNetworkSettings(dataDir, 8787), settings);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("network settings reject unsafe addresses and noncanonical origins", async () => {
  const { validateNetworkSettings } = await import(
    "../../src/operator/network-access.js"
  );
  for (const address of [
    "0.0.0.0",
    "127.0.0.2",
    "224.1.2.3",
    "255.255.255.255",
    "1.2.3.999",
  ]) {
    assert.throws(
      () =>
        validateNetworkSettings(
          { schema: "cab.operator-network/v1", lan: { address } },
          8787,
        ),
      address,
    );
  }
  for (const origin of [
    "http://[::1]:8787",
    "https://192.0.2.10:8787",
    "http://192.0.2.11:8787",
    "http://example.test:8788",
    "http://example.test:8787/path",
  ]) {
    assert.throws(
      () =>
        validateNetworkSettings(
          {
            schema: "cab.operator-network/v1",
            lan: { address: "192.0.2.10", origin },
          },
          8787,
        ),
      origin,
    );
  }
  assert.doesNotThrow(() =>
    validateNetworkSettings(
      {
        schema: "cab.operator-network/v1",
        lan: { address: "192.0.2.10", origin: "http://example.test:8787" },
      },
      8787,
    ),
  );
});

test("settings reject malformed, oversized and unsafe files and permit off recovery", async () => {
  const { chmod, link, symlink, unlink, writeFile } = await import(
    "node:fs/promises"
  );
  const { readNetworkSettings, writeNetworkSettings, networkSettingsPath } =
    await import("../../src/operator/network-access.js");
  const directory = await mkdtemp(join(tmpdir(), "cab-network-safety-"));
  await chmod(directory, 0o700);
  const data = join(directory, "data");
  const path = networkSettingsPath(data);
  const off = { schema: "cab.operator-network/v1", lan: null };
  try {
    await writeFile(path, "{bad", { mode: 0o600 });
    await assert.rejects(readNetworkSettings(data, 8787));
    await writeNetworkSettings(data, 8787, off);
    assert.deepEqual(await readNetworkSettings(data, 8787), off);
    await writeFile(path, "x".repeat(4097));
    await assert.rejects(readNetworkSettings(data, 8787));
    await unlink(path);
    await writeFile(path, JSON.stringify(off), { mode: 0o644 });
    await assert.rejects(readNetworkSettings(data, 8787));
    await assert.rejects(writeNetworkSettings(data, 8787, off));
    await chmod(path, 0o600);
    const linked = join(directory, "linked");
    await link(path, linked);
    await assert.rejects(readNetworkSettings(data, 8787));
    await assert.rejects(writeNetworkSettings(data, 8787, off));
    await unlink(linked);
    await unlink(path);
    await symlink(join(directory, "absent"), path);
    await assert.rejects(readNetworkSettings(data, 8787));
    await assert.rejects(writeNetworkSettings(data, 8787, off));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("write failures preserve the prior file before rename and report uncertainty after it", async (t) => {
  const { open } = await import("node:fs/promises");
  const { readNetworkSettings, writeNetworkSettings } = await import(
    "../../src/operator/network-access.js"
  );
  const directory = await mkdtemp(join(tmpdir(), "cab-network-sync-"));
  await chmod(directory, 0o700);
  const data = join(directory, "data");
  const off = { schema: "cab.operator-network/v1", lan: null };
  const enabled = {
    schema: "cab.operator-network/v1",
    lan: { address: "192.0.2.10" },
  };
  try {
    await writeNetworkSettings(data, 8787, off);
    const handle = await open(join(directory, "probe"), "w", 0o600);
    const prototype = Object.getPrototypeOf(handle) as {
      sync(): Promise<void>;
    };
    const sync = prototype.sync;
    await handle.close();
    let calls = 0;
    const mocked = t.mock.method(
      prototype,
      "sync",
      async function (this: { sync(): Promise<void> }) {
        calls++;
        if (calls === 1) throw new Error("fixture file sync failure");
        await sync.call(this);
      },
    );
    await assert.rejects(
      writeNetworkSettings(data, 8787, enabled),
      /fixture file sync failure/,
    );
    mocked.mock.restore();
    assert.deepEqual(await readNetworkSettings(data, 8787), off);
    calls = 0;
    const later = t.mock.method(
      prototype,
      "sync",
      async function (this: { sync(): Promise<void> }) {
        calls++;
        if (calls === 2) throw new Error("fixture directory sync failure");
        await sync.call(this);
      },
    );
    await assert.rejects(
      writeNetworkSettings(data, 8787, enabled),
      /persistence is uncertain/,
    );
    later.mock.restore();
    assert.deepEqual(await readNetworkSettings(data, 8787), enabled);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("settings refuse unknown fields and substituted parent paths", async () => {
  const { mkdir, symlink, writeFile } = await import("node:fs/promises");
  const { readNetworkSettings, writeNetworkSettings } = await import(
    "../../src/operator/network-access.js"
  );
  const root = await mkdtemp(join(tmpdir(), "cab-network-parent-"));
  await chmod(root, 0o700);
  const real = join(root, "real");
  const alias = join(root, "alias");
  const data = join(real, "data");
  const off = { schema: "cab.operator-network/v1", lan: null };
  try {
    await mkdir(real, { mode: 0o700 });
    await writeFile(
      `${data}.operator-network.json`,
      JSON.stringify({ ...off, extra: true }),
      { mode: 0o600 },
    );
    await assert.rejects(readNetworkSettings(data, 8787));
    await symlink(real, alias);
    await assert.rejects(readNetworkSettings(join(alias, "data"), 8787));
    await assert.rejects(writeNetworkSettings(join(alias, "data"), 8787, off));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("LAN settings reject port 80 while disabled settings retain existing behavior", async () => {
  const { validateNetworkSettings } = await import(
    "../../src/operator/network-access.js"
  );
  assert.throws(
    () =>
      validateNetworkSettings(
        { schema: "cab.operator-network/v1", lan: { address: "192.0.2.10" } },
        80,
      ),
    /LAN access does not support port 80/,
  );
  assert.doesNotThrow(() =>
    validateNetworkSettings(
      { schema: "cab.operator-network/v1", lan: null },
      80,
    ),
  );
});

test("a canonical absolute DNS hostname is accepted", async () => {
  const { validateNetworkSettings } = await import(
    "../../src/operator/network-access.js"
  );
  assert.doesNotThrow(() =>
    validateNetworkSettings(
      {
        schema: "cab.operator-network/v1",
        lan: { address: "192.0.2.10", origin: "http://example.test.:8787" },
      },
      8787,
    ),
  );
});

test("readback failure after rename reports uncertain persistence", async (t) => {
  const { open } = await import("node:fs/promises");
  const { readNetworkSettings, writeNetworkSettings } = await import(
    "../../src/operator/network-access.js"
  );
  const directory = await mkdtemp(join(tmpdir(), "cab-network-readback-"));
  await chmod(directory, 0o700);
  const data = join(directory, "data");
  const off = { schema: "cab.operator-network/v1", lan: null };
  const enabled = {
    schema: "cab.operator-network/v1",
    lan: { address: "192.0.2.10" },
  };
  try {
    await writeNetworkSettings(data, 8787, off);
    const handle = await open(join(directory, "probe"), "w", 0o600);
    const prototype = Object.getPrototypeOf(handle) as typeof handle;
    const sync = prototype.sync;
    const read = prototype.read;
    await handle.close();
    let syncs = 0;
    const syncMock = t.mock.method(
      prototype,
      "sync",
      async function (this: typeof handle) {
        await sync.call(this);
        syncs++;
      },
    );
    const readMock = t.mock.method(
      prototype,
      "read",
      async function (this: typeof handle, ...args: Parameters<typeof read>) {
        if (syncs >= 2) throw new Error("fixture readback failure");
        return read.apply(this, args);
      },
    );
    await assert.rejects(
      writeNetworkSettings(data, 8787, enabled),
      /persistence is uncertain/,
    );
    syncMock.mock.restore();
    readMock.mock.restore();
    assert.deepEqual(await readNetworkSettings(data, 8787), enabled);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("settings refuse a file whose opened descriptor belongs to another owner", async (t) => {
  const { open } = await import("node:fs/promises");
  const { readNetworkSettings, writeNetworkSettings } = await import(
    "../../src/operator/network-access.js"
  );
  const directory = await mkdtemp(join(tmpdir(), "cab-network-owner-"));
  await chmod(directory, 0o700);
  const data = join(directory, "data");
  try {
    await writeNetworkSettings(data, 8787, {
      schema: "cab.operator-network/v1",
      lan: null,
    });
    const handle = await open(join(directory, "probe"), "w", 0o600);
    const prototype = Object.getPrototypeOf(handle) as typeof handle;
    const stat = prototype.stat;
    await handle.close();
    const mock = t.mock.method(
      prototype,
      "stat",
      async function (this: typeof handle, ...args: Parameters<typeof stat>) {
        const result = await stat.apply(this, args);
        Object.defineProperty(result, "uid", {
          value: (process.getuid?.() ?? 0) + 1,
        });
        return result;
      },
    );
    await assert.rejects(
      readNetworkSettings(data, 8787),
      /Unsafe operator network settings/,
    );
    mock.mock.restore();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("install network change restores exact prior bytes and removes its own new file", async () => {
  const { chmod, mkdtemp, readFile, rm, writeFile } = await import(
    "node:fs/promises"
  );
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const modulePath = "../../src/operator/network-access.js";
  const { updateNetworkSettingsForInstall, networkSettingsPath } = await import(
    modulePath
  );
  const dir = await mkdtemp(join(tmpdir(), "cab-network-install-"));
  await chmod(dir, 0o700);
  const data = join(dir, "data");
  const path = networkSettingsPath(data);
  const off = { schema: "cab.operator-network/v1", lan: null };
  try {
    const rollbackNew = await updateNetworkSettingsForInstall(data, 8787, off);
    await rollbackNew();
    await assert.rejects(readFile(path));
    const raw = '{  "schema" : "cab.operator-network/v1", "lan" : null }\n';
    await writeFile(path, raw, { mode: 0o600 });
    const rollbackExisting = await updateNetworkSettingsForInstall(
      data,
      8787,
      off,
    );
    await rollbackExisting();
    assert.equal(await readFile(path, "utf8"), raw);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("install rollback preserves malformed bytes and refuses a replaced sidecar", async () => {
  const { chmod, mkdtemp, readFile, rename, rm, writeFile } = await import(
    "node:fs/promises"
  );
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { updateNetworkSettingsForInstall, networkSettingsPath } = await import(
    "../../src/operator/network-access.js"
  );
  const dir = await mkdtemp(join(tmpdir(), "cab-network-rollback-"));
  await chmod(dir, 0o700);
  const data = join(dir, "data");
  const path = networkSettingsPath(data);
  const off = { schema: "cab.operator-network/v1", lan: null };
  try {
    const malformed = Buffer.from([0x7b, 0xff, 0x7d]);
    await writeFile(path, malformed, { mode: 0o600 });
    const restore = await updateNetworkSettingsForInstall(data, 8787, off);
    await restore();
    assert.deepEqual(await readFile(path), malformed);
    const rollback = await updateNetworkSettingsForInstall(data, 8787, off);
    const replacement = Buffer.from("replacement");
    await writeFile(join(dir, "replacement"), replacement, { mode: 0o600 });
    await rename(join(dir, "replacement"), path);
    await assert.rejects(rollback(), /rollback refused/);
    assert.deepEqual(await readFile(path), replacement);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("install readback refuses an identical replacement before creating a rollback handle", async (t) => {
  const { open, readFile, rename, stat, writeFile } = await import(
    "node:fs/promises"
  );
  const { updateNetworkSettingsForInstall, networkSettingsPath } = await import(
    "../../src/operator/network-access.js"
  );
  const directory = await mkdtemp(join(tmpdir(), "cab-network-readback-"));
  await chmod(directory, 0o700);
  const data = join(directory, "data");
  const path = networkSettingsPath(data);
  try {
    const handle = await open(join(directory, "probe"), "w", 0o600);
    const prototype = Object.getPrototypeOf(handle) as typeof handle;
    const sync = prototype.sync;
    await handle.close();
    let syncs = 0;
    let replacementBytes: Buffer | undefined;
    let replacementInode: number | undefined;
    const mock = t.mock.method(
      prototype,
      "sync",
      async function (this: typeof handle) {
        await sync.call(this);
        if (++syncs !== 2) return;
        replacementBytes = await readFile(path);
        const original = await stat(path);
        const replacement = join(directory, "replacement");
        await writeFile(replacement, replacementBytes, { mode: 0o600 });
        await rename(replacement, path);
        replacementInode = (await stat(path)).ino;
        assert.notEqual(replacementInode, original.ino);
      },
    );
    await assert.rejects(
      updateNetworkSettingsForInstall(data, 8787, {
        schema: "cab.operator-network/v1",
        lan: null,
      }),
      /persistence is uncertain/,
    );
    mock.mock.restore();
    assert.ok(replacementBytes);
    assert.deepEqual(await readFile(path), replacementBytes);
    assert.equal((await stat(path)).ino, replacementInode);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rollback of a newly created sidecar refuses to remove a concurrent replacement", async () => {
  const { chmod, mkdtemp, readFile, rename, rm, writeFile } = await import(
    "node:fs/promises"
  );
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { updateNetworkSettingsForInstall, networkSettingsPath } = await import(
    "../../src/operator/network-access.js"
  );
  const directory = await mkdtemp(join(tmpdir(), "cab-network-new-rollback-"));
  await chmod(directory, 0o700);
  const data = join(directory, "data");
  const path = networkSettingsPath(data);
  try {
    const rollback = await updateNetworkSettingsForInstall(data, 8787, {
      schema: "cab.operator-network/v1",
      lan: null,
    });
    const replacement = join(directory, "replacement");
    await writeFile(replacement, "other", { mode: 0o600 });
    await rename(replacement, path);
    await assert.rejects(rollback(), /rollback refused/);
    assert.equal(await readFile(path, "utf8"), "other");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("origin sets are strict and legacy resolution never expands access", async () => {
  const { validateNetworkSettings, lanOrigins } = await import(
    "../../src/operator/network-access.js"
  );
  const address = "192.0.2.10";
  const ip = `http://${address}:8787`;
  const host = "http://cab.test:8787";
  const validate = (lan: unknown, port = 8787) =>
    validateNetworkSettings({ schema: "cab.operator-network/v1", lan }, port)
      .lan;
  for (const lan of [
    { address },
    { address, origin: host },
    { address, origins: [host] },
    { address, origins: [ip, host, "http://other.test.:8787"] },
  ]) {
    assert.deepEqual(validate(lan), lan);
  }
  assert.deepEqual(lanOrigins(validate({ address }), 8787), [ip]);
  assert.deepEqual(lanOrigins(validate({ address, origin: host }), 8787), [
    host,
  ]);
  assert.deepEqual(lanOrigins(validate({ address, origins: [host] }), 8787), [
    host,
  ]);
  assert.deepEqual(lanOrigins(validate(null), 8787), []);
  assert.deepEqual(lanOrigins(validate({ address }, 0), 1234), [
    `http://${address}:1234`,
  ]);
  for (const origins of [
    [],
    null,
    host,
    [1],
    [host, host],
    [""],
    ["HTTP://cab.test:8787"],
    ["http://CAB.test:8787"],
    [host + "/"],
    [host + "?x"],
    [host + "#x"],
    ["http://user:pass@cab.test:8787"],
    ["https://cab.test:8787"],
    ["http://[::1]:8787"],
    ["http://192.0.2.11:8787"],
    ["http://cab.test:8788"],
  ]) {
    assert.throws(
      () => validate({ address, origins }),
      JSON.stringify(origins),
    );
  }
  assert.throws(() => validate({ address, origins: [host], origin: host }));
  assert.throws(() => validate({ address, origins: [host], extra: true }));
  assert.throws(() => validate({ address, origins: [host] }, 0));
  assert.throws(() => validate({ address, origins: ["http://cab.test"] }, 80));
});

test("sets round-trip without rewriting legacy bytes and oversized writes preserve the file", async () => {
  const { readFile, writeFile } = await import("node:fs/promises");
  const {
    readNetworkSettings,
    writeNetworkSettings,
    updateNetworkSettingsForInstall,
    networkSettingsPath,
  } = await import("../../src/operator/network-access.js");
  const directory = await mkdtemp(join(tmpdir(), "cab-network-set-"));
  await chmod(directory, 0o700);
  const data = join(directory, "data");
  const path = networkSettingsPath(data);
  const legacy =
    '{ "schema": "cab.operator-network/v1", "lan": {"address":"192.0.2.10", "origin":"http://old.test:8787"} }\n';
  const settings = {
    schema: "cab.operator-network/v1",
    lan: {
      address: "192.0.2.10",
      origins: ["http://cab.test:8787", "http://other.test:8787"],
    },
  };
  try {
    await writeFile(path, legacy, { mode: 0o600 });
    await readNetworkSettings(data, 8787);
    assert.equal(await readFile(path, "utf8"), legacy);
    const rollback = await updateNetworkSettingsForInstall(
      data,
      8787,
      settings,
    );
    assert.deepEqual(await readNetworkSettings(data, 8787), settings);
    await rollback();
    assert.equal(await readFile(path, "utf8"), legacy);
    const oversized = {
      ...settings,
      lan: {
        ...settings.lan,
        origins: Array.from(
          { length: 200 },
          (_, n) => `http://hostname-${n}.test:8787`,
        ),
      },
    };
    for (const write of [
      writeNetworkSettings,
      updateNetworkSettingsForInstall,
    ]) {
      await assert.rejects(write(data, 8787, oversized), /4096/);
      assert.equal(await readFile(path, "utf8"), legacy);
    }
    const refused = await updateNetworkSettingsForInstall(data, 8787, settings);
    await writeNetworkSettings(data, 8787, { ...settings, lan: null });
    await assert.rejects(refused(), /rollback refused/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("wildcard LAN settings require hostname origins and keep existing refusals", async () => {
  const { validateNetworkSettings, lanOrigins } = await import(
    "../../src/operator/network-access.js"
  );
  const address = "0.0.0.0";
  const host = "http://cab.local:8787";
  const validate = (lan: unknown, port = 8787) =>
    validateNetworkSettings({ schema: "cab.operator-network/v1", lan }, port);
  assert.deepEqual(lanOrigins(validate({ address, origin: host }).lan, 8787), [
    host,
  ]);
  assert.deepEqual(
    lanOrigins(
      validate({ address, origins: [host, "http://other.test:8787"] }).lan,
      8787,
    ),
    [host, "http://other.test:8787"],
  );
  // Without a configured origin no IP origin is synthesised.
  assert.deepEqual(lanOrigins({ address }, 8787), []);
  for (const [lan, error, port] of [
    [{ address }, /requires at least one hostname origin/],
    [{ address, origin: "http://192.0.2.10:8787" }, /only hostname origins/],
    [{ address, origins: [host, "http://0.0.0.0:8787"] }, /only hostname/],
    [{ address, origin: "http://[::1]:8787" }, /only hostname origins/],
    [{ address, origin: "http://cab.local" }, /port 80/, 80],
    [{ address, origins: [host, host] }, /Duplicate/],
    [{ address, origin: host, origins: [host] }, /Conflicting/],
    [{ address, origin: "http://cab.local:8788" }, /Invalid .* origin/],
  ] as const) {
    assert.throws(() => validate(lan, port), error, JSON.stringify(lan));
  }
});
