import { useEffect, useRef, useState } from "react";
import type {
  AssistantNextStep,
  AssistantMessage,
  Session,
} from "../../server/contracts.js";
import type { AssistantClient } from "./assistant-api.js";
import { Button, InlineText } from "./components.js";
import { plainText } from "./inline-markdown.js";
import { closeDisclosure } from "./pending-actions.js";
import { useCommand } from "./today.js";
import { UndoNotice, useUndoWindow } from "./undo-window.js";
import "./assistant.css";

/** The prompt an agent wrote for a step, behind a native disclosure (keyboard and screen readers). */
function PromptDisclosure({
  summary,
  label,
  prompt,
}: {
  summary: string;
  label: string;
  prompt: string;
}) {
  return (
    <details className="fold next-step-prompt">
      <summary aria-label={`${summary}: ${plainText(label)}`}>
        {summary}
      </summary>
      <div>
        <p className="metadata muted">The agent wrote this prompt.</p>
        <p className="body next-step-prompt-text">
          <InlineText text={prompt} />
        </p>
      </div>
    </details>
  );
}

/**
 * The next steps an agent offered with its reply: one button each, with the prompt it would send
 * readable first. A tap starts the undo window (#1999); only when it ends is the step sent, so
 * Undo, Escape, or leaving the page sends nothing. It renders only what the read returned, so
 * the steps leave with the next read once chosen or superseded.
 */
export function NextSteps({
  steps,
  threadId,
  client,
  session,
  onChosen,
}: {
  steps: AssistantNextStep[];
  threadId: string;
  client: AssistantClient;
  session: Session;
  /** The step was sent (or refused as changed); the caller rereads. */
  onChosen: () => void;
}) {
  const undo = useUndoWindow();
  const command = useCommand(onChosen);
  // A Retry after signing in again resends the same command with the current session's token.
  const currentSession = useRef(session);
  currentSession.current = session;
  const group = useRef<HTMLFieldSetElement>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const [tapped, setTapped] = useState<AssistantNextStep | null>(null);
  const frozen = undo.pending || command.busy;
  const choose = (step: AssistantNextStep) => {
    if (frozen) return;
    setTapped(step);
    // The buttons disable for the window; keep focus in the group rather than lose it.
    group.current?.focus();
    undo.start(() =>
      command.run(
        (commandId) =>
          client.chooseNextStep(
            threadId,
            step.id,
            { commandId },
            currentSession.current.csrfToken,
          ),
        "Couldn't send the next step.",
      ),
    );
  };
  // A disabled button can't take focus, so Undo's return waits until the steps are enabled again.
  const returnTo = useRef<string | null>(null);
  useEffect(() => {
    if (frozen || !returnTo.current) return;
    buttons.current.get(returnTo.current)?.focus();
    returnTo.current = null;
  }, [frozen]);
  const cancel = () => {
    returnTo.current = tapped?.id ?? null;
    undo.cancel();
  };
  return (
    <fieldset
      ref={group}
      className="next-steps"
      aria-label="Next steps"
      tabIndex={-1}
      onKeyDown={(event) => {
        // Handled here, so the app's Escape doesn't also undo a decision's action.
        if (event.key === "Escape" && undo.pending) {
          event.preventDefault();
          if (!closeDisclosure(event.target)) cancel();
        }
      }}
    >
      <ul className="next-steps-list">
        {steps.map((step) => (
          <li key={step.id} className="next-step">
            <Button
              ref={(button) => {
                if (button) buttons.current.set(step.id, button);
                else buttons.current.delete(step.id);
              }}
              type="button"
              variant="secondary"
              disabled={frozen}
              onClick={() => choose(step)}
            >
              <InlineText text={step.label} />
            </Button>
            <PromptDisclosure
              summary="Prompt"
              label={step.label}
              prompt={step.prompt}
            />
          </li>
        ))}
      </ul>
      <UndoNotice
        text={
          undo.pending && tapped
            ? `Sending “${plainText(tapped.label)}”…`
            : null
        }
        onUndo={cancel}
      />
      {command.notice}
    </fieldset>
  );
}

/** An operator message that chose a next step: its label, and the prompt the agent wrote. */
export function ChosenStep({
  text,
  chosen,
}: {
  text: AssistantMessage["text"];
  chosen: NonNullable<AssistantMessage["chosenStep"]>;
}) {
  return (
    <>
      {text === null ? (
        <p className="body muted">
          Withheld: cab can't show this message safely.
        </p>
      ) : (
        <p className="body thread-message-text">
          <InlineText text={text} />
        </p>
      )}
      {chosen.prompt === null ? (
        <p className="metadata muted">
          Withheld: cab can't show this prompt safely.
        </p>
      ) : (
        <details className="fold next-step-prompt">
          <summary>The agent wrote this prompt</summary>
          <div>
            <p className="body next-step-prompt-text">
              <InlineText text={chosen.prompt} />
            </p>
          </div>
        </details>
      )}
    </>
  );
}
