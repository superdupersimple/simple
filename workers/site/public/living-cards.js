/* Flowing signal lines — the site's one visual language.
 * Powers the site-wide ambient field (.ambient) and the /style card catalog.
 * Card 01 is the reference — simple, gorgeous, fast. No deps.
 * Honors prefers-reduced-motion (renders one static frame, no RAF loop) and
 * pauses when the tab is hidden or the element scrolls off-screen.
 */
(function () {
  "use strict";
  var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Same flowing-line idea, three tunings. paper → calm, slate → weave, ink → stream.
  // `hi` marks one brighter, faster thread: the "blazing fast" signal (agents card).
  var VARIANTS = {
    calm:    { lines: 7,  top: 0.50, spread: 0.36, waves: 2.2, speed: 0.55, amp: 0.085, min: 0.07, max: 0.22, hi: -1 },
    weave:   { lines: 10, top: 0.30, spread: 0.54, waves: 1.7, speed: 0.42, amp: 0.070, min: 0.05, max: 0.20, hi: -1 },
    stream:  { lines: 8,  top: 0.42, spread: 0.40, waves: 2.6, speed: 0.72, amp: 0.075, min: 0.05, max: 0.18, hi: 6 },
    // Quiet field spanning the whole viewport behind every page — felt, not loud.
    ambient: { lines: 16, top: 0.05, spread: 0.90, waves: 2.0, speed: 0.30, amp: 0.045, min: 0.03, max: 0.09, hi: -1 }
  };

  function flow(ctx, w, h, t, ink, cfg) {
    ctx.clearRect(0, 0, w, h);
    var base = h * cfg.top;
    for (var i = 0; i < cfg.lines; i++) {
      var p = cfg.lines > 1 ? i / (cfg.lines - 1) : 0;
      var isHi = (i === cfg.hi);
      var a = cfg.min + p * (cfg.max - cfg.min);
      if (isHi) a = Math.min(0.5, cfg.max + 0.24);
      ctx.beginPath();
      ctx.lineWidth = isHi ? 1.6 : 1;
      ctx.strokeStyle = "rgba(" + ink + "," + a + ")";
      var sp = cfg.speed * (isHi ? 2.1 : 1);
      for (var x = 0; x <= w; x += 6) {
        var ph = (x / w) * Math.PI * cfg.waves + t * sp + i * 0.5;
        var amp = (h * cfg.amp) * (0.4 + p);
        var y = base + (p * h * cfg.spread) + Math.sin(ph) * amp * Math.sin(t * 0.3 + i);
        if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
  }

  function setup(canvas) {
    var card = canvas.closest(".lfc-card");
    var key = canvas.getAttribute("data-variant") || "calm";
    var cfg = VARIANTS[key] || VARIANTS.calm;
    var ink = (card && card.classList.contains("lfc-card--paper")) ? "0,0,0" : "237,237,237";
    var ctx = canvas.getContext("2d");
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var w = 0, h = 0;

    function resize() {
      var r = canvas.getBoundingClientRect();
      w = Math.max(1, r.width); h = Math.max(1, r.height);
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    resize();
    if (window.ResizeObserver) { new ResizeObserver(resize).observe(canvas); }
    else { window.addEventListener("resize", resize); }

    if (reduce) { flow(ctx, w, h, 0, ink, cfg); return; }

    var onScreen = true, t0 = performance.now();
    // Pause when the card scrolls out of view (cards only; ambient is always on-screen).
    if (window.IntersectionObserver && card) {
      new IntersectionObserver(function (entries) {
        onScreen = entries[0].isIntersecting;
        if (onScreen && !document.hidden) requestAnimationFrame(loop);
      }, { threshold: 0.05 }).observe(card);
    }
    // Pause when the tab is hidden.
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden && onScreen) requestAnimationFrame(loop);
    });
    function loop(now) {
      if (!onScreen || document.hidden) return;
      flow(ctx, w, h, (now - t0) / 1000, ink, cfg);
      requestAnimationFrame(loop);
    }
    requestAnimationFrame(loop);
  }

  function init() {
    var cs = document.querySelectorAll(".lfc-card canvas, canvas.ambient");
    for (var i = 0; i < cs.length; i++) setup(cs[i]);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
