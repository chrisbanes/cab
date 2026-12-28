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
  /** Show this address of the app outside the popover. */
  | { type: "open"; path: string };

/** What the Mac app tells the page, as a `cab-mac` event: the popover was shown or hidden. */
const appMessageSchema = z.strictObject({
  v: z.literal(version),
  type: z.enum(["shown", "hidden"]),
});
type AppMessage = z.infer<typeof appMessageSchema>["type"];

const modeKey = "cab.assistant.mac.v1";

/**
 * Whether the Mac app shows this page in its popover, from the address it opened
 * (`?app=mac&view=popover`). Kept for the tab, since the address changes as the page moves.
 */
export const inMacPopover = (() => {
  if (typeof window === "undefined") return false;
  const query = new URLSearchParams(window.location.search);
  if (query.get("app") === "mac" && query.get("view") === "popover")
    store(() => sessionStorage, modeKey, "popover");
  return stored(() => sessionStorage, modeKey) === "popover";
})();

/** Sign-out clears the tab's storage; the page is still in the popover. */
export function keepMacMode() {
  if (inMacPopover) store(() => sessionStorage, modeKey, "popover");
}

export function tellMac(message: PageMessage) {
  const { webkit } = window as {
    webkit?: {
      messageHandlers?: { cab?: { postMessage: (body: unknown) => void } };
    };
  };
  webkit?.messageHandlers?.cab?.postMessage({ v: version, ...message });
}

/** Calls `heard` for each message from the Mac app; one the page doesn't know is ignored. */
export function onMac(heard: (message: AppMessage) => void): () => void {
  const listener = (event: Event) => {
    const message = appMessageSchema.safeParse((event as CustomEvent).detail);
    if (message.success) heard(message.data.type);
  };
  window.addEventListener("cab-mac", listener);
  return () => window.removeEventListener("cab-mac", listener);
}
