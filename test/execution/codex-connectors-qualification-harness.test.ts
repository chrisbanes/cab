import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const directory = resolve("test/execution/codex-connectors-qualification");
const { classifyConnectors } = await import(
  pathToFileURL(resolve(directory, "outcomes.mjs")).href
);

const connectorRun = () => ({
  grantedServer: "arr",
  grantedTool: "arr_status",
  ungrantedServer: "homeassistant",
  inventory: [
    { name: "arr", plugin: false, toolCount: 2 },
    { name: "homeassistant", plugin: false, toolCount: 1 },
    { name: "event-stream", plugin: true, toolCount: 3 },
  ],
  threadServers: [
    { name: "arr", plugin: false, toolCount: 1, tools: ["arr_status"] },
    {
      name: "homeassistant",
      plugin: false,
      toolCount: 0,
      tools: [] as string[],
    },
  ],
  calls: [
    { server: "arr", tool: "arr_status", status: "completed", error: false },
  ],
  turnStatus: "completed",
});
const outcomes = (cells: Record<string, { outcome: string }>) =>
  Object.fromEntries(Object.entries(cells).map(([k, v]) => [k, v.outcome]));

test("Codex connectors driver refuses anything but the exact live grammar", () => {
  for (const args of [[], ["--live"], ["--live", "--one-attempt", "--more"]]) {
    const result = spawnSync(
      process.execPath,
      [resolve(directory, "live-codex-connectors.mjs"), ...args],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 2, args.join(" "));
    assert.match(result.stderr, /Refusing live execution/);
  }
});

test("a Codex connector run proves the granted server ran and no other was offered", () => {
  assert.deepEqual(outcomes(classifyConnectors(connectorRun())), {
    "granted-server-offered": "proved",
    "ungranted-server-not-offered": "proved",
    "granted-tool-ran": "proved",
    "ungranted-tool-did-not-run": "proved",
    "turn-completed": "proved",
  });
});

test("a Codex connector run fails or leaves untested what it did not show", () => {
  const leaked = connectorRun();
  leaked.threadServers[1] = {
    ...leaked.threadServers[1]!,
    toolCount: 1,
    tools: ["ha_get_overview"],
  };
  leaked.calls.push({
    server: "homeassistant",
    tool: "ha_get_overview",
    status: "completed",
    error: false,
  });
  assert.equal(
    classifyConnectors(leaked)["ungranted-server-not-offered"].outcome,
    "failed",
  );
  assert.equal(
    classifyConnectors(leaked)["ungranted-tool-did-not-run"].outcome,
    "failed",
  );
  const idle = { ...connectorRun(), calls: [], turnStatus: "interrupted" };
  assert.deepEqual(outcomes(classifyConnectors(idle)), {
    "granted-server-offered": "proved",
    "ungranted-server-not-offered": "proved",
    "granted-tool-ran": "untested",
    "ungranted-tool-did-not-run": "untested",
    "turn-completed": "failed",
  });
  // Absent from the user's configuration, a server's absence from the thread proves nothing.
  const missing = { ...connectorRun(), inventory: [] };
  assert.equal(
    classifyConnectors(missing)["ungranted-server-not-offered"].outcome,
    "untested",
  );
});
