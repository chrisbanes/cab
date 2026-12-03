import { randomUUID } from "./browser-crypto.js";
import { useState } from "react";
import {
  operatorCommandSchema,
  type Session,
} from "../../src/operator/contracts.js";
import type { OperatorClient } from "./api.js";
import { useCommandSend } from "./command-send.js";
import { SendFeedback } from "./coordination-actions.js";
import { Button } from "./components.js";

/**
 * Retry now: asks the next maintenance pass to try this workspace again, ignoring its backoff
 * once. The pass decides from current facts; the service refuses a replaced workspace.
 */
export function RetryMaintenance({
  client,
  session,
  taskId,
  taskTitle,
  workspaceId,
}: {
  client: OperatorClient;
  session: Session;
  taskId: string;
  /** Names the button, so each listed workspace's Retry now is distinct. */
  taskTitle: string;
  workspaceId: string;
}) {
  const [reason, setReason] = useState<string | null>(null);
  const { entry, send, sending, outcome, uncertain } = useCommandSend(
    client,
    session,
    `${taskId}:${workspaceId}:maintenance-retry`,
    (c, r) =>
      c.type === "task.workspace.maintenance.retry" &&
      r.kind === "workspace-maintenance-retry" &&
      r.key === c.key &&
      r.taskId === taskId &&
      r.workspaceId === workspaceId,
  );
  const submit = async (fresh: boolean) => {
    setReason(null);
    const settled = await send(
      fresh
        ? operatorCommandSchema.parse({
            type: "task.workspace.maintenance.retry",
            key: randomUUID(),
            taskId,
            workspaceId,
          })
        : undefined,
    );
    if (settled?.result.state === "conflict" && settled.result.message)
      setReason(settled.result.message);
  };
  return (
    <>
      {!uncertain && (
        <Button
          variant="secondary"
          aria-label={`Retry now: ${taskTitle}`}
          disabled={Boolean(sending)}
          onClick={() => void submit(true)}
        >
          {sending ? "Requesting…" : "Retry now"}
        </Button>
      )}
      <SendFeedback
        entry={entry}
        outcome={outcome}
        recorded="Retry requested. The next maintenance pass tries it again."
        conflict={reason ?? "The retry was refused."}
        check={() => void submit(false)}
      />
    </>
  );
}
