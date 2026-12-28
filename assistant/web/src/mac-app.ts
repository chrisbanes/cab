import { z } from "zod";
import { store, stored } from "./safe-storage.js";

/** The version of the messages between the page and the Mac app; mac/Cab/PageMessage.swift matches. */
const version = 1;

/** What the page tells the Mac app. */
type PageMessage =
  /** The popover's content height, in CSS pixels. */
  | { type: "size"; height: number }
  /** Whether the menu bar item is lit. It carries no count. */
  | { type: "lit"; lit: boolean }
  /** Escape was pressed: close the popover. */
  | { type: "close" }
  /** Show this address of the app in its window. */
  | { type: "open"; path: string }
  /** The window shows this address, under this title. */
  | { type: "page"; path: string; title: string }
  | { type: "session"; signedIn: boolean }
  /** The operator signed out here, rather than the session ending: the other page forgets too. */
  | { type: "signedOut" }
  /** After `settle`: whether every waiting answer, snooze and dismissal was confirmed. */
  | { type: "settled"; sent: boolean }
  /** Show this alert as a Mac notification; a click opens `path`. A later one with its id replaces it. */
  | { type: "alert"; id: string; title: string; path: string }
  /** How many questions are at risk, for the Dock badge. */
  | { type: "badge"; count: number }
  /** How many browsers and Dock apps have alerts on, which the app's Settings mention. */
  | { type: "otherAlerts"; count: number };

const v = z.literal(version);
/** What the Mac app tells the page, as a `cab-mac` event. */
const appMessageSchema = z.discriminatedUnion("type", [
  /** The popover was shown or hidden. */
  z.strictObject({ v, type: z.enum(["shown", "hidden"]) }),
  /** The sidebar or a menu chose this address of the app. */
  z.strictObject({
    v,
    type: z.literal("go"),
    path: z.string().regex(/^\/(?![/\\])/),
  }),
  /** A menu's action on the open question. */
  z.strictObject({
    v,
    type: z.literal("act"),
    action: z.enum(["answer", "snooze", "dismiss", "undo", "next", "previous"]),
  }),
  z.strictObject({ v, type: z.literal("signOut") }),
  /** The app's other page signed in, or its session ended: look again. */
  z.strictObject({ v, type: z.literal("session") }),
  /** The operator signed out in the app's other page: forget what this one keeps. */
  z.strictObject({ v, type: z.literal("signedOut") }),
  /** The page is about to go: send what waits for Undo now. */
  z.strictObject({ v, type: z.literal("settle") }),
]);
type AppMessage = z.infer<typeof appMessageSchema>;

const modeKey = "cab.assistant.mac.v1";

/**
 * Where the Mac app shows this page, from the address it opened: `?app=mac` in its window, with
 * `&view=popover` in its popover. Null in a browser. Kept for the tab, since the address changes
 * as the page moves.
 */
export const macMode = ((): "window" | "popover" | null => {
  if (typeof window === "undefined") return null;
  const query = new URLSearchParams(window.location.search);
  const mode =
    query.get("app") === "mac"
      ? query.get("view")
      : stored(() => sessionStorage, modeKey);
  if (query.get("app") !== "mac" && mode === null) return null;
  const shown = mode === "popover" ? "popover" : "window";
  store(() => sessionStorage, modeKey, shown);
  return shown;
})();

/** Sign-out clears the tab's storage; the page is still in the Mac app. */
export function keepMacMode() {
  if (macMode) store(() => sessionStorage, modeKey, macMode);
}

export function tellMac(message: PageMessage) {
  const { webkit } = window as {
    webkit?: {
      messageHandlers?: { cab?: { postMessage: (body: unknown) => void } };
    };
  };
  webkit?.messageHandlers?.cab?.postMessage({ v: version, ...message });
}

let shown = false;
/** Whether the popover is open, heard from the page's start: it may open before a sign-in. */
export const popoverShown = () => shown;
if (macMode === "popover")
  onMac(({ type }) => {
    if (type === "shown" || type === "hidden") shown = type === "shown";
  });

/** Calls `heard` for each message from the Mac app; one the page doesn't know is ignored. */
export function onMac(heard: (message: AppMessage) => void): () => void {
  const listener = (event: Event) => {
    const message = appMessageSchema.safeParse((event as CustomEvent).detail);
    if (message.success) heard(message.data);
  };
  window.addEventListener("cab-mac", listener);
  return () => window.removeEventListener("cab-mac", listener);
}
