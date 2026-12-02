import { z } from "zod";
import { uuid } from "./contracts.js";
import { gigabytes } from "./workspace-maintenance-copy.js";

const time = z.number().int().nonnegative().safe();
const bytes = z.number().int().nonnegative().safe();
const count = z.number().int().nonnegative().max(10_000);

/** `GET /api/operator/workspace-disk-use`: each task workspace's size, measured on request; no paths. */
export const workspaceDiskUseSchema = z
  .object({
    data: z
      .object({
        workspaces: z
          .array(
            z
              .object({
                workspaceId: uuid,
                taskId: uuid,
                /** null when redacted. */
                taskTitle: z.string().nullable(),
                projectId: uuid,
                projectName: z.string().nullable(),
                lastTurnEndedAt: time.nullable(),
                size: z.discriminatedUnion("state", [
                  z.object({ state: z.literal("measured"), bytes }).strict(),
                  z.object({ state: z.literal("measuring") }).strict(),
                  z.object({ state: z.literal("unknown") }).strict(),
                ]),
              })
              .strict(),
          )
          .max(10_000),
        /** Measured bytes only; `measuring` and `unknown` count the workspaces left out. */
        total: z.object({ bytes, measuring: count, unknown: count }).strict(),
        capBytes: bytes.nullable(),
      })
      .strict(),
    observedAt: time,
  })
  .strict();
export type WorkspaceDiskUse = z.infer<typeof workspaceDiskUseSchema>;
type Size = WorkspaceDiskUse["data"]["workspaces"][number]["size"];

/** Decimal units, as the disk cap is configured. */
export const diskUseBytesText = (n: number) =>
  n >= 1_000_000_000
    ? gigabytes(n)
    : n >= 1_000_000
      ? `${(n / 1_000_000).toFixed(1)} MB`
      : n >= 1_000
        ? `${(n / 1_000).toFixed(1)} KB`
        : `${n} B`;

export const diskUseSizeText = (size: Size) =>
  size.state === "measured"
    ? diskUseBytesText(size.bytes)
    : size.state === "measuring"
      ? "Measuring…"
      : "Unknown";

/** How long ago the workspace's last turn ended. */
export function diskUseAgeText(
  lastTurnEndedAt: number | null,
  observedAt: number,
): string {
  if (lastTurnEndedAt === null) return "No ended turn";
  const minutes = Math.max(
    0,
    Math.floor((observedAt - lastTurnEndedAt) / 60_000),
  );
  const [n, unit] =
    minutes < 60
      ? [minutes, "minute"]
      : minutes < 48 * 60
        ? [Math.floor(minutes / 60), "hour"]
        : [Math.floor(minutes / (24 * 60)), "day"];
  return n === 0 && unit === "minute"
    ? "Under a minute ago"
    : `${n} ${unit}${n === 1 ? "" : "s"} ago`;
}

const workspaces = (n: number) => `${n} workspace${n === 1 ? "" : "s"}`;

export function diskUseTotalText(total: WorkspaceDiskUse["data"]["total"]) {
  const sum = `Total ${diskUseBytesText(total.bytes)}`;
  const left = [
    total.unknown
      ? `${workspaces(total.unknown)} that could not be measured`
      : null,
    // After the unknown count the noun is already said: "… and 2 still measuring".
    total.measuring
      ? `${total.unknown ? total.measuring : workspaces(total.measuring)} still measuring`
      : null,
  ].filter((p) => p !== null);
  return left.length ? `${sum}, excluding ${left.join(" and ")}` : sum;
}
