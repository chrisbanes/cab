// cab assistant push worker, served at /service-worker.js (scope /). Copied and trimmed from the
// legacy operator worker. It has no fetch handler and keeps no cache, so it never serves a stale
// app. A push shows a notification; a click focuses an open app window on the decision it names,
// or opens one, marked as from an alert. Nothing else.
const TITLE = "A decision needs you soon";
const FALLBACK_URL = "/today";
const BODY = "Open cab to see it.";

// The service only ever sends a decision's link; anything else opens Today.
const safeUrl = (url) =>
  typeof url === "string" &&
  /^\/threads\/[0-9a-f-]{36}\?decision=[0-9a-f-]{36}$/.test(url);

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let url = FALLBACK_URL;
  try {
    const payload = event.data.json();
    if (safeUrl(payload?.url)) url = payload.url;
  } catch {
    // An unreadable payload still shows the fixed notification: browsers require one per push.
  }
  event.waitUntil(
    self.registration.showNotification(TITLE, {
      body: BODY,
      // The roof sign, so no browser substitutes its own.
      icon: "/icon-192.png",
      tag: url,
      data: { url },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const clicked = event.notification.data?.url;
  // Opening the page reads the decision's current state; it answers nothing. `from=alert` lets
  // the page record the look as an alert tap, then it drops the parameter.
  // Appending with `&` is safe: safeUrl guarantees the link already has its `?decision=` query.
  const target = safeUrl(clicked) ? `${clicked}&from=alert` : FALLBACK_URL;
  event.waitUntil(openTarget(target));
});

// Reuses a window already on this origin so a tap doesn't stack a second app; else opens one.
async function openTarget(target) {
  try {
    const windows = (
      await self.clients.matchAll({ type: "window", includeUncontrolled: true })
    ).filter((c) => new URL(c.url).origin === self.location.origin);
    const client =
      windows.find((c) => c.focused) ??
      windows.find((c) => c.visibilityState === "visible") ??
      windows[0];
    if (client && typeof client.navigate === "function") {
      // Navigate first: focus() can spend the click's one window-interaction allowance, which a
      // later openWindow fallback needs if navigate rejects (an uncontrolled client).
      const navigated = await client.navigate(target);
      await (navigated ?? client).focus();
      return;
    }
  } catch {
    // Fall through: opening a window is the safe alternative.
  }
  await self.clients.openWindow(target);
}
