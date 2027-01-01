// What keeps a Codex TUI alive while the run's session is away (its runner handing the run back, a server restarting).
//
// Codex 0.172 reconnects on its own once its socket closes, but gives that 120 s in all (codex-rs tui app/reconnect.rs),
// then never tries again. So a socket the TUI has its conversation on is not closed when the server's side drops: the
// TUI is told in one line, the CLI dials the run's session until it is up, and only then is the TUI's socket closed, for
// Codex to reconnect to a session that answers, its draft kept. Nothing the TUI sends meanwhile is kept or replayed: each
// request is refused, so a message goes back into its box.
//
// A run that waits for its person has no session either: one that asks a question, or that is finished. The TUI is told
// which, and a pick or the next message typed is handed to the run (`post`), which has a session again for it.
//
// A message the session refuses because the run has ended (REFUSED_OVER) is not told to the TUI as refused: Codex would
// keep it as unconfirmed, never send it, and hold back what is queued behind it. Its request stays open, and the words go
// to the run as its next message (`post`), once, under the id Codex gave them, when the session's connection has closed,
// or after KEPT_MS where it has not (a stopped run that holds its computer ends only once that is released), or where the
// run still reads as at work once it has.
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { printable } from "./follow.mjs";

export const SAY_AWAY = "Reconnecting to the run. Your draft stays; this terminal comes back by itself.";
export const SAY_BACK = "Reconnected to the run.";
/** A message the TUI sends while the session is away: refused as invalid (-32600), which Codex answers by putting the
 *  text back in its box. */
export const NOT_SENT = "Not sent: reconnecting to the run. Press Enter again once it is back.";
export const NOT_DONE = "Not done: reconnecting to the run. Try again once it is back.";
/** A request the server had when the connection dropped: it may have been taken, so it is never said refused. */
export const UNCONFIRMED = "The connection to the run dropped before this was answered. It has not been sent again.";

/** The most of a WebSocket frame held to be read whole; a longer one passes through as it comes. */
const FRAME_MAX = 32 * 1024 * 1024;
/** How long after the TUI has its conversation again the "back" line is sent: Codex draws the conversation anew as it
 *  reconnects, over a line that comes with the answer. */
const BACK_MS = 1_500;
const SENDS = new Set(["turn/start", "turn/steer"]);
/** The reason (its error's `data.error.details.reason`) a session refuses a message with once its run has ended or a stop
 *  of it is asked: nothing of it was written, and the run's next message goes on with it. */
const REFUSED_OVER = "mode_not_expected";
/** How long such a message waits for the session's connection to close before it goes to the run all the same. */
const KEPT_MS = 8_000;
/** Said once the run took such messages with the connection still up. */
export const SAY_ENDING = "agentrun: the run is still ending. Your message is in, and goes on once the run has ended; a computer that is held has to be released first.";
/** A message behind one the run did not take: it never goes without the one before it. */
export const BEHIND = "Not sent: your message before this one was not. Send that one first.";
/** Said after Codex of a message left before it went. */
const leftWith = ({ text }) => `Not sent: the run had ended before it. It read: ${text}`;
/** How long a session's warning is held while a message is out: the refusal it repeats, if any, comes right behind it. */
const WARNING_MS = 250;
/** An id of Codex's that can be a message's idempotency key as it stands. */
const KEY = /^[A-Za-z0-9_-]{1,64}$/;
/** The requests whose answer puts the TUI on a conversation. */
const OPENS = new Set(["thread/start", "thread/resume", "thread/fork"]);
/** A message with more than words in it, typed while the run has no session to take a file or a picture. */
export const WORDS_ONLY = "Not sent: only words go in now. Send them alone.";
/** The words of a turn/start or turn/steer, undefined when it holds anything else (a picture, a skill). */
const wordsOf = (input) => (Array.isArray(input) && input.length > 0 && input.every((one) => one?.type === "text" && typeof one.text === "string") ? input.map((one) => one.text).join("\n") : undefined);
/** What the TUI is sent for a message the run took: the answer to its request, a turn under way (drawn anew once it has
 *  the session again), then the message said back under the TUI's own id for it. A message not said back is one Codex
 *  keeps as unconfirmed, queued to be sent again. `later`: its turn starts only once the run has ended, so none is shown
 *  as under way. */
function taken({ id, method, params }, later) {
  const steer = method === "turn/steer";
  const turnId = steer && typeof params.expectedTurnId === "string" ? params.expectedTurnId : randomUUID();
  const now = Date.now();
  const turn = { id: turnId, clientTurnId: null, rootTurnId: turnId, items: [], itemsView: "notLoaded", status: "inProgress", error: null, startedAt: Math.floor(now / 1000), completedAt: null, durationMs: null };
  const on = { threadId: params.threadId, turnId };
  const item = { type: "userMessage", id: randomUUID(), clientId: params.clientUserMessageId ?? null, content: params.input };
  return [
    { id, result: steer ? { turnId } : { turn } },
    ...(steer ? [] : [{ method: "turn/started", params: { threadId: params.threadId, turn } }]),
    { method: "item/started", params: { ...on, item, startedAtMs: now } },
    { method: "item/completed", params: { ...on, item, completedAtMs: now } },
    ...(later && !steer ? [{ method: "turn/completed", params: { threadId: params.threadId, turn: { ...turn, status: "completed", completedAt: turn.startedAt, durationMs: 0 } } }] : []),
  ];
}

/** The wait before dial `n` (from 0) of a session that is away: doubling up to 8 s, spread over its upper half so many
 *  terminals do not reach a new runner together. */
export const redialMs = (n, random = Math.random) => Math.round(Math.min(8_000, 500 * 2 ** n) * (0.5 + random() / 2));

/** The wait after round `n` (from 1) for a message that a run still ending did not take, with the connection open: a round is
 *  two requests at most, so 2 a minute after the first ones. Its close brings the last round at once (redial). */
export const roundMs = (n) => [5_000, 20_000][n - 1] ?? 60_000;

/** One direction of a WebSocket, however its bytes are cut. Bytes go to `pass` as they come (with `whole`, a frame's only
 *  once it is whole, so what was passed never stops part way through one), but for a close frame's, which is kept and
 *  handed to `close(raw, payload)` once whole. `frame({ fin, op, payload })` for each other frame read whole (payload
 *  unmasked). Bytes that are no plain WebSocket (a reserved bit: compressed, or not a frame at all) are only passed on
 *  from there, and `opaque()` is true. A frame past FRAME_MAX is passed as it comes and not read. `partial()`: what was
 *  passed stops part way through a frame. With `whole`, `take(frame, raw)` sees each frame read whole before it is passed:
 *  true, and it is neither passed nor given to `frame`. */
export function wholeFrames({ pass, frame, close, whole = false, take = () => false }) {
  let head = [];
  let now;
  /** The frame under way is a close frame. */
  let closing = false;
  /** The bytes of the frame under way, where they are held until it is whole. */
  let held;
  let opaque = false;
  const finish = () => {
    const { fin, op, key, parts, kept } = now;
    const raw = held && Buffer.concat(held);
    now = undefined;
    head = [];
    held = undefined;
    if (!kept) return void (raw && !closing && pass(raw));
    let payload = Buffer.concat(parts);
    if (key) payload = Buffer.from(payload.map((byte, i) => byte ^ key[i & 3]));
    if (!closing) {
      if (raw && take({ fin, op, payload }, raw)) return;
      if (raw) pass(raw);
      return frame({ fin, op, payload });
    }
    closing = false;
    close(raw, payload);
  };
  const read = (chunk) => {
    if (opaque) return pass(chunk);
    let from = 0;
    let at = 0;
    while (at < chunk.length) {
      if (now) {
        const n = Math.min(now.left, chunk.length - at);
        if (now.kept) now.parts.push(chunk.subarray(at, at + n));
        if (held) held.push(chunk.subarray(at, at + n)), (from = at + n);
        at += n;
        now.left -= n;
        if (!now.left) finish();
        continue;
      }
      if (!head.length) {
        if (chunk[at] & 0x70) return (opaque = true), pass(chunk.subarray(from));
        closing = (chunk[at] & 0x0f) === 8;
        if (closing || whole) {
          if (at > from) pass(chunk.subarray(from, at));
          held = [];
        }
      }
      if (held) held.push(chunk.subarray(at, at + 1)), (from = at + 1);
      head.push(chunk[at++]);
      if (head.length < 2) continue;
      const masked = (head[1] & 0x80) !== 0;
      const short = head[1] & 0x7f;
      const lengthEnd = short === 126 ? 4 : short === 127 ? 10 : 2;
      if (head.length < lengthEnd + (masked ? 4 : 0)) continue;
      const bytes = Buffer.from(head);
      const left = short === 126 ? bytes.readUInt16BE(2) : short === 127 ? Number(bytes.readBigUInt64BE(2)) : short;
      now = { fin: (head[0] & 0x80) !== 0, op: head[0] & 0x0f, key: masked ? bytes.subarray(lengthEnd) : undefined, left, parts: [], kept: left <= FRAME_MAX };
      if (held && !now.kept) pass(Buffer.concat(held)), (held = undefined);
      if (!left) finish();
    }
    if (at > from) pass(chunk.subarray(from, at));
  };
  read.partial = () => !held && (now !== undefined || head.length > 0);
  read.opaque = () => opaque;
  return read;
}

/** A server's frame: final, unmasked. */
function frameOf(op, payload) {
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 0xff]) : Buffer.concat([Buffer.from([0x80 | op, 127]), Buffer.from(BigUint64Array.of(BigInt(n)).buffer).reverse()]);
  return Buffer.concat([head, payload]);
}

/** Text messages of frames, whole however they were fragmented: `onText(text)`. */
function messages(onText) {
  let parts;
  return ({ fin, op, payload }) => {
    if (op === 1) parts = [payload];
    else if (op === 0 && parts) parts.push(payload);
    else return;
    if (!fin) return;
    const whole = Buffer.concat(parts);
    parts = undefined;
    onText(whole.toString("utf8"));
  };
}

const parsed = (text) => {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" ? value : undefined;
  } catch {
    return undefined;
  }
};

/** Bytes to `to`, `from` paused while `to` is full. */
function pass(to, from, bytes) {
  if (to.destroyed || !to.writable) return;
  if (!to.write(bytes) && !from.isPaused()) {
    from.pause();
    to.once("drain", () => from.resume());
  }
}

/** The adapter sends a question live or in a thread read (turns, a page of turns, or a page of items). */
function shownQuestion({ method, params, result }) {
  const marked = (item) => item?.type === "agentMessage" && item.agentrunAsked === true && typeof item.text === "string" && item.text.length > 0;
  if (method === "item/completed" && marked(params?.item)) return params.item;
  for (const page of [result?.thread?.turns, result?.initialTurnsPage?.data, result?.data]) {
    if (!Array.isArray(page)) continue;
    for (const entry of page) {
      if (marked(entry?.item)) return entry.item;
      const item = Array.isArray(entry?.items) && entry.items.find(marked);
      if (item) return item;
    }
  }
}

const OTHER = "None of the above";
const USER_NOTE = "user_note: ";

/** Codex adds its own last row and returns the label as drawn. Every question must fit the same picker. */
function pickerQuestions(questions) {
  if (!Array.isArray(questions) || !questions.length) return;
  const rows = [];
  for (const q of questions) {
    if (q?.multiSelect || !Array.isArray(q?.options) || q.options.length < 2) return;
    const options = q.options.map((option) => ({ label: printable(option?.label ?? ""), description: printable(option?.description ?? "") }));
    const labels = new Set(options.map((option) => option.label));
    if (labels.has(OTHER) || labels.has("") || labels.size !== options.length) return;
    rows.push({ id: String(rows.length), header: printable(q.header ?? ""), question: printable(q.question), isOther: true, isSecret: false, options });
  }
  return rows;
}

/** Match each displayed choice back to the exact label the run accepts. Omitted places keep their numbers. */
function pickerAnswers(questions, answers) {
  const result = [];
  for (const [question, q] of questions.entries()) {
    const entries = answers?.[question]?.answers;
    if (!Array.isArray(entries)) continue;
    const labels = new Map(q.options.map(({ label }) => [printable(label), label]));
    const choice = entries.findIndex((entry) => entry === OTHER || labels.has(entry));
    const label = labels.get(entries[choice]);
    const note = entries.find((entry, i) => i !== choice && typeof entry === "string" && entry.startsWith(USER_NOTE))?.slice(USER_NOTE.length);
    if (label) result.push({ question, picked: [label], ...(note?.trim() ? { note } : {}) });
    else if (note?.trim()) result.push({ question, text: note });
  }
  return result;
}

/** The gaps of one TUI. `dialSession(signal)`: one dial of the run's session, `"up"`, `"away"` (dial again), `"over"`
 *  (the run ended or the attach is refused; the caller closes the TUI), or what the run waits for (dial again):
 *  `{ words, takes }`, its words for the TUI and, when it waits for a message, `takes`, handed to
 *  `post(textOrAnswers, takes, key, signal)` (`signal`: the TUI is gone), which resolves to undefined, or to why the run did not take it: `{ words, unsure }`, `unsure`
 *  when it may have. `over(code, reason)`: whether a close
 *  the server sent is one the TUI is to be given (a refusal, a pause). `atEnd(code, reason)`: at a close for the run's end,
 *  a promise of whether the run goes on from a next message (false: the caller closes the TUI); undefined at any other.
 *  `holds()`: whether a TUI with its conversation is here to be told of it. `waits()`: the
 *  `takes` of the run now, if any. `left()`: for a TUI that has gone, why the run may not have its last message, once that
 *  is settled; undefined when it has it, or the TUI was told. `stays()`: whether a message of the TUI's was refused for
 *  the run's end and no session came since: the TUI then stays at a stopped run too. Such a message is posted with
 *  `takes` `{ next: true }`, never to be the answer to what the run asks by then: refused for that, its why is `moved`.
 *  `ending` is the why of one that a run still ending takes in no way yet: with the connection open, or closed and the run
 *  still read as at work, it stays kept, those behind it too, and goes again after `roundWait(n)`, each round under a key
 *  of its own.
 *  `say(message)`: a plain line in the conversation on screen, false when there is none to write it to now.
 *  `link(local, remote)` joins the TUI's socket to the server's, past the handshake the caller sent: `dropped()` once the
 *  server's side has closed, `gone()` once the TUI's has. */
export function codexGaps({ dialSession, post, over, atEnd = () => undefined, keptMs = KEPT_MS, roundWait = roundMs, random }) {
  // A gap is said once, and its end once, however many connections it takes.
  let away = false;
  // What the run was last found waiting for, said once.
  let waits;
  // The message the run may have, and its key: typed again before the session is back, it goes under the same one.
  let sent;
  // The message on its way, if any: resolves to why the run may not have it when no TUI is there to be told.
  let typed;
  // A message was refused for the run's end, and no session came since.
  let stays = false;
  const sayers = new Set();
  const holders = new Set();
  const link = (local, remote) => {
    const asked = new Map();
    const stop = new AbortController();
    let opened = false;
    let held = false;
    let head = true;
    let headBytes = Buffer.alloc(0);
    let fragment = false;
    let final = false;
    let back;
    const tell = (message) => pass(local, remote, frameOf(1, Buffer.from(JSON.stringify(message))));
    // Codex 0.172 draws these two as plain lines of the conversation on screen; a `warning` or a `deprecationNotice` it
    // only counts in its footer.
    let threadId;
    let openedAt;
    // Only the first wait after this item can be the question already on screen.
    let shown;
    const note = (step, message) => tell({ method: `modelProvider/authRecovery${step}`, params: { threadId, turnId: "agentrun", provider: "agentrun", message } });
    // Codex draws "Completed" with a check mark, so a line that is no good news goes as "Started", a plain one.
    const say = (message) => {
      if (!threadId || Date.now() - openedAt < BACK_MS || held || final || fragment || local.destroyed || fromServer.opaque() || fromServer.partial()) return false;
      note("Started", message);
      return true;
    };
    sayers.add(say);
    const holding = () => opened && !final && !local.destroyed;
    holders.add(holding);
    const refuse = (id, code, message) => tell({ id, error: { code, message } });
    const sayAway = () => {
      if (!away) note("Started", SAY_AWAY);
      away = true;
    };
    // Counted from 0 again by a message the run took: its session is on its way.
    let n = 0;
    // The connection has closed, and the run last read as at work with no session: it may still be ending, for long.
    let lost = false;
    /** Whether the run's end may still wait: a message then waits in it, in rounds. */
    const mayEnd = () => !held || lost;
    // Only this connection can answer a request it opened. Esc and a refusal leave the same wait open for typing.
    const offered = new Set();
    let picker;
    const resolvePicker = () => {
      if (!picker) return;
      tell({ method: "serverRequest/resolved", params: { threadId, requestId: picker.id } });
      picker = undefined;
    };
    const ask = (takes, words) => {
      if (picker) return;
      const questions = threadId && takes?.at && !offered.has(takes.at) && pickerQuestions(takes.questions);
      if (!questions) return note("Started", words);
      offered.add(takes.at);
      const id = randomUUID();
      picker = { id, takes, words };
      tell({ id, method: "item/tool/requestUserInput", params: { threadId, turnId: "agentrun", itemId: id, isBlocking: true, questions } });
    };
    const redial = async (end) => {
      if (end && !(await end)) return;
      for (; ; n++) {
        await sleep(redialMs(n, random), undefined, { signal: stop.signal });
        const found = await dialSession(stop.signal);
        if (stop.signal.aborted) return;
        // A read that failed says nothing of the question: the picker stays, with what is typed in it.
        if (picker && found !== "away" && found.takes?.at !== picker.takes.at) resolvePicker();
        if (found === "over") return;
        lost = found === "away";
        // Its wait may have run out before this read.
        if (lost && kept.length && !flushing) keptTimer ??= setTimeout(goKept, 0).unref();
        // Messages refused for the run's end were meant for the run as it had ended: never the answer to a question it asks
        // by now.
        if (kept.length && typeof found === "object" && !found.takes?.ended) giveBack(`Not sent: ${found.words}`), settleKept();
        else if ((kept.length || flushing) && found !== "away") {
          let moved = await flush();
          // Kept by a round under way as the run was read: its last one is now.
          if (kept.length && !stop.signal.aborted) moved = (await flush()) || moved;
          if (moved && found !== "up") continue;
        }
        // A message on its way is settled first: one Codex never saw answered is one it queues to send again, to the session.
        if (found === "up") await posting;
        if (stop.signal.aborted) return;
        // Codex's own reconnect takes it from here, at once.
        if (found === "up") return void ((waits = sent = undefined), local.destroy());
        if (found === "away") sayAway();
        else if (!posting && (found.words !== waits?.words || found.takes?.at !== waits?.takes?.at || found.question?.id !== waits?.question?.id)) {
          const { question } = found;
          // A question asked after the item appeared can repeat its words even on the first read.
          const same = shown && question && (shown.id && question.id
            ? shown.id === question.id
            : shown.text === question.text && Date.parse(found.takes.at) <= shown.when);
          ask(found.takes, same ? found.short : found.words);
          shown = undefined;
          away = true;
        }
        if (!posting) waits = found === "away" ? undefined : found;
      }
    };
    // One at a time: a second message typed meanwhile goes back into its box.
    let posting;
    /** Hands text or picker answers to the run. Only typed text has a TUI request to acknowledge. Resolves to `took`, `moved`
     *  (the run asks something by now), `ending` (it stays kept, the TUI told nothing), and, with the TUI gone, `why` the run
     *  may not have it. */
    const hand = async (request, message, takes, key, open) => {
      if (request) sent = { text: message, at: takes.at, key };
      const settled = post(message, takes, key, stop.signal).then(async (why) => {
        while (!stop.signal.aborted && (fragment || fromServer.partial())) await sleep(20);
        posting = undefined;
        if (!why?.unsure) sent = undefined;
        if (why?.ending && takes.next && open) return { ending: true };
        if (why) {
          if (stop.signal.aborted) return { why: why.words };
          if (request) refuse(request.id, -32600, why.words);
          else note("Started", why.words);
          return { moved: why.moved };
        }
        waits = undefined;
        // Its turn is past any question shown before it.
        shown = undefined;
        n = 0;
        if (request) for (const event of taken(request, open && mayEnd())) tell(event);
        return { took: true };
      });
      posting = settled;
      return settled;
    };
    // The messages refused for the run's end, in the order typed, until each is handed to the run: `{ request, text }`, and, once
    // it had a round, `key`, its first one's, and `rounds`.
    const kept = [];
    let keptTimer;
    let flushing;
    // Settles `typed` for them.
    let leftKept;
    // Some were handed on with the connection open: the run's end waits, so the next goes at once.
    let endWaits = false;
    // Once the connection has closed, the run is read first (redial).
    const goKept = () => {
      if (!mayEnd()) return void (keptTimer = undefined);
      flush().catch(() => {});
    };
    const keep = (request, text) => {
      stays = true;
      if (!leftKept) typed = new Promise((resolve) => (leftKept = resolve));
      kept.push({ request, text });
      keptTimer ??= setTimeout(goKept, endWaits ? 0 : keptMs).unref();
    };
    /** Every kept message back in its box. */
    const giveBack = (words) => {
      for (const { request } of kept.splice(0)) refuse(request.id, -32600, words);
    };
    const settleKept = (why) => {
      clearTimeout(keptTimer);
      keptTimer = undefined;
      leftKept?.([why, ...kept.splice(0).map(leftWith)].filter(Boolean).join(" ") || undefined);
      leftKept = undefined;
    };
    /** Hands the kept messages to the run, each once and in order. One it does not take goes back into its box, and those
     *  behind it. Resolves to whether the run has moved on from how it was last read. */
    const flush = () => (flushing ??= (async () => {
      let ending = false;
      let moved = false;
      let last = { took: true };
      while (kept.length && last.took && !stop.signal.aborted) {
        const one = kept.shift();
        const { request, text, rounds = 0 } = one;
        const own = request.params.clientUserMessageId;
        const key = one.key ?? (sent?.text === text && sent.at === undefined ? sent.key : typeof own === "string" && KEY.test(own) ? own : randomUUID());
        const open = mayEnd();
        last = await hand(request, text, { next: true }, rounds ? `${key}-${rounds + 1}` : key, open);
        if (last.ending) kept.unshift({ request, text, key, rounds: rounds + 1 });
        moved ||= !last.why && (last.took || last.moved || last.ending) === true;
        ending ||= open && last.took === true;
      }
      if (ending) endWaits = true;
      if (ending && mayEnd() && !final && !stop.signal.aborted) note("Started", SAY_ENDING);
      if (last.ending && !stop.signal.aborted) {
        keptTimer = setTimeout(goKept, roundWait(kept[0].rounds)).unref();
        return moved;
      }
      if (!last.took && !stop.signal.aborted) giveBack(BEHIND);
      settleKept(last.why);
      return moved;
    })().finally(() => (flushing = undefined)));
    const give = async ({ id, method, params }) => {
      const text = wordsOf(params?.input);
      // Behind one that was refused for the run's end: it goes after it.
      if ((kept.length || flushing) && text?.trim()) return keep({ id, method, params }, text);
      if (!waits?.takes || posting) return refuse(id, -32600, waits && !posting ? `Not sent: ${waits.words}` : NOT_SENT);
      if (text === undefined || !text.trim()) return refuse(id, -32600, WORDS_ONLY);
      resolvePicker();
      const { takes } = waits;
      const handed = hand({ id, method, params }, text, takes, sent?.text === text && sent.at === takes.at ? sent.key : randomUUID());
      typed = handed.then(({ why }) => why);
      await handed;
    };
    const hold = (end) => {
      if (held || final || local.destroyed) return;
      // A connection with no conversation yet is Codex still connecting, which its own tries are for; bytes that cannot be
      // read, or stop part way through a message (one in fragments, or too long to hold), leave nowhere to write a line.
      if (!opened || fragment || fromServer.opaque() || fromServer.partial()) return void local.destroy();
      warn();
      held = true;
      if (local.isPaused()) local.resume();
      for (const id of asked.values()) refuse(id.id, -32603, UNCONFIRMED);
      asked.clear();
      if (!end) sayAway();
      redial(end).catch(() => {});
    };
    // The warning that came last while a message was out, not passed yet: dropped when the refusal it repeats is kept.
    let warning;
    const warn = () => {
      const was = warning;
      warning = undefined;
      clearTimeout(was?.timer);
      if (was && !held) pass(local, remote, was.raw);
    };
    const sendOut = () => [...asked.values()].some((one) => one.text !== undefined);
    /** Whether a frame of the server's is not the TUI's to have: the refusal of a message for the run's end, kept instead. */
    const take = ({ fin, op, payload }, raw) => {
      const refusal = !held && fin && op === 1 && sendOut();
      const message = refusal && (payload.includes('"warning"') || payload.includes(REFUSED_OVER)) ? parsed(payload.toString("utf8")) : undefined;
      const request = message?.error?.data?.error?.details?.reason === REFUSED_OVER ? asked.get(JSON.stringify(message.id)) : undefined;
      if (request?.text === undefined) {
        warn();
        if (message?.method !== "warning") return false;
        warning = { raw, words: message.params?.message, timer: setTimeout(warn, WARNING_MS) };
        return true;
      }
      if (warning?.words === message.error.message) clearTimeout(warning.timer), (warning = undefined);
      warn();
      asked.delete(JSON.stringify(message.id));
      keep(request, request.text);
      return true;
    };
    const serverText = messages((text) => {
      const message = parsed(text);
      // A turn under way is past any question shown before it.
      if (message?.method === "turn/started") shown = undefined;
      else if (message && text.includes('"agentrunAsked"')) {
        const item = shownQuestion(message);
        if (item) shown = { id: item.id, text: item.text, when: Date.now() };
      }
      if (!message || message.method !== undefined || message.id === undefined) return;
      const request = asked.get(JSON.stringify(message.id));
      asked.delete(JSON.stringify(message.id));
      if (!request || !OPENS.has(request.method) || !("result" in message)) return;
      if (!opened) stays = false;
      opened = true;
      openedAt = Date.now();
      // Codex also starts ephemeral threads of its own (to title a conversation); a line sent to one is never drawn.
      const thread = message.result?.thread;
      if (thread && !thread.ephemeral) threadId = thread.id;
      if (away) (away = false), (back = setTimeout(note, BACK_MS, "Completed", SAY_BACK));
    });
    const fromServer = wholeFrames({
      whole: true,
      take,
      pass: (bytes) => void (held || pass(local, remote, bytes)),
      frame: (frame) => {
        if (held) return;
        if (frame.op < 8) fragment = !frame.fin;
        // Compressed or binary messages are not read.
        if (frame.op < 8) serverText(frame);
      },
      close: (raw, payload) => {
        if (held) return;
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        if (!opened || over(code, payload.subarray(2).toString("utf8"))) return void ((final = true), pass(local, remote, raw));
        // The session stopped while the run goes on: answered as a close is, and never handed to the TUI.
        remote.end(Buffer.from([0x88, 0x82, 0, 0, 0, 0, 0x03, 0xe8]));
        hold(atEnd(code, payload.subarray(2).toString("utf8")));
      },
    });
    const clientText = messages((text) => {
      const message = parsed(text);
      if (message?.id === undefined) return;
      if (message.method === undefined) {
        if (!picker || message.id !== picker.id) return;
        const { takes, words } = picker;
        picker = undefined;
        const answers = pickerAnswers(takes.questions, message.result?.answers);
        if (!answers.length) return note("Started", words);
        typed = hand(undefined, answers, takes, randomUUID()).then(({ why }) => why);
        return;
      }
      // Esc closes the picker in Codex without sending a response to its request.
      if (picker && message.method === "turn/interrupt" && message.params?.turnId === "") {
        const { words } = picker;
        picker = undefined;
        tell({ id: message.id, result: {} });
        return note("Started", words);
      }
      if (held) return SENDS.has(message.method) ? void give(message) : refuse(message.id, -32600, NOT_DONE);
      // A message's words are kept beside it (`text`), for a refusal at the run's end.
      // Only in the conversation on screen: a turn of a thread of Codex's own (a title's) is no message of a person's.
      const words = SENDS.has(message.method) && threadId !== undefined && message.params?.threadId === threadId ? wordsOf(message.params.input) : undefined;
      asked.set(JSON.stringify(message.id), { id: message.id, method: message.method, ...(words?.trim() ? { params: message.params, text: words } : {}) });
    });
    const clientFrames = wholeFrames({
      pass: () => {},
      frame: (frame) => {
        if (held && frame.op === 9) return void pass(local, local, frameOf(10, frame.payload));
        if (frame.op < 8) clientText(frame);
      },
      close: (_, payload) => void (held && local.end(frameOf(8, payload))),
    });
    return {
      fromServer(chunk) {
        // The handshake's answer goes through as it is, then frames.
        if (head) {
          headBytes = Buffer.concat([headBytes, chunk]);
          const end = headBytes.indexOf("\r\n\r\n");
          if (end < 0) return;
          head = false;
          pass(local, remote, headBytes.subarray(0, end + 4));
          chunk = headBytes.subarray(end + 4);
          headBytes = Buffer.alloc(0);
        }
        fromServer(chunk);
      },
      fromClient(chunk) {
        // Passed on before it is read: the request is known to have left before anything can answer it.
        if (!held) pass(remote, local, chunk);
        clientFrames(chunk);
      },
      dropped() {
        if (head) return void local.destroy();
        hold();
      },
      gone() {
        sayers.delete(say);
        holders.delete(holding);
        stop.abort();
        // With one on its way, what is behind it is settled with it (flush).
        if (!flushing) settleKept();
        clearTimeout(warning?.timer);
        clearTimeout(back);
        remote.destroy();
      },
    };
  };
  /** For a TUI started anew: nothing is said of a gap another one was in. */
  const fresh = () => void ((away = false), (waits = undefined), (typed = undefined), (stays = false));
  const say = (message) => [...sayers].some((one) => one(message));
  const holds = () => [...holders].some((one) => one());
  return { link, fresh, say, holds, stays: () => stays && holds(), waits: () => waits?.takes, left: () => typed };
}
