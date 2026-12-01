import { useId, useState } from "react";
import type { OperatorCommand, Session } from "../../src/operator/contracts.js";
import {
  taskPriorities,
  type TaskPriority,
} from "../../src/core/task-priority.js";
import type { OperatorClient } from "./api.js";
import { Button } from "./components.js";
import {
  defaultSnoozeUntil,
  priorityLabels,
  snoozeInputValue,
  snoozeUntilOf,
} from "./inbox-tabs.js";
import { Input } from "./ui/input.js";
import { NativeSelect } from "./ui/native-select.js";

type Item = { taskId: string; projectId: string };

/** Sends one snooze or priority command; a failure keeps the control and says so. */
function useItemCommand(
  client: OperatorClient,
  session: Session,
  onChanged: () => void,
) {
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState("");
  const send = async (command: OperatorCommand, done: string) => {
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
            : "The item changed or this action is unavailable. Refresh Inbox.",
        );
    } finally {
      setBusy(false);
    }
  };
  return { busy, message, send };
}

/** Snooze an item until a chosen time and set its priority, from its Needs you request. */
export function ItemTriage({
  item,
  priority,
  client,
  session,
  onChanged,
}: {
  item: Item;
  priority: TaskPriority;
  client: OperatorClient;
  session: Session;
  onChanged: () => void;
}) {
  const { busy, message, send } = useItemCommand(client, session, onChanged),
    [until, setUntil] = useState(() =>
      snoozeInputValue(defaultSnoozeUntil(Date.now())),
    ),
    id = useId(),
    snoozeAt = snoozeUntilOf(until, Date.now());
  return (
    <div className="item-triage">
      <label htmlFor={`${id}-priority`}>Priority</label>
      <NativeSelect
        id={`${id}-priority`}
        value={priority}
        disabled={busy}
        onChange={(e) =>
          void send(
            {
              type: "task.priority.set",
              key: crypto.randomUUID(),
              taskId: item.taskId,
              projectId: item.projectId,
              priority: e.target.value as TaskPriority,
            },
            "Priority saved. Its agent can't change it back.",
          )
        }
      >
        {taskPriorities.map((p) => (
          <option key={p} value={p}>
            {priorityLabels[p]}
          </option>
        ))}
      </NativeSelect>
      <label htmlFor={`${id}-until`}>Snooze until</label>
      <Input
        id={`${id}-until`}
        type="datetime-local"
        value={until}
        aria-invalid={snoozeAt === null}
        disabled={busy}
        onChange={(e) => setUntil(e.target.value)}
      />
      <Button
        variant="secondary"
        disabled={busy || snoozeAt === null}
        onClick={() =>
          snoozeAt !== null &&
          void send(
            {
              type: "task.snooze",
              key: crypto.randomUUID(),
              taskId: item.taskId,
              projectId: item.projectId,
              until: snoozeAt,
            },
            "Snoozed. Nothing was answered; it returns to Needs you then.",
          )
        }
      >
        Snooze
      </Button>
      {snoozeAt === null && <p>Choose a time in the future.</p>}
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
        disabled={busy}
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
