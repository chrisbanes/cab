import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { mcpSetup } from "../server/mcp-setup.js";

const url = "http://127.0.0.1:8788";

test("the Claude Code command quotes a token file path for the shell", () => {
  const file = "/Users/a b/it's.token";
  const command = mcpSetup("claude", file, url);
  assert.equal(
    command,
    `claude mcp add --scope user cab -- cab-assistant mcp --token-file '/Users/a b/it'\\''s.token' --url ${url}`,
  );
  // The shell hands claude exactly these arguments.
  const words = execFileSync("/bin/sh", [
    "-c",
    `printf '%s\\n' ${command.slice("claude ".length)}`,
  ])
    .toString()
    .trimEnd()
    .split("\n");
  assert.deepEqual(words, [
    "mcp",
    "add",
    "--scope",
    "user",
    "cab",
    "--",
    "cab-assistant",
    "mcp",
    "--token-file",
    file,
    "--url",
    url,
  ]);
});

test("the Codex table escapes a token file path as a TOML string", () => {
  assert.equal(
    mcpSetup("codex", 'C:\\data\\"cab"\t.token', url),
    `[mcp_servers.cab]
command = "cab-assistant"
args = ["mcp", "--token-file", "C:\\\\data\\\\\\"cab\\"\\u0009.token", "--url", "${url}"]
tool_timeout_sec = 120`,
  );
});
