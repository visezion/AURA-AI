/* AURA visit counter: no cookies, no storage, no IP or fingerprint (see docs/SDK.md). */
(function () {
  var s = document.currentScript;
  if (!s || navigator.doNotTrack === "1") return;
  var k = s.getAttribute("data-key"), p = s.getAttribute("data-product");
  if (!k || !p || !navigator.sendBeacon) return;
  var q = new URLSearchParams(location.search), r = "";
  try { r = document.referrer ? new URL(document.referrer).hostname : ""; } catch (e) {}
  navigator.sendBeacon(
    new URL("/api/v1/collect", s.src).href,
    JSON.stringify({ k: k, p: p, u: location.pathname, s: q.get("utm_source") || "", m: q.get("utm_medium") || "", c: q.get("utm_campaign") || "", r: r })
  );
})();
