import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { openDatabase } from "../server/db.js";
import {
  formatWatchFile,
  hostTimeZone,
  missingDomains,
  parseWatchFile,
  watchFileLimit,
} from "../server/watch-file.js";
import { exportWatch, importWatch } from "../server/watches.js";
import { readStarters } from "../server/watch-file.js";

const cli = fileURLToPath(new URL("../server/cli.js", import.meta.url));
const run = promisify(execFile);

const interval = `---
name: PR and review nudge
intervalMinutes: 30
requires: [gh]
---

Check my open PRs.
`;
const daily = `---
name: Morning brief
daily:
  time: "08:30"
  timeZone: Europe/London
---
Summarise my day.

Keep it short.
`;

/** The refusal `parseWatchFile` raises for `text`. */
function refusal(text: string): string {
  try {
    parseWatchFile(text);
  } catch (error) {
    return (error as Error).message;
  }
  return assert.fail("Expected the file to be refused");
}

async function database(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "cab-watch-file-"));
  const db = openDatabase(join(dir, "assistant.sqlite"));
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  return db;
}

test("a watch file's settings and instruction are read", () => {
  assert.deepEqual(parseWatchFile(interval), {
    name: "PR and review nudge",
    intervalMinutes: 30,
    instruction: "Check my open PRs.",
    requires: ["gh"],
  });
  assert.deepEqual(parseWatchFile(daily), {
    name: "Morning brief",
    daily: { time: "08:30", timeZone: "Europe/London" },
    instruction: "Summarise my day.\n\nKeep it short.",
  });
  assert.deepEqual(
    parseWatchFile(interval.replaceAll("\n", "\r\n")),
    parseWatchFile(interval),
  );
});

test("a watch file naming anything the format does not allow is refused, naming the field", () => {
  const withFront = (front: string, body = "Do it.") =>
    `---\nname: A\n${front}\n---\n${body}\n`;
  const cases: [string, string, RegExp][] = [
    ["unknown key", withFront("intervalMinutes: 30\nowner: me"), /owner/],
    ["no schedule", withFront(""), /intervalMinutes/],
    [
      "two schedules",
      withFront("intervalMinutes: 30\ndaily: {time: '08:30', timeZone: UTC}"),
      /not both/,
    ],
    [
      "unknown zone",
      withFront("daily: {time: '08:30', timeZone: Mars/Base}"),
      /daily\.timeZone/,
    ],
    [
      "requires not a list",
      withFront("intervalMinutes: 30\nrequires: gh"),
      /requires/,
    ],
    [
      "zone not text",
      withFront("daily: {time: '08:30', timeZone: 1}"),
      /daily\.timeZone/,
    ],
    [
      "domain with a scheme",
      withFront("intervalMinutes: 30\nallowedDomains: [https://github.com]"),
      /allowedDomains\.0: is not a host name/,
    ],
    [
      "wildcard domain",
      withFront(
        "intervalMinutes: 30\nallowedDomains: [github.com, '*.github.com']",
      ),
      /allowedDomains\.1: is not a host name/,
    ],
    [
      "domains not a list",
      withFront("intervalMinutes: 30\nallowedDomains: github.com"),
      /allowedDomains/,
    ],
    ["empty body", withFront("intervalMinutes: 30", "  "), /instruction/],
    [
      "duplicate key",
      withFront("intervalMinutes: 30\nintervalMinutes: 40"),
      /unique/i,
    ],
    [
      "custom tag",
      `---\nname: !!js/function "x"\nintervalMinutes: 30\n---\nDo it.\n`,
      /tag/i,
    ],
    [
      "alias",
      `---\nname: &n A\nintervalMinutes: 30\nrequires: [*n]\n---\nDo it.\n`,
      /alias/i,
    ],
  ];
  for (const [label, text, expected] of cases)
    assert.match(refusal(text), expected, label);
  for (const name of [
    '""',
    "|\n  one\n  two",
    `"${"x".repeat(121)}"`,
    '" padded "',
    "7",
  ])
    assert.match(
      refusal(`---\nname: ${name}\nintervalMinutes: 30\n---\nDo it.\n`),
      /name/,
      name,
    );
});

test("a daily watch file without a zone, or with local, runs in the host's zone", () => {
  const withZone = (zone: string) =>
    `---\nname: A\ndaily:\n  time: "08:30"\n${zone}---\nDo it.\n`;
  const host = hostTimeZone();
  assert.equal(
    host,
    hostTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone),
  );
  for (const zone of ["", "  timeZone: local\n"])
    assert.deepEqual(parseWatchFile(withZone(zone)).daily, {
      time: "08:30",
      timeZone: host,
    });
  for (const explicit of ["UTC", "Europe/London", "America/Los_Angeles"])
    assert.equal(
      parseWatchFile(withZone(`  timeZone: ${explicit}\n`)).daily?.timeZone,
      explicit,
    );
  // A host that reports no zone Intl knows, or only an offset, runs in UTC.
  for (const reported of ["Mars/Base", "+01:00", ""])
    assert.equal(hostTimeZone(reported), "UTC", reported);
  assert.equal(hostTimeZone("Asia/Tokyo"), "Asia/Tokyo");
  // An export always names the zone it resolved to.
  assert.match(
    formatWatchFile(parseWatchFile(withZone(""))),
    new RegExp(`timeZone: ${host.replace("/", "\\/")}`),
  );
});

test("a watch file's allowedDomains are read and compared with config.json's", () => {
  const file = parseWatchFile(
    "---\nname: A\nintervalMinutes: 30\nallowedDomains: [api.github.com, github.com]\n---\nDo it.\n",
  );
  assert.deepEqual(file.allowedDomains, ["api.github.com", "github.com"]);
  assert.deepEqual(missingDomains(file, ["github.com"]), ["api.github.com"]);
  assert.deepEqual(missingDomains(file, ["github.com", "api.github.com"]), []);
  assert.deepEqual(missingDomains(parseWatchFile(interval), []), []);
});

test("a file without frontmatter or over the size limit is refused", () => {
  assert.match(refusal("Check my PRs.\n"), /---/);
  assert.match(refusal("---\nname: A\nintervalMinutes: 30\n"), /closing ---/);
  assert.match(
    refusal(`${interval}${"x".repeat(watchFileLimit)}`),
    /larger than 64 KiB/,
  );
});

test("an imported watch is paused by default, with its thread titled by the file's name", async (t) => {
  const db = await database(t);
  const now = Date.UTC(2026, 11, 15, 12, 0);
  const paused = importWatch(db, parseWatchFile(interval), {
    active: false,
    now,
  });
  const active = importWatch(db, parseWatchFile(daily), { active: true, now });
  const row = (id: string) =>
    db
      .prepare(
        "SELECT w.state, w.createdBy, w.revision, w.nextDueAt, t.title FROM watches w JOIN threads t ON t.id = w.homeThreadId WHERE w.id = ?",
      )
      .get(id);
  assert.deepEqual(
    { ...row(paused.watchId) },
    {
      state: "paused",
      createdBy: "operator",
      revision: 1,
      nextDueAt: now + 30 * 60_000,
      title: "PR and review nudge",
    },
  );
  assert.deepEqual(
    { ...row(active.watchId) },
    {
      state: "active",
      createdBy: "operator",
      revision: 1,
      // 08:30 in London is 08:30 UTC in December.
      nextDueAt: Date.UTC(2026, 11, 16, 8, 30),
      title: "Morning brief",
    },
  );
});

test("an exported watch reads back as the file it came from", async (t) => {
  const db = await database(t);
  const now = Date.now();
  const withDomains = interval.replace(
    "requires: [gh]",
    "requires: [gh]\nallowedDomains: [github.com]",
  );
  for (const text of [interval, daily, withDomains]) {
    const original = parseWatchFile(text);
    const first = importWatch(db, original, { active: false, now });
    const exported = exportWatch(db, first.watchId)!;
    const { requires: _, allowedDomains: __, ...expected } = original;
    assert.deepEqual(exported, expected);
    const again = parseWatchFile(formatWatchFile(exported));
    assert.deepEqual(again, expected);
    const second = importWatch(db, again, { active: false, now });
    assert.deepEqual(exportWatch(db, second.watchId), exported);
  }
  assert.equal(exportWatch(db, "missing"), undefined);
  const removed = importWatch(db, parseWatchFile(interval), {
    active: false,
    now,
  });
  db.prepare(
    "UPDATE watches SET state = 'removed', removedAt = 1 WHERE id = ?",
  ).run(removed.watchId);
  assert.equal(exportWatch(db, removed.watchId), undefined);
  assert.match(formatWatchFile(parseWatchFile(daily)), /time: "08:30"/);
});

test("the CLI imports a watch file and exports it again, refusing a bad one", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cab-watch-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "starter.md");
  await writeFile(file, interval);
  const cab = (...args: string[]) =>
    run(process.execPath, [cli, ...args, "--data-dir", join(dir, "data")]);
  const imported = await cab("watch", "import", file);
  assert.match(imported.stdout, /Imported watch [0-9a-f-]{36} \(paused\)\./);
  assert.match(imported.stdout, /Requires: gh/);
  const id = /watch ([0-9a-f-]{36})/.exec(imported.stdout)![1]!;
  const exported = await cab("watch", "export", id);
  assert.deepEqual(parseWatchFile(exported.stdout), {
    name: "PR and review nudge",
    intervalMinutes: 30,
    instruction: "Check my open PRs.",
  });
  await writeFile(file, interval.replace("30", "1"));
  await assert.rejects(cab("watch", "import", file), (error: unknown) => {
    const failed = error as { code: number; stderr: string };
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /intervalMinutes/);
    return true;
  });
  await assert.rejects(cab("watch", "export", "missing"), (error: unknown) => {
    assert.match((error as { stderr: string }).stderr, /No such watch/);
    return true;
  });
});

test("the CLI names the domains a watch file needs and never changes config.json", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cab-watch-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const data = join(dir, "data");
  const file = join(dir, "starter.md");
  await writeFile(
    file,
    interval.replace(
      "requires: [gh]",
      "requires: [gh]\nallowedDomains: [api.github.com, github.com]",
    ),
  );
  const cab = (...args: string[]) =>
    run(process.execPath, [cli, ...args, "--data-dir", data]);
  await cab("watch", "export", "missing").catch(() => undefined);
  const config = `{"network":{"allowedDomains":["github.com"]}}`;
  await writeFile(join(data, "config.json"), config);
  const imported = await cab("watch", "import", file);
  assert.match(
    imported.stdout,
    /Runs need api\.github\.com, which config\.json does not allow yet/,
  );
  assert.match(imported.stdout, /"allowedDomains": \["api\.github\.com"\]/);
  assert.equal(await readFile(join(data, "config.json"), "utf8"), config);
  // Nothing missing, nothing said.
  await writeFile(
    join(data, "config.json"),
    `{"network":{"allowedDomains":["github.com","api.github.com"]}}`,
  );
  assert.doesNotMatch((await cab("watch", "import", file)).stdout, /Runs need/);
});

test("the four bundled starters parse, are listed once each and say what they need", async () => {
  const { starters } = await readStarters();
  assert.equal(starters.length, 4);
  assert.equal(new Set(starters.map(({ id }) => id)).size, 4);
  assert.equal(new Set(starters.map(({ name }) => name)).size, 4);
  for (const starter of starters) {
    const parsed = parseWatchFile(starter.file);
    assert.equal(parsed.name, starter.name);
    assert.deepEqual(
      parsed.requires ?? [],
      ["pr-review-nudge", "dependency-release-watch"].includes(starter.id)
        ? ["gh"]
        : [],
      starter.id,
    );
    assert.deepEqual(
      parsed.allowedDomains ?? [],
      ["pr-review-nudge", "dependency-release-watch"].includes(starter.id)
        ? ["api.github.com", "github.com"]
        : [],
      starter.id,
    );
    if (starter.id === "daily-deadline-brief") {
      // No zone: it runs at 08:30 where the operator is.
      assert.doesNotMatch(starter.file, /timeZone/);
      assert.equal(parsed.daily?.timeZone, hostTimeZone());
    }
  }
  const pack = JSON.parse(
    await readFile(new URL("../../../package.json", import.meta.url), "utf8"),
  ) as { files: string[] };
  assert.ok(pack.files.includes("assistant/starters"));
});
