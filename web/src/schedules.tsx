import { CircleCheck, CirclePause } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { builtInProject } from "../../src/core/project-names.js";
import type { ScheduleDay } from "../../src/core/schedules.js";
import {
  composerOptionsSchema,
  type OperatorCommand,
  schedulesReadSchema,
} from "../../src/operator/contracts.js";
import {
  scheduleTimingLabel,
  scheduleWeek,
} from "../../src/operator/schedule-copy.js";
import { randomUUID } from "./browser-crypto.js";
import { Button, ResourceStatus, StatusBadge } from "./components.js";
import { visibleProjects } from "./project-lifecycle-model.js";
import { useOperatorResource } from "./resource.js";
import {
  scheduleCommandFailure,
  scheduleDeleteCopy,
} from "./schedule-presentation.js";
import { Panel, type SettingsProps, useHeaderRefresh } from "./settings.js";
import { shownProjectName } from "./tasks.js";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "./ui/dialog.js";
import { Input } from "./ui/input.js";
import { NativeSelect } from "./ui/native-select.js";
import { Textarea } from "./ui/textarea.js";

type Schedule =
  (typeof schedulesReadSchema)["_output"]["data"]["schedules"][number];

/** Sends one schedule command; a refusal or lost reply comes back as its sentence. */
function useScheduleCommand(p: SettingsProps, onRecorded: () => void) {
  const [sending, setSending] = useState(false),
    [error, setError] = useState<string | null>(null);
  const send = async (command: OperatorCommand) => {
    setSending(true);
    setError(null);
    const result = await p.client.command(command, p.session.csrfToken);
    setSending(false);
    if (result.state === "recorded") {
      onRecorded();
      return true;
    }
    setError(scheduleCommandFailure(result.state, result.message));
    return false;
  };
  return { send, sending, error };
}

/** Settings › Schedules: each schedule's next due time, and its edit, pause, resume and delete. */
export function SchedulesSettings(p: SettingsProps) {
  const loader = useCallback(
    (signal: AbortSignal) =>
      p.client.read("/api/operator/schedules", schedulesReadSchema, signal),
    [p.client],
  );
  const read = useOperatorResource(p.session.csrfToken, loader);
  useHeaderRefresh(p.refreshNonce, read.refresh);
  const [editing, setEditing] = useState<Schedule | "new" | null>(null);
  const schedules = read.state.data?.data.schedules ?? [];
  const projectName = (id: string) =>
    shownProjectName(
      id,
      p.workspace?.data.projects.find((r) => r.id === id)?.name ?? null,
    );
  return (
    <Panel
      id="schedules"
      title="Schedules"
      description="Each due time creates a new item with the schedule's agent and instructions. A time missed while cab was stopped or the Mac was asleep runs once when cab is next awake, marked late."
      action={
        editing === null && (
          <Button onClick={() => setEditing("new")}>New schedule</Button>
        )
      }
    >
      <ResourceStatus
        label="Schedules"
        state={read.state}
        retry={read.refresh}
      />
      {editing !== null && (
        <ScheduleForm
          {...p}
          schedule={editing === "new" ? null : editing}
          done={() => {
            setEditing(null);
            read.refresh();
          }}
        />
      )}
      {read.state.data && schedules.length === 0 && editing === null && (
        <p className="body muted">No schedules yet.</p>
      )}
      {schedules.map((s) => (
        <ScheduleRow
          key={s.id}
          {...p}
          schedule={s}
          project={projectName(s.projectId)}
          edit={() => setEditing(s)}
          refresh={read.refresh}
        />
      ))}
    </Panel>
  );
}

function ScheduleRow(
  p: SettingsProps & {
    schedule: Schedule;
    project: string | null;
    edit: () => void;
    refresh: () => void;
  },
) {
  const s = p.schedule,
    name = s.name ?? "Name unavailable";
  const { send, sending, error } = useScheduleCommand(p, p.refresh);
  return (
    <article className="settings-row" aria-label={name}>
      <div className="settings-row-heading">
        <div>
          <h3 className="small-heading">{name}</h3>
          <p className="metadata muted">
            {[
              scheduleTimingLabel(s.timing),
              p.project,
              s.agent
                ? (s.agent.name ?? "Agent name unavailable")
                : "Default agent",
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
          <p className="metadata muted">
            {s.nextDueAt === null
              ? "Paused: due times pass without a run"
              : `Next: ${new Date(s.nextDueAt).toLocaleString()}`}
            {s.lastRun && (
              <>
                {" · "}
                <a href={`/tasks/${s.lastRun.taskId}`}>
                  Last item, due {new Date(s.lastRun.dueAt).toLocaleString()}
                  {s.lastRun.late ? " (ran late)" : ""}
                </a>
              </>
            )}
          </p>
        </div>
        <StatusBadge tone="idle" icon={s.paused ? CirclePause : CircleCheck}>
          {s.paused ? "Paused" : "Active"}
        </StatusBadge>
        <Button
          variant="secondary"
          onClick={p.edit}
          aria-label={`Edit ${name}`}
        >
          Edit
        </Button>
        <Button
          variant="secondary"
          disabled={sending}
          aria-label={`${s.paused ? "Resume" : "Pause"} ${name}`}
          onClick={() =>
            void send({
              type: "schedule.configure",
              key: randomUUID(),
              projectId: s.projectId,
              scheduleId: s.id,
              expectedVersion: s.version,
              paused: !s.paused,
            })
          }
        >
          {s.paused ? "Resume" : "Pause"}
        </Button>
        <DeleteSchedule {...p} />
      </div>
      {error && (
        <p className="error-text body" role="alert">
          {error}
        </p>
      )}
    </article>
  );
}

function DeleteSchedule(
  p: SettingsProps & { schedule: Schedule; refresh: () => void },
) {
  const s = p.schedule,
    name = s.name ?? "Name unavailable";
  const [open, setOpen] = useState(false);
  const { send, sending, error } = useScheduleCommand(p, p.refresh);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button
        variant="destructive"
        aria-label={`Delete ${name}`}
        onClick={() => setOpen(true)}
      >
        Delete
      </Button>
      <DialogContent role="alertdialog" className="stop-dialog">
        <DialogTitle>{scheduleDeleteCopy.title(name)}</DialogTitle>
        <DialogDescription className="body">
          {scheduleDeleteCopy.body}
        </DialogDescription>
        {error && (
          <p className="error-text body" role="alert">
            {error}
          </p>
        )}
        <div className="stop-dialog-actions">
          <Button
            variant="destructive"
            disabled={sending}
            onClick={async () => {
              if (
                await send({
                  type: "schedule.delete",
                  key: randomUUID(),
                  projectId: s.projectId,
                  scheduleId: s.id,
                  expectedVersion: s.version,
                })
              )
                setOpen(false);
            }}
          >
            {sending ? "Deleting…" : "Delete schedule"}
          </Button>
          <DialogClose asChild>
            <Button type="button" variant="secondary">
              Cancel
            </Button>
          </DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** The create or edit form. A new schedule takes this browser's time zone; an edit keeps its own. */
function ScheduleForm(
  p: SettingsProps & { schedule: Schedule | null; done: () => void },
) {
  const s = p.schedule,
    id = useId();
  const [name, setName] = useState(s?.name ?? ""),
    [instructions, setInstructions] = useState(s?.instructions ?? ""),
    [time, setTime] = useState(s?.timing.time ?? "09:00"),
    [days, setDays] = useState<ScheduleDay[]>(
      s?.timing.days ?? [...scheduleWeek],
    ),
    [projectId, setProjectId] = useState(s?.projectId ?? builtInProject.id),
    [agent, setAgent] = useState(s?.agent?.profileId ?? "");
  const timeZone =
    s?.timing.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const projects = visibleProjects(p.workspace?.data.projects ?? [], false);
  // The agents this project permits, as the composer offers them.
  const [agents, setAgents] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    const abort = new AbortController();
    p.client
      .read(
        `/api/operator/projects/${projectId}/composer-options`,
        composerOptionsSchema,
        abort.signal,
      )
      .then(
        (r) =>
          setAgents(
            r.data.profiles
              .filter((x) => !x.revoked)
              .map((x) => ({ id: x.id, name: x.name ?? "Name unavailable" })),
          ),
        () => setAgents([]),
      );
    return () => abort.abort();
  }, [p.client, projectId]);
  const { send, sending, error } = useScheduleCommand(p, p.done);
  const timing = { time, days, timeZone };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const agentProfileId = agent || null;
    void send(
      s
        ? {
            type: "schedule.configure",
            key: randomUUID(),
            projectId: s.projectId,
            scheduleId: s.id,
            expectedVersion: s.version,
            name,
            instructions,
            // An unchanged agent is left out, so a schedule whose agent was revoked stays editable.
            ...(agentProfileId === (s.agent?.profileId ?? null)
              ? {}
              : { agentProfileId }),
            // Unchanged times are left out, so a time already owed still runs.
            ...(scheduleTimingLabel(timing) === scheduleTimingLabel(s.timing)
              ? {}
              : { timing }),
          }
        : {
            type: "schedule.create",
            key: randomUUID(),
            projectId,
            scheduleId: randomUUID(),
            name,
            instructions,
            agentProfileId,
            timing,
          },
    );
  };
  return (
    <form className="settings-row schedule-form" onSubmit={submit}>
      <h3 className="small-heading">
        {s ? `Edit ${s.name ?? "schedule"}` : "New schedule"}
      </h3>
      <label className="field body" htmlFor={`${id}-name`}>
        Name
        <Input
          id={`${id}-name`}
          required
          maxLength={512}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <label className="field body" htmlFor={`${id}-instructions`}>
        Instructions
        <Textarea
          id={`${id}-instructions`}
          required
          rows={4}
          maxLength={16000}
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
        />
      </label>
      <label className="field body" htmlFor={`${id}-time`}>
        Time ({timeZone})
        <Input
          id={`${id}-time`}
          type="time"
          required
          value={time}
          onChange={(e) => setTime(e.target.value)}
        />
      </label>
      <fieldset className="settings-candidates">
        <legend className="small-heading">Days</legend>
        {scheduleWeek.map((day) => (
          <label key={day} className="check-field body">
            <input
              type="checkbox"
              checked={days.includes(day)}
              onChange={(e) =>
                setDays(
                  e.target.checked
                    ? scheduleWeek.filter((d) => d === day || days.includes(d))
                    : days.filter((d) => d !== day),
                )
              }
            />
            {day.charAt(0).toUpperCase() + day.slice(1)}
          </label>
        ))}
      </fieldset>
      {!s && (
        <label className="field body" htmlFor={`${id}-project`}>
          Project
          <NativeSelect
            id={`${id}-project`}
            value={projectId}
            onChange={(e) => {
              setProjectId(e.target.value);
              setAgent("");
            }}
          >
            {[...projects]
              .sort((a, b) => Number(b.builtIn) - Number(a.builtIn))
              .map((r) => (
                <option key={r.id} value={r.id}>
                  {shownProjectName(r.id, r.name) ?? "No project"}
                </option>
              ))}
          </NativeSelect>
        </label>
      )}
      <label className="field body" htmlFor={`${id}-agent`}>
        Agent
        <NativeSelect
          id={`${id}-agent`}
          value={agent}
          onChange={(e) => setAgent(e.target.value)}
        >
          <option value="">Default agent</option>
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </NativeSelect>
      </label>
      {error && (
        <p className="error-text body" role="alert">
          {error}
        </p>
      )}
      <div className="stop-dialog-actions">
        <Button type="submit" disabled={sending || days.length === 0}>
          {s ? "Save schedule" : "Create schedule"}
        </Button>
        <Button type="button" variant="secondary" onClick={p.done}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
