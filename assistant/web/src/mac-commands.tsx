import { useEffect, useRef } from "react";
import type { AssistantClient } from "./assistant-api.js";
import { macMode, onMac, tellMac } from "./mac-app.js";
import { usePendingActions } from "./pending-actions.js";

/** The question's own keys, which a menu's actions press for the operator. */
const keys = {
  answer: "Enter",
  snooze: "s",
  dismiss: "d",
  next: "j",
  previous: "k",
} as const;

/** What stands in for the window's title bar: the top row, a page's heading and bare ground. */
const titleBar = ".shell-nav, .page-heading, .today-bar";
const ground = ".shell, .login, .signed-out";
const notTitleBar = ".shell-menu, a, button, input, summary";

/** Has the app move its window, or zoom it, when the page's title bar is pressed. */
function pressed(event: MouseEvent) {
  const target = event.target as Element;
  if (
    event.button !== 0 ||
    event.ctrlKey ||
    !(target.matches(ground) || target.closest(titleBar)) ||
    target.closest(notTitleBar)
  )
    return;
  // Moving the window must not also select text.
  event.preventDefault();
  tellMac({ type: event.detail === 2 ? "zoom" : "drag" });
}
// From the page's start: the sign-in form's window moves too.
if (macMode === "window") window.addEventListener("mousedown", pressed);

/** Does what the Mac app's menus ask, and tells it which page its window shows. */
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
