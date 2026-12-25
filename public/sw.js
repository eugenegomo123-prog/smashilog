// Smashilog's service worker. It does one job: showing "You're up" / "You're next" alerts
// while the app is closed or the phone is locked. On purpose it does NOT touch or store
// any page or file -- so it can never leave a phone stuck on an old version of the site.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let alert = {};
  try {
    alert = event.data ? event.data.json() : {};
  } catch {
    // Unreadable message: still show something, browsers require it.
  }
  event.waitUntil(
    self.registration.showNotification(alert.title || "Smashilog", {
      body: alert.body || "Check the queue.",
      icon: "/icon-192.png?v=2",
      badge: "/badge.png?v=2",
      // One alert at a time: "You're up" takes the place of "You're next", and buzzes again.
      tag: "smashilog",
      renotify: true,
      vibrate: [200, 100, 200, 100, 200],
      data: { url: alert.url || "/" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || "/", self.location.origin).href;
  event.waitUntil(
    (async () => {
      const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const open = pages.find((page) => page.url === url) ?? pages[0];
      if (!open) return self.clients.openWindow(url);
      await open.focus();
      if (open.url !== url) await open.navigate(url).catch(() => self.clients.openWindow(url));
    })(),
  );
});
