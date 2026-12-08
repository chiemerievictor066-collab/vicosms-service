/* Vico SDK - add to a customer website:
   <script src="https://YOUR-VICO-URL/sdk.js"></script>
   Then, from a button click:  const r = await Vico.subscribe({ projectId: "vp_..." });  // r.subscriptionId
   The customer site must also host /vico-sw.js containing ONE line:
   importScripts("https://YOUR-VICO-URL/sw.js");                                          */
(function () {
  var script = document.currentScript;
  var base = new URL(script.src).origin;
  function toKey(s) {
    var p = "=".repeat((4 - s.length % 4) % 4), b = (s + p).replace(/-/g, "+").replace(/_/g, "/");
    var raw = atob(b), out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  function isSupported() { return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window; }
  async function subscribe(opts) {
    opts = opts || {};
    if (!opts.projectId) throw new Error("projectId is required.");
    if (!isSupported()) throw new Error("This browser does not support web push notifications.");
    var cfg = await fetch(base + "/api/config").then(function (r) { return r.json(); });
    if (!cfg.pushEnabled) throw new Error("Vico push is not configured on the server.");
    var permission = await Notification.requestPermission(); // call from a user click
    if (permission !== "granted") throw new Error("Notification permission was not granted.");
    var reg = await navigator.serviceWorker.register(opts.swPath || "/vico-sw.js");
    await navigator.serviceWorker.ready;
    var sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: toKey(cfg.vapidPublicKey) });
    var res = await fetch(base + "/api/push/subscribe", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: opts.projectId, subscription: sub })
    });
    var data = await res.json();
    if (!res.ok) throw new Error(data.error || "Subscription failed.");
    return data; // { ok, subscriptionId, trialDevice }
  }
  window.Vico = { subscribe: subscribe, isSupported: isSupported };
})();
