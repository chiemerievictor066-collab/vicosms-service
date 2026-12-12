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

// Adds a "Copy" button at the edge of every code / URL / API box (.code), on every page.
(function () {
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    return new Promise(function (ok, fail) {
      try {
        var t = document.createElement("textarea"); t.value = text; t.style.cssText = "position:fixed;opacity:0;top:0;left:0";
        document.body.appendChild(t); t.focus(); t.select();
        var done = document.execCommand("copy"); t.remove(); done ? ok() : fail();
      } catch (e) { fail(e); }
    });
  }
  function wrap(code) {
    if (code.dataset.copyReady || (code.parentNode && code.parentNode.classList.contains("code-wrap"))) return;
    code.dataset.copyReady = "1";
    var w = document.createElement("div"); w.className = "code-wrap";
    code.parentNode.insertBefore(w, code); w.appendChild(code);
    var b = document.createElement("button"); b.type = "button"; b.className = "copy-btn"; b.textContent = "Copy"; b.setAttribute("aria-label", "Copy to clipboard");
    b.onclick = function () {
      var text = code.innerText.trim();
      if (!text || text === "\u2014" || /^Loading/.test(text)) return;
      copyText(text).then(function () { b.textContent = "Copied \u2713"; b.classList.add("done"); }, function () { b.textContent = "Press Ctrl+C"; })
        .then(function () { setTimeout(function () { b.textContent = "Copy"; b.classList.remove("done"); }, 1800); });
    };
    w.appendChild(b);
  }
  function scan(root) { (root || document).querySelectorAll(".code").forEach(wrap); }
  function start() {
    scan();
    new MutationObserver(function () { scan(); }).observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
