/** The MCP clients cab can be connected to, by the name `init --connect` takes. */
export const mcpClients = { claude: "Claude Code", codex: "Codex" } as const;
export type McpClient = keyof typeof mcpClients;

/** One POSIX shell word: single-quoted unless it is plainly safe. */
export const shellWord = (word: string) =>
  /^[\w@%+:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

/** A TOML basic string. */
const tomlString = (text: string) =>
  `"${text.replace(/["\\\p{Cc}]/gu, (c) =>
    c === '"' || c === "\\"
      ? `\\${c}`
      : `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  )}"`;

/** What connects `client` to `cab-assistant mcp`: Claude Code's command, or Codex's config.toml table. */
export function mcpSetup(
  client: McpClient,
  tokenFile: string,
  url: string,
): string {
  const args = ["mcp", "--token-file", tokenFile, "--url", url];
  if (client === "claude")
    return ["claude", "mcp", "add", "--scope", "user", "cab", "--"]
      .concat("cab-assistant", args)
      .map(shellWord)
      .join(" ");
  return [
    "[mcp_servers.cab]",
    'command = "cab-assistant"',
    `args = [${args.map(tomlString).join(", ")}]`,
    "tool_timeout_sec = 120",
  ].join("\n");
}
