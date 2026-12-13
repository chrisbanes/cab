import { useCallback, useEffect, useRef, useState } from "react";
import {
  canSupplyCustomText,
  type QuestionAnswers,
  type QuestionForm,
} from "../../server/questions.js";
import type {
  AssistantDecision,
  AssistantTodayResponse,
} from "../../server/contracts.js";
import type { Session } from "../../server/contracts.js";
import { ClientError } from "./api.js";
import type { AssistantClient } from "./assistant-api.js";
import { randomUUID } from "./browser-crypto.js";
import { Button, ResourceStatus, StatusBadge } from "./components.js";
import {
  deadlineNote,
  settledAnnouncement,
  settledElsewhereNote,
  snoozeChoices,
  statusLabels,
} from "./decision-presentation.js";
import { answerSummary } from "./question-response-state.js";
import { useResource } from "./resource.js";
import { Alert } from "./ui/alert.js";
import { Textarea } from "./ui/textarea.js";
import "./assistant.css";

const pollMs = 5000;

const refusalCopy: Record<string, string> = {
  conflict:
    "This decision changed or was already settled. Showing the latest; choose again to send a new answer.",
  "invalid-input": "Answer every required question.",
  forbidden: "cab can't show this question safely, so it can't be answered.",
};

/** Answers that start as the form preselects: chosen options, prefilled text. */
function initialAnswers(form: QuestionForm): QuestionAnswers {
  return Object.fromEntries(
    form.questions.map((q) => [
      q.id,
      q.kind === "free-text"
        ? { optionIds: [], text: q.preselected ?? "" }
        : { optionIds: q.preselected ?? [], text: "" },
    ]),
  );
}

type Settled = "answered" | "dismissed";

const shownTime = (at: number) => new Date(at).toLocaleString();

/** A keyed snooze, archive or restore request: `send` puts its fixed body under `commandId`. */
interface Command {
  send: (commandId: string) => Promise<unknown>;
  commandId: string;
  failure: string;
}

/**
 * Runs one snooze, archive or restore request at a time. After an unknown outcome it keeps the
 * request and offers Retry, which resends exactly it under the same command id (so a replay
 * changes nothing more), or Discard; other actions wait meanwhile. `notice` shows the outcome.
 */
export function useCommand(onDone: () => void) {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [unconfirmed, setUnconfirmed] = useState<Command | null>(null);
  const send = async (command: Command) => {
    setPending(true);
    setFailed(null);
    try {
      await command.send(command.commandId);
      setUnconfirmed(null);
      onDone();
    } catch (error) {
      const code =
        error instanceof ClientError ? error.code : "command-outcome-unknown";
      if (code === "command-outcome-unknown") {
        setUnconfirmed(command);
        setFailed(
          "We couldn't confirm this was recorded. Retry sends the same request.",
        );
        return;
      }
      setUnconfirmed(null);
      if (code !== "unauthenticated")
        setFailed(
          code === "conflict"
            ? `${command.failure} It changed meanwhile; showing the latest.`
            : `${command.failure} Try again.`,
        );
      if (code === "conflict") onDone();
    } finally {
      setPending(false);
    }
  };
  const run = (command: Command["send"], failure: string) =>
    void send({ send: command, commandId: randomUUID(), failure });
  const notice = failed && (
    <Alert variant={unconfirmed ? "warning" : "destructive"} role="alert">
      {failed}
      {unconfirmed && (
        <span className="command-retry">
          <Button
            type="button"
            disabled={pending}
            onClick={() => void send(unconfirmed)}
          >
            Retry
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={pending}
            onClick={() => {
              setUnconfirmed(null);
              setFailed(null);
              onDone();
            }}
          >
            Discard
          </Button>
        </span>
      )}
    </Alert>
  );
  return { run, busy: pending || unconfirmed !== null, notice };
}

/** Snooze choices behind one Snooze disclosure; `label` names what is snoozed. */
export function SnoozeMenu({
  label,
  disabled,
  onSnooze,
}: {
  label: string;
  disabled: boolean;
  onSnooze: (until: number) => void;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  return (
    <details ref={menu} className="snooze-menu">
      <summary className="snooze-summary" aria-label={label}>
        Snooze
      </summary>
      <div className="snooze-choices">
        {snoozeChoices(new Date()).map((choice, index) => (
          <Button
            key={choice.label}
            type="button"
            variant="secondary"
            disabled={disabled}
            onClick={() => {
              if (menu.current) menu.current.open = false;
              // From the time of the click: the page may have been open a while.
              const until = snoozeChoices(new Date())[index]?.until;
              if (until !== undefined) onSnooze(until);
            }}
          >
            {choice.label}
          </Button>
        ))}
      </div>
    </details>
  );
}

/**
 * One decision: its question, evidence and each option's consequence, with Answer and
 * Dismiss while it is open, or its recorded disposition once it is not. A retry after an
 * unconfirmed send reuses the same command id, so it can never record twice.
 */
export function DecisionCard({
  decision,
  client,
  session,
  onSettled,
  onSnoozed,
  threadLink,
  highlighted,
}: {
  decision: AssistantDecision;
  client: AssistantClient;
  session: Session;
  /** `conflict`: refused as changed or already settled; the caller rereads it. */
  onSettled: (
    decision: AssistantDecision,
    action: Settled | "conflict",
  ) => void;
  /** The decision's snooze changed; the caller rereads it. */
  onSnoozed: () => void;
  /** Today links each decision to its place in the thread. */
  threadLink?: boolean;
  /** The decision a link opened, marked until the page is left. */
  highlighted?: boolean;
}) {
  const snooze = useCommand(onSnoozed);
  const snoozeUntil = (until: number | null) =>
    snooze.run(
      (commandId) =>
        client.snoozeDecision(
          decision.id,
          { commandId, until },
          session.csrfToken,
        ),
      until === null ? "Couldn't end the snooze." : "Couldn't snooze.",
    );
  const deadline = deadlineNote(decision, shownTime);
  const [answers, setAnswers] = useState<QuestionAnswers>(() =>
    decision.form ? initialAnswers(decision.form) : {},
  );
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // The whole request whose outcome is unknown: only its own retry is offered, and it resends
  // exactly this, whatever the decision now shows.
  const [unconfirmed, setUnconfirmed] = useState<{
    action: Settled;
    commandId: string;
    expectedRevision: number;
    answers: QuestionAnswers;
  } | null>(null);
  const headingId = `decision-${decision.id}-question`;
  const formId = `decision-${decision.id}-form`;
  const open = decision.status === "open";
  const status = statusLabels[decision.status];
  // A settled decision shows what was recorded, never the form's preselection or a draft.
  const shownAnswers = open ? answers : (decision.answers ?? {});

  const send = async (action: Settled) => {
    const command = unconfirmed ?? {
      action,
      commandId: randomUUID(),
      expectedRevision: decision.revision,
      answers,
    };
    setSending(true);
    setNotice(null);
    try {
      const { decision: settled } =
        command.action === "answered"
          ? await client.answerDecision(
              decision.id,
              {
                commandId: command.commandId,
                expectedRevision: command.expectedRevision,
                answers: command.answers,
              },
              session.csrfToken,
            )
          : await client.dismissDecision(
              decision.id,
              {
                commandId: command.commandId,
                expectedRevision: command.expectedRevision,
              },
              session.csrfToken,
            );
      setUnconfirmed(null);
      onSettled(settled, command.action);
    } catch (error) {
      const code =
        error instanceof ClientError ? error.code : "command-outcome-unknown";
      if (code === "command-outcome-unknown") {
        setUnconfirmed(command);
        setNotice(
          "We couldn't confirm this was recorded. Retry sends the same choice and never records it twice.",
        );
      } else if (code !== "unauthenticated") {
        setUnconfirmed(null);
        setNotice(refusalCopy[code] ?? "Not recorded. Try again.");
        if (code === "conflict") onSettled(decision, "conflict");
      }
    } finally {
      setSending(false);
    }
  };

  const recorded =
    decision.form && decision.answers
      ? answerSummary(decision.form, decision.answers).lines
      : [];
  const frozen = sending || unconfirmed !== null;
  const retrying = unconfirmed?.action;
  return (
    <article
      id={`decision-${decision.id}`}
      className="decision"
      tabIndex={-1}
      aria-labelledby={headingId}
      data-status={decision.status}
      data-highlighted={highlighted || undefined}
    >
      <h3 id={headingId} className="decision-question">
        {decision.question ?? "Question withheld: cab can't show it safely."}
      </h3>
      <p className="decision-meta metadata">
        <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
        {decision.disposedAt !== null && (
          <span className="muted">
            {new Date(decision.disposedAt).toLocaleString()}
          </span>
        )}
        {threadLink && (
          <a href={`/threads/${decision.threadId}?decision=${decision.id}`}>
            Open in thread
          </a>
        )}
      </p>
      {open && deadline && (
        <p
          className="body decision-deadline"
          data-at-risk={decision.atRisk || undefined}
        >
          {deadline}
        </p>
      )}
      {open && decision.snoozedUntil !== null && (
        <p className="metadata muted">
          Snoozed until {shownTime(decision.snoozedUntil)}
        </p>
      )}
      {decision.form && (
        <form
          id={formId}
          className="decision-form"
          aria-labelledby={headingId}
          onSubmit={(event) => {
            event.preventDefault();
            if (open && !sending && retrying !== "dismissed")
              void send("answered");
          }}
        >
          {decision.form.questions.map((q, index) => (
            <Question
              key={q.id}
              // By position: an agent's question and option ids never shape DOM ids.
              id={`decision-${decision.id}-q${index}`}
              question={q}
              // A plain question's only description is the question already shown above.
              showDescription={
                decision.kind !== "plain" || q.description !== decision.question
              }
              // Own properties only: an id such as `constructor` is not an answer.
              answer={
                Object.hasOwn(shownAnswers, q.id)
                  ? shownAnswers[q.id]!
                  : { optionIds: [], text: "" }
              }
              disabled={!open || frozen}
              onChange={(answer) =>
                setAnswers((prior) => ({ ...prior, [q.id]: answer }))
              }
            />
          ))}
          {recorded.length > 0 && (
            <p className="body decision-recorded">
              Recorded answer: {recorded.join("; ")}
            </p>
          )}
        </form>
      )}
      {notice && (
        <Alert variant={unconfirmed ? "warning" : "destructive"} role="alert">
          {notice}
        </Alert>
      )}
      {open && (
        <div className="decision-actions">
          {/* An unconfirmed answer is retried even if its form is now withheld. */}
          {(retrying ? retrying === "answered" : decision.form !== null) &&
            (decision.form ? (
              <Button type="submit" form={formId} disabled={sending}>
                {retrying ? "Retry answer" : "Answer"}
              </Button>
            ) : (
              <Button
                type="button"
                disabled={sending}
                onClick={() => void send("answered")}
              >
                Retry answer
              </Button>
            ))}
          {retrying !== "answered" && (
            <Button
              type="button"
              variant="secondary"
              disabled={sending}
              onClick={() => void send("dismissed")}
            >
              {retrying ? "Retry dismiss" : "Dismiss"}
            </Button>
          )}
          {decision.snoozedUntil === null ? (
            <SnoozeMenu
              label="Snooze decision"
              disabled={snooze.busy}
              onSnooze={snoozeUntil}
            />
          ) : (
            <Button
              type="button"
              variant="secondary"
              disabled={snooze.busy}
              onClick={() => snoozeUntil(null)}
            >
              End snooze
            </Button>
          )}
        </div>
      )}
      {snooze.notice}
    </article>
  );
}

function Question({
  id,
  question: q,
  showDescription,
  answer,
  disabled,
  onChange,
}: {
  id: string;
  question: QuestionForm["questions"][number];
  showDescription: boolean;
  answer: QuestionAnswers[string];
  disabled: boolean;
  onChange: (answer: QuestionAnswers[string]) => void;
}) {
  const description = showDescription && q.description && (
    <p id={`${id}-evidence`} className="body decision-evidence">
      {q.description}
    </p>
  );
  if (q.kind === "free-text")
    return (
      <div className="decision-field">
        <label className="field body" htmlFor={id}>
          {q.label}
          <Textarea
            id={id}
            autoGrow
            value={answer.text}
            disabled={disabled}
            required={q.required}
            maxLength={q.maxLength}
            aria-describedby={description ? `${id}-evidence` : undefined}
            onChange={(event) =>
              onChange({ optionIds: [], text: event.target.value })
            }
          />
        </label>
        {description}
      </div>
    );
  const multiple = q.kind === "multiple-choice";
  return (
    <fieldset
      className="decision-field"
      aria-describedby={description ? `${id}-evidence` : undefined}
    >
      <legend className="body">{q.label}</legend>
      {description}
      {q.options.map((option, index) => {
        const optionId = `${id}-option${index}`;
        return (
          <div key={option.id} className="decision-option">
            <input
              id={optionId}
              type={multiple ? "checkbox" : "radio"}
              name={id}
              checked={answer.optionIds.includes(option.id)}
              disabled={disabled}
              aria-describedby={
                option.description ? `${optionId}-consequence` : undefined
              }
              // One choice: an option and Other text exclude each other, as on the task page.
              onChange={(event) =>
                onChange(
                  multiple
                    ? {
                        ...answer,
                        optionIds: event.target.checked
                          ? [...answer.optionIds, option.id]
                          : answer.optionIds.filter((x) => x !== option.id),
                      }
                    : { optionIds: [option.id], text: "" },
                )
              }
            />
            <label htmlFor={optionId} className="body">
              {option.label}
              {q.recommended?.includes(option.id) && (
                <span className="metadata muted"> · Recommended</span>
              )}
            </label>
            {option.description && (
              <p
                id={`${optionId}-consequence`}
                className="metadata muted decision-consequence"
              >
                {option.description}
              </p>
            )}
          </div>
        );
      })}
      {canSupplyCustomText(q) && (
        <label className="field body" htmlFor={`${id}-other-text`}>
          Other
          <Textarea
            id={`${id}-other-text`}
            autoGrow
            value={answer.text}
            disabled={disabled}
            maxLength={q.maxLength}
            onChange={(event) =>
              onChange({
                optionIds: multiple ? answer.optionIds : [],
                text: event.target.value,
              })
            }
          />
        </label>
      )}
    </fieldset>
  );
}

/**
 * Where focus goes when a decision leaves a list: the next decision, else the previous, else
 * the list's heading (null).
 */
export function focusAfterLeaving(
  before: readonly string[],
  after: readonly string[],
  left: string,
): string | null {
  const index = before.indexOf(left),
    remaining = new Set(after);
  return (
    before.slice(index + 1).find((id) => remaining.has(id)) ??
    before
      .slice(0, Math.max(index, 0))
      .reverse()
      .find((id) => remaining.has(id)) ??
    null
  );
}

/** A snoozed decision in Today: when it wakes, with End snooze for its own snooze. */
function SnoozedDecision({
  decision,
  until,
  client,
  session,
  onChanged,
}: {
  decision: AssistantDecision;
  until: number;
  client: AssistantClient;
  session: Session;
  onChanged: () => void;
}) {
  const command = useCommand(onChanged);
  const link = `/threads/${decision.threadId}?decision=${decision.id}`;
  return (
    <li className="snoozed-decision">
      <a className="body" href={link}>
        {decision.question ?? "Question withheld: cab can't show it safely."}
      </a>
      <p className="metadata muted">
        {decision.snoozedUntil === null
          ? `Its thread is snoozed until ${shownTime(until)}`
          : `Snoozed until ${shownTime(until)}`}
      </p>
      {decision.snoozedUntil !== null && (
        <Button
          type="button"
          variant="secondary"
          disabled={command.busy}
          onClick={() =>
            command.run(
              (commandId) =>
                client.snoozeDecision(
                  decision.id,
                  { commandId, until: null },
                  session.csrfToken,
                ),
              "Couldn't end the snooze.",
            )
          }
        >
          End snooze
        </Button>
      )}
      {command.notice}
    </li>
  );
}

/**
 * Today: every open decision across threads no snooze hides (and any at risk despite one),
 * each answered, dismissed or snoozed on its own; the snoozed ones, each with when it wakes;
 * and a separate reading list of each thread's latest reply. When a decision leaves, focus
 * moves to the next one, else the previous, else the Decisions heading, and a status line says
 * why.
 */
export function Today({
  client,
  session,
}: {
  client: AssistantClient;
  session: Session;
}) {
  const loader = useCallback(
    (signal: AbortSignal) => client.readToday(signal),
    [client],
  );
  const { state, refresh, poll } = useResource<AssistantTodayResponse>(
    session.csrfToken,
    loader,
  );
  const [announcement, setAnnouncement] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  // The decision holding focus, and the order shown, so a departure knows where focus goes.
  const focused = useRef<string | null>(null);
  const shown = useRef<string[]>([]);
  const settledNote = useRef<string | null>(null);
  // A decision another client settled first, shown with its accepted answer.
  const [elsewhere, setElsewhere] = useState<AssistantDecision | null>(null);
  useEffect(() => {
    const timer = setInterval(() => void poll(), pollMs);
    return () => clearInterval(timer);
  }, [poll]);
  useEffect(() => {
    const track = (event: FocusEvent) => {
      const card = (event.target as Element | null)?.closest?.(".decision");
      focused.current = card?.id.replace(/^decision-/, "") ?? null;
    };
    document.addEventListener("focusin", track);
    return () => document.removeEventListener("focusin", track);
  }, []);
  const decisions = state.data?.decisions;
  useEffect(() => {
    if (!decisions) return;
    const before = shown.current,
      after = decisions.map((d) => d.id);
    shown.current = after;
    const left = focused.current;
    if (!left || after.includes(left) || !before.includes(left)) return;
    const next = focusAfterLeaving(before, after, left);
    focused.current = next;
    (next
      ? document.getElementById(`decision-${next}`)
      : heading.current
    )?.focus();
    setAnnouncement(
      `${settledNote.current ?? "That decision is no longer open."} ${
        next ? "Moved to the next decision." : "No decisions left."
      }`,
    );
    settledNote.current = null;
  }, [decisions]);

  const today = state.data;
  return (
    <div className="today">
      <p className="sr-only" role="status">
        {announcement}
      </p>
      <section aria-labelledby="today-decisions">
        <h2
          id="today-decisions"
          ref={heading}
          tabIndex={-1}
          className="today-heading"
        >
          Decisions
        </h2>
        {!today && (
          <ResourceStatus
            state={state}
            retry={() => void refresh()}
            label="Decisions"
          />
        )}
        {elsewhere && (
          <div className="decision-elsewhere">
            <p className="body">{settledElsewhereNote(elsewhere)}</p>
            <DecisionCard
              key={`${elsewhere.id}:${elsewhere.revision}`}
              decision={elsewhere}
              client={client}
              session={session}
              threadLink
              onSettled={() => void refresh()}
              onSnoozed={() => void refresh()}
            />
          </div>
        )}
        {today && today.decisions.length === 0 && (
          <p className="body muted">Nothing to decide.</p>
        )}
        {today && today.decisions.length > 0 && (
          <ul className="decision-list">
            {today.decisions.map((decision) => (
              <li key={`${decision.id}:${decision.revision}`}>
                <DecisionCard
                  decision={decision}
                  client={client}
                  session={session}
                  threadLink
                  onSnoozed={() => {
                    settledNote.current = "Decision snoozed.";
                    void refresh();
                  }}
                  onSettled={async (settled, action) => {
                    settledNote.current =
                      action === "conflict"
                        ? null
                        : settledAnnouncement(settled.status);
                    if (action === "conflict") {
                      const current = (
                        await client
                          .readThread(settled.threadId)
                          .catch(() => null)
                      )?.thread.decisions.find((d) => d.id === settled.id);
                      if (current && current.status !== "open") {
                        setElsewhere(current);
                        settledNote.current = settledElsewhereNote(current);
                      }
                    }
                    void refresh();
                  }}
                />
              </li>
            ))}
          </ul>
        )}
      </section>
      {today && today.snoozed.length > 0 && (
        <section aria-labelledby="today-snoozed">
          <h2 id="today-snoozed" className="today-heading">
            Snoozed
          </h2>
          <ul className="snoozed-list">
            {today.snoozed.map(({ decision, until }) => (
              <SnoozedDecision
                key={`${decision.id}:${decision.snoozedUntil}`}
                decision={decision}
                until={until}
                client={client}
                session={session}
                onChanged={() => void refresh()}
              />
            ))}
          </ul>
        </section>
      )}
      <section aria-labelledby="today-reading">
        <h2 id="today-reading" className="today-heading">
          Reading
        </h2>
        {today &&
          (today.reading.length === 0 ? (
            <p className="body muted">Nothing new to read.</p>
          ) : (
            <ul className="reading-list">
              {today.reading.map((item) => (
                <li key={item.messageId} className="reading-item">
                  <a className="body" href={`/threads/${item.threadId}`}>
                    {item.title}
                  </a>
                  <p className="body thread-message-text">{item.text}</p>
                </li>
              ))}
            </ul>
          ))}
      </section>
    </div>
  );
}
