import { randomUUID } from "./browser-crypto.js";
import { useRef, useState } from "react";
import {
  operatorCommandSchema,
  type Session,
} from "../../src/operator/contracts.js";
import type { OperatorClient } from "./api.js";
import { useCommandSend } from "./command-send.js";
import { SendFeedback } from "./coordination-actions.js";
import { Button } from "./components.js";
import { taskChangedEvent } from "./task-restart.js";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog.js";
import { workspaceReconcileCopy as copy } from "./workspace-removal-presentation.js";

/**
 * Reconcile workspace removal…: continues a removal that stopped part way. Like Remove
 * workspace…, the dialog keeps the workspace it was opened for and the service re-derives every
 * check from its journal and the disk.
 */
export function ReconcileWorkspace({
  client,
  session,
  taskId,
  title,
  workspaceId,
  offered,
  onOpenChange,
}: {
  client: OperatorClient;
  session: Session;
  taskId: string;
  title: string;
  /** The task's current workspace generation from the latest read. */
  workspaceId: string | null;
  offered: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(false),
    [confirmed, setConfirmed] = useState<string | null>(null),
    [reason, setReason] = useState<string | null>(null),
    [recorded, setRecorded] = useState<string>(copy.completed);
  const safe = useRef<HTMLButtonElement>(null);
  const { entry, send, sending, outcome, uncertain, clear } = useCommandSend(
    client,
    session,
    `${taskId}:workspace-reconcile`,
    (c, r) =>
      c.type === "task.workspace.reconcile" &&
      r.kind === "workspace-reconcile" &&
      r.key === c.key &&
      r.taskId === taskId &&
      r.workspaceId === c.workspaceId,
    (kind) => {
      if (kind === "recorded" || kind === "conflict")
        window.dispatchEvent(new Event(taskChangedEvent));
    },
  );
  const submit = async (command?: Parameters<typeof send>[0]) => {
    setReason(null);
    const settled = await send(command);
    if (settled?.result.state === "conflict" && settled.result.message)
      setReason(settled.result.message);
    if (
      settled?.result.state === "recorded" &&
      settled.result.receipt.kind === "workspace-reconcile"
    )
      setRecorded(
        settled.result.receipt.outcome === "released"
          ? copy.released
          : copy.completed,
      );
  };
  const close = () => {
    onOpenChange(false);
    setOpen(false);
    if (!uncertain) {
      clear();
      setReason(null);
    }
  };
  if (!offered && !open && !uncertain) return null;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) return close();
        onOpenChange(true);
        setOpen(true);
        if (!uncertain) setConfirmed(workspaceId);
      }}
    >
      <DialogTrigger asChild>
        <Button data-workspace-reconcile variant="secondary">
          {copy.trigger}
        </Button>
      </DialogTrigger>
      <DialogContent
        role="alertdialog"
        className="stop-dialog"
        onOpenAutoFocus={(event) => {
          // A deleting confirmation opens on its safe choice.
          event.preventDefault();
          safe.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          // A reconciled removal takes its trigger away: focus the header's remaining control.
          event.preventDefault();
          requestAnimationFrame(() =>
            (
              document.querySelector<HTMLElement>(
                ".task-header-actions [data-workspace-reconcile]",
              ) ?? document.querySelector<HTMLElement>(".task-header-actions a")
            )?.focus(),
          );
        }}
      >
        <DialogTitle>{copy.title(title)}</DialogTitle>
        <DialogDescription className="body">{copy.body}</DialogDescription>
        <SendFeedback
          entry={entry}
          outcome={outcome}
          recorded={recorded}
          conflict={reason ?? copy.conflict}
          check={() => void submit()}
          review={{ label: "Review current state", onClick: close }}
        />
        <div className="stop-dialog-actions">
          {outcome?.kind !== "recorded" &&
            outcome?.kind !== "conflict" &&
            !uncertain &&
            confirmed && (
              <Button
                variant="destructive"
                disabled={Boolean(sending)}
                onClick={() =>
                  void submit(
                    operatorCommandSchema.parse({
                      type: "task.workspace.reconcile",
                      key: randomUUID(),
                      taskId,
                      workspaceId: confirmed,
                    }),
                  )
                }
              >
                {sending ? copy.sending : copy.confirm}
              </Button>
            )}
          <DialogClose asChild>
            <Button ref={safe} type="button" variant="secondary">
              {outcome?.kind === "recorded" ? "Close" : "Cancel"}
            </Button>
          </DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  );
}
