import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  type AssistantWatch,
  type AssistantWatchDetail,
  type AssistantWatchOutcome,
  type AssistantWatchState,
  assistantMessageLimit,
  type Session,
  watchIntervalLimits,
  watchQuietStreakLimit,
} from "../../server/contracts.js";
import { ClientError } from "./api.js";
import type { AssistantClient } from "./assistant-api.js";
import { randomUUID } from "./browser-crypto.js";
import { Button, ResourceStatus, StatusBadge } from "./components.js";
import { useResource } from "./resource.js";
import { StartedTasks } from "./thread-view.js";
import { useCommand } from "./today.js";
import { Alert } from "./ui/alert.js";
import { Textarea } from "./ui/textarea.js";
import "./assistant.css";

const pollMs = 5000;

const outcomeLabels: Record<
  AssistantWatchOutcome,
  { label: string; tone: "idle" | "error" | "success" }
> = {
  pending: { label: "Pending", tone: "idle" },
  quiet: { label: "Quiet", tone: "success" },
  failed: { label: "Failed", tone: "error" },
  cancelled: { label: "Cancelled", tone: "idle" },
};

const stateLabels: Record<
  AssistantWatchState,
  { label: string; tone: "success" | "idle" | "neutral" }
> = {
  active: { label: "Active", tone: "success" },
  paused: { label: "Paused", tone: "idle" },
  removed: { label: "Removed", tone: "neutral" },
};

const wikiLabels: Record<
  AssistantWatchDetail["context"]["wiki"]["status"],
  string
> = {
  "not-configured": "No wiki is configured.",
  available: "The wiki is available to read. The agent never changes it.",
  unavailable: "The wiki can't be read, so the agent doesn't use it.",
};

/** How often a watch runs, in words. */
export function scheduleLabel(minutes: number): string {
  const [count, unit] =
    minutes % 1440 === 0
      ? [minutes / 1440, "day"]
      : minutes % 60 === 0
        ? [minutes / 60, "hour"]
        : [minutes, "minute"];
  return count === 1 ? `Every ${unit}` : `Every ${count} ${unit}s`;
}

const createdByLabel = (watch: AssistantWatch) =>
  watch.createdBy === "operator" ? "Created by you" : "Created by an agent";

const instructionLine = (watch: AssistantWatch) =>
  watch.instruction
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? "Instruction withheld";

const when = (at: number) => new Date(at).toLocaleString();

/** How long something ran, rounded to seconds, minutes, or hours and minutes. */
function durationLabel(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
  const minutes = Math.round(ms / 60_000);
  return minutes < 60
    ? `${minutes} min`
    : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

type Usage = NonNullable<AssistantWatch["health"]["windows"][number]["usage"]>;

/** Tokens and, when reported, the runtime's cost estimate. */
function usageLabel(usage: Usage): string {
  const cached = usage.cachedInputTokens
    ? ` (${usage.cachedInputTokens.toLocaleString()} cached)`
    : "";
  const cost =
    usage.costUsd === undefined
      ? ""
      : usage.costUsd > 0 && usage.costUsd < 0.01
        ? ", under $0.01"
        : `, $${usage.costUsd.toFixed(2)}`;
  return `${usage.inputTokens.toLocaleString()} tokens in${cached}, ${usage.outputTokens.toLocaleString()} out${cost}`;
}

/** The newest run with an outcome and the quiet streak, as the list and a watch show them. */
function LastRun({ health }: { health: AssistantWatch["health"] }) {
  if (!health.lastRun) return <span className="muted">No finished runs</span>;
  const outcome = outcomeLabels[health.lastRun.outcome];
  return (
    <>
      <StatusBadge tone={outcome.tone}>
        Last run: {outcome.label}, {when(health.lastRun.at)}
      </StatusBadge>
      {health.quietStreak > 0 && (
        <span className="muted">
          {health.quietStreak === 1
            ? "1 quiet run in a row"
            : `${health.quietStreak === watchQuietStreakLimit ? `${watchQuietStreakLimit}+` : health.quietStreak} quiet runs in a row`}
        </span>
      )}
    </>
  );
}

const healthRows: [
  string,
  (w: AssistantWatch["health"]["windows"][number]) => string,
][] = [
  ["Runs", (w) => `${w.checks}`],
  ["Decisions raised", (w) => `${w.decisions.raised}`],
  ["Answered", (w) => `${w.decisions.answered}`],
  ["Dismissed", (w) => `${w.decisions.dismissed}`],
  ["Snoozed", (w) => `${w.decisions.snoozed}`],
  ["Unanswered", (w) => `${w.decisions.unanswered}`],
  ["Run time", (w) => durationLabel(w.runTimeMs)],
];

/** How much a watch ran and what it asked over the last 14 and 30 days. */
function WatchHealth({ health }: { health: AssistantWatch["health"] }) {
  return (
    <section className="watch-runs" aria-labelledby="watch-health">
      <h2 id="watch-health">Recent activity</h2>
      <table className="watch-health metadata">
        <thead>
          <tr>
            <td />
            {health.windows.map((w) => (
              <th key={w.days} scope="col">
                Last {w.days} days
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {[
            ...healthRows,
            ...(health.windows.some((w) => w.usage)
              ? ([
                  [
                    "Usage",
                    (w: AssistantWatch["health"]["windows"][number]) =>
                      w.usage ? usageLabel(w.usage) : "None reported",
                  ],
                ] as const)
              : []),
          ].map(([label, value]) => (
            <tr key={label}>
              <th scope="row">{label}</th>
              {health.windows.map((w) => (
                <td key={w.days}>{value(w)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** The badge a watch in a persistent gap carries: it has not succeeded for several runs. */
function GapBadge({ since }: { since: number }) {
  return (
    <StatusBadge tone="error">Not succeeding since {when(since)}</StatusBadge>
  );
}

/**
 * Automations: every watch, newest first, with its state, schedule, next run, last outcome,
 * any persistent gap and who created it. Each opens its watch.
 */
export function Automations({
  client,
  session,
}: {
  client: AssistantClient;
  session: Session;
}) {
  const loader = useCallback(
    (signal: AbortSignal) => client.readWatches(signal),
    [client],
  );
  const { state, refresh, poll } = useResource(
    `${session.csrfToken}:watches`,
    loader,
  );
  useEffect(() => {
    const timer = setInterval(() => void poll(), pollMs);
    return () => clearInterval(timer);
  }, [poll]);
  if (!state.data)
    return (
      <ResourceStatus
        state={state}
        retry={() => void refresh()}
        label="Watches"
      />
    );
  if (state.data.watches.length === 0)
    return (
      <p className="body muted">
        No watches yet. Open a thread and choose Watch this thread.
      </p>
    );
  return (
    <ul className="thread-rows watch-rows" aria-label="Watches">
      {state.data.watches.map((watch) => {
        const status = stateLabels[watch.state];
        return (
          <li key={watch.id} className="watch-row">
            <a className="body" href={`/automations/${watch.id}`}>
              {instructionLine(watch)}
            </a>
            <p className="metadata watch-meta">
              <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
              <span className="muted">
                {scheduleLabel(watch.intervalMinutes)}
              </span>
              {watch.nextDueAt !== null && (
                <span className="muted">Next run {when(watch.nextDueAt)}</span>
              )}
              <LastRun health={watch.health} />
              {watch.gap && <GapBadge since={watch.gap.since} />}
              <span className="muted">{createdByLabel(watch)}</span>
            </p>
            <p className="metadata muted">
              Home thread:{" "}
              <a href={`/threads/${watch.homeThreadId}`}>
                {watch.homeThreadTitle ?? "Title withheld"}
              </a>
            </p>
          </li>
        );
      })}
    </ul>
  );
}

/** The fields a watch is created or edited with. */
function WatchFields({
  instruction,
  intervalMinutes,
  disabled,
  withheld = false,
  onChange,
}: {
  instruction: string;
  intervalMinutes: string;
  disabled: boolean;
  /** The current instruction can't be shown: empty keeps it, text replaces it. */
  withheld?: boolean;
  onChange: (fields: { instruction: string; intervalMinutes: string }) => void;
}) {
  return (
    <>
      <label className="field body" htmlFor="watch-instruction">
        Instruction
        <Textarea
          id="watch-instruction"
          autoGrow
          value={instruction}
          readOnly={disabled}
          maxLength={assistantMessageLimit}
          required={!withheld}
          aria-describedby={withheld ? "watch-instruction-hint" : undefined}
          onChange={(event) =>
            onChange({ instruction: event.target.value, intervalMinutes })
          }
        />
      </label>
      {withheld && (
        <p id="watch-instruction-hint" className="metadata muted">
          cab can't show the current instruction safely. Leave this empty to
          keep it, or type a replacement.
        </p>
      )}
      <label className="field body" htmlFor="watch-interval">
        Run every (minutes)
        <input
          id="watch-interval"
          type="number"
          inputMode="numeric"
          min={watchIntervalLimits.min}
          max={watchIntervalLimits.max}
          step={1}
          value={intervalMinutes}
          readOnly={disabled}
          required
          aria-describedby="watch-interval-hint"
          onChange={(event) =>
            onChange({ instruction, intervalMinutes: event.target.value })
          }
        />
      </label>
      <p id="watch-interval-hint" className="metadata muted">
        From 5 minutes to 10,080 (a week).
      </p>
    </>
  );
}

const validInterval = (value: string) => {
  const minutes = Number(value);
  return Number.isInteger(minutes) &&
    minutes >= watchIntervalLimits.min &&
    minutes <= watchIntervalLimits.max
    ? minutes
    : null;
};

/** A new watch's draft for one home thread is under `<key>:<threadId>`. */
const watchCreateStorageKey = "cab.assistant.watch-create.v1";

/**
 * The form's fields, and the request in flight once one is sent. A sent request keeps its
 * command id until the service answers, so a retry after an unknown outcome or a sign-in
 * replays exactly what was sent and can never create a second watch.
 */
const createDraftSchema = z
  .object({
    instruction: z.string(),
    intervalMinutes: z.string(),
    sent: z
      .object({
        commandId: z.string().uuid(),
        instruction: z.string(),
        intervalMinutes: z.number().int(),
      })
      .strict()
      .optional(),
  })
  .strict();
type CreateDraft = z.infer<typeof createDraftSchema>;
const emptyCreateDraft: CreateDraft = {
  instruction: "",
  intervalMinutes: "60",
};

function loadCreateDraft(key: string): CreateDraft {
  try {
    const raw = sessionStorage.getItem(key);
    const parsed =
      raw === null ? undefined : createDraftSchema.safeParse(JSON.parse(raw));
    if (parsed?.success) return parsed.data;
  } catch {
    // Unreadable storage starts empty.
  }
  return emptyCreateDraft;
}

/** Writes the draft and reads it back; false when this browser could not keep it. */
function saveCreateDraft(key: string, draft: CreateDraft | null): boolean {
  try {
    if (!draft) {
      sessionStorage.removeItem(key);
      return sessionStorage.getItem(key) === null;
    }
    const bytes = JSON.stringify(draft);
    sessionStorage.setItem(key, bytes);
    return sessionStorage.getItem(key) === bytes;
  } catch {
    return false;
  }
}

/** Refusals the service gives before it writes, which alone prove no watch was created. */
const noCommitCodes = new Set([
  "invalid-input",
  "body-too-large",
  "unsupported-media",
  "conflict",
  "not-found",
]);

const unconfirmedNotice =
  "We couldn't confirm the watch was created. Retry sends the same request and never creates it twice.";

/**
 * Creates a watch homed in `threadId`: each run is a new request in that thread. The draft is
 * kept in this browser's session; an answer that may follow a commit, sign-in included, keeps
 * the request, and Retry resends it under the same command id.
 */
export function WatchCreate({
  client,
  session,
  threadId,
  onCreated,
}: {
  client: AssistantClient;
  session: Session;
  threadId: string | null;
  onCreated: (watchId: string) => void;
}) {
  const loader = useCallback(
    (signal: AbortSignal) => client.readThread(threadId ?? "", signal),
    [client, threadId],
  );
  const { state } = useResource(
    threadId && `${session.csrfToken}:${threadId}`,
    loader,
  );
  const key = `${watchCreateStorageKey}:${threadId}`;
  const [draft, setDraft] = useState(() =>
    threadId ? loadCreateDraft(key) : emptyCreateDraft,
  );
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  if (!threadId)
    return (
      <p className="body">
        Choose a thread first: open it and choose Watch this thread.
      </p>
    );
  const update = (next: CreateDraft) => {
    setDraft(next);
    // Best effort while editing; sending checks that the request was kept.
    saveCreateDraft(key, next.instruction || next.sent ? next : null);
  };
  const minutes = validInterval(draft.intervalMinutes);
  const send = async () => {
    if (minutes === null) return;
    const sent = draft.sent ?? {
      commandId: randomUUID(),
      instruction: draft.instruction,
      intervalMinutes: minutes,
    };
    if (!saveCreateDraft(key, { ...draft, sent })) {
      setNotice(
        "This browser couldn't keep a copy of the request, so it wasn't sent. Free up storage for this site, then try again.",
      );
      return;
    }
    setDraft({ ...draft, sent });
    setSending(true);
    setNotice(null);
    let result: { watchId: string } | { code: string };
    try {
      const { watch } = await client.createWatch(
        { ...sent, homeThreadId: threadId },
        session.csrfToken,
      );
      result = { watchId: watch.id };
    } catch (error) {
      result = {
        code:
          error instanceof ClientError ? error.code : "command-outcome-unknown",
      };
    }
    // Left before the answer: the request stays stored, so returning offers Retry.
    if (!mounted.current) return;
    setSending(false);
    // An answer settles only its own request, not one discarded or replaced meanwhile.
    if (loadCreateDraft(key).sent?.commandId !== sent.commandId) return;
    if ("watchId" in result) {
      saveCreateDraft(key, null);
      onCreated(result.watchId);
    } else if (noCommitCodes.has(result.code)) {
      update({
        instruction: sent.instruction,
        intervalMinutes: draft.intervalMinutes,
      });
      setNotice(
        result.code === "not-found"
          ? "That thread no longer exists."
          : "The watch was not created. Check the fields and try again.",
      );
    } else setNotice(unconfirmedNotice);
  };
  const unconfirmed = draft.sent !== undefined;
  const shownNotice = notice ?? (unconfirmed ? unconfirmedNotice : null);
  return (
    <form
      className="watch-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!sending) void send();
      }}
    >
      <p className="body">
        Home thread:{" "}
        <a href={`/threads/${threadId}`}>
          {state.data?.thread.title ?? "Loading…"}
        </a>
      </p>
      <p className="metadata muted">
        Each run is a new request in this thread, with the thread's messages as
        context.
      </p>
      <WatchFields
        instruction={draft.instruction}
        intervalMinutes={draft.intervalMinutes}
        disabled={sending || unconfirmed}
        onChange={(fields) => update({ ...draft, ...fields })}
      />
      {shownNotice && (
        <Alert variant={unconfirmed ? "warning" : "destructive"} role="alert">
          {shownNotice}
        </Alert>
      )}
      <div className="decision-actions">
        <Button
          type="submit"
          disabled={sending || !draft.instruction.trim() || minutes === null}
        >
          {unconfirmed ? "Retry" : "Create watch"}
        </Button>
        {unconfirmed && !sending && (
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              update({
                instruction: draft.instruction,
                intervalMinutes: draft.intervalMinutes,
              });
              setNotice(null);
            }}
          >
            Discard
          </Button>
        )}
      </div>
    </form>
  );
}

/**
 * One watch: its instruction, schedule and state with edit, pause or resume and removal; every
 * run, newest first, with a way to cancel a pending one and open it in the home thread; and
 * the threads retained for its runs.
 */
export function WatchDetail({
  client,
  session,
  watchId,
}: {
  client: AssistantClient;
  session: Session;
  watchId: string;
}) {
  const loader = useCallback(
    (signal: AbortSignal) => client.readWatch(watchId, signal),
    [client, watchId],
  );
  const { state, refresh, poll } = useResource(
    `${session.csrfToken}:watch:${watchId}`,
    loader,
  );
  useEffect(() => {
    const timer = setInterval(() => void poll(), pollMs);
    return () => clearInterval(timer);
  }, [poll]);
  const command = useCommand(refresh);
  // Bumped only when the operator's own save succeeds, so the form keeps typed text otherwise.
  const [saves, setSaves] = useState(0);
  // The revision the draft was started from, so a save never overwrites a change made since.
  const [base, setBase] = useState<number | null>(null);
  // After a refused save, the next read pins the draft to the revision it shows.
  const [pinAfter, setPinAfter] = useState<typeof state.data>(null);
  // The latest shown read, so a refused save pins after the read that follows it, not a poll's.
  const shown = useRef(state.data);
  shown.current = state.data;
  const confirm = useRef<HTMLDialogElement>(null);
  const removeButton = useRef<HTMLButtonElement>(null);
  const watch = state.data?.watch;
  if (pinAfter && watch && state.data !== pinAfter) {
    setPinAfter(null);
    setBase(watch.revision);
  }
  if (!watch)
    return (
      <ResourceStatus
        state={state}
        retry={() => void refresh()}
        label="Watch"
      />
    );
  const status = stateLabels[watch.state];
  const removed = watch.state === "removed";
  const update = (change: { state: "active" | "paused" }, failure: string) =>
    command.run(async (commandId) => {
      const sent = watch.revision;
      const saved = await client.updateWatch(
        watch.id,
        { commandId, revision: sent, ...change },
        session.csrfToken,
      );
      // The operator's own pause or resume doesn't make their draft stale, unless a replay's
      // answer also carries a change made elsewhere: then Save is refused and pins instead.
      setBase((prior) =>
        prior === sent && saved.watch.revision === sent + 1
          ? saved.watch.revision
          : prior,
      );
      return saved;
    }, failure);
  return (
    <>
      {state.error && (
        <ResourceStatus
          state={state}
          retry={() => void refresh()}
          label="Watch"
        />
      )}
      <section className="watch-summary" aria-label="Watch">
        <p className="body watch-instruction">
          {watch.instruction ??
            "Withheld: cab can't show this instruction safely."}
        </p>
        <p className="metadata watch-meta">
          <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
          <span className="muted">{scheduleLabel(watch.intervalMinutes)}</span>
          {watch.nextDueAt !== null && (
            <span className="muted">Next run {when(watch.nextDueAt)}</span>
          )}
          <LastRun health={watch.health} />
          <span className="muted">{createdByLabel(watch)}</span>
        </p>
        <p className="metadata muted">
          Home thread:{" "}
          <a href={`/threads/${watch.homeThreadId}`}>
            {watch.homeThreadTitle ?? "Title withheld"}
          </a>
        </p>
        {watch.gap && (
          <Alert variant="destructive">
            This watch hasn't succeeded since {when(watch.gap.since)}. Its runs
            that failed or overran are listed below.
          </Alert>
        )}
        {removed && watch.removedAt !== null && (
          <p className="body muted" role="status">
            Removed {when(watch.removedAt)}. It won't run again; its runs and
            their messages are kept.
          </p>
        )}
        {command.notice}
      </section>
      {!removed && (
        <section className="watch-controls" aria-labelledby="watch-edit">
          <h2 id="watch-edit">Edit</h2>
          <WatchEdit
            key={saves}
            watch={watch}
            busy={command.busy}
            onEdit={() => setBase((prior) => prior ?? watch.revision)}
            onSave={(change) =>
              command.run(async (commandId) => {
                try {
                  const saved = await client.updateWatch(
                    watch.id,
                    { commandId, revision: base ?? watch.revision, ...change },
                    session.csrfToken,
                  );
                  setSaves((n) => n + 1);
                  setBase(null);
                  return saved;
                } catch (error) {
                  // The notice shows the latest; a second Save then overwrites only that.
                  if (error instanceof ClientError && error.code === "conflict")
                    setPinAfter(shown.current);
                  throw error;
                }
              }, "Couldn't save.")
            }
          />
          <div className="decision-actions">
            <Button
              type="button"
              variant="secondary"
              disabled={command.busy}
              onClick={() =>
                watch.state === "active"
                  ? update({ state: "paused" }, "Couldn't pause.")
                  : update({ state: "active" }, "Couldn't resume.")
              }
            >
              {watch.state === "active" ? "Pause" : "Resume"}
            </Button>
            <Button
              ref={removeButton}
              type="button"
              variant="destructive"
              disabled={command.busy}
              onClick={() => confirm.current?.showModal()}
            >
              Remove watch
            </Button>
          </div>
          <dialog
            ref={confirm}
            className="watch-confirm"
            aria-labelledby="watch-confirm-title"
            aria-describedby="watch-confirm-body"
            onClose={() => removeButton.current?.focus()}
          >
            <h2 id="watch-confirm-title">Remove this watch?</h2>
            <p id="watch-confirm-body" className="body">
              It will never run again, and a pending run is cancelled. A run
              already handed to the agent can still finish and add its reply to
              the home thread. Its runs and their messages in the home thread
              are kept. To stop it for a while instead, pause it.
            </p>
            <div className="decision-actions">
              <Button
                type="button"
                variant="secondary"
                // The safe choice has focus first.
                autoFocus
                onClick={() => confirm.current?.close()}
              >
                Keep watch
              </Button>
              <Button
                type="button"
                variant="destructive"
                onClick={() => {
                  confirm.current?.close();
                  command.run(
                    (commandId) =>
                      client.removeWatch(
                        watch.id,
                        { commandId, revision: watch.revision },
                        session.csrfToken,
                      ),
                    "Couldn't remove.",
                  );
                }}
              >
                Remove
              </Button>
            </div>
          </dialog>
        </section>
      )}
      <WatchHealth health={watch.health} />
      <WatchRuns
        watch={watch}
        busy={command.busy}
        onCancel={(occurrenceId) =>
          command.run(
            (commandId) =>
              client.cancelOccurrence(
                watch.id,
                occurrenceId,
                { commandId },
                session.csrfToken,
              ),
            "Couldn't cancel.",
          )
        }
      />
      <WatchContext
        client={client}
        session={session}
        watch={watch}
        busy={command.busy}
        onLink={(threadId) =>
          command.run(
            (commandId) =>
              client.linkWatchContext(
                watch.id,
                { commandId, threadId },
                session.csrfToken,
              ),
            "Couldn't add the thread.",
          )
        }
        onRevoke={(linkId) =>
          command.run(
            (commandId) =>
              client.revokeWatchContext(
                watch.id,
                linkId,
                { commandId },
                session.csrfToken,
              ),
            "Couldn't remove the thread.",
          )
        }
        onThreadLink={(linkId, action) =>
          command.run(
            (commandId) =>
              client.setWatchThreadLink(
                watch.id,
                linkId,
                action,
                { commandId },
                session.csrfToken,
              ),
            action === "revoke"
              ? "Couldn't remove the thread for this watch."
              : "Couldn't restore the thread.",
          )
        }
      />
    </>
  );
}

/** What the operator typed in the edit form; a field not typed in shows the watch's own. */
interface WatchEdited {
  instruction?: string;
  intervalMinutes?: string;
}

/**
 * The change a save sends: only fields typed and different from the watch as now shown, so
 * a poll that changes what is shown never sends text the operator did not type. A withheld
 * instruction is replaced only by non-blank text. Null when a typed field is invalid.
 */
function watchEditChange(
  watch: Pick<AssistantWatch, "instruction" | "intervalMinutes">,
  edited: WatchEdited,
): { instruction?: string; intervalMinutes?: number } | null {
  const minutes =
    edited.intervalMinutes === undefined
      ? watch.intervalMinutes
      : validInterval(edited.intervalMinutes);
  if (minutes === null) return null;
  const instruction = edited.instruction;
  if (
    instruction !== undefined &&
    watch.instruction !== null &&
    !instruction.trim()
  )
    return null;
  const replaced =
    instruction !== undefined &&
    (watch.instruction === null
      ? instruction.trim() !== ""
      : instruction !== watch.instruction);
  return {
    ...(replaced ? { instruction } : {}),
    ...(minutes !== watch.intervalMinutes ? { intervalMinutes: minutes } : {}),
  };
}

/** The edit form: keeps typed text until the operator's own save succeeds. */
function WatchEdit({
  watch,
  busy,
  onEdit,
  onSave,
}: {
  watch: AssistantWatchDetail;
  busy: boolean;
  onEdit: () => void;
  onSave: (change: { instruction?: string; intervalMinutes?: number }) => void;
}) {
  const [edited, setEdited] = useState<WatchEdited>({});
  const withheld = watch.instruction === null;
  const change = watchEditChange(watch, edited);
  const changed = change !== null && Object.keys(change).length > 0;
  return (
    <form
      className="watch-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && change && changed) onSave(change);
      }}
    >
      <WatchFields
        instruction={edited.instruction ?? watch.instruction ?? ""}
        intervalMinutes={
          edited.intervalMinutes ?? String(watch.intervalMinutes)
        }
        disabled={busy}
        withheld={withheld}
        onChange={(fields) => {
          onEdit();
          setEdited((prior) => ({
            ...prior,
            ...(fields.instruction !==
            (prior.instruction ?? watch.instruction ?? "")
              ? { instruction: fields.instruction }
              : {}),
            ...(fields.intervalMinutes !==
            (prior.intervalMinutes ?? String(watch.intervalMinutes))
              ? { intervalMinutes: fields.intervalMinutes }
              : {}),
          }));
        }}
      />
      <div className="decision-actions">
        <Button type="submit" disabled={busy || !changed}>
          Save
        </Button>
      </div>
    </form>
  );
}

/** Every run, newest first: its outcome, missed slots and recovery, linked to its task. */
function WatchRuns({
  watch,
  busy,
  onCancel,
}: {
  watch: AssistantWatchDetail;
  busy: boolean;
  onCancel: (occurrenceId: string) => void;
}) {
  return (
    <section className="watch-runs" aria-labelledby="watch-runs">
      <h2 id="watch-runs">Runs</h2>
      {watch.occurrences.length === 0 ? (
        <p className="body muted">No runs yet.</p>
      ) : (
        <ol className="task-list" aria-label="Runs">
          {watch.occurrences.map((o) => {
            const outcome = outcomeLabels[o.outcome];
            return (
              <li key={o.id} className="task">
                <p className="body">{when(o.occurrenceAt)}</p>
                <p className="metadata task-meta">
                  <StatusBadge tone={outcome.tone}>{outcome.label}</StatusBadge>
                  {o.recovered && (
                    <StatusBadge tone="success">Recovered</StatusBadge>
                  )}
                  {o.attempts.length > 1 && (
                    <span className="muted">
                      {/* A stopped attempt is the operator's, never a failure. */}
                      {`${o.attempts.length} attempts, ${o.attempts.filter((a) => a.state === "failed" && a.stoppedAt === undefined).length} failed${o.attempts.some((a) => a.stoppedAt !== undefined) ? ", 1 stopped" : ""}`}
                    </span>
                  )}
                  {o.attempts.some((a) => a.durationMs !== null) && (
                    <span className="muted">
                      Took{" "}
                      {o.attempts
                        .flatMap((a) =>
                          a.durationMs === null
                            ? []
                            : [durationLabel(a.durationMs)],
                        )
                        .join(", ")}
                    </span>
                  )}
                  {o.attempts.some((a) => a.usage) && (
                    <span className="muted">
                      Used{" "}
                      {o.attempts
                        .flatMap((a) => (a.usage ? [usageLabel(a.usage)] : []))
                        .join("; ")}
                    </span>
                  )}
                  {o.missedSlots > 0 && (
                    <span className="muted">
                      {o.missedSlots === 1
                        ? "1 missed run skipped"
                        : `${o.missedSlots} missed runs skipped`}
                    </span>
                  )}
                  <a href={`/threads/${watch.homeThreadId}?task=${o.taskId}`}>
                    Open in thread
                  </a>
                  {o.outcome === "pending" && (
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={busy}
                      aria-label={`Cancel the run of ${when(o.occurrenceAt)}`}
                      onClick={() => onCancel(o.id)}
                    >
                      Cancel
                    </Button>
                  )}
                </p>
                <StartedTasks
                  created={o.attempts.flatMap((a) => a.created ?? [])}
                />
              </li>
            );
          })}
        </ol>
      )}
      <p className="metadata muted">
        Cancelling stops a run that hasn't started; one already started
        finishes, and its result is kept as cancelled.
      </p>
    </section>
  );
}

/** What the watch's runs may consult besides the home thread: the wiki and its own threads. */
function WatchContext({
  client,
  session,
  watch,
  busy,
  onLink,
  onRevoke,
  onThreadLink,
}: {
  client: AssistantClient;
  session: Session;
  watch: AssistantWatchDetail;
  busy: boolean;
  onLink: (threadId: string) => void;
  onRevoke: (linkId: string) => void;
  onThreadLink: (linkId: string, action: "revoke" | "restore") => void;
}) {
  const loader = useCallback(
    (signal: AbortSignal) => client.readInbox(signal),
    [client],
  );
  const { state: inbox } = useResource(
    `${session.csrfToken}:watch-context`,
    loader,
  );
  const [target, setTarget] = useState("");
  const { inherited, links, wiki } = watch.context;
  const linked = new Set([
    ...links.map((link) => link.threadId),
    ...inherited.filter((l) => !l.excluded).map((l) => l.threadId),
  ]);
  const shared = inherited.some((l) => !l.excluded) || links.length > 0;
  const unusable = (link: { usable: boolean; reason?: string | undefined }) =>
    !link.usable && (
      <span className="metadata muted">
        {link.reason === "too-large"
          ? "Not shared: its latest message is too large to include."
          : "Not shared: cab can't redact it safely."}
      </span>
    );
  const choices = (inbox.data?.rows ?? []).filter(
    (row) => row.threadId !== watch.homeThreadId && !linked.has(row.threadId),
  );
  return (
    <section className="thread-context" aria-labelledby="watch-context">
      <h2 id="watch-context">Context</h2>
      <p className="body muted">
        {shared
          ? "Each run uses its home thread and the threads below."
          : "Each run uses only its home thread."}{" "}
        {wikiLabels[wiki.status]} Threads the home thread keeps are shared
        unless removed for this watch; threads linked for one request never are.
      </p>
      {inherited.length > 0 && (
        <ul className="context-links" aria-label="Threads from the home thread">
          {inherited.map((link) => (
            <li key={link.id} className="context-link">
              <a className="body" href={`/threads/${link.threadId}`}>
                {link.title ?? "Title withheld"}
              </a>
              <StatusBadge>
                {link.excluded
                  ? "Removed for this watch"
                  : "Kept by the home thread"}
              </StatusBadge>
              {!link.excluded && unusable(link)}
              {watch.state !== "removed" && (
                <Button
                  variant="secondary"
                  disabled={busy}
                  aria-label={`${link.excluded ? "Restore" : "Remove"} ${link.title ?? "linked thread"} for this watch`}
                  onClick={() =>
                    onThreadLink(link.id, link.excluded ? "restore" : "revoke")
                  }
                >
                  {link.excluded ? "Restore" : "Remove for this watch"}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {links.length > 0 && (
        <ul className="context-links" aria-label="Threads for this watch">
          {links.map((link) => (
            <li key={link.id} className="context-link">
              <a className="body" href={`/threads/${link.threadId}`}>
                {link.title ?? "Title withheld"}
              </a>
              <StatusBadge>Kept for this watch</StatusBadge>
              {unusable(link)}
              <Button
                variant="secondary"
                disabled={busy}
                aria-label={`Remove ${link.title ?? "linked thread"}`}
                onClick={() => onRevoke(link.id)}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
      {watch.state !== "removed" && (
        <form
          className="context-add"
          onSubmit={(event) => {
            event.preventDefault();
            if (busy || !target) return;
            onLink(target);
            setTarget("");
          }}
        >
          <label className="field body" htmlFor="watch-context-thread">
            Add a thread
            <select
              id="watch-context-thread"
              data-slot="native-select"
              value={target}
              disabled={busy}
              onChange={(event) => setTarget(event.target.value)}
            >
              <option value="">Choose a thread</option>
              {choices.map((row) => (
                <option key={row.threadId} value={row.threadId}>
                  {row.title}
                </option>
              ))}
            </select>
          </label>
          <div className="decision-actions">
            <p className="metadata muted">
              For every run of this watch, until removed.
            </p>
            <Button
              type="submit"
              variant="secondary"
              disabled={busy || !target}
            >
              Add
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}
