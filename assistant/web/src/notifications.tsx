import { useEffect, useRef, useState } from "react";
import type { Session } from "../../server/contracts.js";
import { ClientError } from "./api.js";
import type { AssistantClient } from "./assistant-api.js";
import { Button } from "./components.js";

const WORKER_URL = "/service-worker.js";

const supported = () =>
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
  explainSetup = true,
}: {
  client: AssistantClient;
  session: Session;
  /** Whether it says how to set alerts up when cab can't send them: Settings does, the menu doesn't. */
  explainSetup?: boolean;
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
    if (!supported()) {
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
  // Unconfigured: never an opt-in, but an endpoint cab still holds active can be turned off.
  if (!configured)
    return (
      <div className="notifications">
        {explainSetup && (
          <p className="metadata" role="status">
            {unconfiguredNotice}
          </p>
        )}
        {state === "on" && (
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => void run(turnOff, "off", "Couldn't turn alerts off")}
          >
            Turn off alerts
          </Button>
        )}
        {notice && (
          <p className="metadata" role="alert">
            {notice}
          </p>
        )}
      </div>
    );
  if (state === "unknown")
    return (
      <div className="notifications">
        <p className="metadata" role="status">
          Couldn't check alerts. Reload to try again.
        </p>
      </div>
    );
  const on = state === "on";
  const shown =
    notice ??
    (state === "stopped"
      ? "Alerts stopped for this browser. Turn them on again to resume."
      : null);
  return (
    <div className="notifications">
      <p className="metadata muted" role="status">
        {on ? "Alerts on" : "Alerts off"}
      </p>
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
      {shown && (
        <p className="metadata" role="alert">
          {shown}
        </p>
      )}
    </div>
  );
}
