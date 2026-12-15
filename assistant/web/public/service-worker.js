// cab assistant push worker, served at /service-worker.js (scope /). Copied and trimmed from the
// legacy operator worker. It has no fetch handler and keeps no cache, so it never serves a stale
// app. A push shows a notification; a click opens the decision it names, marked as from an alert.
// Nothing else.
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
  event.waitUntil(
    self.clients.openWindow(
      safeUrl(clicked) ? `${clicked}&from=alert` : FALLBACK_URL,
    ),
  );
});
