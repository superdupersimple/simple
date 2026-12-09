/* Living feature cards — lightweight Canvas 2D fields.
 * Three quiet moods: flowing signal lines, a tuned vector field, a drifting particle ribbon.
 * No deps. Honors prefers-reduced-motion (renders one static frame, no RAF loop).
 */
(function () {
  "use strict";
  var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function setup(canvas) {
    var card = canvas.closest(".lfc-card");
    var variant = canvas.getAttribute("data-variant") || "signal";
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

    var draw = RENDERERS[variant] || RENDERERS.signal;

    if (reduce) { draw(ctx, w, h, 0, ink); return; }

    var running = true, t0 = performance.now();
    // Pause when the card scrolls out of view.
    if (window.IntersectionObserver && card) {
      new IntersectionObserver(function (entries) {
        running = entries[0].isIntersecting;
        if (running) requestAnimationFrame(loop);
      }, { threshold: 0.05 }).observe(card);
    }
    function loop(now) {
      if (!running) return;
      draw(ctx, w, h, (now - t0) / 1000, ink);
      requestAnimationFrame(loop);
    }
    requestAnimationFrame(loop);
  }

  var RENDERERS = {
    // 01 — flowing signal lines sweeping across the lower half
    signal: function (ctx, w, h, t, ink) {
      ctx.clearRect(0, 0, w, h);
      var lines = 7, baseY = h * 0.52;
      for (var i = 0; i < lines; i++) {
        var p = i / (lines - 1);
        ctx.beginPath();
        ctx.lineWidth = 1;
        ctx.strokeStyle = "rgba(" + ink + "," + (0.07 + p * 0.16) + ")";
        for (var x = 0; x <= w; x += 6) {
          var ph = (x / w) * Math.PI * 2.2 + t * 0.6 + i * 0.5;
          var amp = (h * 0.08) * (0.4 + p);
          var y = baseY + (p * h * 0.34) + Math.sin(ph) * amp * Math.sin(t * 0.3 + i);
          if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
    },

    // 02 — a hand-tuned vector field: short segments rotating in a slow swirl
    field: function (ctx, w, h, t, ink) {
      ctx.clearRect(0, 0, w, h);
      var step = 26, len = 9, cx = w * 0.5, cy = h * 0.66;
      for (var y = h * 0.32; y < h; y += step) {
        for (var x = step * 0.5; x < w; x += step) {
          var dx = x - cx, dy = y - cy;
          var dist = Math.sqrt(dx * dx + dy * dy);
          var ang = Math.atan2(dy, dx) + Math.PI / 2 + Math.sin(dist * 0.012 - t * 0.5) * 0.9;
          var fade = Math.max(0, Math.min(1, (y - h * 0.3) / (h * 0.5)));
          ctx.beginPath();
          ctx.lineWidth = 1.2;
          ctx.strokeStyle = "rgba(" + ink + "," + (0.1 + fade * 0.22) + ")";
          ctx.moveTo(x - Math.cos(ang) * len, y - Math.sin(ang) * len);
          ctx.lineTo(x + Math.cos(ang) * len, y + Math.sin(ang) * len);
          ctx.stroke();
        }
      }
    },

    // 03 — a drifting particle ribbon (Lissajous cloud) low on a black card
    ribbon: function (ctx, w, h, t, ink) {
      ctx.clearRect(0, 0, w, h);
      var n = 150, cx = w * 0.5, cy = h * 0.64, rx = w * 0.34, ry = h * 0.2;
      for (var i = 0; i < n; i++) {
        var u = i / n * Math.PI * 2;
        var x = cx + Math.sin(u * 3 + t * 0.4) * rx;
        var y = cy + Math.sin(u * 2 + t * 0.3) * ry + Math.cos(u * 5 + t * 0.2) * (h * 0.04);
        var a = 0.12 + 0.3 * (0.5 + 0.5 * Math.sin(u * 3 + t));
        ctx.fillStyle = "rgba(" + ink + "," + a + ")";
        ctx.fillRect(x, y, 1.6, 1.6);
      }
    }
  };

  function init() {
    var cs = document.querySelectorAll(".lfc-card canvas");
    for (var i = 0; i < cs.length; i++) setup(cs[i]);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
