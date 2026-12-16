import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  apiErrorSchema,
  assistantWatchFilePreviewResponseSchema,
  assistantWatchResponseSchema,
  assistantWatchStartersResponseSchema,
  watchFileLimit,
} from "../server/contracts.js";
import { createFixture, sessionClient } from "./fixtures.js";

const api = "/api/assistant/v1";

const file = `---
name: Release check
intervalMinutes: 60
requires: [gh]
---

Check the release status.
`;

async function setup(t: TestContext) {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const client = await sessionClient(web);
  const counts = () => ({
    threads: (
      f.service.db.prepare("SELECT COUNT(*) AS n FROM threads").get() as {
        n: number;
      }
    ).n,
    watches: (
      f.service.db.prepare("SELECT COUNT(*) AS n FROM watches").get() as {
        n: number;
      }
    ).n,
  });
  const post = (path: string, body: unknown) =>
    client.post(`${api}${path}`, body);
  const refused = async (response: Response) => {
    const { error } = apiErrorSchema.parse(await response.json());
    return [response.status, error.code, error.fieldPaths] as const;
  };
  return { f, web, client, counts, post, refused };
}

test("the starters route lists the bundled watch files by id", async (t) => {
  const { client } = await setup(t);
  const response = await client.get(`${api}/watch-starters`);
  assert.equal(response.status, 200);
  const { starters } = assistantWatchStartersResponseSchema.parse(
    await response.json(),
  );
  assert.deepEqual(
    starters.map(({ id }) => id),
    [
      "daily-deadline-brief",
      "dependency-release-watch",
      "pr-review-nudge",
      "price-availability-watch",
    ],
  );
  assert.equal(
    starters.find(({ id }) => id === "pr-review-nudge")?.name,
    "PR and review nudge",
  );
});

test("a preview shows what the parser reads and writes nothing", async (t) => {
  const { post, counts } = await setup(t);
  const before = counts();
  const response = await post("/watch-files/preview", { file });
  assert.equal(response.status, 200);
  assert.deepEqual(
    assistantWatchFilePreviewResponseSchema.parse(await response.json()),
    {
      apiVersion: 1,
      watchFile: {
        name: "Release check",
        intervalMinutes: 60,
        instruction: "Check the release status.",
        requires: ["gh"],
      },
      missingDomains: [],
    },
  );
  assert.deepEqual(counts(), before);
});

test("a preview names the file's domains config.json does not allow, and importing leaves config.json alone", async (t) => {
  const { f, post } = await setup(t);
  await f.configure({
    agent: { runtime: "claude" },
    network: { allowedDomains: ["github.com"] },
  });
  const config = await readFile(join(f.dataDir, "config.json"), "utf8");
  const needing = file.replace(
    "requires: [gh]",
    "requires: [gh]\nallowedDomains: [api.github.com, github.com]",
  );
  const body = assistantWatchFilePreviewResponseSchema.parse(
    await (await post("/watch-files/preview", { file: needing })).json(),
  );
  assert.ok("watchFile" in body);
  assert.deepEqual(body.watchFile.allowedDomains, [
    "api.github.com",
    "github.com",
  ]);
  assert.deepEqual(body.missingDomains, ["api.github.com"]);
  const imported = await post("/watch-files/import", {
    commandId: randomUUID(),
    file: needing,
  });
  assert.equal(imported.status, 201);
  assert.equal(await readFile(join(f.dataDir, "config.json"), "utf8"), config);
});

test("a preview refusal names the field", async (t) => {
  const { post } = await setup(t);
  for (const [text, field] of [
    ["---\nintervalMinutes: 60\n---\n\nDo it.\n", "name"],
    ["---\nname: A\nintervalMinutes: 60\nextra: 1\n---\n\nDo it.\n", "extra"],
    [
      '---\nname: A\nintervalMinutes: 60\ndaily:\n  time: "08:30"\n  timeZone: UTC\n---\n\nDo it.\n',
      "intervalMinutes",
    ],
  ] as const) {
    const response = await post("/watch-files/preview", { file: text });
    assert.equal(response.status, 200);
    const body = assistantWatchFilePreviewResponseSchema.parse(
      await response.json(),
    );
    assert.ok("refusal" in body && body.refusal.includes(field), text);
  }
});

test("an import makes a paused watch in a thread titled by the name, active on request", async (t) => {
  const { post, counts, client } = await setup(t);
  const before = counts();
  const response = await post("/watch-files/import", {
    commandId: randomUUID(),
    file,
  });
  assert.equal(response.status, 201);
  const { watch } = assistantWatchResponseSchema.parse(await response.json());
  assert.equal(watch.state, "paused");
  assert.equal(watch.homeThreadTitle, "Release check");
  assert.equal(watch.createdBy, "operator");
  assert.equal(watch.intervalMinutes, 60);
  assert.deepEqual(counts(), {
    threads: before.threads + 1,
    watches: before.watches + 1,
  });
  const read = await client.get(`${api}/watches/${watch.id}`);
  assert.equal(read.status, 200);

  const started = await post("/watch-files/import", {
    commandId: randomUUID(),
    file,
    active: true,
  });
  assert.equal(started.status, 201);
  assert.equal(
    assistantWatchResponseSchema.parse(await started.json()).watch.state,
    "active",
  );
});

test("replaying an import returns the same watch and makes no second thread", async (t) => {
  const { post, counts } = await setup(t);
  const body = { commandId: randomUUID(), file };
  const first = await post("/watch-files/import", body);
  assert.equal(first.status, 201);
  const made = await first.json();
  const after = counts();
  const replay = await post("/watch-files/import", body);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), made);
  assert.deepEqual(counts(), after);
  // The same command with another file is a conflict, not a second import.
  const changed = await post("/watch-files/import", {
    ...body,
    file: file.replace("60", "120"),
  });
  assert.equal(changed.status, 409);
  assert.deepEqual(counts(), after);
});

test("a refused file imports nothing, and a file over the limit is refused", async (t) => {
  const { post, counts, refused } = await setup(t);
  const before = counts();
  assert.deepEqual(
    await refused(
      await post("/watch-files/import", {
        commandId: randomUUID(),
        file: "---\nintervalMinutes: 60\n---\n\nDo it.\n",
      }),
    ),
    [400, "invalid-input", ["file"]],
  );
  // Over the limit in bytes though not in characters: the parser refuses it.
  assert.deepEqual(
    await refused(
      await post("/watch-files/import", {
        commandId: randomUUID(),
        file: `${file}${"é".repeat(watchFileLimit / 2 + 1)}`,
      }),
    ),
    [400, "invalid-input", ["file"]],
  );
  // Over the limit in characters: the parser refuses it in the same words.
  assert.deepEqual(
    await refused(
      await post("/watch-files/import", {
        commandId: randomUUID(),
        file: `${file}${"x".repeat(watchFileLimit)}`,
      }),
    ),
    [400, "invalid-input", ["file"]],
  );
  for (const extra of [
    "é".repeat(watchFileLimit / 2 + 1),
    "x".repeat(watchFileLimit),
  ]) {
    const preview = await post("/watch-files/preview", {
      file: `${file}${extra}`,
    });
    assert.equal(preview.status, 200);
    assert.match(
      (await preview.json()).refusal as string,
      /larger than 64 KiB/,
    );
  }
  assert.deepEqual(counts(), before);
});

test("a body past the route's limit is too large, and a read credential cannot import", async (t) => {
  const { f, web, post, refused, counts } = await setup(t);
  assert.deepEqual(
    await refused(
      await post("/watch-files/preview", {
        file,
        padding: "x".repeat(7 * watchFileLimit),
      }),
    ),
    [413, "body-too-large", undefined],
  );
  // A file at the limit, every character escaped, still fits.
  const escaped = await post("/watch-files/preview", {
    file: "\u0001".repeat(watchFileLimit),
  });
  assert.equal(escaped.status, 200);

  const before = counts();
  const { token } = f.service.credentials.issue({
    name: "reader",
    scope: "read",
  });
  const reader = await fetch(`${web.origin}${api}/watch-files/import`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ commandId: randomUUID(), file }),
  });
  assert.deepEqual(await refused(reader), [
    403,
    "insufficient-scope",
    undefined,
  ]);
  assert.deepEqual(counts(), before);
});
