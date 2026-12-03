import { join } from "node:path";
import { readinessSchema } from "../operator/readiness.js";
import { type BrowseCommand, browseOutput } from "./browse.js";
import { CliError } from "./connections.js";
import {
  DAEMONS_DIR,
  DEFAULT_LABEL,
  daemonInstallLabel,
  daemonRefusal,
  daemonRemovalSteps,
} from "./installation-record.js";
import { oneLine, table } from "./render.js";

const STATUS = {
  pass: "Pass",
  fail: "Fail",
  "not-configured": "Not configured",
} as const;

/** The service's own readiness checks; exits 0 whenever the read succeeds. */
export const doctorCommand: BrowseCommand = {
  usage: "doctor",
  positionals: 0,
  capabilities: ["cli.identity", "diagnostics.read"],
  async run(ctx) {
    // A LaunchDaemon left by an earlier release is refused before anything is read.
    const daemon = await daemonInstallLabel(ctx.deps.env);
    if (daemon !== null) {
      // The steps go in the message: the JSON error has no fix field.
      const steps = daemonRemovalSteps(
        daemon,
        join(DAEMONS_DIR, `${daemon}.plist`),
        daemon === DEFAULT_LABEL ? [] : ["--label", daemon],
      );
      throw new CliError(
        "unsupported-service",
        `${daemonRefusal(daemon)}: ${steps.join("; ")}.`,
        { fix: "Run those steps in order." },
      );
    }
    const client = await ctx.connect();
    const read = await client.get("/api/operator/readiness", readinessSchema);
    const { checks } = read.data;
    return browseOutput(ctx, {
      data: read.data,
      observedAt: read.observedAt,
      human: [
        table(
          ["Check", "Status", "Reason"],
          checks.map((c) => [
            c.label,
            STATUS[c.status],
            c.reason === null ? "" : oneLine(c.reason, 500),
          ]),
        ),
        ...checks
          .filter((c) => c.fix !== null)
          .map((c) => `Fix ${c.label}: ${c.fix}`),
      ].join("\n"),
    });
  },
};
