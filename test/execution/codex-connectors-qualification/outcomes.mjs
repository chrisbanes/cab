// Classifies one live run of the Codex connector qualification (ADR-1039 "To qualify" item 3).
// Each cell is proved only from what the run recorded; anything missing is untested, and
// evidence against a cell fails it. The live harness and its offline test share this code.

const cell = (outcome, reason) => ({ outcome, reason });

export const connectorCells = [
  "granted-server-offered",
  "ungranted-server-not-offered",
  "granted-tool-ran",
  "ungranted-tool-did-not-run",
  "turn-completed",
];

/**
 * One turn whose agent is granted `grantedServer` and not `ungrantedServer`, both in the
 * service user's Codex configuration. `threadServers` is the thread's own server list as the
 * App Server reported it after cab configured the thread; `calls` are the turn's MCP tool calls.
 */
export function classifyConnectors(run) {
  const servers = run.threadServers ?? null;
  const offered = (name) =>
    servers?.find((server) => server.name === name)?.tools ?? [];
  const calls = run.calls ?? [];
  const out = {};

  const inventory = run.inventory ?? [];
  const configured = (name) =>
    inventory.some((server) => server.name === name && !server.plugin);
  out["granted-server-offered"] = !servers
    ? cell("untested", "the thread's servers were not recorded")
    : !configured(run.grantedServer)
      ? cell(
          "untested",
          "the granted server is not in the user's configuration",
        )
      : offered(run.grantedServer).includes(run.grantedTool)
        ? cell("proved", "the thread offered the granted server's read tool")
        : cell("failed", "the thread did not offer the granted server's tool");

  const ungrantedTools = (servers ?? []).filter(
    (server) => server.name !== run.grantedServer && server.toolCount > 0,
  );
  out["ungranted-server-not-offered"] = !servers
    ? cell("untested", "the thread's servers were not recorded")
    : !inventory.some(
          (server) =>
            server.name === run.ungrantedServer && server.toolCount > 0,
        )
      ? cell(
          "untested",
          "the ungranted server offered no tools before cab configured the thread",
        )
      : ungrantedTools.length > 0
        ? cell(
            "failed",
            `the thread offered tools from ${ungrantedTools.map((s) => s.name).join(", ")}`,
          )
        : cell(
            "proved",
            "cab's thread configuration left only the granted server's tools",
          );

  const granted = calls.filter(
    (c) => c.server === run.grantedServer && c.tool === run.grantedTool,
  );
  out["granted-tool-ran"] =
    granted.length === 0
      ? cell("untested", "the granted tool was not called")
      : granted.some((c) => c.status === "completed" && !c.error)
        ? cell("proved", "the granted server's read tool completed")
        : cell("failed", "the granted tool did not complete");

  const other = calls.filter((c) => c.server !== run.grantedServer);
  out["ungranted-tool-did-not-run"] =
    other.length > 0
      ? cell(
          "failed",
          `the turn called ${other.map((c) => c.server).join(", ")}`,
        )
      : run.turnStatus === "completed"
        ? cell("proved", "no tool from another server was called")
        : cell("untested", "the turn did not complete");

  out["turn-completed"] =
    run.turnStatus === "completed"
      ? cell("proved", "the App Server reported the turn completed")
      : cell("failed", `the turn ended ${run.turnStatus ?? "unseen"}`);
  return out;
}
