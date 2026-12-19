/** The MCP clients cab can be connected to, by the name `connect` and `init --connect` take. */
export const mcpClients = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
} as const;
export type McpClient = keyof typeof mcpClients;

/** Each client's own executable. */
export const clientExecutables: Record<McpClient, string> = {
  claude: "claude",
  codex: "codex",
  antigravity: "agy",
};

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

/** The arguments the `cab` entry gives `cab-assistant`. */
export const mcpArgs = (tokenFile: string, url: string) => [
  "mcp",
  "--token-file",
  tokenFile,
  "--url",
  url,
];

/** The client's own command that adds the `cab` entry, executable first. */
export function mcpAddCommand(
  client: McpClient,
  tokenFile: string,
  url: string,
): string[] {
  return [
    clientExecutables[client],
    "mcp",
    "add",
    ...(client === "claude" ? ["--scope", "user"] : []),
    "cab",
    "--",
    "cab-assistant",
    ...mcpArgs(tokenFile, url),
  ];
}

/** What connects `client` to `cab-assistant mcp`: its own command, or Codex's config.toml table. */
export function mcpSetup(
  client: McpClient,
  tokenFile: string,
  url: string,
): string {
  if (client !== "codex")
    return mcpAddCommand(client, tokenFile, url).map(shellWord).join(" ");
  return [
    "[mcp_servers.cab]",
    'command = "cab-assistant"',
    `args = [${mcpArgs(tokenFile, url).map(tomlString).join(", ")}]`,
    "tool_timeout_sec = 120",
  ].join("\n");
}
