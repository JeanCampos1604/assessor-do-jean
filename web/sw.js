// Service worker do app instalado: só mostra as notificações e abre o app ao tocar.
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch {}
  e.waitUntil(self.registration.showNotification(d.titulo || "Assessor do Jean", {
    body: d.texto || "", tag: d.tag, icon: "/icone-180.png", badge: "/icone-180.png", data: { url: d.url || "/" },
  }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || "/", self.location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((lista) => {
    const aberta = lista.find((c) => "focus" in c);
    if (aberta) return aberta.navigate(url).then((c) => (c || aberta).focus()).catch(() => aberta.focus());
    return self.clients.openWindow(url);
  }));
});
