import {
  diskUseAgeText,
  diskUseSizeText,
  diskUseTotalText,
  workspaceDiskUseSchema,
} from "../operator/workspace-disk-use.js";
import type { BrowseCommand } from "./browse.js";
import { browseOutput } from "./browse.js";
import { oneLine, table } from "./render.js";

const workspaceList: BrowseCommand = {
  usage: "workspace list",
  positionals: 0,
  capabilities: ["cli.identity", "workspace.read"],
  async run(ctx) {
    const client = await ctx.connect();
    const read = await client.get(
      "/api/operator/workspace-disk-use",
      workspaceDiskUseSchema,
    );
    const { workspaces, total } = read.data;
    return browseOutput(ctx, {
      data: read.data,
      observedAt: read.observedAt,
      human: [
        table(
          ["TASK", "TITLE", "SIZE", "LAST TURN"],
          workspaces.map((w) => [
            w.taskId,
            oneLine(w.taskTitle, 60),
            diskUseSizeText(w.size),
            diskUseAgeText(w.lastTurnEndedAt, read.observedAt),
          ]),
        ),
        diskUseTotalText(total),
        ...(total.measuring
          ? [
              "Some workspaces are still being measured: run `workspace list` again.",
            ]
          : []),
      ].join("\n"),
    });
  },
};

export const workspaceDiskUseCommands: [string, BrowseCommand][] = [
  ["workspace list", workspaceList],
];
