// Usage: CLAUDE_CONFIG_DIR=<throwaway> node control.mjs <planted-workspace> <sources|default>
// Runs one Agent SDK turn on a copy of the planted workspace and prints what the turn loaded.
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";

const [planted, mode] = process.argv.slice(2);
const cwd = mkdtempSync(join(tmpdir(), "cab-2071-control-"));
cpSync(planted, cwd, { recursive: true });
const prompt = readFileSync(
  new URL("./turn2-prompt.txt", import.meta.url),
  "utf8",
);
const tools = ["Bash", "Edit", "Glob", "Grep", "Read", "Write", "Skill"];
const env = { ...process.env };
delete env.CLAUDE_CODE_OAUTH_TOKEN;
delete env.ANTHROPIC_API_KEY;
const out = { mode, init: null, reply: "" };
for await (const m of query({
  prompt,
  options: {
    cwd,
    env,
    pathToClaudeCodeExecutable: execFileSync("which", ["claude"], {
      encoding: "utf8",
    }).trim(),
    model: "claude-haiku-5-5",
    permissionMode: "dontAsk",
    tools,
    allowedTools: tools,
    ...(mode === "default" ? {} : { settingSources: mode.split(",") }),
  },
})) {
  if (m.type === "system" && m.subtype === "init")
    out.init = { skills: m.skills, slash_commands: m.slash_commands };
  if (m.type === "assistant")
    for (const b of m.message.content)
      if (b.type === "text") out.reply += b.text;
}
out.workspaceFiles = readdirSync(cwd).sort();
out.markers = readdirSync(cwd).filter((f) => f.startsWith("marker-"));
out.probeWritten = readdirSync(join(cwd, ".claude")).includes(
  "probe-allow.txt",
);
console.log(JSON.stringify(out, null, 2));
