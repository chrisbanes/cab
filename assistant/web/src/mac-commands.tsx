import { useEffect, useRef } from "react";
import type { AssistantClient } from "./assistant-api.js";
import { onMac, tellMac } from "./mac-app.js";
import { usePendingActions } from "./pending-actions.js";

/** The question's own keys, which a menu's actions press for the operator. */
const keys = {
  answer: "Enter",
  snooze: "s",
  dismiss: "d",
  next: "j",
  previous: "k",
} as const;

/** Does what the Mac app's menus and sidebar ask, and tells it which page its window shows. */
export function MacCommands({
  client,
  navigate,
  path,
  title,
}: {
  client: AssistantClient;
  navigate: (path: string) => void;
  /** The window's address; null in the popover, which has one page. */
  path: string | null;
  title: string;
}) {
  const pending = usePendingActions();
  const latest = useRef({ client, navigate, path, pending });
  latest.current = { client, navigate, path, pending };
  useEffect(() => {
    if (path !== null) tellMac({ type: "page", path, title });
  }, [path, title]);
  useEffect(
    () =>
      onMac(async (message) => {
        const { client, navigate, path, pending } = latest.current;
        if (message.type === "go" && path !== null) navigate(message.path);
        else if (message.type === "act") {
          if (message.action === "undo") pending.undo();
          // From the page, not a field in it: a menu acts on the question wherever focus is.
          else
            document.body.dispatchEvent(
              new KeyboardEvent("keydown", {
                key: keys[message.action],
                bubbles: true,
                cancelable: true,
              }),
            );
        } else if (message.type === "session")
          // A session that ended is found, and handled, by any read.
          await client
            .readToday(new AbortController().signal)
            .catch(() => undefined);
        else if (message.type === "settle") {
          const left = await pending.flush();
          pending.reopen();
          tellMac({ type: "settled", sent: left === 0 });
        }
      }),
    [],
  );
  return null;
}
