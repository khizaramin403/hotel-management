self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function resolveSafePath(rawUrl) {
  if (typeof rawUrl !== "string") {
    return "/my-bookings";
  }
  const trimmed = rawUrl.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return "/my-bookings";
  }
  return trimmed;
}

self.addEventListener("push", (event) => {
  let payload = {
    title: "Grand Hotel",
    body: "You have a new update.",
    url: "/my-bookings",
    tag: "grand-hotel-notification",
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === "object") {
        payload = {
          title: typeof parsed.title === "string" && parsed.title ? parsed.title : payload.title,
          body: typeof parsed.body === "string" ? parsed.body : "",
          url: resolveSafePath(parsed.url),
          tag: typeof parsed.tag === "string" && parsed.tag ? parsed.tag : payload.tag,
        };
      }
    } catch {
      const fallbackText = event.data.text();
      if (fallbackText) {
        payload.body = fallbackText;
      }
    }
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      tag: payload.tag,
      data: { url: payload.url },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  const targetPath = resolveSafePath(event.notification?.data?.url);
  const targetUrl = new URL(targetPath, self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        try {
          const clientUrl = new URL(client.url);
          if (clientUrl.origin === self.location.origin) {
            if ("navigate" in client && typeof client.navigate === "function" && client.url !== targetUrl) {
              return client.navigate(targetUrl).then((navigated) => (navigated ?? client).focus());
            }
            return client.focus();
          }
        } catch {
          // Ignore malformed client URLs and continue checking remaining clients.
        }
      }
      return self.clients.openWindow(targetUrl);
    }),
  );
});
