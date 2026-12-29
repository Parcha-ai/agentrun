// A terminal's line to its run: the WebSocket to the server's GET /v2/runs/{run_id}/attach/<cli>, opened by the command
// with its own token (claude.mjs attachOf) and dialed again when it is lost, for a vendor's TUI whose helper on this
// machine (grok-leader.mjs) turns the run's frames into that TUI's protocol. The frames are pi's (docs/pi-attach.md):
// `{history, open, model?, truncated?}` first on every connection, then `{message}`, each an event, and `{ack}` answers.
import { createHash, randomUUID } from "node:crypto";
import { PAUSED_WORDS, RUN_PAUSED, silentMsOf } from "./pane.mjs";

/** Said to a TUI that sends a picture or a file: a run takes a terminal's words alone. */
export const TEXT_ONLY = "agentrun: the run takes text alone from a terminal: no image or file is sent";

/** C0 and C1 control characters but newline and tab (ESC, BEL, CR, CSI, DEL and the rest of Unicode's Cc), and the
 *  invisible ones that change how a line reads: bidi marks (U+061C, U+200E-200F), embeddings, overrides and isolates
 *  (U+202A-202E, U+2066-2069), zero-width space (U+200B) and the byte-order mark (U+FEFF). The joiners U+200C and
 *  U+200D stay so joined emoji and Persian words draw whole in message, thinking and tool text. */
// eslint-disable-next-line no-control-regex, no-misleading-character-class
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
/** Joiners kept in conversation text (CONTROLS) but cut from names, ids, refusals and one-line command output
 *  (pane.mjs panePrintable): two identifiers or refusals that differ only by a joiner would look the same. */
const JOINERS = /[\u200c\u200d]/g;

/** `value` with every string in it (a key or a value, at any depth) cut of its control characters, newline and tab kept.
 *  pi's components write a message's text to the terminal as it is, so a model's `ESC [2J` would clear the person's
 *  screen and an OSC would set its title; cut, each is drawn as the plain characters left. */
export function inert(value) {
  if (typeof value === "string") return value.replace(CONTROLS, "");
  if (Array.isArray(value)) return value.map(inert);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [inert(key), inert(item)]));
  return value;
}

/** A name, id, refusal or one-line output made inert with the joiners U+200C and U+200D cut too. */
export const inertPlain = (value) => inert(String(value ?? "")).replace(JOINERS, "");

/** The close codes after which the run is dialed again: the connection lost, the server going away or restarting. Any
 *  other (the run's end, a refusal) is final. */
const REDIAL = new Set([1001, 1005, 1006, 1011, 1012, 1013, 1014]);
const LOST = "agentrun: the connection to the run was lost before it answered; it may still have taken this message, so look for its reply before sending it again";
export const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
export const partsOf = (content) => (typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content.filter(isObject) : []);
export const textOf = (content) => partsOf(content).filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n");

/** What tells one message of the conversation from another, the same live and in a history. */
const keyOf = (message) => (message.role === "toolResult" ? `result ${message.toolCallId}` : createHash("sha256").update(JSON.stringify([message.role, message.content, message.errorMessage])).digest("base64"));

/** The messages of `history` after the last one in `shown`, or undefined when none of it follows what was shown. Both are
 *  the conversation up to some point, their starts perhaps left out, so the longest end of `shown` that `history` starts
 *  with is where they meet: words said twice are told apart by all that came before them. */
export function unseen(history, shown) {
  if (!shown.length) return history;
  const fresh = history.map(keyOf);
  const had = shown.map(keyOf);
  for (let from = 0; from < had.length; from++) if (had.length - from <= fresh.length && had.slice(from).every((key, i) => key === fresh[i])) return history.slice(had.length - from);
  // Something of it was shown another way: its last messages alone.
  const tail = had.slice(-8);
  for (let end = fresh.length; end > 0; end--) {
    const from = Math.max(0, end - tail.length);
    if (fresh.slice(from, end).every((key, i) => key === tail[tail.length - (end - from) + i])) return history.slice(end);
  }
  return undefined;
}

/**
 * Opens the line, and resolves once the run's first history is in and handed on. Rejects when that history says the
 * conversation could not be read, when the socket closes for good first, or after `firstMs`.
 *
 * `attach({ wake })` opens the socket: it retries a passing failure itself, since a throw is final. All but a 404, no
 * session now, which `state()` reads the reason of: `{ paused }`, `{ cap }` (the words of a run that waits at its cap),
 * `{ waits }` (what else it waits for, dialed every `awayMs` until it goes on), `{ over }`, or none of them. `onHistory(frame)` and `onEvent(event)` take the run's frames, made inert; `note(words)`
 * says a line of the line's own; a loss back within `quietMs` is not spoken of.
 *
 * `send(event)` sends one event and resolves undefined once the run took it, else its refusal in words. A run paused with
 * nothing to do is woken by it, and it waits for the run to be back. `closed` resolves the final close `{ code, reason }`,
 * or `{ error }` when a dial failed for good. `woken()`: a read saw the paused run going again. `away`: why the run has no
 * connection now, once said. `note(words)`: the caller's own `note`.
 */
export async function startRunLine({ attach, onHistory, onEvent, note, ackMs = 25_000, redialMs = 1_000, quietMs = 5_000, firstMs = 60_000, silentMs = silentMsOf(), awayMs = 2_000, state = async () => ({}) }) {
  const acks = new Map();
  let socket;
  let shut = false;
  let started = false;
  // Paused: nothing dials until a message sent here (`wake(true)`) or a read (`wake(false)`). `live`: told once a history
  // is in again, with the words of the cap that keeps the run from coming back, if any.
  let paused = false;
  let atCap;
  let wake;
  let live = [];
  const untilWoken = () => new Promise((resolve) => (wake = (asked) => ((wake = undefined), resolve(asked))));
  const back = (words) => live.splice(0).forEach((resolve) => resolve(words));
  let lost; // the connection is lost: the timer to say so
  let away; // why there is no connection, once said
  let settleFirst;
  const first = new Promise((resolve, reject) => (settleFirst = { resolve, reject }));
  let endWith;
  const closed = new Promise((resolve) => (endWith = resolve));

  const onFrame = (data) => {
    let frame;
    try {
      frame = inert(JSON.parse(data));
    } catch {
      return;
    }
    if (!isObject(frame)) return;
    if (typeof frame.ack === "string") return void acks.get(frame.ack)?.(frame);
    if (isObject(frame.message)) return onEvent(frame.message);
    if (!Array.isArray(frame.history) && typeof frame.error !== "string") return;
    if (away) note("agentrun: connected to the run again");
    clearTimeout(lost);
    lost = undefined;
    if (typeof frame.error === "string" && !started) return settleFirst.reject(new Error(inertPlain(frame.error)));
    if (typeof frame.error === "string") note(inertPlain(frame.error));
    else onHistory(frame);
    started = true;
    paused = false;
    atCap = undefined;
    away = undefined;
    back();
    settleFirst.resolve();
  };

  const pausedHere = () => {
    paused = true;
    // Nothing is lost in a pause, and nothing says so after its words.
    clearTimeout(lost);
    lost = undefined;
    away = undefined;
    note(`agentrun: the run is ${PAUSED_WORDS} So does your next message here.`);
    return untilWoken();
  };

  /** Says why the run has no connection now, when that is not what was said last. */
  const sayAway = ({ waits }) => {
    const words = waits ? `the run ${waits}` : "the connection to the run was lost: reconnecting";
    if (words !== away) note(`agentrun: ${words}`);
    away = words;
  };

  /** The socket's close, or its silence: once it has pinged, nothing heard for `silentMs` is a lost line (a laptop asleep),
   *  which sends no close for many minutes. It is left then, and nothing it says after is heard. */
  const closeOf = (ws) => new Promise((resolve) => {
    let heard = Date.now();
    let pinged = false;
    let left = false;
    const over = (how) => {
      left = true;
      clearInterval(watch);
      resolve(how);
    };
    ws.addEventListener("message", (event) => !left && typeof event.data === "string" && onFrame(event.data));
    ws.addEventListener("data", () => (heard = Date.now()));
    ws.addEventListener("ping", () => (pinged = true));
    ws.addEventListener("error", () => {});
    ws.addEventListener("close", (event) => left || over({ code: event.code, reason: event.reason }));
    const watch = setInterval(() => {
      if (!pinged || Date.now() - heard < silentMs) return;
      over({ code: 1006, reason: "" });
      ws.close(1001);
    }, Math.max(1, silentMs / 4));
    watch.unref();
  });

  /** After a dial that threw: whether to dial again (`{ asked }`, waited for), or undefined when it was final. */
  const refused = async (error) => {
    if (error.status === 404 && started) {
      const now = await state().catch(() => ({}));
      if (paused) {
        // Not up yet (a woken run still waiting for a runner), or woken straight to its cap: tried again when asked.
        const waits = now.cap;
        const fallback = inertPlain(error.message);
        if (waits !== atCap || !waits) note(waits ? `agentrun: the run ${waits}` : fallback);
        atCap = waits;
        back(waits ? `agentrun: the run ${waits}` : fallback);
        return { asked: await untilWoken() };
      }
      if (now.paused) return { asked: await pausedHere() };
      if (!now.cap && !now.over) {
        if (now.waits) sayAway(now);
        await new Promise((resolve) => setTimeout(resolve, awayMs));
        return { asked: false };
      }
    }
    clearTimeout(lost);
    settleFirst.reject(error);
    endWith({ error });
    return undefined;
  };

  const dial = async () => {
    for (let asked = false; !shut; ) {
      let ws;
      try {
        ws = await attach({ wake: asked });
      } catch (error) {
        const again = shut ? undefined : await refused(error);
        if (!again) return;
        asked = again.asked;
        continue;
      }
      if (shut) return void ws.close(1000);
      asked = false;
      socket = ws;
      const { code, reason } = await closeOf(ws);
      socket = undefined;
      for (const settle of acks.values()) settle({ error: { message: LOST } });
      if (shut) return;
      if (started && code === RUN_PAUSED.code && reason === RUN_PAUSED.reason) {
        asked = await pausedHere();
        continue;
      }
      if (!started || !REDIAL.has(code)) {
        const plain = inertPlain(reason);
        settleFirst.reject(new Error(plain || `agentrun: the run's attach closed (${code})`));
        return endWith({ code, reason: plain });
      }
      const timer = (lost ??= setTimeout(async () => {
        const now = await state().catch(() => ({}));
        if (lost === timer && !shut) sayAway(now);
      }, quietMs));
      await new Promise((resolve) => setTimeout(resolve, redialMs));
    }
  };

  const send = async (event) => {
    if (paused) {
      const up = new Promise((resolve) => live.push(resolve));
      wake?.(true);
      const words = await up;
      if (words) return words;
    }
    const ack = randomUUID();
    const answer = await new Promise((resolve) => {
      if (socket?.readyState !== 1) return resolve({ error: { message: `agentrun: your message was not sent: ${away ?? "not connected to the run: send it again in a moment"}` } });
      const timer = setTimeout(() => resolve({ error: { message: "agentrun: the run did not answer in time; it may still take this message" } }), ackMs);
      acks.set(ack, (frame) => (clearTimeout(timer), resolve(frame)));
      socket.send(JSON.stringify({ event, ack }));
    });
    acks.delete(ack);
    return answer.error ? inertPlain(answer.error.message) || "agentrun: the run refused the message" : undefined;
  };

  const close = () => {
    if (shut) return;
    shut = true;
    clearTimeout(lost);
    wake?.(false);
    back("agentrun: closed");
    for (const settle of acks.values()) settle({ error: { message: "agentrun: closed" } });
    socket?.close(1000);
    endWith({ code: 1000, reason: "closed here" });
  };
  void dial();
  const late = setTimeout(() => settleFirst.reject(new Error(`agentrun: the run's conversation was not read within ${Math.round(firstMs / 1000)} s`)), firstMs);
  try {
    await first;
  } catch (error) {
    close();
    throw error;
  } finally {
    clearTimeout(late);
  }
  return { send, close, closed, note, woken: () => wake?.(false), get paused() { return paused; }, get away() { return away; } };
}
