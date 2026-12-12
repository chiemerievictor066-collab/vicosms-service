/* Vico SMS preferred currency (Naira / Dollar). Loaded on every page.
   Mark amounts in HTML with data-ngn="1500" or data-usd="0.01" and they follow the switch.
   In scripts use VicoCur.ngn(1500) / VicoCur.usd(0.01) to get display text. */
(function () {
  var KEY = "vicoCurrency", rate = 1500, cur = "NGN", listeners = [];
  try { cur = localStorage.getItem(KEY) === "USD" ? "USD" : "NGN"; } catch (e) {}
  function fmt(n, c) {
    var small = Math.abs(n) < 1;
    var digits = c === "USD" ? (small ? 7 : 2) : (small ? 4 : 2);
    var s = Number(n).toLocaleString(c === "USD" ? "en-US" : "en-NG", { minimumFractionDigits: c === "USD" ? 2 : 0, maximumFractionDigits: digits });
    return (c === "USD" ? "$" : "\u20a6") + s;
  }
  function fromNgn(n) { return cur === "USD" ? fmt(n / rate, "USD") : fmt(n, "NGN"); }
  function fromUsd(u) { return cur === "USD" ? fmt(u, "USD") : fmt(u * rate, "NGN"); }
  function paint() {
    document.querySelectorAll("[data-ngn]").forEach(function (el) { el.textContent = fromNgn(Number(el.getAttribute("data-ngn"))); });
    document.querySelectorAll("[data-usd]").forEach(function (el) { el.textContent = fromUsd(Number(el.getAttribute("data-usd"))); });
    document.querySelectorAll("[data-cur-label]").forEach(function (el) { el.textContent = cur === "USD" ? "$ (dollar)" : "\u20a6 (naira)"; });
    document.querySelectorAll(".cur-btn").forEach(function (b) { b.classList.toggle("on", b.getAttribute("data-c") === cur); b.setAttribute("aria-pressed", b.getAttribute("data-c") === cur); });
    listeners.forEach(function (f) { try { f(cur); } catch (e) {} });
  }
  function set(c, silent) {
    cur = c === "USD" ? "USD" : "NGN";
    try { localStorage.setItem(KEY, cur); } catch (e) {}
    paint();
    if (!silent) fetch("/api/me/currency", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ currency: cur }) }).catch(function () {});
  }
  function switcher(cls) {
    var d = document.createElement("div"); d.className = "cur-switch " + (cls || "");
    d.innerHTML = '<button type="button" class="cur-btn" data-c="NGN">\u20a6 Naira</button><button type="button" class="cur-btn" data-c="USD">$ Dollar</button>';
    d.addEventListener("click", function (e) { var b = e.target.closest(".cur-btn"); if (b) set(b.getAttribute("data-c")); });
    return d;
  }
  function mount() {
    var host = document.querySelector(".nav-links") || document.querySelector(".top-r");
    if (host) host.insertBefore(switcher("small"), host.firstChild);
    else { var f = switcher("float"); document.body.appendChild(f); }
    var block = document.getElementById("currencyBlock");
    if (block) block.appendChild(switcher("big"));
    paint();
  }
  window.VicoCur = { get: function () { return cur; }, set: set, ngn: fromNgn, usd: fromUsd, rate: function () { return rate; }, paint: paint,
    onChange: function (f) { listeners.push(f); }, setRate: function (r) { if (r > 0) { rate = r; paint(); } } };
  document.addEventListener("DOMContentLoaded", function () {
    mount();
    fetch("/api/pricing").then(function (r) { return r.json(); }).then(function (d) { if (d && d.usdToNgn) window.VicoCur.setRate(d.usdToNgn); }).catch(function () {});
  });
})();
