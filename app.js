// Registers the app worker and shows an "Install Vico SMS" button when Chrome allows installing.
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/app-sw.js").catch(function () {});
(function () {
  var deferred = null;
  window.addEventListener("beforeinstallprompt", function (e) {
    e.preventDefault(); deferred = e;
    if (document.getElementById("vicoInstall")) return;
    var b = document.createElement("button");
    b.id = "vicoInstall"; b.textContent = "Install Vico SMS";
    b.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:9999;padding:12px 18px;border:0;border-radius:999px;background:#ffd400;color:#0a2a8a;font:700 15px system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.35);cursor:pointer";
    b.onclick = function () { b.remove(); deferred.prompt(); deferred = null; };
    document.body.appendChild(b);
  });
  window.addEventListener("appinstalled", function () { var b = document.getElementById("vicoInstall"); if (b) b.remove(); });
})();
