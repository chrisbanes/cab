import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  type AssistantStandingInstruction,
  type AssistantWatch,
  type AssistantWatchDetail,
  type AssistantWatchFilePreviewResponse,
  type AssistantWatchOutcome,
  type AssistantWatchState,
  assistantMessageLimit,
  watchFileLimit,
  canonicalTimeZone,
  type Session,
  watchDailyTimePattern,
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
import { useChanges } from "./changes.js";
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

/**
 * When a watch runs, in words. A daily watch's `intervalMinutes` is its overrun bound, not its
 * schedule, so it reads as its local time and zone.
 */
export function scheduleLabel(
  watch: Pick<AssistantWatch, "intervalMinutes" | "daily">,
): string {
  if (watch.daily)
    return `Daily at ${watch.daily.time} (${watch.daily.timeZone})`;
  const minutes = watch.intervalMinutes;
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

/** A moment in this browser's zone, or in `timeZone` with its name when this browser knows it. */
function when(at: number, timeZone?: string): string {
  try {
    if (timeZone)
      return new Date(at).toLocaleString(undefined, {
        timeZone,
        dateStyle: "medium",
        timeStyle: "short",
      });
  } catch {
    // A zone this browser doesn't know: its own zone instead.
  }
  return new Date(at).toLocaleString();
}

/** When a watch next runs; a daily watch's in its own zone. */
const nextRunLabel = (
  watch: Pick<AssistantWatch, "daily">,
  nextDueAt: number,
) => `Next run ${when(nextDueAt, watch.daily?.timeZone)}`;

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
      <h2 id="watch-health" className="section-heading">
        Recent activity
      </h2>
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
 * any persistent gap and who created it. Each opens its watch. Below them, the daily looks at Today.
 */
export function Automations({
  client,
  session,
  onImported,
}: {
  client: AssistantClient;
  session: Session;
  onImported: (watchId: string) => void;
}) {
  return (
    <>
      <WatchImport client={client} session={session} onImported={onImported} />
      <WatchList client={client} session={session} />
      <StandingInstructionList client={client} session={session} />
      <LookCounts client={client} session={session} />
    </>
  );
}

const tooLarge = `The file is larger than ${watchFileLimit / 1024} KiB`;

/** What an import sent, kept so Retry resends exactly it. */
interface SentImport {
  commandId: string;
  file: string;
  active: boolean;
}

/**
 * Imports a watch file: a bundled starter, a chosen file or pasted text. Preview shows what the
 * server's parser reads, or its refusal naming the field; import then makes the watch paused
 * unless chosen active, and opens it. A preview gets its own command id, and Retry after an
 * unconfirmed import resends the same request, so a watch is never made twice.
 */
function WatchImport({
  client,
  session,
  onImported,
}: {
  client: AssistantClient;
  session: Session;
  onImported: (watchId: string) => void;
}) {
  const loader = useCallback(
    (signal: AbortSignal) => client.readWatchStarters(signal),
    [client],
  );
  const { state, refresh } = useResource(
    `${session.csrfToken}:watch-starters`,
    loader,
  );
  const [text, setText] = useState("");
  const [preview, setPreview] = useState<AssistantWatchFilePreviewResponse>();
  const [active, setActive] = useState(false);
  const [commandId, setCommandId] = useState(randomUUID);
  const [sent, setSent] = useState<SentImport>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const edit = (next: string) => {
    setText(next);
    // A new file never inherits the last one's choice: it starts paused.
    setActive(false);
    setPreview(undefined);
    setNotice(null);
    setCommandId(randomUUID());
  };
  const check = async () => {
    setBusy(true);
    setNotice(null);
    try {
      setPreview(await client.previewWatchFile(text, session.csrfToken));
    } catch (error) {
      setPreview(undefined);
      setNotice(
        error instanceof ClientError && error.code === "body-too-large"
          ? tooLarge
          : "The file couldn't be checked. Try again.",
      );
    }
    if (mounted.current) setBusy(false);
  };
  const send = async () => {
    const request = sent ?? { commandId, file: text, active };
    setSent(request);
    setBusy(true);
    setNotice(null);
    try {
      const { watch } = await client.importWatchFile(
        request,
        session.csrfToken,
      );
      onImported(watch.id);
      return;
    } catch (error) {
      const code =
        error instanceof ClientError ? error.code : "command-outcome-unknown";
      if (code === "command-outcome-unknown")
        setNotice(
          "We couldn't confirm the watch was imported. Retry sends the same request and never imports it twice.",
        );
      else {
        setSent(undefined);
        setNotice("The watch was not imported. Check the file and try again.");
      }
    }
    if (mounted.current) setBusy(false);
  };
  const pick = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > watchFileLimit) {
      edit("");
      setNotice(tooLarge);
    } else edit(await file.text());
  };
  const shown =
    preview && "watchFile" in preview ? preview.watchFile : undefined;
  const missing =
    preview && "watchFile" in preview ? preview.missingDomains : [];
  return (
    <section className="watch-form" aria-labelledby="import-heading">
      <h2 id="import-heading" className="section-heading">
        Import a watch
      </h2>
      <p className="metadata muted">
        Start from a bundled watch, a file or pasted text. You choose whether it
        runs before it is made.
      </p>
      {!state.data && (
        <ResourceStatus
          state={state}
          retry={() => void refresh()}
          label="Starters"
        />
      )}
      {state.data && (
        <div className="decision-actions flex-wrap">
          {state.data.starters.map((starter) => (
            <Button
              key={starter.id}
              type="button"
              variant="secondary"
              disabled={busy || sent !== undefined}
              onClick={() => edit(starter.file)}
            >
              {starter.name}
            </Button>
          ))}
        </div>
      )}
      <label className="field body" htmlFor="watch-import-file">
        Watch file
        <input
          id="watch-import-file"
          type="file"
          accept=".md,text/markdown,text/plain"
          disabled={busy || sent !== undefined}
          onChange={(event) => {
            void pick(event.target.files?.[0]);
            event.target.value = "";
          }}
        />
      </label>
      <label className="field body" htmlFor="watch-import-text">
        Or paste its text
        <Textarea
          id="watch-import-text"
          autoGrow
          value={text}
          readOnly={busy || sent !== undefined}
          onChange={(event) => edit(event.target.value)}
        />
      </label>
      <div className="decision-actions mb-6">
        <Button
          type="button"
          variant="secondary"
          disabled={busy || sent !== undefined || !text.trim()}
          onClick={() => void check()}
        >
          Preview
        </Button>
      </div>
      {preview && "refusal" in preview && (
        <Alert variant="destructive" role="alert">
          <span className="watch-instruction">{preview.refusal}</span>
        </Alert>
      )}
      {shown && (
        <form
          className="watch-form"
          aria-label="Preview"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy) void send();
          }}
        >
          <p className="body">{shown.name}</p>
          <p className="metadata muted">
            {scheduleLabel({
              intervalMinutes: shown.intervalMinutes ?? 1440,
              daily: shown.daily ?? null,
            })}
          </p>
          {shown.requires && shown.requires.length > 0 && (
            <p className="metadata muted">Needs: {shown.requires.join(", ")}</p>
          )}
          {missing.length > 0 && (
            <Alert variant="warning">
              Its runs need {missing.join(", ")}. Add{" "}
              {missing.length === 1 ? "it" : "them"} to network.allowedDomains
              in config.json, or they can't reach{" "}
              {missing.length === 1 ? "it" : "them"}.
            </Alert>
          )}
          <p className="body watch-instruction">{shown.instruction}</p>
          <fieldset
            className="watch-form"
            disabled={busy || sent !== undefined}
          >
            <legend className="body">When it is made</legend>
            <label className="body">
              <input
                type="radio"
                name="watch-import-state"
                checked={!active}
                onChange={() => setActive(false)}
              />{" "}
              Start paused
            </label>
            <label className="body">
              <input
                type="radio"
                name="watch-import-state"
                checked={active}
                onChange={() => setActive(true)}
              />{" "}
              Start active
            </label>
          </fieldset>
          <div className="decision-actions">
            <Button type="submit" disabled={busy}>
              {sent ? "Retry" : "Import watch"}
            </Button>
            {sent && !busy && (
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  setSent(undefined);
                  setNotice(null);
                  setCommandId(randomUUID());
                }}
              >
                Discard
              </Button>
            )}
          </div>
        </form>
      )}
      {notice && (
        <Alert variant={sent ? "warning" : "destructive"} role="alert">
          {notice}
        </Alert>
      )}
    </section>
  );
}

/** How often the operator looked at Today each day, and how many of those looks an alert began. */
/** Who gave or withdrew a standing instruction, as its record names them. */
function byLabel(by: string): string {
  return by === "operator" ? "you" : "a credential";
}

function standingRecord(instruction: AssistantStandingInstruction): string {
  const given = `Given by ${byLabel(instruction.grantedBy)} ${when(instruction.grantedAt)}`;
  return instruction.withdrawnAt === null || instruction.withdrawnBy === null
    ? given
    : `${given}; withdrawn by ${byLabel(instruction.withdrawnBy)} ${when(instruction.withdrawnAt)}`;
}

/**
 * Standing instructions the operator gave by accepting an agent's request, active first. cab
 * records them and lists them to agents; it neither interprets nor enforces them. An active one
 * can be withdrawn; asking again is the only way back.
 */
function StandingInstructionList({
  client,
  session,
}: {
  client: AssistantClient;
  session: Session;
}) {
  const loader = useCallback(
    (signal: AbortSignal) => client.readStandingInstructions(signal),
    [client],
  );
  const { state, refresh } = useResource(
    `${session.csrfToken}:standing-instructions`,
    loader,
  );
  const command = useCommand(refresh);
  const listed = state.data?.standingInstructions;
  return (
    <section className="watch-runs" aria-labelledby="standing-heading">
      <h2 id="standing-heading" className="section-heading">
        Standing instructions
      </h2>
      <p className="body muted">
        cab records these; it doesn't enforce them. Agents check them before
        acting.
      </p>
      {command.notice}
      {!listed ? (
        <ResourceStatus
          state={state}
          retry={() => void refresh()}
          label="Standing instructions"
        />
      ) : listed.length === 0 ? (
        <p className="body muted">
          None yet. When an agent asks you to give one, it's a decision in
          Today.
        </p>
      ) : (
        <ul
          className="thread-rows watch-rows"
          aria-label="Standing instructions"
        >
          {listed.map((instruction) => {
            const active = instruction.status === "active";
            return (
              <li key={instruction.id} className="watch-row">
                <p className="body">
                  {instruction.text ??
                    "Withheld: cab can't show this instruction safely."}
                </p>
                <p className="metadata watch-meta">
                  <StatusBadge tone={active ? "success" : "neutral"}>
                    {active ? "Active" : "Withdrawn"}
                  </StatusBadge>
                  <span className="muted">{standingRecord(instruction)}</span>
                  <a href={`/threads/${instruction.threadId}`}>Asked in</a>
                </p>
                {active && (
                  <div className="decision-actions">
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={command.busy}
                      aria-label={`Withdraw ${instruction.text ?? "this standing instruction"}`}
                      onClick={() =>
                        command.run(
                          (commandId) =>
                            client.withdrawStandingInstruction(
                              instruction.id,
                              { commandId, revision: instruction.revision },
                              session.csrfToken,
                            ),
                          "Couldn't withdraw.",
                        )
                      }
                    >
                      Withdraw
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function LookCounts({
  client,
  session,
}: {
  client: AssistantClient;
  session: Session;
}) {
  const loader = useCallback(
    (signal: AbortSignal) => client.readLooks(signal),
    [client],
  );
  const { state, refresh } = useResource(`${session.csrfToken}:looks`, loader);
  return (
    <section className="watch-runs" aria-labelledby="looks-heading">
      <h2 id="looks-heading" className="section-heading">
        Looks at Today
      </h2>
      {!state.data ? (
        <ResourceStatus
          state={state}
          retry={() => void refresh()}
          label="Looks"
        />
      ) : state.data.days.length === 0 ? (
        <p className="body muted">No looks in the last 30 days.</p>
      ) : (
        <table className="watch-health metadata">
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col">Looks</th>
              <th scope="col">From alerts</th>
            </tr>
          </thead>
          <tbody>
            {state.data.days.map((day) => (
              <tr key={day.day}>
                <th scope="row">{day.day}</th>
                <td>{day.looks}</td>
                <td>{day.alertLooks}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function WatchList({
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
  useChanges(poll);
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
        No watches yet. Open a thread and choose Watch this thread, or import
        one above.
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
              <span className="muted">{scheduleLabel(watch)}</span>
              {watch.nextDueAt !== null && (
                <span className="muted">
                  {nextRunLabel(watch, watch.nextDueAt)}
                </span>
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

/** This browser's time zone: a new daily schedule's default. */
const browserTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** What the watch form holds, as typed. */
interface WatchFieldValues {
  instruction: string;
  kind: "interval" | "daily";
  intervalMinutes: string;
  time: string;
  timeZone: string;
}

type WatchSchedule =
  { intervalMinutes: number } | { daily: { time: string; timeZone: string } };

/** The schedule the fields describe, as the service takes it; null when a field is invalid. */
function scheduleOf(fields: WatchFieldValues): WatchSchedule | null {
  if (fields.kind === "interval") {
    const minutes = Number(fields.intervalMinutes);
    return Number.isInteger(minutes) &&
      minutes >= watchIntervalLimits.min &&
      minutes <= watchIntervalLimits.max
      ? { intervalMinutes: minutes }
      : null;
  }
  const timeZone = canonicalTimeZone(fields.timeZone.trim());
  return watchDailyTimePattern.test(fields.time) && timeZone
    ? { daily: { time: fields.time, timeZone } }
    : null;
}

/** The fields a watch is created or edited with. */
function WatchFields({
  values,
  disabled,
  withheld = false,
  onChange,
}: {
  values: WatchFieldValues;
  disabled: boolean;
  /** The current instruction can't be shown: empty keeps it, text replaces it. */
  withheld?: boolean;
  onChange: (fields: WatchFieldValues) => void;
}) {
  const set = (change: Partial<WatchFieldValues>) =>
    onChange({ ...values, ...change });
  const zoneKnown =
    values.kind !== "daily" ||
    canonicalTimeZone(values.timeZone.trim()) !== undefined;
  return (
    <>
      <label className="field body" htmlFor="watch-instruction">
        Instruction
        <Textarea
          id="watch-instruction"
          autoGrow
          value={values.instruction}
          readOnly={disabled}
          maxLength={assistantMessageLimit}
          required={!withheld}
          aria-describedby={withheld ? "watch-instruction-hint" : undefined}
          onChange={(event) => set({ instruction: event.target.value })}
        />
      </label>
      {withheld && (
        <p id="watch-instruction-hint" className="metadata muted">
          cab can't show the current instruction safely. Leave this empty to
          keep it, or type a replacement.
        </p>
      )}
      <label className="field body" htmlFor="watch-schedule">
        Schedule
        <select
          id="watch-schedule"
          data-slot="native-select"
          value={values.kind}
          disabled={disabled}
          onChange={(event) =>
            set({ kind: event.target.value === "daily" ? "daily" : "interval" })
          }
        >
          <option value="interval">On an interval</option>
          <option value="daily">Daily at a time</option>
        </select>
      </label>
      {values.kind === "interval" ? (
        <>
          <label className="field body" htmlFor="watch-interval">
            Run every (minutes)
            <input
              id="watch-interval"
              type="number"
              inputMode="numeric"
              min={watchIntervalLimits.min}
              max={watchIntervalLimits.max}
              step={1}
              value={values.intervalMinutes}
              readOnly={disabled}
              required
              aria-describedby="watch-interval-hint"
              onChange={(event) => set({ intervalMinutes: event.target.value })}
            />
          </label>
          <p id="watch-interval-hint" className="metadata muted">
            From 5 minutes to 10,080 (a week).
          </p>
        </>
      ) : (
        <>
          <label className="field body" htmlFor="watch-time">
            Time
            <input
              id="watch-time"
              type="time"
              value={values.time}
              readOnly={disabled}
              required
              onChange={(event) => set({ time: event.target.value })}
            />
          </label>
          <label className="field body" htmlFor="watch-time-zone">
            Time zone
            <input
              id="watch-time-zone"
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={values.timeZone}
              readOnly={disabled}
              required
              aria-invalid={!zoneKnown}
              aria-describedby="watch-time-zone-hint"
              onChange={(event) => set({ timeZone: event.target.value })}
            />
          </label>
          <p id="watch-time-zone-hint" className="metadata muted">
            {zoneKnown
              ? "An IANA time zone, such as Europe/London. It runs once a day at this time there, through clock changes."
              : "This browser doesn't know that time zone. Use an IANA name, such as Europe/London."}
          </p>
        </>
      )}
    </>
  );
}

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
    // Defaults keep a draft stored before daily schedules existed.
    kind: z.enum(["interval", "daily"]).default("interval"),
    time: z.string().default("09:00"),
    timeZone: z.string().default(browserTimeZone),
    sent: z
      .object({
        commandId: z.string().uuid(),
        instruction: z.string(),
        intervalMinutes: z.number().int().optional(),
        daily: z
          .object({ time: z.string(), timeZone: z.string() })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
type CreateDraft = z.infer<typeof createDraftSchema>;
const emptyCreateDraft: CreateDraft = {
  instruction: "",
  intervalMinutes: "60",
  kind: "interval",
  time: "09:00",
  timeZone: browserTimeZone,
};

/** The draft's fields without the request in flight. */
function unsent({ sent: _, ...fields }: CreateDraft): CreateDraft {
  return fields;
}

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
  const schedule = scheduleOf(draft);
  const send = async () => {
    if (schedule === null) return;
    const sent = draft.sent ?? {
      commandId: randomUUID(),
      instruction: draft.instruction,
      ...schedule,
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
      update({ ...unsent(draft), instruction: sent.instruction });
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
        values={draft}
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
          disabled={sending || !draft.instruction.trim() || schedule === null}
        >
          {unconfirmed ? "Retry" : "Create watch"}
        </Button>
        {unconfirmed && !sending && (
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              update(unsent(draft));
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
  useChanges(poll);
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
          <span className="muted">{scheduleLabel(watch)}</span>
          {watch.nextDueAt !== null && (
            <span className="muted">
              {nextRunLabel(watch, watch.nextDueAt)}
            </span>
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
          <h2 id="watch-edit" className="section-heading">
            Edit
          </h2>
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
            <h2 id="watch-confirm-title" className="section-heading">
              Remove this watch?
            </h2>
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
type WatchEdited = Partial<WatchFieldValues>;
const scheduleFields = ["kind", "intervalMinutes", "time", "timeZone"] as const;

interface WatchChange {
  instruction?: string;
  intervalMinutes?: number;
  daily?: { time: string; timeZone: string };
}

/** The form's fields as the watch now stands. */
const shownFields = (
  watch: Pick<AssistantWatch, "instruction" | "intervalMinutes" | "daily">,
): WatchFieldValues => ({
  instruction: watch.instruction ?? "",
  kind: watch.daily ? "daily" : "interval",
  // A daily watch's interval is only its overrun bound; switching offers the form's default.
  intervalMinutes: watch.daily ? "60" : String(watch.intervalMinutes),
  time: watch.daily?.time ?? "09:00",
  timeZone: watch.daily?.timeZone ?? browserTimeZone,
});

/**
 * The change a save sends: only fields typed and different from the watch as now shown, so
 * a poll that changes what is shown never sends text the operator did not type. A withheld
 * instruction is replaced only by non-blank text. Null when a typed field is invalid.
 */
function watchEditChange(
  watch: Pick<AssistantWatch, "instruction" | "intervalMinutes" | "daily">,
  edited: WatchEdited,
): WatchChange | null {
  // Only a schedule the edit touches is checked, so an instruction edit never depends on
  // this browser knowing the stored zone.
  const schedule = scheduleFields.some((key) => edited[key] !== undefined)
    ? scheduleOf({ ...shownFields(watch), ...edited })
    : undefined;
  if (schedule === null) return null;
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
  const rescheduled =
    schedule !== undefined &&
    ("daily" in schedule
      ? schedule.daily.time !== watch.daily?.time ||
        schedule.daily.timeZone !== watch.daily?.timeZone
      : watch.daily !== null ||
        schedule.intervalMinutes !== watch.intervalMinutes);
  return {
    ...(replaced ? { instruction } : {}),
    ...(rescheduled ? schedule : {}),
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
  onSave: (change: WatchChange) => void;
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
        values={{ ...shownFields(watch), ...edited }}
        disabled={busy}
        withheld={withheld}
        onChange={(fields) => {
          onEdit();
          setEdited((prior) => {
            const shown = { ...shownFields(watch), ...prior };
            const next = { ...prior };
            for (const key of Object.keys(fields) as (keyof WatchFieldValues)[])
              if (fields[key] !== shown[key])
                Object.assign(next, { [key]: fields[key] });
            return next;
          });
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
      <h2 id="watch-runs" className="section-heading">
        Runs
      </h2>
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
                  {o.outcome === "failed" && o.checkFailure && (
                    // Agent text: plain React text only.
                    <span className="muted">{o.checkFailure}</span>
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
      <h2 id="watch-context" className="section-heading">
        Context
      </h2>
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
