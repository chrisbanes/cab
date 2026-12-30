import { Bell, BellOff, X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { Session } from "../../server/contracts.js";
import { ClientError } from "./api.js";
import type { AssistantClient } from "./assistant-api.js";
import { Button, StatusBadge } from "./components.js";
import { macMode } from "./mac-app.js";
import { Button as IconButton } from "./ui/button.js";

const WORKER_URL = "/service-worker.js";

/** Whether this browser can take alerts. The Mac app shows its own instead. */
export const pushSupported = () =>
  !macMode &&
  window.isSecureContext &&
  "serviceWorker" in navigator &&
  "PushManager" in window &&
  "Notification" in window;

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const text = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(text, (c) => c.charCodeAt(0));
}

function sameBytes(bound: ArrayBuffer | null, key: Uint8Array): boolean {
  const view = bound ? new Uint8Array(bound) : null;
  return (
    view?.length === key.length && view.every((byte, i) => byte === key[i])
  );
}

export async function browserSubscription() {
  const registration = await navigator.serviceWorker.getRegistration("/");
  return (await registration?.pushManager.getSubscription()) ?? null;
}

const signedOut = (error: unknown) =>
  error instanceof ClientError && error.code === "unauthenticated";

/** `stopped`: subscribed here, but cab sends nothing to it; `unknown`: it couldn't be checked. */
type Checked = "off" | "on" | "stopped" | "unknown";
type State = "unsupported" | "loading" | Checked;

const unconfiguredNotice =
  "Alerts need a contact address: set attention.vapidSubject in config.json to a mailto: or https: URI.";

const stoppedNotice =
  "Alerts stopped for this browser. Turn them on again to resume.";
/** Where Escape belongs to something nearer than the bubble. */
const nearer =
  "input:not([type=radio]):not([type=checkbox]), textarea, select, [contenteditable]:not([contenteditable='false']), details[open], dialog[open], [role='menu']";
const uncheckedNotice = "Couldn't check alerts. Reload to try again.";

/** A refusal whose message says why, shown in place of the generic failure. */
class Refused extends Error {}

/**
 * Alerts for time-sensitive decisions on this browser. On is never remembered: it is read from
 * the browser's subscription and cab's status for its endpoint, on load and after every action,
 * and loading changes nothing. cab never reactivates a revoked endpoint, and the browser drops a
 * subscription only once cab has revoked its endpoint, so a lost or delayed request can neither
 * strand an active endpoint nor undo a later opt-in. Copied and trimmed from the legacy
 * operator's notification settings.
 */
export function Notifications({
  client,
  session,
  onChange,
  recheck = 0,
  bell = false,
  detail,
}: {
  client: AssistantClient;
  session: Session;
  /** The top bar's bell in place of Settings' text controls; it leaves setup help to Settings. */
  bell?: boolean;
  /** Under Settings' "This browser", such as when alerts were turned on. */
  detail?: ReactNode;
  /** Called after turning alerts on or off here, whatever came of it. */
  onChange?: () => void;
  /** A new value reads again whether alerts are on here. */
  recheck?: number;
}) {
  const [state, setState] = useState<State>("loading");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  /** False once cab reports no contact address to push with: alerts can't be turned on. */
  const [configured, setConfigured] = useState(true);

  /** Reads whether alerts are on here, changing nothing. */
  const check = async (): Promise<Checked> => {
    try {
      const subscription = await browserSubscription();
      if (!subscription) return "off";
      const { subscription: status } = await client.pushStatus(
        subscription.endpoint,
        session.csrfToken,
      );
      return status.active ? "on" : "stopped";
    } catch {
      return "unknown";
    }
  };

  /** Numbers each check, so that an older one that answers late is ignored. */
  const latest = useRef(0);
  const showLatest = async (read: () => Promise<Checked>) => {
    const number = ++latest.current;
    const checked = await read();
    if (number === latest.current) setState(checked);
    return checked;
  };

  /** Revokes an endpoint at cab, then drops the browser's subscription if it is still that one. */
  const retire = async (endpoint: string) => {
    await client.revokePush(endpoint, session.csrfToken);
    const current = await browserSubscription();
    // Another tab may have subscribed afresh; that one is not ours to remove.
    if (current?.endpoint === endpoint) await current.unsubscribe();
  };

  const turnOn = async () => {
    // The permission prompt can only come from this press.
    if ((await Notification.requestPermission()) !== "granted")
      throw new Refused("Alerts need notification permission for this site.");
    await navigator.serviceWorker.register(WORKER_URL, {
      scope: "/",
      updateViaCache: "none",
    });
    const registration = await navigator.serviceWorker.ready;
    const { publicKey } = await client.pushKey();
    if (publicKey === null) throw new Refused(unconfiguredNotice);
    const key = base64UrlToBytes(publicKey);
    // An existing subscription bound to cab's key that cab still sends to, perhaps from another
    // tab, is kept as is; any other (stopped, or under another key) is retired and replaced.
    const existing = await registration.pushManager.getSubscription();
    if (existing) {
      if (sameBytes(existing.options.applicationServerKey, key)) {
        const { subscription } = await client.pushStatus(
          existing.endpoint,
          session.csrfToken,
        );
        if (subscription.active) return;
      }
      await retire(existing.endpoint);
    }
    const created = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: key,
    });
    const json = created.toJSON();
    let active = false;
    try {
      active = (
        await client.subscribePush(
          {
            endpoint: created.endpoint,
            keys: {
              p256dh: json.keys?.p256dh ?? "",
              auth: json.keys?.auth ?? "",
            },
          },
          session.csrfToken,
        )
      ).subscription.active;
    } finally {
      // Not confirmed active: retired, so a delayed subscribe for it is refused too.
      if (!active) await retire(created.endpoint).catch(() => undefined);
    }
    if (!active) throw new Error("Not active");
  };

  const turnOff = async () => {
    const subscription = await browserSubscription();
    if (subscription) await retire(subscription.endpoint);
  };

  /** Runs an action, then shows what a check finds; a notice says when that isn't `wanted`. */
  const run = async (
    action: () => Promise<void>,
    wanted: Checked,
    failure: string,
  ) => {
    setBusy(true);
    setNotice(null);
    let error: unknown;
    try {
      await action();
    } catch (caught) {
      error = caught;
    }
    if (signedOut(error)) {
      setBusy(false);
      return;
    }
    // Push unconfigured since load explains a failed turn-on; the page then says so instead.
    const unconfigured =
      error !== undefined &&
      wanted === "on" &&
      (await client.pushKey().then(
        ({ publicKey }) => publicKey === null,
        () => false,
      ));
    if (unconfigured) setConfigured(false);
    const checked = await showLatest(check);
    onChange?.();
    if (checked !== wanted && !unconfigured)
      setNotice(
        error instanceof Refused
          ? error.message
          : error instanceof ClientError && error.code === "conflict"
            ? `${failure}: too many browsers have alerts on.`
            : `${failure}. Try again.`,
      );
    setBusy(false);
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: on load and each recheck, with the session it started with
  useEffect(() => {
    if (!pushSupported()) {
      setState("unsupported");
      return;
    }
    // Whether cab can push at all is read first, before anything could ask for permission.
    void showLatest(() =>
      client.pushKey().then(
        ({ publicKey }) => {
          if (publicKey === null) setConfigured(false);
          return check();
        },
        () => "unknown" as const,
      ),
    );
    return () => {
      latest.current++;
    };
  }, [recheck]);

  if (state === "unsupported" || state === "loading") return null;
  if (bell)
    return (
      <AlertsBell
        state={state}
        configured={configured}
        busy={busy}
        notice={notice}
        onToggle={() =>
          void (state === "on"
            ? run(turnOff, "off", "Couldn't turn alerts off")
            : run(turnOn, "on", "Couldn't turn alerts on"))
        }
      />
    );
  const on = state === "on";
  const unchecked = configured && state === "unknown";
  const note = !configured
    ? unconfiguredNotice
    : unchecked
      ? uncheckedNotice
      : null;
  const shown = unchecked
    ? null
    : (notice ?? (configured && state === "stopped" ? stoppedNotice : null));
  return (
    <div className="settings-item">
      <div className="settings-row">
        <div className="settings-row-main">
          <div className="settings-row-title">
            <h3>This browser</h3>
            <span role="status">
              {state !== "unknown" && (
                <StatusBadge tone={on ? "success" : "idle"}>
                  {on ? "Alerts on" : "Alerts off"}
                </StatusBadge>
              )}
            </span>
          </div>
          {detail && <p className="metadata">{detail}</p>}
          {note && (
            <p className="metadata" role="status">
              {note}
            </p>
          )}
        </div>
        {/* Unconfigured: never an opt-in, but an endpoint cab still holds active can be turned off. */}
        {(configured ? !unchecked : on) && (
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() =>
              void (on
                ? run(turnOff, "off", "Couldn't turn alerts off")
                : run(turnOn, "on", "Couldn't turn alerts on"))
            }
          >
            {on ? "Turn off alerts" : "Turn on alerts"}
          </Button>
        )}
      </div>
      {shown && (
        <p className="metadata" role="alert">
          {shown}
        </p>
      )}
    </div>
  );
}

/**
 * The top bar's alerts control: a bell that turns alerts on and off, with a bubble under it for
 * a failure, stopped alerts, or (pressed while unchecked) that alerts couldn't be checked.
 */
function AlertsBell({
  state,
  configured,
  busy,
  notice,
  onToggle,
}: {
  state: Checked;
  configured: boolean;
  busy: boolean;
  notice: string | null;
  onToggle: () => void;
}) {
  const [open, setOpen] = useState(false);
  // A new failure, or alerts found stopped, opens the bubble; the next press closes it.
  useEffect(() => {
    if (notice || (state === "stopped" && configured)) setOpen(true);
  }, [notice, state, configured]);
  const button = useRef<HTMLButtonElement>(null);
  const bubble = useRef<HTMLDivElement>(null);
  /** Set when the bubble closes, so focus returns to the bell once it is enabled. */
  const refocus = useRef(false);
  const close = () => {
    setOpen(false);
    refocus.current = true;
  };
  useEffect(() => {
    if (busy || !refocus.current) return;
    refocus.current = false;
    button.current?.focus();
  });
  // Escape closes it wherever focus is (a press disables the bell, which drops its focus). It is
  // caught first and stopped, so Undo, the menu and a pending next step don't take it too; a
  // nearer control that handles Escape itself (a field, an open menu or dialog) keeps it.
  useEffect(() => {
    if (!open) return;
    const pressed = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // Not drawn (no bell, or hidden by a phone's open question): Escape is not its to take.
      if (!bubble.current?.checkVisibility()) return;
      if ((event.target as Element | null)?.closest?.(nearer)) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      refocus.current = true;
    };
    document.addEventListener("keydown", pressed, true);
    return () => document.removeEventListener("keydown", pressed, true);
  }, [open]);
  // Unconfigured, the bell only turns off alerts cab still sends to; the setup help is in Settings.
  // A failed turn-off keeps the bell and its notice until it is dismissed.
  if (!configured && state !== "on" && !notice) return null;
  const on = state === "on";
  const message =
    notice ??
    (state === "stopped"
      ? stoppedNotice
      : state === "unknown"
        ? uncheckedNotice
        : null);
  return (
    <div className="alerts-bell">
      <IconButton
        ref={button}
        type="button"
        variant="ghost"
        size="icon"
        aria-label="Alerts"
        aria-pressed={on}
        title={
          on
            ? "Alerts on"
            : state === "stopped"
              ? "Alerts stopped for this browser"
              : state === "unknown"
                ? "Couldn't check alerts"
                : "Alerts off"
        }
        disabled={busy}
        onClick={() => {
          if (state === "unknown") return setOpen(!open);
          setOpen(false);
          onToggle();
        }}
      >
        {on ? <Bell aria-hidden="true" /> : <BellOff aria-hidden="true" />}
      </IconButton>
      {open && message && (
        <div ref={bubble} className="alerts-bubble">
          <p className="metadata" role="alert">
            {message}
          </p>
          <IconButton
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close"
            title="Close"
            onClick={close}
          >
            <X aria-hidden="true" />
          </IconButton>
        </div>
      )}
    </div>
  );
}
