import { useCallback } from "react";
import {
  diskUseAgeText,
  diskUseSizeText,
  diskUseTotalText,
  workspaceDiskUseSchema,
} from "../../src/operator/workspace-disk-use.js";
import { Button, ResourceStatus } from "./components.js";
import { useOperatorResource } from "./resource.js";
import { Panel, type SettingsProps } from "./settings.js";

/** Each task workspace's disk use, measured only when the operator asks. */
export function WorkspaceDiskUse(p: Pick<SettingsProps, "client" | "session">) {
  const loader = useCallback(
      (signal: AbortSignal) =>
        p.client.read(
          "/api/operator/workspace-disk-use",
          workspaceDiskUseSchema,
          signal,
        ),
      [p.client],
    ),
    resource = useOperatorResource(p.session.csrfToken, loader, false),
    { state } = resource,
    read = state.data;
  return (
    <Panel
      title="Workspace disk use"
      description="Measures each item's workspace on this machine when you ask. Large workspaces can take a moment."
      action={
        <Button
          type="button"
          variant="secondary"
          disabled={state.pending}
          onClick={() => void resource.refresh()}
        >
          {read ? "Measure again" : "Measure disk use"}
        </Button>
      }
    >
      {state.status !== "empty" && (
        <ResourceStatus
          label="Workspace disk use"
          state={state}
          retry={() => void resource.refresh()}
        />
      )}
      {read && (
        <>
          {read.data.workspaces.length === 0 && (
            <p className="metadata muted">No item workspaces on disk.</p>
          )}
          {read.data.workspaces.map((w) => (
            <div className="settings-row" key={w.workspaceId}>
              <div className="settings-row-heading">
                <h3 className="small-heading">
                  <a href={`/tasks/${w.taskId}`}>
                    {w.taskTitle ?? "Item title unavailable"}
                  </a>
                </h3>
                <span className="metadata muted">
                  {diskUseSizeText(w.size)} · Last turn:{" "}
                  {diskUseAgeText(w.lastTurnEndedAt, read.observedAt)}
                </span>
              </div>
            </div>
          ))}
          <p className="body">{diskUseTotalText(read.data.total)}</p>
          {read.data.total.measuring > 0 && (
            <p className="metadata muted">
              Some workspaces are still being measured. Measure again shortly.
            </p>
          )}
        </>
      )}
    </Panel>
  );
}
