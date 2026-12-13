import { useEffect, useState } from "react";
import type { Session } from "../../server/contracts.js";
import { ClientError } from "./api.js";
import type { AssistantClient } from "./assistant-api.js";
import { Button } from "./components.js";

const WORKER_URL = "/service-worker.js";
/** Whether the operator wants alerts on this browser: "on" or "off". cab converges to it. */
const DESIRED_KEY = "cab-assistant.alerts";

const supported = () =>
  window.isSecureContext &&
  "serviceWorker" in navigator &&
  "PushManager" in window &&
  "Notification" in window;

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const text = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(text, (c) => c.charCodeAt(0));
}

async function browserSubscription() {
  const registration = await navigator.serviceWorker.getRegistration("/");
  return (await registration?.pushManager.getSubscription()) ?? null;
}

const desired = () => localStorage.getItem(DESIRED_KEY) === "on";
const desire = (on: boolean) =>
  localStorage.setItem(DESIRED_KEY, on ? "on" : "off");

const signedOut = (error: unknown) =>
  error instanceof ClientError && error.code === "unauthenticated";

type State = "unsupported" | "loading" | "off" | "on";

/**
 * Alerts for time-sensitive decisions on this browser. The browser keeps only whether the
 * operator wants them; every cab request is keyed by this browser's push endpoint and safe to
 * repeat. On load, and after any failure, the browser converges cab to that wish: a lost
 * response is settled by the next reconcile, never by replaying an old request. "Alerts on"
 * shows only once cab reports the endpoint active. Copied and trimmed from the legacy
 * operator's notification settings.
 */
export function Notifications({
  client,
  session,
}: {
  client: AssistantClient;
  session: Session;
}) {
  const [state, setState] = useState<State>("loading");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  /**
   * Wanted and subscribed: on if cab reports the endpoint active. If it does not, its push
   * service refused it (or it never arrived), so alerts turn off here too: "stopped".
   * Otherwise cab stops sending to this browser's endpoint, when it has one, before the
   * browser unsubscribes.
   */
  const reconcile = async (): Promise<"on" | "off" | "stopped"> => {
    const subscription = await browserSubscription().catch(() => null);
    if (desired() && subscription) {
      const status = await client.pushStatus(
        subscription.endpoint,
        session.csrfToken,
      );
      if (status.subscription.active) {
        setState("on");
        return "on";
      }
      desire(false);
      await subscription.unsubscribe().catch(() => undefined);
      setState("off");
      return "stopped";
    }
    if (subscription) {
      await client.revokePush(subscription.endpoint, session.csrfToken);
      await subscription.unsubscribe().catch(() => undefined);
    }
    setState("off");
    return "off";
  };

  const turnOn = async () => {
    // The permission prompt can only come from this press.
    const permission = await Notification.requestPermission();
    if (permission !== "granted") {
      setNotice("Alerts need notification permission for this site.");
      return;
    }
    await navigator.serviceWorker.register(WORKER_URL, {
      scope: "/",
      updateViaCache: "none",
    });
    const registration = await navigator.serviceWorker.ready;
    const { publicKey } = await client.pushKey();
    // A leftover subscription, perhaps under another key, is revoked at cab and replaced.
    const leftover = await registration.pushManager.getSubscription();
    if (leftover) {
      await client.revokePush(leftover.endpoint, session.csrfToken);
      await leftover.unsubscribe();
    }
    const created = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToBytes(publicKey),
    });
    desire(true);
    const json = created.toJSON();
    await client.subscribePush(
      {
        endpoint: created.endpoint,
        keys: { p256dh: json.keys?.p256dh ?? "", auth: json.keys?.auth ?? "" },
      },
      session.csrfToken,
    );
    setState("on");
  };

  const turnOff = async () => {
    desire(false);
    await reconcile();
  };

  /** Runs an action; after a failure, converges once more and reports it unless now settled. */
  const run = async (action: () => Promise<void>, failure: string) => {
    setBusy(true);
    setNotice(null);
    try {
      await action();
    } catch (error) {
      if (signedOut(error)) return;
      const settled = await reconcile().catch(() => null);
      if (settled !== (desired() ? "on" : "off"))
        setNotice(
          error instanceof ClientError && error.code === "conflict"
            ? `${failure}: too many browsers have alerts on.`
            : `${failure}. Try again.`,
        );
    } finally {
      setBusy(false);
    }
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: once on load, with the session it started with
  useEffect(() => {
    if (!supported()) {
      setState("unsupported");
      return;
    }
    reconcile().then(
      (settled) => {
        if (settled === "stopped")
          setNotice(
            "Alerts stopped for this browser. Turn them on again to resume.",
          );
      },
      (error) => {
        setState("off");
        if (!signedOut(error))
          setNotice("Couldn't check alerts. Reload to try again.");
      },
    );
  }, []);

  if (state === "unsupported" || state === "loading") return null;
  return (
    <div className="notifications">
      <p className="metadata muted" role="status">
        {state === "on" ? "Alerts on" : "Alerts off"}
      </p>
      <Button
        variant="secondary"
        disabled={busy}
        onClick={() =>
          void (state === "on"
            ? run(turnOff, "Couldn't turn alerts off")
            : run(turnOn, "Couldn't turn alerts on"))
        }
      >
        {state === "on" ? "Turn off alerts" : "Turn on alerts"}
      </Button>
      {notice && (
        <p className="metadata" role="alert">
          {notice}
        </p>
      )}
    </div>
  );
}
