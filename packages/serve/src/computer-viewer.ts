// The computer viewer's page (a desktop's or a phone's screen), as three strings this server serves under the run's live
// path: the page at /v2/runs/{id}/computer/live/v/<id>, its script and style at computer-viewer.js and computer-viewer.css
// beside it, under LIVE_CSP (browser-live.ts), which allows no inline script or style. It is pi-browser's viewer
// generalized to a computer: one canvas, one WebSocket to this server's own origin, the token read from the fragment and
// sent once, in the hello (computer-live.ts has the protocol). Frames are drawn by their format (JPEG or PNG, told by their
// bytes) and acked once drawn, so the next comes only then. The bar has Take over and Hand back, unless the page that
// frames it has its own (hands=page in the fragment: the console's Screen tab); no address bar, back or reload (a browser's). A desktop gets the mouse, the wheel and keys; a phone gets taps, swipes, its back, home and
// recents buttons, and keys (a soft keyboard's too, through beforeinput). Coordinates are the screen's real pixels, the w and h each frame carries. A swipe lasts 1,000 ms
// at most, as the computer takes it (createActionMapper's bound). Losing focus tells the endpoint ("blur"), which lets go of
// the buttons held. A park's end (reason "parked") says what the run waits for and until when the computer is kept, by
// this page's clock, then that it wasn't kept once that time passes: never that it ended.

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Live view</title>
<link rel="stylesheet" href="../computer-viewer.css">
</head>
<body>
<header id="bar">
  <button id="hands" type="button" hidden>Take over</button>
  <span id="phone" hidden>
    <button id="back" type="button" title="Back" aria-label="Back">&#9664;</button>
    <button id="home" type="button" title="Home" aria-label="Home">&#9679;</button>
    <button id="recents" type="button" title="Recents" aria-label="Recents">&#9632;</button>
  </span>
  <span id="spacer"></span>
  <span id="drive" aria-live="polite"></span>
</header>
<div id="notice" role="status" hidden></div>
<main id="stage"><canvas id="screen" tabindex="0" aria-label="The computer's screen"></canvas><textarea id="sink" rows="1" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" aria-label="Keyboard input for the computer"></textarea></main>
<script src="../computer-viewer.js"></script>
</body>
</html>
`;

const css = `* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; background: #111; color: #eee; font: 14px system-ui, sans-serif; }
body { display: flex; flex-direction: column; }
#bar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; padding: 6px 8px; background: #222; border-bottom: 1px solid #333; }
#bar button { background: #333; color: #eee; border: 1px solid #444; border-radius: 4px; padding: 4px 10px; cursor: pointer; white-space: nowrap; }
#bar button:hover { background: #444; }
#bar button:disabled { opacity: 0.5; cursor: not-allowed; }
#bar #hands { background: #1f4d2b; border-color: #2f6b3d; }
#bar #hands.holding { background: #5a3b00; border-color: #7a5410; }
#bar[hidden], #hands[hidden], #phone[hidden], #drive[hidden], #notice[hidden] { display: none; }
#phone { display: inline-flex; gap: 6px; }
#spacer { flex: 1; }
/* Who drives takes the bar's room left over, and on a frame as narrow as a phone's a line of its own: never clipped. */
#drive { flex: 0 1 auto; min-width: 0; text-align: right; color: #aaa; }
#drive.agent, #drive.pending { color: #f0b429; }
#drive.person { color: #6cc070; }
.not-held #screen { cursor: not-allowed; }
#notice { padding: 6px 10px; background: #5a3b00; color: #ffe2a8; }
#notice.fatal { background: #5a1a1a; color: #ffc4c4; font-size: 18px; font-weight: 600; text-align: center; padding: 18px 16px; }
body.over #stage { opacity: 0.35; }
#stage { flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center; overflow: hidden; touch-action: none; }
#screen { display: block; background: #000; outline: none; cursor: default; touch-action: none; }
#screen:focus, #stage:focus-within #screen { box-shadow: 0 0 0 2px #3b82f6; }
#sink { position: fixed; left: 0; bottom: 0; width: 1px; height: 1px; padding: 0; border: 0; opacity: 0; resize: none; overflow: hidden; pointer-events: none; font-size: 16px; }
`;

const js = `"use strict";
(function () {
  // Kept in memory alone, for the page to load itself anew after a lost connection (comeBack).
  var params = new URLSearchParams(location.hash.slice(1));
  var link = new URLSearchParams(params);
  var token = params.get("t");
  // Framed by a page with its own Take over and Hand back (the console's Screen tab says hands=page): no second button
  // here, nor a second line of who drives; a phone's bar keeps its back, home and recents, a desktop's bar goes.
  var handsOnPage = params.get("hands") === "page";
  // The fragment never stays in the address bar, the history or a screenshot of it.
  history.replaceState(null, "", location.pathname + location.search);

  var $ = function (id) { return document.getElementById(id); };
  var canvas = $("screen");
  var sink = $("sink");
  var ctx = canvas.getContext("2d");
  var stage = $("stage");
  var notice = $("notice");
  var drive = $("drive");
  var handsEl = $("hands");
  function focusScreen() { try { sink.focus({ preventScroll: true }); } catch (e) { canvas.focus(); } }
  // The newest frame's image, kept to draw again when the stage changes size.
  var shown = null;
  // The screen's box: the frame's shape fitted in the stage, counted in device pixels, and the canvas's own pixels the
  // same as the device's under it (its CSS size times devicePixelRatio). The frame is then scaled once, by drawImage at
  // its best smoothing, never again by the browser: a canvas of the frame's own size, stretched by CSS to a box of
  // another size, came out soft. What is left beside it is kept even, so the centred canvas starts on a whole pixel.
  function fit() {
    if (!shown) return;
    var box = stage.getBoundingClientRect();
    var dpr = window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
    var scale = Math.min(box.width / shown.width, box.height / shown.height);
    if (!(scale > 0)) return;
    var across = Math.round(box.width * dpr), down = Math.round(box.height * dpr);
    var w = Math.min(across, Math.round(shown.width * scale * dpr)), h = Math.min(down, Math.round(shown.height * scale * dpr));
    w -= (across - w) % 2; h -= (down - h) % 2;
    if (!(w > 0 && h > 0)) return;
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    canvas.style.width = w / dpr + "px";
    canvas.style.height = h / dpr + "px";
    paint();
  }
  // A canvas given a new size resets its context, so the smoothing is set on every draw.
  function paint() {
    if (!shown || !canvas.width) return;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(shown, 0, 0, canvas.width, canvas.height);
  }
  if (typeof ResizeObserver === "function") new ResizeObserver(fit).observe(stage); else window.addEventListener("resize", fit);
  // The window moved to a screen of another density: its CSS size is the same, its device pixels are not.
  function watchDensity() {
    if (typeof window.matchMedia !== "function") return;
    var query = window.matchMedia("(resolution: " + (window.devicePixelRatio || 1) + "dppx)");
    var changed = function () { query.removeEventListener("change", changed); fit(); watchDensity(); };
    query.addEventListener("change", changed);
  }
  watchDensity();

  var fatal = false;
  function say(text, isFatal) {
    if (!text) { notice.hidden = true; notice.textContent = ""; return; }
    notice.hidden = false;
    notice.textContent = text;
    notice.className = isFatal ? "fatal" : "";
    document.body.classList.toggle("over", !!isFatal);
  }
  var holding = false;
  var kind = "";
  var input = "";
  // What it is called: a phone is a phone; any other screen is the computer.
  function noun() { return kind === "phone" ? "phone" : "computer"; }
  var DRIVE = { agent: "the agent has the ", pending: "taking over: the agent's step is ending", person: "you have the " };
  function setDrive(state) { drive.className = state || ""; drive.textContent = !DRIVE[state] ? "" : state === "pending" ? DRIVE[state] : DRIVE[state] + noun(); }
  function showHands() {
    handsEl.hidden = handsOnPage;
    drive.hidden = handsOnPage;
    $("bar").hidden = handsOnPage && kind !== "phone";
    handsEl.textContent = holding ? "Hand back" : "Take over";
    handsEl.className = holding ? "holding" : "";
    document.body.classList.toggle("not-held", !holding);
    ["back", "home", "recents"].forEach(function (id) { $(id).disabled = !holding; });
  }

  if (!token) { fatal = true; say("This link has no token. Open the live view from the run's page.", true); return; }
  var proto = location.protocol === "https:" ? "wss://" : "ws://";
  var ws = new WebSocket(proto + location.host + location.pathname.replace(/\\/$/, "") + "/ws");
  ws.binaryType = "arraybuffer";
  var ready = false;
  var readyAt = 0;
  var closed = false;
  say("Connecting to the computer.");
  ws.onopen = function () { ws.send(JSON.stringify({ type: "hello", token: token })); token = null; };
  function raw(message) { if (ws.readyState === 1) ws.send(JSON.stringify(message)); }
  var NOT_TAKEN = "Take over to drive.";
  function send(message) {
    if (!ready) return;
    if (!holding) { if (!(message.type === "mouse" && message.action === "move")) say(NOT_TAKEN); return; }
    raw(message);
  }
  handsEl.addEventListener("click", function () {
    if (!ready) return;
    raw({ type: holding ? "give" : "take" });
    if (!holding) say("Taking over the computer...");
  });

  // Frames: one at a time; each is acked once drawn, and only then does the computer send the next.
  var frame = { w: 0, h: 0 };
  function formatOf(bytes) { return bytes.length > 3 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 ? "image/png" : "image/jpeg"; }
  function draw(buffer) {
    if (buffer.byteLength <= 4) { raw({ type: "ack" }); return; }
    var view = new DataView(buffer);
    var w = view.getUint16(0);
    var h = view.getUint16(2);
    var bytes = new Uint8Array(buffer, 4);
    createImageBitmap(new Blob([bytes], { type: formatOf(bytes) })).then(function (bitmap) {
      var before = shown;
      shown = bitmap;
      if (!before || before.width !== bitmap.width || before.height !== bitmap.height) fit(); else paint();
      if (before && before.close) before.close();
      frame = { w: w || bitmap.width, h: h || bitmap.height };
      document.body.dataset.frames = String(Number(document.body.dataset.frames || "0") + 1);
    }, function () {}).then(function () { raw({ type: "ack" }); });
  }

  // How a hold ended, when the server sends no words of its own (its words are the run's timeline row, and name the kind).
  function holdEnded(reason) {
    var it = noun();
    var words = { given: "You handed the " + it + " back to the agent.", answered: "The agent's request was answered, so the " + it + " went back to the agent.", idle: "The " + it + " went back to the agent: no input came from you for 15 minutes.", away: "The " + it + " went back to the agent: the live view was closed.", released: "The " + it + "'s session ended while you had it." };
    return words[reason] || "The " + it + " went back to the agent.";
  }
  var REFUSED = { unauthorized: "This link's token was not accepted.", viewer_in_use: "Another viewer already has this computer.", released: "This computer has been released.", bad_message: "The host did not understand this viewer.", slow_viewer: "This view fell too far behind the computer's screen: open the live view again." };
  var ENDED = { gone: "This computer has ended.", released: "This computer has been released.", ended: "This computer's session has ended.", unreachable: "The computer can't be reached right now.", refused: "The computer refused its live view.", unsupported: "This computer has no screen to show." };
  // The run parked with its computer kept: what it waits for, and until when (this page's clock) the computer is kept;
  // once that passes, that it wasn't kept. No take-over meanwhile: there is no screen to take.
  function parked(m) {
    var ms = typeof m.keptMs === "number" && m.keptMs > 0 ? m.keptMs : 0;
    var at = new Date(Date.now() + ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    var waiting = typeof m.message === "string" ? m.message : "";
    var lapsed = typeof m.lapsed === "string" ? m.lapsed : "";
    if (!ms) { say(lapsed || waiting, true); return; }
    say(waiting.replace(/\\.$/, "") + ", until " + at + ".", true);
    if (lapsed) setTimeout(function () { say(lapsed, true); }, ms);
  }
  ws.onmessage = function (event) {
    if (typeof event.data !== "string") { draw(event.data); return; }
    var m;
    try { m = JSON.parse(event.data); } catch (e) { return; }
    if (m.type === "ready") {
      ready = true; readyAt = Date.now(); kind = m.kind; input = m.input; holding = m.held === true;
      $("phone").hidden = kind !== "phone";
      document.body.dataset.kind = kind;
      // Focus comes in only for a person who holds the computer: the page that frames the viewer keeps its own otherwise.
      showHands(); setDrive(m.drive); say(""); if (holding) focusScreen();
    }
    else if (m.type === "hold") {
      holding = m.held === true;
      showHands(); setDrive(holding ? "person" : "agent");
      // Said once: the server's words when it sends them (the timeline's row), else the viewer's own.
      var told = typeof m.message === "string" && m.message ? m.message.replace(/[.\\s]*$/, ".") : "";
      say(holding ? "" : told || holdEnded(m.reason));
      if (holding) focusScreen();
    }
    else if (m.type === "status") { setDrive(m.drive); if (m.drive === "pending") say("Taking over: the agent's step is ending."); }
    else if (m.type === "take_refused") say(m.message || "The computer could not be handed to you.");
    else if (m.type === "held") say(m.message || "That input was held.");
    else if (m.type === "refused") { fatal = true; ready = false; say(REFUSED[m.reason] || "The host refused this viewer.", true); }
    else if (m.type === "ended" && m.reason === "parked") { fatal = true; ready = false; holding = false; handsEl.disabled = true; parked(m); }
    else if (m.type === "ended") { fatal = true; ready = false; holding = false; handsEl.disabled = true; say(ENDED[m.reason] || "This computer has ended.", true); }
  };
  var DISCONNECTED = "Disconnected. Open the live view again.";
  // The connection was lost with the session still going: the server behind this page was replaced, or the network dropped.
  // Once this page is served again it loads itself anew with the same link, so nothing of the old connection is kept and
  // no input is sent twice. A page that is gone (404) or no longer this person's (401, 403) is not waited for.
  // The server can serve this page before it reaches the run again, so a page that came back and does not get through goes
  // on trying. The time all of it ends is carried from load to load in the fragment (until), and only a connection that
  // held for STEADY_MS starts it over: no page loads itself forever.
  var RETURN_MS = 120000;
  var STEADY_MS = 30000;
  var carried = params.has("until") ? Math.min(Number(params.get("until")) || 0, Date.now() + RETURN_MS) : null;
  function comeBack(until) {
    var wait = carried === null ? 500 : 2000;
    var here = location.pathname + location.search;
    say("Connection lost. Reconnecting...", true);
    function ask() {
      fetch(here, { cache: "no-store", signal: AbortSignal.timeout(10000) }).then(function (r) { return r.redirected ? 401 : r.status; }, function () { return 0; }).then(function (status) {
        if (status === 200) { link.set("until", String(until)); history.replaceState(null, "", here + "#" + link); location.reload(); return; }
        if (status === 401 || status === 403 || status === 404 || Date.now() > until) { say(DISCONNECTED, true); return; }
        wait = Math.min(wait * 2, 5000);
        setTimeout(ask, wait);
      });
    }
    setTimeout(ask, wait);
  }
  ws.onclose = function () {
    var steady = ready && Date.now() - readyAt >= STEADY_MS;
    var until = steady || (ready && carried === null) ? Date.now() + RETURN_MS : carried;
    closed = true; ready = false; holding = false; handsEl.disabled = true; setDrive("");
    if (fatal) return;
    // The first load of a link that never got through is not tried again.
    if (until !== null && Date.now() <= until) comeBack(until); else say(DISCONNECTED, true);
  };
  // A page that came back and hears nothing, its socket neither ready nor closed, stops at the same time; one loaded as
  // that time ran out still gets LAST_TRY_MS.
  var LAST_TRY_MS = 10000;
  if (carried !== null) setTimeout(function () {
    if (ready || closed || fatal) return;
    fatal = closed = true;
    say(DISCONNECTED, true);
    ws.close();
  }, Math.max(carried - Date.now(), LAST_TRY_MS));

  // Input, in the screen's real pixels: from the canvas's box and the latest frame's w and h.
  function point(e) {
    var rect = canvas.getBoundingClientRect();
    if (!frame.w || !rect.width) return null;
    var x = Math.round((e.clientX - rect.left) * (frame.w / rect.width));
    var y = Math.round((e.clientY - rect.top) * (frame.h / rect.height));
    return { x: Math.max(0, Math.min(frame.w - 1, x)), y: Math.max(0, Math.min(frame.h - 1, y)) };
  }
  function mods(e) { return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0); }

  // A desktop: the mouse and the wheel. A button pressed on the screen is released wherever the mouse goes up (the bar
  // around it, the empty stage): the release is heard on the window, at the screen's nearest point.
  var pressed = {};
  canvas.addEventListener("mousedown", function (e) {
    focusScreen();
    if (input !== "desktop") return;
    var p = point(e); if (!p) return;
    e.preventDefault();
    pressed[e.button] = true;
    send({ type: "mouse", action: "down", x: p.x, y: p.y, button: e.button, buttons: e.buttons, clickCount: Math.max(1, Math.min(3, e.detail || 1)), modifiers: mods(e) });
  });
  window.addEventListener("mouseup", function (e) {
    if (input !== "desktop" || !pressed[e.button]) return;
    delete pressed[e.button];
    var p = point(e); if (!p) return;
    if (e.target === canvas) e.preventDefault();
    send({ type: "mouse", action: "up", x: p.x, y: p.y, button: e.button, buttons: e.buttons, clickCount: Math.max(1, Math.min(3, e.detail || 1)), modifiers: mods(e) });
  });
  var moved = null, scheduled = false;
  canvas.addEventListener("mousemove", function (e) {
    if (input !== "desktop" || !holding) return;
    var p = point(e); if (!p) return;
    moved = { type: "mouse", action: "move", x: p.x, y: p.y, button: 0, buttons: e.buttons, clickCount: 0, modifiers: mods(e) };
    if (!scheduled) { scheduled = true; requestAnimationFrame(function () { scheduled = false; if (moved) { send(moved); moved = null; } }); }
  });
  canvas.addEventListener("contextmenu", function (e) { e.preventDefault(); });
  // The viewer losing focus (another window, or the run's page around it) lets go of what the person holds down: the
  // computer would never see its release.
  window.addEventListener("blur", function () { if (holding) raw({ type: "blur" }); });
  canvas.addEventListener("wheel", function (e) {
    if (input !== "desktop") return;
    var p = point(e); if (!p) return;
    e.preventDefault();
    var unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? frame.h : 1;
    send({ type: "wheel", x: p.x, y: p.y, dx: Math.round(e.deltaX * unit), dy: Math.round(e.deltaY * unit) });
  }, { passive: false });

  // A phone: a short touch that stays put is a tap, anything else a swipe; and its three buttons.
  var touchStart = null;
  canvas.addEventListener("pointerdown", function (e) {
    if (input === "desktop") return;
    focusScreen();
    var p = point(e); if (!p) return;
    e.preventDefault();
    // Captured: a mouse drag released outside the screen still ends here, as a swipe.
    try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* a pointer that is gone */ }
    touchStart = { x: p.x, y: p.y, at: Date.now() };
  });
  canvas.addEventListener("pointerup", function (e) {
    if (input === "desktop" || !touchStart) return;
    var p = point(e); var from = touchStart; touchStart = null;
    if (!p) return;
    e.preventDefault();
    var far = Math.abs(p.x - from.x) + Math.abs(p.y - from.y) > 12;
    if (far) send({ type: "swipe", x1: from.x, y1: from.y, x2: p.x, y2: p.y, ms: Math.max(50, Math.min(1000, Date.now() - from.at)) });
    else send({ type: "tap", x: p.x, y: p.y });
  });
  ["back", "home", "recents"].forEach(function (name) { $(name).addEventListener("click", function () { send({ type: "button", name: name }); focusScreen(); }); });

  // Keys, for both: a printable character typed goes as its char, everything else as its key. AltGr's character (which
  // Windows reports with Ctrl and Alt held) is text, not a shortcut; a dead key is left to finish as the composition or
  // the input it makes (compositionend, beforeinput).
  var justComposed = null;
  function onKeyDown(e) {
    justComposed = null;
    // Tab is the computer's only while the person holds it; else it moves the focus on, out of the viewer.
    if (e.key === "Tab" && !holding) return;
    if (e.isComposing || e.keyCode === 229 || e.key === "Dead") return;
    if ((e.ctrlKey || e.metaKey) && (e.key === "v" || e.key === "V")) return;
    e.preventDefault();
    var altGraph = !!(e.getModifierState && e.getModifierState("AltGraph"));
    var printable = e.key.length === 1 && (altGraph ? !e.metaKey : !e.ctrlKey && !e.metaKey && !e.altKey);
    if (printable) send({ type: "key", action: "char", key: e.key, code: e.code || "", text: e.key, modifiers: altGraph ? (e.shiftKey ? 8 : 0) : mods(e) });
    else send({ type: "key", action: "down", key: e.key, code: e.code || "", modifiers: mods(e) });
  }
  function onPaste(e) {
    var text = e.clipboardData ? e.clipboardData.getData("text/plain") : "";
    e.preventDefault();
    if (text) send({ type: "text", text: text });
  }
  [canvas, sink].forEach(function (el) { el.addEventListener("keydown", onKeyDown); el.addEventListener("paste", onPaste); });
  sink.addEventListener("compositionend", function (e) { justComposed = e.data || null; if (e.data) send({ type: "text", text: e.data }); sink.value = ""; });
  // A soft keyboard (a phone's, a tablet's) sends keydown with keyCode 229 and no key, so its edits come as the sink's
  // beforeinput alone. A desktop's typed key never reaches here: onKeyDown's preventDefault cancels the beforeinput it
  // would have made. A composition's own steps are compositionend's, a paste the paste handler's.
  function sendKey(key) { send({ type: "key", action: "down", key: key, code: "", modifiers: 0 }); }
  var EDITS = {
    // Some browsers follow compositionend with an insertText of the same word, with no key between: that repeat is the
    // composition's, already sent; a key since (onKeyDown) or any other edit makes the same text a new one.
    insertText: function (e) { if (e.data && e.data !== justComposed) send({ type: "text", text: e.data }); },
    // Autocorrect swapping a word the computer already has: as many Backspaces as the replaced range, then the new word.
    insertReplacementText: function (e) {
      var text = e.data || (e.dataTransfer ? e.dataTransfer.getData("text/plain") : "");
      var range = e.getTargetRanges ? e.getTargetRanges()[0] : null;
      var gone = range && range.startContainer === range.endContainer ? Math.max(0, range.endOffset - range.startOffset) : 0;
      for (var i = 0; i < gone; i++) sendKey("Backspace");
      if (text) send({ type: "text", text: text });
    },
    insertLineBreak: function () { sendKey("Enter"); },
    insertParagraph: function () { sendKey("Enter"); },
    deleteContentBackward: function () { sendKey("Backspace"); },
    deleteContentForward: function () { sendKey("Delete"); },
  };
  sink.addEventListener("beforeinput", function (e) {
    var edit = Object.prototype.hasOwnProperty.call(EDITS, e.inputType) ? EDITS[e.inputType] : null;
    if (!edit || e.isComposing) return;
    e.preventDefault();
    edit(e);
    justComposed = null;
  });
  // Whatever a keyboard put in the sink that no beforeinput took (one it could not cancel) is let go, never sent twice.
  sink.addEventListener("input", function (e) { if (!e.isComposing) sink.value = ""; });
})();
`;

/** The computer viewer's page and its two files, served by this server under LIVE_CSP. */
export const computerViewerAssets: { readonly html: string; readonly js: string; readonly css: string } = Object.freeze({ html, js, css });
