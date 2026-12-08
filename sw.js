self.addEventListener("push", event => {
  let data = {};
  try { data = event.data.json(); } catch {}
  event.waitUntil(self.registration.showNotification(data.title || "Vico message", {
    body: data.body || "",
    data: { url: data.url || "/" },
    icon: data.icon || "/icons/icon-192.png",
    badge: data.icon || "/icons/icon-192.png",
    tag: data.tag || undefined,
    renotify: Boolean(data.tag && data.renotify)
  }));
});
self.addEventListener("notificationclick", event => {
  event.notification.close();
  const url = event.notification.data && event.notification.data.url || "/";
  event.waitUntil(clients.openWindow(url));
});
