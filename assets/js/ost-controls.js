/* OpenSpeedTest custom controls.
 * Adds dedicated DOWNLOAD and UPLOAD buttons + a duration (Time) control, anchored
 * directly UNDER the Start button. Each reloads with params the OST engine honors:
 *   - Download only -> ?test=download   (engine zeroes upload + auto-runs)
 *   - Upload only   -> ?test=upload     (engine zeroes download + auto-runs)
 *   - Duration      -> &stress=<seconds> (custom value must be > 12 to override)
 * The native Start button still runs Download + Upload together.
 *
 * The Start button lives inside the SVG UI (app.svg, ids startButtonDesk/Mob).
 * We read its on-screen rect (same-origin) and place the cluster just below it,
 * re-positioning on load / resize so it tracks the gauge at any screen size.
 * Engine reads window.location.href.toLowerCase(), so keys/values are lowercase.
 */
(function () {
  "use strict";

  var GAP = 14; // px below the Start button

  /* ---- In-place cancel plumbing (no page reload) -------------------------
   * The OST engine keeps its `stop` flag, its request objects and its timers
   * inside a private closure, and exposes no stop method. But it has no
   * onabort handler (requests only respawn in onload/onerror), and every phase
   * / arc / countdown is a setInterval. So we track all timers + XHRs created
   * after this script runs (which is before window.onload starts any test) and,
   * on Cancel, abort the requests and clear the timers — the test halts at once,
   * in place, leaving the partial result on screen (as a finished test does).
   * Patched synchronously here so the engine's runtime calls hit these versions.
   */
  var _setInterval = window.setInterval.bind(window);
  var _setTimeout = window.setTimeout.bind(window);
  var _clearInterval = window.clearInterval.bind(window);
  var _clearTimeout = window.clearTimeout.bind(window);
  var _timers = new Set();
  window.setInterval = function () { var id = _setInterval.apply(null, arguments); _timers.add(id); return id; };
  window.setTimeout = function () { var id = _setTimeout.apply(null, arguments); _timers.add(id); return id; };
  window.clearInterval = function (id) { _timers.delete(id); return _clearInterval(id); };
  window.clearTimeout = function (id) { _timers.delete(id); return _clearTimeout(id); };

  var _xhrs = new Set();
  var _send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    var self = this;
    _xhrs.add(self);
    self.addEventListener("loadend", function () { _xhrs.delete(self); });
    return _send.apply(this, arguments);
  };

  var _simStop = null; // set while a simultaneous test runs; called to halt it

  function cancelTest() {
    if (_simStop) { try { _simStop(); } catch (e) {} _simStop = null; }
    _xhrs.forEach(function (x) { try { x.abort(); } catch (e) {} });
    _xhrs.clear();
    _timers.forEach(function (id) { try { _clearInterval(id); } catch (e) {} try { _clearTimeout(id); } catch (e) {} });
    _timers.clear();
    var st = document.getElementById("oDoLiveStatus");
    if (st) st.textContent = "Test cancelled";
  }

  function setTxt(id, v) { var el = document.getElementById(id); if (el) el.textContent = v; }
  function fmtMbps(v) {
    if (!isFinite(v) || v < 0) return "0";
    if (v >= 100) return v.toFixed(0);
    if (v >= 10) return v.toFixed(1);
    return v.toFixed(2);
  }

  /* Simultaneous (bidirectional) test — not a native OST mode. Saturates the
   * server's /downloading and /upload endpoints in parallel for `seconds`, and
   * shows live DL + UL in OST's own result boxes + the gauge number + status.
   * Uses XHR (tracked by our patch) so Cancel aborts it like any test. */
  function runSimultaneous(seconds) {
    if (_simStop) { try { _simStop(); } catch (e) {} }
    // Browsers allow ~6 concurrent HTTP/1.1 connections per host. Keep DL+UL
    // within that so neither direction gets queued (queuing makes the needle
    // lurch between download and upload bursts).
    var THREADS = 2;                              // 2 down + 2 up = 4 total (headroom under the ~6/host limit)
    var UP_CHUNK = 16 * 1024 * 1024;              // 16 MB per upload request
    var payload = new Uint8Array(UP_CHUNK);
    var dlBytes = 0, ulBytes = 0;
    var running = true;
    var t0 = (window.performance || Date).now();

    var SAMPLE = 150;                    // ms between samples (smoother needle)
    showTestUI();                       // reveal the gauge + live numbers
    setGradStops("#14b0fe", "#ff8a1e"); // Both = blue (DL) -> orange (UL) gradient
    gaugeTransition(SAMPLE);            // let the needle glide between samples
    setTxt("oDoLiveStatus", "Download + Upload — simultaneous");
    setTxt("downResult", "0"); setTxt("upRestxt", "0"); setTxt("oDoLiveSpeed", "0");
    setGauge(0); // start from empty; needle will track combined DL+UL speed

    function dl() {
      if (!running) return;
      var x = new XMLHttpRequest(), last = 0;
      x.open("GET", "downloading?n=" + Math.random(), true);
      x.onprogress = function (e) { if (!running) { x.abort(); return; } dlBytes += e.loaded - last; last = e.loaded; };
      x.onload = function () { if (running) dl(); };
      x.onerror = function () { if (running) _setTimeout(dl, 50); };
      x.send();
    }
    function ul() {
      if (!running) return;
      var x = new XMLHttpRequest(), last = 0;
      x.open("POST", "upload", true);
      if (x.upload) x.upload.onprogress = function (e) { if (!running) { x.abort(); return; } ulBytes += e.loaded - last; last = e.loaded; };
      x.onload = function () { if (running) ul(); };
      x.onerror = function () { if (running) _setTimeout(ul, 50); };
      x.send(payload);
    }
    for (var i = 0; i < THREADS; i++) { dl(); ul(); }

    var lastT = t0, lastDL = 0, lastUL = 0;
    var emaD = 0, emaU = 0, primed = false, tick = 0;
    var dlSeries = [], ulSeries = [], GRAPH_MAX = 40; // ~6s scrolling window
    var ALPHA = 0.25; // EMA smoothing (lower = smoother)
    var ui = _setInterval(function () {
      var now = (window.performance || Date).now();
      // End by ELAPSED time, not a single setTimeout: a setTimeout delay for very
      // long durations (> ~24.85 days, e.g. "1 month") overflows its 32-bit value
      // and fires almost immediately. Checking elapsed here caps slack at one SAMPLE.
      if ((now - t0) >= Math.max(3, seconds) * 1000) { finish(false); return; }
      var dt = (now - lastT) / 1000;
      if (dt <= 0.001) return;
      var d = ((dlBytes - lastDL) * 8 / 1e6) / dt;
      var u = ((ulBytes - lastUL) * 8 / 1e6) / dt;
      lastT = now; lastDL = dlBytes; lastUL = ulBytes;
      if (!primed) { emaD = d; emaU = u; primed = true; }
      else { emaD += ALPHA * (d - emaD); emaU += ALPHA * (u - emaU); }
      setGauge(emaD + emaU);            // smoothed needle, every sample (glides)
      // scroll the download/upload area graphs over time
      dlSeries.push(emaD); if (dlSeries.length > GRAPH_MAX) dlSeries.shift();
      ulSeries.push(emaU); if (ulSeries.length > GRAPH_MAX) ulSeries.shift();
      drawGraph("graphc1", dlSeries, "#14b0fe"); // download graph (blue)
      drawGraph("graphc2", ulSeries, "#ff8a1e"); // upload graph (orange)
      if (++tick % 2 === 0) {            // throttle text so numbers don't flicker
        setTxt("downResult", fmtMbps(emaD));
        setTxt("upRestxt", fmtMbps(emaU));
        setTxt("oDoLiveSpeed", fmtMbps(emaD + emaU));
        setTxt("oDoLiveStatus", "↓ " + fmtMbps(emaD) + "  ↑ " + fmtMbps(emaU) + " Mbps (live)");
      }
    }, SAMPLE);

    function finish(cancelled) {
      running = false;
      _clearInterval(ui);
      gaugeTransition(0); // drop any transition; we animate the needle in JS
      _xhrs.forEach(function (x) { try { x.abort(); } catch (e) {} });
      if (!cancelled) {
        var tot = ((window.performance || Date).now() - t0) / 1000;
        var avgD = dlBytes * 8 / 1e6 / tot, avgU = ulBytes * 8 / 1e6 / tot;
        // keep the final averages in the DOWNLOAD / UPLOAD cards + status
        setTxt("downResult", fmtMbps(avgD));
        setTxt("upRestxt", fmtMbps(avgU));
        setTxt("oDoLiveStatus", "All done — ↓ " + fmtMbps(avgD) + " / ↑ " + fmtMbps(avgU) + " Mbps");
        animateGaugeToZero(avgD + avgU); // sweep needle + center number back to 0
      }
      // cancelled: leave the needle where it is (just stopped)
      _simStop = null;
    }
    _simStop = function () { finish(true); };
    // (No long setTimeout — the UI interval ends the test by elapsed time, above.)
  }

  function getParams() {
    var out = {};
    var q = (window.location.search || "").replace(/^\?/, "");
    if (!q) return out;
    q.split("&").forEach(function (pair) {
      if (!pair) return;
      var kv = pair.split("=");
      out[decodeURIComponent(kv[0]).toLowerCase()] =
        kv[1] != null ? decodeURIComponent(kv[1]).toLowerCase() : "";
    });
    return out;
  }

  function currentDuration(p) {
    var s = p.stress != null ? p.stress : p.s;
    var n = parseInt(s, 10);
    return n > 12 ? n : 12;
  }

  // Find the visible Start button rect in page (viewport) coordinates.
  // OST inlines app.svg into the main document, so the Start button is a normal
  // element here. Only the active layout (desk OR mob) has a non-zero rect; the
  // hidden one is display:none (zero-size) and is skipped. Pick the lowest visible.
  // An element counts as visible only if it (and its inherited style) isn't hidden.
  // OST hides the inactive layout with visibility:hidden — those elements still
  // report a bounding box, so we must exclude them explicitly.
  function elVisible(el) {
    var cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
    return !cs || (cs.visibility !== "hidden" && cs.display !== "none" && cs.opacity !== "0");
  }
  function startRect() {
    // Anchor the cluster below the lowest visible gauge-bottom element. At idle
    // that's the Start button; during a test the Start button is hidden and the
    // progress bar (progressStatus) occupies that band — include it so the cluster
    // sits BELOW the progress bar instead of covering it.
    var ids = ["startButtonDesk", "startButtonMob", "deskStart", "deskStartMob",
               "progressStatus-Desk", "progressStatus-Mob"];
    var best = null;
    for (var i = 0; i < ids.length; i++) {
      var el = document.getElementById(ids[i]);
      if (!el || !el.getBoundingClientRect || !elVisible(el)) continue;
      var r = el.getBoundingClientRect();
      // The progress bar is a thin horizontal line, so its bounding box has zero
      // height — accept it on width alone (it's the only gauge-bottom anchor that's
      // visible during a test) and add clearance for its stroke so we clear it.
      var isBar = ids[i].indexOf("progressStatus") === 0;
      if (r.width > 0 && (r.height > 0 || isBar) && r.bottom > 0) {
        var bottom = isBar ? r.bottom + 12 : r.bottom;
        if (!best || bottom > best.bottom) {
          best = { id: ids[i], cx: r.left + r.width / 2, bottom: bottom };
        }
      }
    }
    return best;
  }

  // ---- Gauge colour by direction (keeps OST's gradient shading) --------------
  // The gauge arc paints with url(#gradient). We just recolour that gradient's
  // stops per phase: blue for download/idle, orange for upload. (The Start button
  // also uses #gradient but is hidden during a test, so no visible side effect.)
  // Phase is read from OST's own up/down symbol visibility.
  var DL_STOPS = ["#56c4fb", "#0baeff"];   // OST blue (original)
  var UL_STOPS = ["#ffc078", "#ff8a1e"];   // orange
  var _gaugeInit = false;
  function setupGaugeColors() {
    if (_gaugeInit) return;
    var grad = document.getElementById("gradient");
    var downSym = document.getElementById("downSymbolDesk") || document.getElementById("downSymbolMob");
    var upSym = document.getElementById("upSymbolDesk") || document.getElementById("upSymbolMob");
    if (!grad || !upSym || !downSym) return;
    var stops = grad.querySelectorAll("stop");
    if (stops.length < 2) return;
    _gaugeInit = true;
    function apply() {
      var up = getComputedStyle(upSym).display !== "none";
      var down = getComputedStyle(downSym).display !== "none";
      // Only recolor when a direction is actively shown; when neither symbol is
      // visible (e.g. the test just finished) keep the last colour so an upload
      // test stays orange at the end instead of snapping back to blue.
      var c = up ? UL_STOPS : (down ? DL_STOPS : null);
      if (!c) return;
      stops[0].setAttribute("stop-color", c[0]);
      stops[1].setAttribute("stop-color", c[1]);
      // Keep the progress bar (progressStatus) in sync with the active direction.
      // OST hard-codes its stroke to blue (.intro-Progress) and only animates its
      // length, so an upload test's bar stayed blue. Orange for upload, blue for
      // download; like the gauge, we leave it on the last colour when neither
      // symbol is shown (so it stays orange at the end of an upload test).
      var barColor = up ? UL_STOPS[1] : DL_STOPS[0]; // #ff8a1e (UL) / #56c4fb (DL)
      ["progressStatus-Desk", "progressStatus-Mob"].forEach(function (id) {
        var e = document.getElementById(id); if (e) e.style.stroke = barColor;
      });
    }
    var mo = new MutationObserver(apply);
    [downSym, upSym].forEach(function (el) {
      mo.observe(el, { attributes: true, attributeFilter: ["style"] });
    });
    apply();
  }

  // ---- Gauge needle (speed -> dashoffset), reproduced from OST's own scale -----
  var GAUGE_SCALE = [ // {v: Mbps, d: dashoffset} — d 680 = empty, 0 = full
    { v: 0, d: 680 }, { v: 0.5, d: 570 }, { v: 1, d: 460 }, { v: 10, d: 337 },
    { v: 100, d: 220 }, { v: 500, d: 115 }, { v: 1000, d: 0 }
  ];
  function gaugeDegree(mbps) {
    if (!(mbps > 0)) return 680;
    for (var i = 1; i < GAUGE_SCALE.length; i++) {
      if (mbps <= GAUGE_SCALE[i].v) {
        var a = GAUGE_SCALE[i - 1], b = GAUGE_SCALE[i];
        return a.d + (mbps - a.v) * (b.d - a.d) / (b.v - a.v);
      }
    }
    return 0; // >= 1000 Mbps: full
  }
  // Set the needle directly by dashoffset (680 = empty, 0 = full). Animations that
  // need a visually constant needle speed drive this (angle space), not setGauge
  // (which maps Mbps -> offset non-linearly).
  function setGaugeOffset(off) {
    off = Math.max(0, Math.min(680, off));
    ["mainGaugeBlue-Desk", "mainGaugeBlue-Mob"].forEach(function (id) {
      var e = document.getElementById(id); if (e) { e.style.strokeOpacity = 1; e.style.strokeDashoffset = off; }
    });
    ["mainGaugeWhite-Desk", "mainGaugeWhite-Mob"].forEach(function (id) {
      var e = document.getElementById(id); if (e) e.style.strokeDashoffset = (off === 0 ? 1 : off + 1);
    });
  }
  function setGauge(mbps) {
    setGaugeOffset(gaugeDegree(mbps));
  }
  // Redraw an OST area graph (graphc1 = download, graphc2 = upload) from a series
  // of recent speed samples — same polygon geometry OST uses (H=50, x 0..130).
  var GRAPH_NS = "http://www.w3.org/2000/svg";
  function drawGraph(elId, vals, fill) {
    var el = document.getElementById(elId);
    if (!el) return;
    // Remove any foreign polygons (the static demo graph) once.
    var all = el.querySelectorAll("polygon");
    for (var j = 0; j < all.length; j++) {
      if (all[j].getAttribute("data-ost") !== "1") all[j].parentNode.removeChild(all[j]);
    }
    if (vals.length < 2) return;
    var H = 50, max = 1;
    for (var k = 0; k < vals.length; k++) if (vals[k] > max) max = vals[k];
    var steps = 130 / (vals.length - 1);
    var pts = "0," + H + " ";
    for (var i = 0; i < vals.length; i++) {
      pts += (steps * i).toFixed(2) + "," + (H - H * (vals[i] / max)).toFixed(2) + " ";
    }
    pts += "130," + H;
    // Reuse our own polygon (update points) instead of recreating it — no flicker.
    var poly = el.querySelector('polygon[data-ost="1"]');
    if (!poly) {
      poly = document.createElementNS(GRAPH_NS, "polygon");
      poly.setAttribute("data-ost", "1");
      el.appendChild(poly);
    }
    poly.setAttribute("points", pts);
    if (fill) poly.setAttribute("fill", fill);
  }

  // Sweep the needle (and centre number) from `fromMbps` down to 0 in JS — CSS
  // transitions don't animate stroke-dashoffset on a <use>, so we step it.
  // Sweep in ANGLE space (dashoffset), not speed: the speed->angle scale is highly
  // non-linear (compressed up high, steep between ~10 Mbps and 0), so stepping the
  // speed linearly leaves the needle almost still, then snaps across the steep
  // low-speed region on the last step. Stepping the offset linearly to 680 (empty)
  // makes the needle glide at constant visual speed all the way to 0 — no jump.
  var _zeroAnim = null;
  function animateGaugeToZero(fromMbps) {
    if (_zeroAnim) { _clearInterval(_zeroAnim); _zeroAnim = null; }
    var start = fromMbps > 0 ? fromMbps : 0;
    var startOff = Math.max(0, Math.min(680, gaugeDegree(start)));
    var steps = 28, i = 0;
    _zeroAnim = _setInterval(function () {
      i++;
      var t = i / steps;
      if (i >= steps) {
        setGaugeOffset(680); setTxt("oDoLiveSpeed", "0");
        _clearInterval(_zeroAnim); _zeroAnim = null; return;
      }
      setGaugeOffset(startOff + (680 - startOff) * t); // linear in needle angle
      setTxt("oDoLiveSpeed", fmtMbps(start * (1 - t))); // number counts down too
    }, 25); // ~700 ms
  }

  // Glide the needle between samples; pass 0 to remove (ms transition duration).
  function gaugeTransition(ms) {
    var t = ms ? "stroke-dashoffset " + (ms / 1000) + "s linear" : "";
    ["mainGaugeBlue-Desk", "mainGaugeBlue-Mob", "mainGaugeWhite-Desk", "mainGaugeWhite-Mob"]
      .forEach(function (id) { var e = document.getElementById(id); if (e) e.style.transition = t; });
  }

  // Switch from the idle logo view to OST's test view (gauge + live numbers),
  // the same swap the engine's userInterface() does (intro out, UI in).
  function showTestUI() {
    ["intro-Desk", "intro-Mob"].forEach(function (id) {
      var e = document.getElementById(id); if (e) e.style.display = "none";
    });
    // Show both UI groups at the DOM level; OST's responsive .Desktop/.Mobile
    // visibility (do NOT override it) governs which one is actually shown.
    ["UI-Desk", "UI-Mob"].forEach(function (id) {
      var e = document.getElementById(id);
      if (e) { e.style.display = "block"; e.style.opacity = "1"; }
    });
  }
  function setGradStops(a, b) {
    var grad = document.getElementById("gradient");
    if (!grad) return;
    var stops = grad.querySelectorAll("stop");
    if (stops.length >= 2) { stops[0].setAttribute("stop-color", a); stops[1].setAttribute("stop-color", b); }
  }

  function build() {
    if (document.getElementById("ost-controls")) return;
    var p = getParams();

    var wrap = document.createElement("div");
    wrap.id = "ost-controls";
    wrap.style.visibility = "hidden"; // avoid a flash before we position it
    wrap.innerHTML =
      '<div class="ost-btn-row">' +
        '<button type="button" class="ost-btn ost-dl" id="ost-dl">&#8595; Download</button>' +
        '<button type="button" class="ost-btn ost-ul" id="ost-ul">&#8593; Upload</button>' +
        '<button type="button" class="ost-btn ost-both" id="ost-both" title="Download + Upload at the same time">&#8645; Both</button>' +
        '<button type="button" class="ost-btn ost-seq" id="ost-seq" title="Download then Upload, one after another">DL &#8594; UL</button>' +
        '<button type="button" class="ost-btn ost-cancel" id="ost-cancel">&#10005; Cancel</button>' +
      '</div>' +
      '<div class="ost-dur">' +
        '<label for="ost-dur-input">Time</label>' +
        '<select id="ost-dur-preset" title="Pick a preset to fill the box">' +
          '<option value="12">Default (12s)</option>' +
          '<option value="15">15 s</option>' +
          '<option value="30">30 s</option>' +
          '<option value="60">1 min</option>' +
          '<option value="120">2 min</option>' +
          '<option value="300">5 min</option>' +
          '<option value="600">10 min</option>' +
          '<option value="900">15 min</option>' +
          '<option value="1800">30 min</option>' +
          '<option value="3600">1 hour</option>' +
          '<option value="7200">2 hours</option>' +
          '<option value="14400">4 hours</option>' +
          '<option value="28800">8 hours</option>' +
          '<option value="57600">16 hours</option>' +
          '<option value="86400">1 day</option>' +
          '<option value="172800">2 days</option>' +
          '<option value="604800">1 week</option>' +
          '<option value="2592000">1 month</option>' +
        '</select>' +
        '<input id="ost-dur-input" type="number" min="13" step="1" value="12" ' +
          'title="Final test duration in seconds (editable; min 13 to override the 12s default)" />' +
        '<span style="opacity:.7">s</span>' +
      '</div>';
    document.body.appendChild(wrap);

    var durInput = wrap.querySelector("#ost-dur-input");
    var durPreset = wrap.querySelector("#ost-dur-preset");

    // Persist the chosen duration across reloads. Priority for the initial value:
    // URL (?stress= from a just-launched test) > last saved value > default 12.
    // (The reload-cleanup strips the URL, so without this a refresh would reset to
    // 12; this keeps the user's Time setting sticky.)
    var DUR_KEY = "ost-duration";
    function persistDur() {
      try { localStorage.setItem(DUR_KEY, String(parseInt(durInput.value, 10) || 12)); } catch (e) {}
    }
    function initialDuration() {
      var urlN = parseInt(p.stress != null ? p.stress : p.s, 10);
      if (urlN > 12) return urlN;                 // a launched test wins
      var saved; try { saved = parseInt(localStorage.getItem(DUR_KEY), 10); } catch (e) {}
      return (saved && saved > 12) ? saved : 12;  // else remembered, else default
    }
    var initDur = initialDuration();
    durInput.value = initDur;
    durPreset.value = String(initDur);            // matches a preset, or stays unselected
    if ((parseInt(p.stress != null ? p.stress : p.s, 10) || 0) > 12) persistDur(); // remember a launched duration

    // Dropdown only POPULATES the editable box; the box is the final value.
    durPreset.addEventListener("change", function () {
      durInput.value = durPreset.value;
      persistDur();
    });
    // Remember whatever the user types in the box too.
    durInput.addEventListener("change", persistDur);
    durInput.addEventListener("input", persistDur);

    function run(direction) {
      var seconds = parseInt(durInput.value, 10); // editable box = final value
      var params = ["test=" + direction];
      if (seconds > 12) params.push("stress=" + seconds);
      window.location.href = window.location.pathname + "?" + params.join("&");
    }
    wrap.querySelector("#ost-dl").addEventListener("click", function () { run("download"); });
    wrap.querySelector("#ost-ul").addEventListener("click", function () { run("upload"); });
    // Both (simultaneous) — reload to a fresh page (like DL/UL/DL->UL), then auto-run.
    wrap.querySelector("#ost-both").addEventListener("click", function () {
      var seconds = parseInt(durInput.value, 10);
      var params = ["both=1"];
      if (seconds > 12) params.push("stress=" + seconds);
      window.location.href = window.location.pathname + "?" + params.join("&");
    });
    // DL -> UL (sequential) — OST's native full test (download then upload).
    wrap.querySelector("#ost-seq").addEventListener("click", function () {
      var seconds = parseInt(durInput.value, 10);
      var params = ["run=0"];
      if (seconds > 12) params.push("stress=" + seconds);
      window.location.href = window.location.pathname + "?" + params.join("&");
    });
    // Cancel: stop the running test in place (no page reload).
    wrap.querySelector("#ost-cancel").addEventListener("click", cancelTest);

    // Is OST in its mobile (portrait) layout? That's exactly OST's own breakpoint.
    function isMobileLayout() {
      return window.matchMedia && window.matchMedia("(orientation: portrait)").matches;
    }
    // Bottom (viewport px) of the lowest visible result card — used to place the
    // controls UNDER the cards on mobile instead of over them.
    function cardsBottom() {
      var cards = document.querySelectorAll(".Cards");
      var b = null;
      for (var i = 0; i < cards.length; i++) {
        if (!elVisible(cards[i])) continue; // skip the hidden layout's cards
        var r = cards[i].getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && r.bottom > 0) {
          if (b === null || r.bottom > b) b = r.bottom;
        }
      }
      return b;
    }

    // Cache last-applied values so we only touch the DOM when something changed
    // (avoids layout thrash / jank, especially on phones).
    var lastShift = null, lastLeft = null, lastTop = null;
    function applyShift(app, shift) {
      if (!app) return;
      if (shift !== lastShift) { app.style.transform = "translateY(" + (-shift) + "px)"; lastShift = shift; }
    }
    function place(cx, top) {
      var half = wrap.offsetWidth / 2 || 0, margin = 8;
      var vw = document.documentElement.clientWidth || window.innerWidth;
      cx = Math.round(Math.max(half + margin, Math.min(cx, vw - half - margin)));
      top = Math.round(top);
      if (cx !== lastLeft) { wrap.style.left = cx + "px"; lastLeft = cx; }
      if (top !== lastTop) { wrap.style.top = top + "px"; lastTop = top; }
      wrap.style.visibility = "visible";
    }
    function reposition() {
      setupGaugeColors(); // wire gauge DL/UL colors once the SVG is ready
      var app = document.getElementById("OpenSpeedtest");
      var ch = wrap.offsetHeight || 0;
      var vw = document.documentElement.clientWidth || window.innerWidth;

      // Mobile: pin the controls to a FIXED spot at the bottom and apply a CONSTANT
      // upward shift — identical whether idle or testing — so nothing jumps when a
      // test starts (the result cards simply appear in the gap above the controls).
      if (isMobileLayout()) {
        var vh = window.innerHeight || document.documentElement.clientHeight;
        applyShift(app, Math.round(ch * 0.55));
        place(vw / 2, vh - ch - 12);
        return;
      }

      // Desktop (landscape): centre the gauge + controls together, anchored under Start.
      applyShift(app, Math.round((GAP + ch) / 2));
      var s = startRect();
      if (!s) return; // keep trying; stays hidden until anchored
      place(s.cx, s.bottom + GAP);
    }

    // Debounced reposition for resize / orientation (coalesces rapid events).
    var rafPending = false;
    function scheduleReposition() {
      if (rafPending) return;
      rafPending = true;
      (window.requestAnimationFrame || _setTimeout)(function () {
        rafPending = false;
        reposition();
      });
    }
    window.addEventListener("resize", scheduleReposition);
    window.addEventListener("orientationchange", scheduleReposition);
    var obj = document.getElementById("OpenSpeedTest-UI");
    if (obj) obj.addEventListener("load", reposition);
    // A few sparse retries while the SVG inlines/settles (no tight polling loop).
    [60, 200, 500, 1000, 2000, 3500].forEach(function (ms) { _setTimeout(reposition, ms); });
    // Light heartbeat so the cluster follows layout changes (e.g. result cards
    // appearing when a test starts). Cheap: place()/applyShift only write on change.
    _setInterval(reposition, 600);
    reposition();

    // Don't auto-start on a plain reload. The buttons launch a test by reloading
    // with params the engine honors (?test / ?run / ?both / ?stress). Once those
    // have been consumed (OST parses them at window.onload; our ?both handler read
    // them at build), wipe the query string so a manual refresh (F5) lands on a
    // clean URL and returns to the idle view instead of re-running the last test.
    // 2s is well after the engine/our code has started, so the running test is
    // unaffected — only the URL in the address bar is cleaned.
    if (window.location.search && window.history && window.history.replaceState) {
      _setTimeout(function () {
        try { window.history.replaceState({}, document.title, window.location.pathname); } catch (e) {}
      }, 2000);
    }

    // Auto-run the simultaneous test when arriving via the Both button (?both=1),
    // once the SVG UI has inlined — mirrors how ?test=/?run= auto-run the engine.
    if (p.both) {
      var bSecs = parseInt(durInput.value, 10) || 12;
      var waited = 0;
      var waitUI = _setInterval(function () {
        waited += 120;
        reposition(); // keep anchoring the cluster under Start before the test hides it
        var ready = document.getElementById("mainGaugeBlue-Desk") &&
                    wrap.style.visibility === "visible";
        if (ready || waited > 6000) {
          _clearInterval(waitUI);
          wrap.style.visibility = "visible"; // ensure the controls stay on screen
          runSimultaneous(bSecs);
        }
      }, 120);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", build);
  } else {
    build();
  }

})();
