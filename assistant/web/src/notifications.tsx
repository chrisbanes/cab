import { useEffect, useState } from "react";
import {
  type AssistantPushSubscribe,
  assistantPushSubscribeSchema,
  type Session,
} from "../../server/contracts.js";
import { ClientError } from "./api.js";
import type { AssistantClient } from "./assistant-api.js";
import { randomUUID } from "./browser-crypto.js";
import { Button } from "./components.js";

const WORKER_URL = "/service-worker.js";
/** This browser's subscription id at the service, needed to revoke it. */
const STORAGE_KEY = "cab-assistant.push-subscription";
/** A subscription request sent but not confirmed: resent as is until cab answers it. */
const PENDING_KEY = "cab-assistant.push-pending";

function pendingRequest(): AssistantPushSubscribe | null {
  try {
    const parsed = assistantPushSubscribeSchema.safeParse(
      JSON.parse(localStorage.getItem(PENDING_KEY) ?? "null"),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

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

type State = "unsupported" | "loading" | "off" | "on";

/**
 * Alerts for time-sensitive decisions on this browser: turning them on subscribes it to push and
 * records the subscription with cab; turning them off revokes it there and unsubscribes. The
 * request is kept until cab answers it, and resent under the same command id on the next try or
 * page load, so an unconfirmed one never leaves a second subscription behind. Copied and trimmed
 * from the legacy operator's notification settings.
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
  // biome-ignore lint/correctness/useExhaustiveDependencies: once on load, with the session it started with
  useEffect(() => {
    if (!supported()) {
      setState("unsupported");
      return;
    }
    const kept = pendingRequest();
    if (kept) {
      setState("off");
      void run(() => record(kept), "Couldn't confirm alerts are on");
      return;
    }
    let live = true;
    browserSubscription()
      .catch(() => null)
      .then((subscription) => {
        if (live)
          setState(
            subscription && localStorage.getItem(STORAGE_KEY) ? "on" : "off",
          );
      });
    return () => {
      live = false;
    };
  }, []);

  /**
   * Records a subscription request with cab. A refusal means nothing was recorded, so the
   * browser's subscription is dropped too; an unknown outcome keeps both for the next try.
   */
  const record = async (request: AssistantPushSubscribe) => {
    try {
      const { subscription } = await client.subscribePush(
        request,
        session.csrfToken,
      );
      localStorage.setItem(STORAGE_KEY, subscription.id);
      localStorage.removeItem(PENDING_KEY);
      setState("on");
    } catch (error) {
      const code =
        error instanceof ClientError ? error.code : "command-outcome-unknown";
      if (code !== "command-outcome-unknown" && code !== "unauthenticated") {
        localStorage.removeItem(PENDING_KEY);
        await (await browserSubscription().catch(() => null))
          ?.unsubscribe()
          .catch(() => undefined);
      }
      throw error;
    }
  };

  const turnOn = async () => {
    const kept = pendingRequest();
    if (kept) return record(kept);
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
    // A subscription made under another key is replaced.
    await (await registration.pushManager.getSubscription())?.unsubscribe();
    const created = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToBytes(publicKey),
    });
    const json = created.toJSON();
    const request = {
      commandId: randomUUID(),
      endpoint: created.endpoint,
      keys: { p256dh: json.keys?.p256dh ?? "", auth: json.keys?.auth ?? "" },
    };
    try {
      localStorage.setItem(PENDING_KEY, JSON.stringify(request));
    } catch (error) {
      // Unkept, it could not be retried: send nothing.
      await created.unsubscribe().catch(() => undefined);
      throw error;
    }
    await record(request);
  };

  const turnOff = async () => {
    const id = localStorage.getItem(STORAGE_KEY);
    if (id) await client.revokePush(id, randomUUID(), session.csrfToken);
    localStorage.removeItem(STORAGE_KEY);
    // cab has already forgotten this browser; a leftover browser subscription only shows Off.
    await (await browserSubscription().catch(() => null))
      ?.unsubscribe()
      .catch(() => undefined);
    setState("off");
  };

  const run = async (action: () => Promise<void>, failure: string) => {
    setBusy(true);
    setNotice(null);
    try {
      await action();
    } catch (error) {
      if (!(error instanceof ClientError && error.code === "unauthenticated"))
        setNotice(
          error instanceof ClientError && error.code === "conflict"
            ? `${failure}: too many browsers have alerts on.`
            : `${failure}. Try again.`,
        );
    } finally {
      setBusy(false);
    }
  };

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
