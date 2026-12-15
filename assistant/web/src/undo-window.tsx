import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "./components.js";

/**
 * A short client-side window before an action is sent: `start(commit)` runs `commit` once the
 * delay passes, unless `cancel` comes first. Nothing is stored or sent meanwhile, so leaving the
 * page or unmounting the caller drops it. Starting during a window does nothing.
 */
export function useUndoWindow(delayMs = 5000) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [pending, setPending] = useState(false);
  const cancel = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    setPending(false);
  }, []);
  const start = useCallback(
    (commit: () => void) => {
      if (timer.current) return;
      setPending(true);
      timer.current = setTimeout(() => {
        timer.current = undefined;
        setPending(false);
        commit();
      }, delayMs);
    },
    [delayMs],
  );
  useEffect(() => () => clearTimeout(timer.current), []);
  return { pending, start, cancel };
}

/**
 * The window's notice with its Undo button. The polite live region is always rendered and kept
 * in the accessibility tree, empty while `text` is null (the caller hides it visually), so
 * assistive technology announces the text when it appears.
 */
export function UndoNotice({
  text,
  onUndo,
}: {
  text: string | null;
  onUndo: () => void;
}) {
  return (
    <p role="status" className="undo-notice body">
      {text !== null && (
        <>
          {text}
          <Button type="button" variant="secondary" onClick={onUndo}>
            Undo
          </Button>
        </>
      )}
    </p>
  );
}
