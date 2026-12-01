import { useId, useState } from "react";
import type { OperatorCommand, Session } from "../../src/operator/contracts.js";
import {
  taskPriorities,
  type TaskPriority,
} from "../../src/core/task-priority.js";
import type { OperatorClient } from "./api.js";
import { Button } from "./components.js";
import {
  agentDecidesLabel,
  defaultSnoozeUntil,
  priorityLabels,
  snoozedUntilText,
  snoozeInputValue,
  snoozePassedText,
  snoozeUntilOf,
} from "./inbox-tabs.js";
import { Input } from "./ui/input.js";
import { NativeSelect } from "./ui/native-select.js";

type Item = { taskId: string; projectId: string };

/**
 * Sends one snooze or priority command; a failure keeps the control and says so. Controls stay
 * focusable while it is sent (`aria-disabled`), so keyboard focus is never lost.
 */
function useItemCommand(
  client: OperatorClient,
  session: Session,
  onChanged: () => void,
) {
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState("");
  const send = async (
    command: OperatorCommand,
    done: string,
    invalid = "The item changed or this action is unavailable. Refresh Inbox.",
  ) => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await client.command(command, session.csrfToken);
      if (result.state === "recorded") {
        setMessage(done);
        onChanged();
      } else
        setMessage(
          result.state === "unknown"
            ? "Reply unavailable. Refresh to see whether it changed."
            : result.code === "invalid-input"
              ? invalid
              : "The item changed or this action is unavailable. Refresh Inbox.",
        );
    } finally {
      setBusy(false);
    }
  };
  return { busy, message, setMessage, send };
}

/**
 * Snooze an item until a chosen time and set its priority, or hand the priority back to its
 * agent. `snoozedUntil` shows when a snoozed item returns, with End snooze.
 */
export function ItemTriage({
  item,
  priority,
  prioritySetBy,
  snoozedUntil = null,
  client,
  session,
  onChanged,
}: {
  item: Item;
  priority: TaskPriority;
  prioritySetBy: "agent" | "operator" | null;
  snoozedUntil?: number | null;
  client: OperatorClient;
  session: Session;
  onChanged: () => void;
}) {
  const { busy, message, setMessage, send } = useItemCommand(
      client,
      session,
      onChanged,
    ),
    // "" while the agent decides; otherwise the operator's priority.
    current = prioritySetBy === "operator" ? priority : "",
    [chosen, setChosen] = useState<string>(current),
    [until, setUntil] = useState(() =>
      snoozeInputValue(defaultSnoozeUntil(Date.now())),
    ),
    id = useId(),
    ids = { taskId: item.taskId, projectId: item.projectId };
  const setPriority = () => {
    if (chosen === current) return;
    void send(
      {
        type: "task.priority.set",
        key: crypto.randomUUID(),
        ...ids,
        priority: chosen === "" ? null : (chosen as TaskPriority),
      },
      chosen === ""
        ? "Its agent can set the priority again."
        : "Priority saved. Its agent can't change it back.",
    );
  };
  const snooze = () => {
    // Checked when sent: the offered time can pass while the pane stays open.
    const at = snoozeUntilOf(until, Date.now());
    if (at === null) {
      setMessage(snoozePassedText);
      return;
    }
    void send(
      { type: "task.snooze", key: crypto.randomUUID(), ...ids, until: at },
      "Snoozed. Nothing was answered; it returns to Needs you then.",
      snoozePassedText,
    );
  };
  return (
    <div className="item-triage">
      <label htmlFor={`${id}-priority`}>Priority</label>
      <NativeSelect
        id={`${id}-priority`}
        value={chosen}
        onChange={(e) => setChosen(e.target.value)}
      >
        {/* Without an operator choice the agent decides; the select shows its current value. */}
        <option value="">{agentDecidesLabel(priority, prioritySetBy)}</option>
        {taskPriorities.map((p) => (
          <option key={p} value={p}>
            {priorityLabels[p]}
          </option>
        ))}
      </NativeSelect>
      <Button
        variant="secondary"
        aria-disabled={busy || chosen === current}
        onClick={setPriority}
      >
        Set priority
      </Button>
      {snoozedUntil === null ? (
        <>
          <label htmlFor={`${id}-until`}>Snooze until</label>
          <Input
            id={`${id}-until`}
            type="datetime-local"
            value={until}
            onChange={(e) => setUntil(e.target.value)}
          />
          <Button variant="secondary" aria-disabled={busy} onClick={snooze}>
            Snooze
          </Button>
        </>
      ) : (
        <>
          <p>{snoozedUntilText(snoozedUntil)}</p>
          <EndSnooze
            item={item}
            client={client}
            session={session}
            onChanged={onChanged}
          />
        </>
      )}
      {message && <p role="status">{message}</p>}
    </div>
  );
}

/** Ends an item's snooze, returning it to Needs you if it has a request. */
export function EndSnooze({
  item,
  client,
  session,
  onChanged,
}: {
  item: Item;
  client: OperatorClient;
  session: Session;
  onChanged: () => void;
}) {
  const { busy, message, send } = useItemCommand(client, session, onChanged);
  return (
    <>
      <Button
        variant="secondary"
        aria-disabled={busy}
        onClick={() =>
          void send(
            {
              type: "task.snooze",
              key: crypto.randomUUID(),
              taskId: item.taskId,
              projectId: item.projectId,
              until: null,
            },
            "Snooze ended.",
          )
        }
      >
        End snooze
      </Button>
      {message && <p role="status">{message}</p>}
    </>
  );
}
