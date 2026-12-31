// The faux harness's script for serve's tests: one action per paid request, across the session's turns, by what the
// agent's instructions say. The script is read again at every open, so what a later process does can depend on a file.
import { appendFileSync, existsSync, writeFileSync } from "node:fs";

/** Told the options the harness's own adapter would be built with (serve's adapters.ts): filed, for a test to see. */
export function opened(harness, options) {
  if (process.env.AGENTRUN_TEST_FAUX_HARNESS_OPENED) appendFileSync(process.env.AGENTRUN_TEST_FAUX_HARNESS_OPENED, `${JSON.stringify({ harness, options })}\n`);
}

/** Told each session the adapter closed (its key), filed for a test to see: the harness's process stops with its run. */
export function closed(key) {
  if (process.env.AGENTRUN_TEST_FAUX_HARNESS_CLOSED) appendFileSync(process.env.AGENTRUN_TEST_FAUX_HARNESS_CLOSED, `${key}\n`);
}

/** How long the faux adapter's open takes (FauxOptions.openDelayMs), from the test's environment: a slow harness start. */
export function openDelayMs() {
  return Number(process.env.AGENTRUN_TEST_FAUX_HARNESS_OPEN_DELAY_MS ?? 0);
}

/** How long the faux adapter's close takes (FauxOptions.closeDelayMs), from the test's environment: a slow harness stop. */
export function closeDelayMs() {
  return Number(process.env.AGENTRUN_TEST_FAUX_HARNESS_CLOSE_DELAY_MS ?? 0);
}

/** The words the faux adapter's close fails with (FauxOptions.closeError), from the test's environment: a harness whose stop fails. */
export function closeError() {
  return process.env.AGENTRUN_TEST_FAUX_HARNESS_CLOSE_ERROR || undefined;
}

/** An answer of 3,000 characters, longer than the 2,000 a run's summary keeps; its end says it was not cut. */
export const LONG_ANSWER = `${"The long answer goes on. ".repeat(119)}The end.`;

/** The faux harness's `{ cut: true }` (a request admitted, never answered) that writes `signal` the moment the request is
 *  admitted: the faux adapter asks whether an action is a cut right after the request's beforeRequest has passed (and
 *  asks "hang" and "halt" before it), so the file exists only once the session holds the request. */
const cutSignalled = (signal) => new Proxy({ cut: true }, { has(target, key) { if (key === "cut") writeFileSync(signal, ""); return key in target; } });
/** The faux harness's `{ cutBooked: true }` (a request held until the turn is stopped, then booked at `usd`) that writes
 *  `signal` once the request is admitted, as cutSignalled does. */
const cutBookedSignalled = (signal, usd) => new Proxy({ cutBooked: true, usd }, { has(target, key) { if (key === "cutBooked") writeFileSync(signal, ""); return key in target; } });
/** A request held in flight (`until`: admitted, not answered until `file` exists) that writes `signal` once it is
 *  admitted: the faux adapter asks whether an action has an `until` only after the request's beforeRequest has passed. */
const untilSignalled = (signal, action) => new Proxy(action, { has(target, key) { if (key === "until") writeFileSync(signal, ""); return key in target; } });
/** The faux harness's `{ hang: true }` (the turn holds with no request open, until it is aborted) that writes `signal`
 *  once the turn reaches it: the faux adapter asks whether an action is a hang first, after the request before it has
 *  been booked and has shown its text. */
const hangSignalled = (signal) => new Proxy({ hang: true }, { has(target, key) { if (key === "hang") writeFileSync(signal, ""); return key in target; } });
/** A hang until `signal` exists (writing it then, as hangSignalled does), and `then` once it does: a hang keeps its place,
 *  so a turn stopped there and the next turn come back to it, and the adapter reads the script again at every open (a
 *  reopened run's is a new one), so it is the file that says the hang was had. */
const hangOnceSignalled = (signal, then) => new Proxy(then, { has(target, key) { if (key !== "hang") return key in target; if (existsSync(signal)) return false; writeFileSync(signal, ""); return true; } });

/** Request `k` of a conversation that grows by a tool call and its result each request, as Claude Sonnet 5.5 bills it
 *  (faux-sonnet-priced.mjs): a 20,000-token prompt that grows 1,100 tokens a request, its body 4 bytes a token (the
 *  input bound the proxy measures), each request reading the previous one's whole prompt from the cache and writing the
 *  rest, 3 tokens of input after the last breakpoint and 300 of output. `miss`: it finds no cache, its whole prompt
 *  written. */
export function grown(k, { miss = false } = {}) {
  const prompt = (n) => 20_000 + 1_100 * n;
  const cacheRead = k === 0 || miss ? 0 : prompt(k - 1);
  const tokens = { input: 3, output: 300, cacheRead, cacheWrite: prompt(k) - cacheRead - 3 };
  const usd = (tokens.input * 2 + tokens.output * 10 + tokens.cacheRead * 0.2 + tokens.cacheWrite * 2.5) / 1e6;
  return { call: "read", args: { path: "a.txt" }, inputTokensMax: prompt(k) * 4, tokens, usd };
}

/** Request `k` of a conversation shaped as Codex sends it: its input bound the body's bytes (4 a token, no provider count),
 *  a 10,000-token prompt that grows 1,100 tokens a request, each request reading the previous one's whole prompt from the
 *  cache; each asks 32,000 output tokens and needs 3,072 at least (1,024 for the answer and low effort's 2,048 for its
 *  reasoning), and costs under a cent at Sonnet 5.5's prices (faux-sonnet55.mjs). `miss`: it finds no cache and is billed
 *  the most a request of its bound can be: every byte of its body a token, all of it written to the cache. */
export function codexGrown(k, { miss = false } = {}) {
  const prompt = (n) => 10_000 + 1_100 * n;
  const cacheRead = k === 0 || miss ? 0 : prompt(k - 1);
  const tokens = miss ? { input: 0, output: 300, cacheRead: 0, cacheWrite: prompt(k) * 4 } : { input: 3, output: 300, cacheRead, cacheWrite: prompt(k) - cacheRead - 3 };
  const usd = (tokens.input * 2 + tokens.output * 10 + tokens.cacheRead * 0.1 + tokens.cacheWrite * 2.5) / 1e6;
  return { call: "read", args: { path: "a.txt" }, inputTokensMax: prompt(k) * 4, outputTokensAsked: 32_000, outputTokensLeast: 3_072, effort: "low", tokens, usd };
}

export function script(spec, session = {}) {
  const text = spec.system.join("\n");
  // The learned_workflow tool as the harness is given it (its description and input schema), when it is.
  const given = spec.tools.find((tool) => tool.name === "learned_workflow");
  // And the tools it is handed for a script's nested calls alone (deferred: never listed to the model), when there are any.
  const deferred = spec.tools.filter((tool) => tool.deferred).map((tool) => tool.name);
  if (process.env.AGENTRUN_TEST_FAUX_HARNESS_OPENED) appendFileSync(process.env.AGENTRUN_TEST_FAUX_HARNESS_OPENED, `${JSON.stringify({ tools: spec.tools.map((tool) => tool.name), ...(deferred.length ? { deferred } : {}), ...(given ? { learned: { description: given.description, inputSchema: given.inputSchema } } : {}) })}\n`);
  // The spend cap's wrap-up due once a $0.40 request whose answer runs the learned workflow <name> on <question> is booked:
  // the workflow's node request comes next on the session's model, then the harness's own closing answer.
  const wrapAround = /Wrap up around the learned workflow (\S+) on (.+?)\./.exec(text);
  if (wrapAround) return [{ call: "learned_workflow", args: { name: wrapAround[1], input: { question: wrapAround[2] } }, usd: 0.4 }, { say: "Done.", usd: 0.01 }];
  // Three requests of a growing conversation (grown), the second's answer calling the learned workflow <name> on
  // <question> when the line names one: the harness's third request comes after the workflow's node request.
  const thrice = /Grow three requests(?:, the second running the learned workflow (\S+) on (.+?))?\./.exec(text);
  if (thrice) return [grown(0), thrice[1] ? { ...grown(1), call: "learned_workflow", args: { name: thrice[1], input: { question: thrice[2] } } } : grown(1), grown(2), { say: "Grown.", usd: 0.001 }];
  // "Call learned_workflow with <json>, again after a crash.": the run's learned_workflow on those arguments, then a
  // closing answer. A crash that cuts the call off mid-call leaves it for the recovered turn to issue again (`again`),
  // the gate asked first as the tool bridge asks it, as a CLI sends its transcript's unanswered call again through it.
  const cutAgain = /Call learned_workflow with (\{.*\}), again after a crash\./.exec(text);
  if (cutAgain) return [{ call: "learned_workflow", args: JSON.parse(cutAgain[1]), usd: 0.001, again: true }, { say: "Done after the crash.", usd: 0.001 }];
  // "Call learned_workflow with <json>, the process dying once its gate answers.": the process stops once the call's gate
  // has answered, before the CLI writes anything of it (`dies`), so the recovered turn issues it again; then a closing answer.
  // With ", and again after a crash" it is also issued again when a later crash cuts it mid-call (`again`).
  const diesAtGate = /Call learned_workflow with (\{.*\}), the process dying once its gate answers(, and again after a crash)?\./.exec(text);
  if (diesAtGate) return [{ call: "learned_workflow", args: JSON.parse(diesAtGate[1]), usd: 0.001, dies: true, ...(diesAtGate[2] ? { again: true } : {}) }, { say: "Done after the crash.", usd: 0.001 }];
  // "Use the learned workflow <name> on <question>, and write note.md in the same answer.": one answer that asks for the
  // run's learned_workflow and a write, run in turn, then a closing answer.
  const beside = /Use the learned workflow (\S+) on (.+?), and write note\.md in the same answer\./.exec(text);
  if (beside) return [{ calls: [{ call: "learned_workflow", args: { name: beside[1], input: { question: beside[2] } } }, { call: "write", args: { path: "note.md", content: "noted" } }], usd: 0.001 }, { say: "Ran the learned workflow and wrote note.md.", usd: 0.001 }];
  // "Use the learned workflow <name> on <question>.": the run's learned_workflow, then a closing answer.
  const learned = /Use the learned workflow (\S+) on (.+?)\./.exec(text);
  if (learned) return [{ call: "learned_workflow", args: { name: learned[1], input: { question: learned[2] } }, usd: 0.001 }, { say: "Ran the learned workflow.", usd: 0.001 }];
  // "Ask the person: <question>": ask_person with the question, then, on the turn the person's answer starts, a closing
  // answer. A CLI goes on to its next request after the call: that request is the one the run's loop cuts the turn at.
  const ask = /Ask the person: (.+\?)/.exec(text);
  if (ask) return [{ call: "ask_person", args: { question: ask[1] }, usd: 0.001 }, { say: "Going with your answer.", usd: 0.001 }];
  // "Call the tool <name>, which you are not given." (or ", which asks a person first."): a call of that tool, with no
  // arguments, then a closing answer.
  const one = /Call the tool (\S+), which (?:you are not given|asks a person first)\./.exec(text);
  if (one) return [{ call: one[1], args: {}, usd: 0.001 }, { say: "Went on without it.", usd: 0.001 }];
  // A research turn: the session's web_search when it has one as a tool (its harness's own search is not one), then the
  // page with web_fetch, then report.md citing it.
  const research = /Research (.+?) on the web, read (\S+) and write report\.md\./.exec(text);
  if (research) {
    const search = spec.tools.some((tool) => tool.name === "web_search") ? [{ call: "web_search", args: { query: research[1], n: 2 }, usd: 0.001 }] : [];
    return [...search, { call: "web_fetch", args: { url: research[2] }, usd: 0.001 }, { call: "write", args: { path: "report.md", content: `# ${research[1]}\n\nThe answer is forty-two (Public page, ${research[2]}).\n` }, usd: 0.001 }, { say: "Wrote report.md.", usd: 0.001 }];
  }
  // "Start in the background, then wait for the file ready: <JSON command>.": that program in the background, waited for
  // until it wrote `ready`, then a closing answer.
  const program = /Start in the background, then wait for the file ready: (".*")\./.exec(text);
  if (program) return [{ call: "bash_background", args: { command: JSON.parse(program[1]) }, usd: 0.001 }, { call: "bash", args: { command: "until [ -f ready ]; do sleep 0.05; done", timeout: 30 }, usd: 0.001 }, { say: "Started.", usd: 0.001 }];
  // As real harnesses do, a request that goes on calls a tool, and the turn's last request is its answer.
  // One answer that asks for two tools, as a model writing two files in one turn does, then the closing answer.
  // A CLI whose model requests go past the session's model proxy (a route the booking never sees): it answers, booking none.
  if (/Answer past the proxy\./.test(text)) return [{ unbooked: "Answered past the proxy." }];
  if (/Write two files in one answer\./.test(text)) return [{ calls: [{ call: "write", args: { path: "a.md", content: "alpha" } }, { call: "write", args: { path: "b.md", content: "beta" } }], usd: 0.001 }, { say: "Wrote a.md and b.md.", usd: 0.002 }];
  // Codex's shape: a request that only says something (its tool call is the harness's own, which the host never
  // sees), then the host's tool, then the answer.
  // The same turn, its first answer empty (only whitespace, which the timeline reads as an empty answer).
  // The same turn, its commentary first, then an empty answer, then the call: every earlier answer is a text_block.
  if (/Comment, say nothing, then write\./.test(text)) return [{ say: "I'll check first.", usd: 0.001 }, { say: " ", usd: 0.001 }, { call: "write", args: { path: "note.md", content: "noted" }, usd: 0.001 }, { say: "Wrote note.md.", usd: 0.001 }];
  if (/Say nothing, then write\./.test(text)) return [{ say: " ", usd: 0.001 }, { call: "write", args: { path: "note.md", content: "noted" }, usd: 0.001 }, { say: "Wrote note.md.", usd: 0.001 }];
  if (/Comment, then write\./.test(text)) return [{ say: "I'll write note.md.", usd: 0.001 }, { call: "write", args: { path: "note.md", content: "noted" }, usd: 0.001 }, { say: "Wrote note.md.", usd: 0.001 }];
  // Reads outside the run: a path up out of its directory, and an absolute one elsewhere, both refused.
  if (/Read outside the run\./.test(text)) return [{ call: "read", args: { path: "../../.token" }, usd: 0.001 }, { call: "read", args: { path: "/etc/hostname" }, usd: 0.001 }, { say: "Read none.", usd: 0.001 }];
  // As the Claude CLI sends a path: absolute, under its working directory (the session's cwd, which the run's file tools
  // take as its folder); then one outside the run's directory, which the tool refuses.
  if (/Write by the absolute path\./.test(text)) {
    return [{ call: "write", args: { path: `${session.cwd}/hello.md`, content: "hello" }, usd: 0.001 }, { call: "write", args: { path: "/elsewhere/away.md", content: "x" }, usd: 0.001 }, { say: "Wrote hello.md.", usd: 0.001 }];
  }
  // The same two calls, each ending before its request is paid, as with Claude Code, whose cost comes in after its
  // response: each result is stored before the answer that holds its call.
  if (/Write two files while answering\./.test(text)) return [{ calls: [{ call: "write", args: { path: "a.md", content: "alpha" } }, { call: "write", args: { path: "b.md", content: "beta" } }], usd: 0.001, bookAfter: true }, { say: "Wrote a.md and b.md.", usd: 0.002 }];
  // The spend cap's wrap-up across a crash: a request at $0.30, then the turn holds (writing `<file>.held`) with no
  // request open until `<file>` exists, then answers. A process opened once `<file>` exists answers at once.
  // The wrap-up scripts below that test a note due by the run's measured spend ask few output tokens in their first
  // request, so its step-0 figure (judged on that request itself, as pi's) is not due first: 1,024 on the output-priced
  // faux model, 512 on Sonnet 5.5's prices, whose 5,000-token input alone is $0.0125 at the cache write's price.
  const crashAt = /Wrap up across a crash at (\S+)\./.exec(text)?.[1];
  if (crashAt) return [{ call: "read", args: { path: "a.txt" }, usd: 0.3, outputTokensAsked: 1_024 }, ...(existsSync(crashAt) ? [] : [hangSignalled(`${crashAt}.held`)]), { say: "Done.", usd: 0.01 }];
  // Claude Code on Sonnet 5.5 (faux-sonnet55.mjs): each request asks the CLI's own max_tokens, 32,000. "at its start": a
  // 25,000-token first prompt, then one more request. "on a small cap": a 5,000-token prompt, a $0.01 request and one more.
  // "restarts before the note at <file>": a 5,000-token prompt, a $0.04 request, then a hold (writing `<file>.held`) with
  // no request open until `<file>` exists, then one more request.
  const cc = (inputTokensMax, usd, say) => ({ say, inputTokensMax, outputTokensAsked: 32_000, usd });
  if (/Claude Code at its start\./.test(text)) return [cc(25_000, 0.03, "Working."), cc(26_000, 0.03, "Done.")];
  // "makes five cent calls": five $0.01 tool calls on a 5,000-token prompt, then a $0.01 answer. "... across a restart at
  // <file>": a hold after the first call (writing `<file>.held`) until `<file>` exists. "its first cost booked when <file>
  // exists": a $0.01 call asking 1,024 tokens whose cost comes in only then, and the answer. "spends four cents first": a $0.04 call, then
  // the answer.
  const centCall = (k, extra = {}) => ({ call: "read", args: { path: "a.txt" }, inputTokensMax: 5_000 + 200 * k, outputTokensAsked: 32_000, usd: 0.01, ...extra });
  const centRestart = /Claude Code makes five cent calls(?: across a restart at (\S+))?\./.exec(text);
  if (centRestart) {
    const [, restart] = centRestart;
    const held = restart && !existsSync(restart) ? [hangSignalled(`${restart}.held`)] : [];
    return [centCall(0), ...held, ...[1, 2, 3, 4].map((k) => centCall(k)), cc(6_000, 0.01, "Done.")];
  }
  const bookedLate = /Claude Code on a small cap, its first cost booked when (\S+) exists\./.exec(text)?.[1];
  // Its first request asks 1,024 tokens, so its hold ($0.03), in flight until its cost comes in, leaves request 2 room.
  if (bookedLate) return [centCall(0, { bookWhen: bookedLate, outputTokensAsked: 1_024 }), cc(5_200, 0.01, "Done.")];
  if (/Claude Code spends four cents first\./.test(text)) return [centCall(0, { usd: 0.04, outputTokensAsked: 512 }), cc(5_200, 0.01, "Done.")];
  // Codex-shaped: each request needs at least 10,240 output tokens, far more than it costs (half a cent): sixty of them,
  // then the answer. A Codex body's least, as the proxy reads it, is 1,024 tokens for the answer plus its effort's
  // reasoning: 9,216 in all at "medium" (8,192 of reasoning), 17,408 at "high" (16,384).
  if (/Make sixty half-cent calls that each need 10,240 output tokens at least\./.test(text)) {
    return [...Array.from({ length: 60 }, (_, k) => centCall(k % 10, { usd: 0.005, outputTokensAsked: 64_000, outputTokensLeast: 10_240 })), cc(7_000, 0.005, "Done.")];
  }
  const restartAt = /Claude Code restarts before the note at (\S+)\./.exec(text)?.[1];
  if (restartAt) return [{ ...cc(5_000, 0.04, "Working."), outputTokensAsked: 512 }, ...(existsSync(restartAt) ? [] : [hangSignalled(`${restartAt}.held`)]), cc(5_200, 0.01, "Done.")];
  // The wrap-up due after a $0.40 request, then an answer whose input (5,990 tokens, $0.599 on input-priced faux) fits
  // what is left of a $1 cap only without the note's bytes.
  if (/Wrap up with no room for the note\./.test(text)) return [{ call: "read", args: { path: "a.txt" }, usd: 0.4 }, { say: "Answered.", inputTokensMax: 5_990, usd: 0.01 }];
  // The wrap-up due after a $0.40 request; the next request, which takes the note, has a side call admitted and answered
  // between that take and its own admission; then one request more.
  if (/Wrap up with a side call in between\./.test(text)) return [{ call: "read", args: { path: "a.txt" }, usd: 0.4, outputTokensAsked: 1_024 }, { call: "read", args: { path: "b.txt" }, usd: 0.01, sideAfterNote: { usd: 0.0001 } }, { say: "Done.", usd: 0.01 }];
  // A job of two requests ($0.001 each), then its end-of-run turn: a request admitted and never answered (`cut`) or one
  // answered at $0.004 and the turn held after it (`answered`), writing the signal, until <file> exists; then the turn's
  // answer, at $0.008, saying nothing to keep, and its end ($0.001). A runner killed in the hold leaves the turn sent and
  // unfinished. Any turn after that one is a look-back asked twice: it says so, at $0.016.
  const lookBack = /Look back, (cut|answered) and held until (\S+) \(signal (\S+)\)\./.exec(text);
  if (lookBack) {
    const [, how, until, signal] = lookBack;
    // The answered request keeps its place (its faux.request): a later process goes on after it. A cut one has none.
    const answered = how === "answered" ? [{ say: "Looking back.", usd: 0.004 }] : [];
    const held = existsSync(until) ? answered : how === "cut" ? [cutSignalled(signal)] : [...answered, hangSignalled(signal)];
    return [{ say: "Answered.", usd: 0.001 }, { end: true, usd: 0.001 }, ...held, { say: "Nothing new.", usd: 0.008 }, { end: true, usd: 0.001 }, { say: "Asked twice.", usd: 0.016 }];
  }
  // A job of two requests ($0.001 each), then a hold (writing the signal) until <file> exists: the end-of-run turn reaches
  // it (a person stops the run there), and a hold keeps its place, so the follow-up that reopens the run reaches it too
  // (its runner is lost there). Then the follow-up's answer ($0.002) and end ($0.001), and its round's look-back: an
  // answer saying nothing to keep ($0.008) and its end ($0.001).
  const stoppedLooking = /Look back, stopped, then a follow-up held until (\S+) \(signal (\S+)\)\./.exec(text);
  if (stoppedLooking) {
    const [, until, signal] = stoppedLooking;
    return [{ say: "Answered.", usd: 0.001 }, { end: true, usd: 0.001 }, ...(existsSync(until) ? [] : [hangSignalled(signal)]), { say: "Followed.", usd: 0.002 }, { end: true, usd: 0.001 }, { say: "Nothing new.", usd: 0.008 }, { end: true, usd: 0.001 }];
  }
  // One request of 1,000 input tokens, due at step 0 under a small cap so it carries the note, then the answer.
  if (/Hold the request that carries the note\./.test(text)) return [{ say: "Done.", inputTokensMax: 1_000, usd: 0.01 }];
  // A request of 1,000 input tokens, due at step 0 under a small cap so it carries the note, that the provider does not
  // answer (<how>: an error status, our stop after it streamed, a lost connection); the client sends it again, answered.
  const carrierUnanswered = /Wrap up with the carrier unanswered \((status|stopped|lost)\)\./.exec(text)?.[1];
  if (carrierUnanswered) return [{ unanswered: carrierUnanswered, inputTokensMax: 1_000 }, { say: "Answered.", inputTokensMax: 1_000, usd: 0.01 }];
  // Two requests in flight at once, each of 1,000 input tokens asking 1,024 output tokens: the first, due at step 0 under
  // a small cap so it carries the note, answered with its cost booked only once <a> exists; the second sent meanwhile and
  // held unanswered until <b> exists.
  const twoInFlight = /Carry the note with a second request in flight \(the first booked when (\S+), the second answered when (\S+)\)\./.exec(text);
  if (twoInFlight) {
    const [, first, second] = twoInFlight;
    return [{ say: "First.", inputTokensMax: 1_000, outputTokensAsked: 1_024, usd: 0.001, bookWhen: first }, { say: "Second.", inputTokensMax: 1_000, outputTokensAsked: 1_024, usd: 0.001, until: second }];
  }
  // A request lost once it left (no cost came back), one our side stopped part way, then an answer reported at $0 (a
  // free model's, whose every token is $0).
  if (/Answer at \$0 after a lost and a stopped request\./.test(text)) return [{ unanswered: "lost" }, { unanswered: "stopped" }, { say: "Answered.", usd: 0 }];
  // A request of 1,000 input tokens, due at step 0 under a small cap so it carries the note, that its host refuses (its
  // start mark fails, under the tests' START_MARK_FAIL_ENV); the client sends another, answered.
  if (/Wrap up with the carrier refused\./.test(text)) return [{ say: "First.", inputTokensMax: 1_000, usd: 0.01, onRefused: "next" }, { say: "Answered.", inputTokensMax: 1_000, usd: 0.01 }];
  // A turn whose one request (1,000 input tokens, due at step 0 under a small cap) carries the note and is answered; then
  // a follow-up turn whose request (1,500 input tokens) is due by its least.
  if (/Wrap up, then a follow-up due by its least\./.test(text)) return [{ end: true, inputTokensMax: 1_000, usd: 0.01 }, { say: "Second.", inputTokensMax: 1_500, usd: 0.01 }];
  // A side call (the harness's own title request, 100 tokens) admitted and paid ($0.0005) before the session's first
  // request, whose input is 1,000 tokens; then one request more.
  if (/Wrap up after a side call comes first\./.test(text)) return [{ call: "read", args: { path: "a.txt" }, inputTokensMax: 1_000, usd: 0.01, sideFirst: { usd: 0.0005, say: "Titled." } }, { say: "Done.", usd: 0.01 }];
  // The wrap-up due only after a turn's one request ($0.40): the next turn's first request is the first that can take it.
  // The turn's answer comes past the proxy (no request of its own), so the turn says something and its one request is $0.40.
  if (/Wrap up in the next turn\./.test(text)) return [{ unbooked: "First." }, { end: true, usd: 0.4, outputTokensAsked: 1_024 }, { say: "Second.", usd: 0.01 }];
  // One call that ends before its answer is paid, on a store slow to write (the tests' ROOT_WRITE_DELAY_ENV).
  if (/Write once on a slow store\./.test(text)) return [{ calls: [{ say: "Writing a.md.", call: "write", args: { path: "a.md", content: "alpha" } }], usd: 0.001, bookAfter: true }, { end: true, usd: 0.002 }];
  // One answer that writes, calls, writes again and calls again, both calls ending before it is paid (Claude Code's
  // cost comes in after its response), then the closing answer.
  if (/Write between two calls\./.test(text)) return [{ calls: [{ say: "First I write a.md.", call: "write", args: { path: "a.md", content: "alpha" } }, { say: "Then b.md.", call: "write", args: { path: "b.md", content: "beta" } }], usd: 0.001, bookAfter: true }, { say: "Wrote both.", usd: 0.002 }];
  // Two requests on a store slow to write (the tests' ROOT_WRITE_DELAY_ENV): the first writes, then calls, and is paid
  // after its call ends (Claude Code's cost comes in after its response); the second answers.
  if (/Write on a slow store\./.test(text)) return [{ calls: [{ say: "Writing a.md.", call: "write", args: { path: "a.md", content: "alpha" } }], usd: 0.001, bookAfter: true }, { say: "Wrote it.", usd: 0.002 }];
  // The same, but the first request is paid only once <file> exists: after the second has started and answered.
  const paidLate = /Write on a slow store, paid once (\S+) exists\./.exec(text);
  if (paidLate) return [{ calls: [{ say: "Writing a.md.", call: "write", args: { path: "a.md", content: "alpha" } }], usd: 0.001, bookWhen: paidLate[1] }, { say: "Wrote it.", usd: 0.002 }];
  // Text of the session's before any request of this process's own (a resumed turn's, say), a side call the only one
  // open; then one request that answers. Both are paid only once <file> exists.
  const sideFirst = /Answer after text with only a side call open, paid once (\S+) exists\./.exec(text);
  if (sideFirst) return [{ say: "Answered.", usd: 0.002, bookWhen: sideFirst[1], sideFirst: { usd: 0.0005, say: "Before." } }];
  // The same two requests, the first's cost unknown (its provider gave none).
  if (/Write unpriced on a slow store\./.test(text)) return [{ calls: [{ say: "Writing a.md.", call: "write", args: { path: "a.md", content: "alpha" } }], usd: null, bookAfter: true }, { say: "Wrote it.", usd: 0.002 }];
  // The same, the second ending the turn, then a follow-up's request, under a cap.
  if (/Pay unpriced on a slow store\./.test(text)) return [{ calls: [{ say: "Writing a.md.", call: "write", args: { path: "a.md", content: "alpha" } }], usd: null, bookAfter: true }, { end: true, usd: 0.002 }, { say: "And more.", usd: 0.001 }];
  // Two requests, a side call (a title) admitted and answered while the first still streams: two in flight at once.
  if (/Write beside a side call on a slow store\./.test(text)) return [{ calls: [{ say: "Writing a.md.", call: "write", args: { path: "a.md", content: "alpha" } }], usd: 0.001, bookAfter: true, sideDuring: { usd: 0.0005 } }, { say: "Wrote it.", usd: 0.002 }];
  // The same two requests (the second ends the turn), then a follow-up's request, under a cap.
  if (/Pay on a slow store\./.test(text)) return [{ calls: [{ say: "Writing a.md.", call: "write", args: { path: "a.md", content: "alpha" } }], usd: 0.001, bookAfter: true }, { end: true, usd: 0.002 }, { say: "And more.", usd: 0.001 }];
  if (/Make three requests\./.test(text)) return [{ call: "read", args: { path: "a.txt" }, usd: 0.001 }, { call: "read", args: { path: "b.txt" }, usd: 0.002 }, { say: "Read it.", usd: 0.004 }];
  // Reads a file the run was given (an upload, copied into its inputs/), then says so.
  const upload = /Read the upload (\S+)\./.exec(text)?.[1];
  if (upload) return [{ call: "read", args: { path: upload }, usd: 0.001 }, { say: "Read the upload.", usd: 0.001 }];
  if (/Write then read\./.test(text)) return [{ call: "write", args: { path: "note.txt", content: "hello from the tool" }, usd: 0.001 }, { call: "read", args: { path: "note.txt" }, usd: 0.001 }, { say: "Read back.", usd: 0.001 }];
  // Paths at the workspace's edge: one out of it, a file that is not there, then a write into it.
  if (/Touch the edges\./.test(text)) return [{ call: "write", args: { path: "../escape.md", content: "out" }, usd: 0.001 }, { call: "read", args: { path: "missing.md" }, usd: 0.001 }, { call: "write", args: { path: "sub/ok.md", content: "in" }, usd: 0.001 }, { say: "Touched.", usd: 0.001 }];
  // A read of a link out of the workspace, which the test plants while the turn holds; a crash then resumes the turn.
  const link = /Read the link after (\S+)\./.exec(text)?.[1];
  if (link) return [{ call: "write", args: { path: "first.txt", content: "x" }, usd: 0.001 }, ...(existsSync(link) ? [] : [{ hang: true }]), { call: "read", args: { path: "out.txt" }, usd: 0.001 }, { say: "Tried.", usd: 0.001 }];
  // The agent hands the browser to the person, and once they hand it back, snapshots the page again (they may have changed
  // it) and clicks its Add button.
  if (/Hand the browser to the person to sign in, then click its Add button\./.test(text)) return [{ call: "snapshot", args: {}, usd: 0.001 }, { call: "browser_request_handoff", args: { request_id: "8a6b2c1e-3f4d-4b5a-9c7e-1d2f3a4b5c6d", instruction: "Sign in for me.", completion_condition: "Signed in." }, usd: 0.001 }, { call: "snapshot", args: {}, usd: 0.001 }, { call: "run", args: { actions: [{ op: "click", id: "0-11" }] }, usd: 0.001 }, { say: "Handed back.", usd: 0.001 }];
  // A snapshot, then a second one asked for only once <file> exists (the person may have taken the browser over by then),
  // then a click on the page's Add button.
  const taken = /Snapshot the browser, again once (\S+) exists, then click its Add button\./.exec(text)?.[1];
  if (taken) return [{ call: "snapshot", args: {}, usd: 0.001 }, { call: "snapshot", args: {}, usd: 0.001, until: taken }, { call: "run", args: { actions: [{ op: "click", id: "0-11" }] }, usd: 0.001 }, { say: "Clicked after the take.", usd: 0.001 }];
  // The browser's registrations, as a CLI harness is handed them: a snapshot of the page, a click on its Add button.
  if (/Snapshot the browser and click its Add button\./.test(text)) return [{ call: "snapshot", args: {}, usd: 0.001 }, { call: "run", args: { actions: [{ op: "click", id: "0-11" }] }, usd: 0.001 }, { say: "Clicked.", usd: 0.001 }];
  const page = /Fetch (\S+) and say its title(?: with (\w+))?\./.exec(text);
  if (page) return [{ call: page[2] ?? "web_fetch", args: { url: page[1] }, usd: 0.001 }, { say: "Fetched.", usd: 0.001 }];
  const query = /Search the web for (.+?) and say what you found\./.exec(text)?.[1];
  if (query) return [{ call: "web_search", args: { query, n: 3 }, usd: 0.001 }, { say: "Searched.", usd: 0.001 }];
  // The harness refuses the turn itself before any request, in the line's words (a CLI's input over its model's window):
  // `Refuse locally with: <text>`. `Echo and refuse locally with: <text>` says the words as an answer that booked no request
  // first, as a CLI's adapter wrote its own error before it kept it out of what the model said.
  const echoed = /^Echo and refuse locally with: (.*)$/m.exec(text)?.[1];
  if (echoed) return [{ unbooked: echoed }, { refuseLocally: echoed }];
  const refused = /^Refuse locally with: (.*)$/m.exec(text)?.[1];
  if (refused) return [{ refuseLocally: refused }];
  // The turn fails on its first request with the line's text, as a harness passes on a provider's error: `Fail with: <text>`.
  const failWith = /^Fail with: (.*)$/m.exec(text)?.[1];
  if (failWith) return [{ fail: failWith }];
  // Calls each tool the line lists, in order, then says so: `Box calls: [{"call": "bash", "args": {...}}, ...]`. `{work}`
  // in a call names the run's work directory on this machine, the harness's cwd (its run's folder, the --dir it was given).
  const boxed = /^Box calls: (\[.*\])$/m.exec(text)?.[1];
  const work = `${process.argv[process.argv.indexOf("--dir") + 1]}/work`;
  if (boxed) return [...JSON.parse(boxed.replaceAll("{work}", work)).map((step) => ({ ...step, usd: 0.001 })), { say: "Done in the box.", usd: 0.001 }];
  // monid's $1 lookup called (a cap under $1 refuses it), then the turn holds with no request open (writing the signal)
  // until it is stopped; the next turn's request answers. A hold keeps its place in the script, so it holds once, and
  // that place is the answer after.
  const holdSignal = /Run monid's \/person\/lookup, then hold the turn \(signal (\S+)\)\./.exec(text)?.[1];
  if (holdSignal) return [{ call: "monid__faux__person__lookup", args: { body: { name: "Ada" } }, usd: 0.001 }, hangOnceSignalled(holdSignal, { say: "Ran.", usd: 0.001 })];
  // monid's run called, then called again (once a raised cap's follow-up opens the next turn), then the answer.
  const again = /Run monid's \/(\S+), called again after a raise\./.exec(text)?.[1];
  if (again) {
    const call = { call: `monid__faux__${again.replaceAll("/", "__")}`, args: { body: { name: "Ada" } }, usd: 0.001 };
    return [call, call, { say: "Ran.", usd: 0.001 }];
  }
  // monid's run called by an answer whose cost is booked only after its calls, as Claude Code's is: the answer held at
  // $0.33 to $0.62 at Sonnet 5.5's prices (120,000 input tokens at the cache write's price, 3,072 to 32,000 out) is still
  // out while the call is asked. Then a closing answer.
  if (/Run monid's \/person\/lookup while the answer asking for it is booked after it\./.test(text)) return [{ calls: [{ call: "monid__faux__person__lookup", args: { body: { name: "Ada" } } }], bookAfter: true, inputTokensMax: 120_000, outputTokensAsked: 32_000, outputTokensLeast: 3_072, tokens: { input: 3, output: 300 }, usd: 0.01 }, { say: "Ran.", usd: 0.001 }];
  // A faux endpoint of monid's, called as a harness calls it: by its wire name (monid:faux/person/enrich is
  // monid__faux__person__enrich).
  const endpoint = /Run monid's \/(\S+) on Ada\./.exec(text)?.[1];
  if (endpoint) return [{ call: `monid__faux__${endpoint.replaceAll("/", "__")}`, args: { body: { name: "Ada" } }, usd: 0.001 }, { say: "Ran.", usd: 0.001 }];
  if (/Say your thinking\./.test(text)) return [{ say: `Thinking ${spec.thinking}.`, usd: 0.001 }];
  if (/Price unknown\./.test(text)) return [{ say: "Priced unknown.", usd: null }];
  // One request its host refuses, answered as Claude Code answers one: the proxy's 400 written as the CLI's own assistant
  // message (the words after the colon), the turn ended failed in them. No model said them.
  const cliWords = /Answer a refusal as the CLI does: (.+)$/m.exec(text)?.[1];
  if (cliWords) return [{ say: "Not sent.", usd: 0.001, onRefused: { say: cliWords } }];
  // The same, answered as agy answers one: the refusal written as its executor's error, the turn ended completed (its
  // end_turn), as if the model had answered. A turn it asks again answers the same way.
  const agyWords = /Answer a refusal as agy does: (.+)$/m.exec(text)?.[1];
  if (agyWords) return [{ say: "Not sent.", usd: 0.001, onRefused: { say: agyWords, ends: "completed" } }];
  // An answer at $0.10, then a side call (a title) on the session's model that a cap under $0.21 refuses at its least:
  // the turn ends completed with its answer.
  const titled = /Answer "(.+?)", then ask for a title\./.exec(text)?.[1];
  if (titled) return [{ say: titled, usd: 0.1, sideAfter: { inputTokensMax: 100 } }];
  // The same after a first request answered at $0.10 with the words the line quotes and no call: the model's text, then
  // a request a cap under $0.21 refuses.
  const saidFirst = /Say "(.+?)", then answer a refusal as the CLI does: (.+)$/m.exec(text);
  if (saidFirst) return [{ say: saidFirst[1], usd: 0.1 }, { say: "Not sent.", usd: 0.001, onRefused: { say: saidFirst[2] } }];
  // A first request that costs the amount the line names, then an answer: a cap that leaves too little after the first
  // refuses the second.
  const spend = /Spend (\d+\.\d+) on the first request\./.exec(text)?.[1];
  if (spend) return [{ call: "read", args: { path: "a.txt" }, usd: Number(spend) }, { say: "Not sent.", usd: 0.001 }];
  // One request that costs more than its run's cap allows: a native search's input is held at an allowance, not a bound.
  if (/Overspend\./.test(text)) return [{ call: "read", args: { path: "a.txt" }, usd: 0.5 }, { say: "Not sent.", usd: 0.001 }];
  // F2: a request admitted (the signal file says so) and never answered: the turn holds until it is cancelled.
  const unanswered = /Hold a request unanswered \(signal (\S+)\)\./.exec(text)?.[1];
  if (unanswered) return [cutSignalled(unanswered)];
  // An answer, then one more request that says nothing (at $0.001, or at the price named), and the turn holds with no
  // request open until it is cancelled. The second request's start writes the answer's entry, so the answer's row is in
  // while the turn works; the second request's entry waits for the turn's end.
  const answered = /Answer, then hold the turn(?: after a request at \$(\S+))? \(signal (\S+)\)\./.exec(text);
  if (answered) return [{ say: "Done.", usd: 0.001 }, { say: "", usd: answered[1] === undefined ? 0.001 : Number(answered[1]) }, hangSignalled(answered[2])];
  // An answer, then one more request that says nothing (its start writes the answer's entry), then the turn holds with
  // no request open until the file exists, writing the signal when it reaches the hold; then it ends with a request that
  // shows nothing. A process killed in the hold leaves the answer on the root and the turn open: the next one recovers it.
  const saved = /Answer, then hold until (\S+) \(signal (\S+)\), then end showing nothing\./.exec(text);
  if (saved) return [{ say: "Saved answer.", usd: 0.001 }, { say: "", usd: 0.001 }, ...(existsSync(saved[1]) ? [] : [hangSignalled(saved[2])]), { end: true, usd: 0.001 }];
  // A follow-up whose turn makes one request and shows nothing, as the Claude CLI's /compact does (a summary request, no
  // text): the turn ends with no answer row after the person's message. The first, after an answer past the store's
  // 2,000-character summary, which the run reads whole.
  if (/The second turn answers nothing, after a long answer\./.test(text)) return [{ say: LONG_ANSWER, usd: 0.001 }, { end: true, usd: 0.001 }, { end: true, usd: 0.001 }];
  if (/The second turn answers nothing\./.test(text)) return [{ say: "Answer 1.", usd: 0.001 }, { end: true, usd: 0.001 }, { end: true, usd: 0.001 }];
  // A first turn that ends of its own accord with nothing to show, after a write; the turn after it answers.
  if (/The first turn writes, then answers nothing\./.test(text)) return [{ call: "write", args: { path: "note.md", content: "noted" }, usd: 0.001 }, { end: true, usd: 0.001 }, { say: "Went on.", usd: 0.001 }, { end: true, usd: 0.001 }];
  // A first turn that says a line, writes, then ends with nothing to show after the write; every turn after it shows nothing.
  if (/The first turn says a line, writes, then answers nothing\./.test(text)) return [{ calls: [{ call: "write", args: { path: "note.md", content: "noted" }, say: "Let me write it." }], usd: 0.001 }, { end: true, usd: 0.001 }, { end: true, usd: 0.001 }, { end: true, usd: 0.001 }];
  // A $0.40 request, then one whose turn ends with nothing to show; the turn after it answers, or, "cut at <file>", its
  // request is cut by the crash that comes once it is admitted, and a process opened once `<file>` exists answers.
  const toldSilent = /Near the cap, the first turn answers nothing(?:, the next one's request cut at (\S+))?\./.exec(text);
  if (toldSilent) return [{ call: "read", args: { path: "a.txt" }, usd: 0.4, outputTokensAsked: 1_024 }, { end: true, usd: 0.01 }, ...(toldSilent[1] && !existsSync(toldSilent[1]) ? [{ cut: true }] : []), { say: "What is done.", usd: 0.01 }, { end: true, usd: 0.001 }];
  // Every turn ends with nothing to show.
  if (/Every turn answers nothing\./.test(text)) return [{ end: true, usd: 0.001 }, { end: true, usd: 0.001 }, { end: true, usd: 0.001 }];
  // The harness halts its first turn (as a spend cap of its own does): the turn ends failed, naming why.
  if (/The harness halts the turn\./.test(text)) return [{ halt: "the harness's own limit" }];
  // A turn that holds in its own process (web_fetch waits for the file, faux-web-hold.mjs), answers, then answers the
  // follow-up the person sent meanwhile in a turn of its own.
  const held = /Hold the answer until (\S+)\./.exec(text)?.[1];
  if (held) return [{ call: "web_fetch", args: { url: `http://public.example/hold?until=${encodeURIComponent(held)}` }, usd: 0.001 }, { say: "Answer 1.", usd: 0.001 }, { end: true, usd: 0.001 }, { say: "Answer 2.", usd: 0.001 }, { end: true, usd: 0.001 }];
  // A chat whose second turn has a request of unknown price.
  if (/Second turn unpriced\./.test(text)) return [{ say: "Answer 1.", usd: 0.001 }, { end: true, usd: 0.001 }, { say: "Answer 2.", usd: null }, { end: true, usd: 0.001 }];
  // A turn that waits as below, then a second turn that answers a chat sent while the first one worked.
  const chat = /Wait for (\S+), then answer the chat\./.exec(text)?.[1];
  if (chat) return [{ call: "read", args: { path: "a.txt" }, usd: 0.002 }, ...(existsSync(chat) ? [] : [{ hang: true }]), { say: "Done after the wait.", usd: 0.004 }, { end: true, usd: 0.001 }, { say: "Answered the chat.", usd: 0.001 }, { end: true, usd: 0.001 }];
  // One answer whose request is admitted and held in flight until `<file>` exists, in this process (the faux adapter's
  // `until` polls for it): the run works the while, and ends on its own once the file is there.
  const answerOnce = /Answer once (\S+) exists\./.exec(text)?.[1];
  if (answerOnce) return [{ say: "Answered.", usd: 0.002, until: answerOnce }];
  // A read, then a request admitted and held in flight until <go> exists (<signal> written once it is), then the answer: a
  // test cuts the turn while that request is open (runner-tool-hand-back.test.mjs). A session opened again goes on past
  // the cut request, as the faux adapter's recovery always does, so the answer after it is the one a resumed turn gives.
  const heldAnswer = /^Read, then hold a request until (\S+) exists \(signal (\S+)\), then answer\.$/m.exec(text);
  if (heldAnswer) return [{ call: "read", args: { path: "a.txt" }, usd: 0.002 }, untilSignalled(heldAnswer[2], { say: "Answered in the held request.", usd: 0.004, until: heldAnswer[1] }), { say: "Done after the hand-back.", usd: 0.004 }];
  const wait = /Wait for (\S+) before the answer\./.exec(text)?.[1];
  if (wait) return [{ call: "read", args: { path: "a.txt" }, usd: 0.002 }, ...(existsSync(wait) ? [] : [{ hang: true }]), { say: "Done after the wait.", usd: 0.004 }];
  // A run's end read from its turn's end, not from its rows (turn-record.test.mjs).
  // One answer asks for two fetches, both fail (no such tool here: the bridge has no result text for them, "The tool
  // failed."), and the turn then ends with no text, or says so. `booked late`: the answer's cost comes in after its calls
  // ran, as the Claude CLI's does when a tool ends before its response: the results are written before their calls.
  const fetches = /Fetch two pages at once and both fail( \(booked late\))?, then (stop|say so)\./.exec(text);
  if (fetches) return [{ calls: [{ call: "web_fetch", args: { url: "http://a.example/" } }, { call: "web_fetch", args: { url: "http://b.example/" } }], usd: 0.001, ...(fetches[1] ? { bookAfter: true } : {}) }, ...(fetches[2] === "say so" ? [{ say: "Both failed.", usd: 0.001 }] : [{ end: true, usd: 0.001 }])];
  // A turn the harness ends interrupted on its own, no stop or cancel asked for it, after a call and no text.
  if (/The turn ends interrupted\./.test(text)) return [{ call: "read", args: { path: "a.txt" }, usd: 0.001 }, { end: true, turn: "interrupted", usd: 0.001 }];
  // A long tool phase: two fetches, each held until its file exists (faux-web-hold.mjs), then the answer.
  const gated = /Fetch the pages held until (\S+) and (\S+)\./.exec(text);
  if (gated) return [1, 2].map((n) => ({ call: "web_fetch", args: { url: `http://public.example/hold?until=${encodeURIComponent(gated[n])}` }, usd: 0.001 })).concat([{ say: "Fetched both.", usd: 0.001 }]);
  // A turn held mid-way (a read, then nothing until the file exists), then its answer: a drain cuts it, the next open resumes it.
  const resumed = /Hold mid-turn until (\S+)\./.exec(text)?.[1];
  if (resumed) return [{ call: "read", args: { path: "a.txt" }, usd: 0.001 }, ...(existsSync(resumed) ? [] : [{ hang: true }]), { say: "Resumed and done.", usd: 0.001 }];
  // A cancel's race: an answer, then a request held unanswered (signal written when it is admitted): the answer's row is in, the turn not over.
  const after = /Answer, then hold a request unanswered \(signal (\S+)\)\./.exec(text)?.[1];
  if (after) return [{ say: "Done.", usd: 0.002 }, cutSignalled(after)];
  // A turn held on a fetch until the file exists, so a follow-up waits its place; then each turn answers. A third turn
  // answers too, so a follow-up sent twice shows.
  const queuedBehind = /Queue a follow-up behind a turn held until (\S+)\./.exec(text)?.[1];
  if (queuedBehind) return [{ call: "web_fetch", args: { url: `http://public.example/hold?until=${encodeURIComponent(queuedBehind)}` }, usd: 0.001 }, { say: "Answer 1.", usd: 0.001 }, { end: true, usd: 0.001 }, { say: "Answer 2.", usd: 0.001 }, { end: true, usd: 0.001 }, { say: "Answer 2, sent again.", usd: 0.001 }, { end: true, usd: 0.001 }];
  // A turn held on a fetch until the file exists, so a follow-up waits its place; the turn then fails (its next request
  // does), and the follow-up's turn answers.
  const failedBehind = /Fail a turn held until (\S+), with a follow-up behind it\./.exec(text)?.[1];
  if (failedBehind) return [{ call: "web_fetch", args: { url: `http://public.example/hold?until=${encodeURIComponent(failedBehind)}` }, usd: 0.001 }, { fail: "the faux turn failed" }, { say: "Answer 2.", usd: 0.001 }, { end: true, usd: 0.001 }];
  // The same, the held turn failing in the line's words and the follow-up's turn failing with none of its own.
  const wordsBehind = /Fail a turn held until (\S+) with: (.+), then the follow-up's with no words\./.exec(text);
  if (wordsBehind) return [{ call: "web_fetch", args: { url: `http://public.example/hold?until=${encodeURIComponent(wordsBehind[1])}` }, usd: 0.001 }, { fail: wordsBehind[2] }, { fail: "" }];
  // The same with a cap: an answer under the cap, then a request held until the cancel cuts it, booked then (a lost
  // request: at what the cap held for it, never the $0.002 it says).
  const booked = /Answer, then hold a request the cancel cuts and books \(signal (\S+)\)\./.exec(text)?.[1];
  if (booked) return [{ say: "Done.", usd: 0.0005 }, cutBookedSignalled(booked, 0.002)];
  // A request admitted and never answered, until the file exists: a crash then cuts it.
  const cut = /Cut until (\S+)\./.exec(text)?.[1];
  if (cut) return [{ call: "read", args: { path: "a.txt" }, usd: 0.002 }, ...(existsSync(cut) ? [] : [{ cut: true }]), { say: "After the cut.", usd: 0.004 }];
  // A request answered and booked with nothing after it until the file exists: no boundary writes its entry.
  const hold = /Hold until (\S+)\./.exec(text)?.[1];
  if (hold) return [{ say: "Halfway.", usd: 0.002 }, ...(existsSync(hold) ? [] : [{ hang: true }]), { say: "Done holding.", usd: 0.004 }];
  // A growing conversation whose requests read the cache (grown), 80 of them: a cap pauses it on the way. "..., missing
  // the cache at request N until F.": request N finds no cache and is held in flight until the file F exists. "..., cut
  // at request 1 until F.": a crash cuts request 1 until F exists; then an answer as large as request 2's.
  // Two requests that each need and ask 10,240 output tokens, the first's cost booked only once <file> exists: the
  // second is taken and admitted with nothing priced and no previous request in hand.
  const tenK = /Two requests needing 10,240 output tokens, the first booked when (\S+) exists\./.exec(text)?.[1];
  if (tenK) return [{ call: "read", args: { path: "a.txt" }, outputTokensAsked: 10_240, outputTokensLeast: 10_240, usd: 0.01, bookWhen: tenK }, { say: "Done.", outputTokensAsked: 10_240, outputTokensLeast: 10_240, usd: 0.01 }];
  // A growing conversation that reads the cache (grown): request 0 asks 1,024 output tokens and writes the cache; the
  // later ones each need 10,240 at least, so a request's least is its input, read from the cache after request 0 or else
  // uncached, and 10,240 tokens of output. Four, then the answer.
  if (/Grow a cached context briefly\./.test(text)) {
    const answer = grown(4);
    const least = { outputTokensLeast: 10_240 };
    return [{ ...grown(0), outputTokensAsked: 1_024 }, ...[1, 2, 3].map((k) => ({ ...grown(k), ...least })), { say: "Done growing.", inputTokensMax: answer.inputTokensMax, tokens: answer.tokens, usd: answer.usd, ...least }];
  }
  // "Grow a Codex-shaped context for <n> requests, with a smaller request after request <k>.": n requests of codexGrown,
  // and after request k (its read running) one more of the session's own on its model with request 0's body, none of it
  // read from the cache: as Codex sends a smaller request of its own while a tool runs. Then its answer.
  const smallerAfter = /Grow a Codex-shaped context for (\d+) requests, with a smaller request after request (\d+)\./.exec(text);
  if (smallerAfter) {
    const [n, at] = [Number(smallerAfter[1]), Number(smallerAfter[2])];
    const { inputTokensMax, outputTokensAsked, outputTokensLeast, tokens, usd } = codexGrown(n);
    const first = codexGrown(0);
    const smaller = { say: "Checking.", inputTokensMax: first.inputTokensMax, outputTokensAsked, outputTokensLeast, tokens: { input: 3, output: 31, cacheRead: 0, cacheWrite: first.tokens.cacheWrite }, usd: (3 * 2 + 31 * 10 + first.tokens.cacheWrite * 2.5) / 1e6 };
    const steps = Array.from({ length: n }, (_, k) => codexGrown(k));
    return [...steps.slice(0, at + 1), smaller, ...steps.slice(at + 1), { say: "Grown, Codex-shaped.", inputTokensMax, outputTokensAsked, outputTokensLeast, tokens, usd }];
  }
  // "Grow a Codex-shaped context for <n> requests, each calling read while it streams.": n requests of codexGrown, each
  // running its read with the request still open (its cost booked after the call, as Codex starts a call before its
  // response ends), then its answer.
  const midStream = /Grow a Codex-shaped context for (\d+) requests, each calling read while it streams\./.exec(text)?.[1];
  if (midStream) {
    const n = Number(midStream);
    const { inputTokensMax, outputTokensAsked, outputTokensLeast, tokens, usd } = codexGrown(n);
    const streaming = (k) => {
      const { call, args, ...figures } = codexGrown(k);
      return { calls: [{ call, args }], bookAfter: true, ...figures };
    };
    return [...Array.from({ length: n }, (_, k) => streaming(k)), { say: "Grown, Codex-shaped.", inputTokensMax, outputTokensAsked, outputTokensLeast, tokens, usd }];
  }
  // "Grow a Codex-shaped context for <n> requests, missing the cache at request <k>.": n requests of codexGrown, request k
  // a miss billed at the most its bound allows, then its answer. "..., cut at request <k> until <file>.": request k is
  // admitted and never answered until the file exists (a crash cuts it), then the answer.
  const missOrCut = /Grow a Codex-shaped context for (\d+) requests, (?:missing the cache at request (\d+)|cut at request (\d+) until (\S+))\./.exec(text);
  if (missOrCut) {
    const [, count, missAt, cutAt, cutUntil] = missOrCut;
    const n = Number(count);
    const { inputTokensMax, outputTokensAsked, outputTokensLeast, tokens, usd } = codexGrown(n);
    const steps = Array.from({ length: n }, (_, k) => codexGrown(k, { miss: missAt !== undefined && k === Number(missAt) }));
    const cut = cutAt === undefined ? steps : [...steps.slice(0, Number(cutAt)), ...(existsSync(cutUntil) ? [] : [{ ...steps[Number(cutAt)], cut: true }]), ...steps.slice(Number(cutAt) + 1)];
    return [...cut, { say: "Grown, Codex-shaped.", inputTokensMax, outputTokensAsked, outputTokensLeast, tokens, usd }];
  }
  // "Grow a Codex-shaped context for <n> requests, writing note.md at request <k>.": n requests of codexGrown, request k
  // calling write (a tool a test sets to ask) in place of its read, then its answer.
  const writingAt = /Grow a Codex-shaped context for (\d+) requests, writing note\.md at request (\d+)\./.exec(text);
  if (writingAt) {
    const [n, at] = [Number(writingAt[1]), Number(writingAt[2])];
    const { inputTokensMax, outputTokensAsked, outputTokensLeast, tokens, usd } = codexGrown(n);
    const step = (k) => (k === at ? { ...codexGrown(k), call: "write", args: { path: "note.md", content: "noted" } } : codexGrown(k));
    return [...Array.from({ length: n }, (_, k) => step(k)), { say: "Grown, Codex-shaped.", inputTokensMax, outputTokensAsked, outputTokensLeast, tokens, usd }];
  }
  // "Grow a Codex-shaped context for <n> requests.": n requests of codexGrown, each calling read, then its answer.
  const codexShaped = /Grow a Codex-shaped context for (\d+) requests\./.exec(text)?.[1];
  if (codexShaped) {
    const n = Number(codexShaped);
    const { inputTokensMax, outputTokensAsked, outputTokensLeast, tokens, usd } = codexGrown(n);
    return [...Array.from({ length: n }, (_, k) => codexGrown(k)), { say: "Grown, Codex-shaped.", inputTokensMax, outputTokensAsked, outputTokensLeast, tokens, usd }];
  }
  // Two requests that each need and ask 10,240 output tokens ($1.024 on OUTPUT_PRICED), a cent each: a cap under that
  // pauses the run at its first, and a raise lets it go on in the process the raise opens.
  if (/Make two requests needing 10,240 output tokens\./.test(text)) return [{ call: "read", args: { path: "a.txt" }, outputTokensAsked: 10_240, outputTokensLeast: 10_240, usd: 0.01 }, { say: "Done.", outputTokensAsked: 10_240, outputTokensLeast: 10_240, usd: 0.01 }];
  const growing = /Grow a cached context(?:, missing the cache at request (\d+) until (\S+)|, cut at request 1 until (\S+))?\./.exec(text);
  if (growing) {
    const [, missAt, missUntil, cutUntil] = growing;
    if (cutUntil) return [grown(0), ...(existsSync(cutUntil) ? [] : [{ ...grown(1), cut: true }]), { say: "After the cut.", inputTokensMax: grown(2).inputTokensMax, tokens: grown(2).tokens, usd: grown(2).usd }];
    return Array.from({ length: 80 }, (_, k) => (missAt !== undefined && k === Number(missAt) ? { ...grown(k, { miss: true }), until: missUntil } : grown(k)));
  }
  // Request 2 answers before its cost is booked (only once the file exists: a provider whose usage comes after its
  // answer, and a process gone before it did), then a next turn's request.
  const bookWhen = /Grow, then answer with its cost booked when (\S+) exists\./.exec(text)?.[1];
  if (bookWhen) {
    const second = grown(1);
    // The next turn's request only in a process opened once `<file>.next` exists (the script is read at each open).
    const next = existsSync(`${bookWhen}.next`) ? [{ say: "Second turn.", inputTokensMax: grown(2).inputTokensMax, tokens: grown(2).tokens, usd: grown(2).usd }] : [];
    return [grown(0), { say: "Answered.", inputTokensMax: second.inputTokensMax, tokens: second.tokens, usd: second.usd, bookWhen }, ...next];
  }
  // A chat: each turn says its answer and ends.
  return Array.from({ length: 10 }, (_, i) => [{ say: `Answer ${i + 1}.`, usd: 0.001 }, { end: true, usd: 0.001 }]).flat();
}
