// A faux model for the cap's wrap-up in a fan-out (cap-wrapup-fanout.test.mjs), priced so a hold is far above what a
// request costs: output only ($100 a million tokens, input and cache writes free) with a 2,000-token allowance, so a
// request asking all of it is held at $0.20, its least (a 1,024-token answer) is $0.1024, and an answer of 100 tokens
// costs $0.01. A child whose first line has "[bound]" in it answers at the most its request was sent with (the
// output limit the cap admitted it at, its stream's maxTokens), so it books its whole hold.
// The run's own conversation reads its person's first line: "Delegate <json array>" makes one subagent call per item in
// one turn, then answers "Results: <one> | <two> ...". A child (its system prompt says it is a subagent) reads its prompt:
// "Say <text>" answers it; "Hold <text>" answers it once the file $FAUX_FANOUT_RELEASE exists, its request open until
// then (logged `held` as it begins); "Read <n> times <path>" waits until 3 children are held, then reads <path> once a
// turn until it has n results or a result is the wrap-up's refusal, and answers "Read <k> of <n>; refused <r>".
// Each request is one JSON line in $FAUX_FANOUT_LOG (whether a child asked, the first line it was asked).
import { wholeLines } from "../whole-lines.mjs";
import { appendFileSync, existsSync, readFileSync } from "node:fs";

export const cost = { input: 0, output: 100, cacheRead: 0, cacheWrite: 0 };
export const maxTokens = 2000;
export const LOG_ENV = "FAUX_FANOUT_LOG";
export const RELEASE_ENV = "FAUX_FANOUT_RELEASE";
/** The wrap-up's refusal (wrap-up.ts WRAP_UP_TEXT), as a refused read's result begins. */
const REFUSED = "Budget nearly spent";

const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));
const note = (line) => {
  const file = process.env[LOG_ENV];
  if (file) appendFileSync(file, `${JSON.stringify(line)}\n`);
};
const logged = () => {
  let text;
  try {
    text = readFileSync(process.env[LOG_ENV] ?? "", "utf8");
  } catch {
    return [];
  }
  return wholeLines(text).map((line) => JSON.parse(line));
};
const sleep = (ms, signal) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});
/** The conversation's system text, whether it is a child's, and the first line its person asked. */
function asked(context) {
  const systems = context.messages.filter((m) => m.role === "system");
  const system = [context.systemPrompt ?? "", ...systems.map((m) => textOf(m))].join("\n");
  const at = context.messages.findIndex((m) => m.role === "user");
  return { child: system.includes("You are a subagent."), first: textOf(context.messages[at]).split("\n")[0], at };
}

/** Each answer's tokens as a provider reports them: 100 output tokens, or a "[bound]" child's whole output limit. */
export function usage(context, _tokens, options) {
  const { child, first } = asked(context);
  const bound = child && first.includes("[bound]");
  return { input: 1000, output: bound ? (options?.maxTokens ?? maxTokens) : 100, cacheRead: 0, cacheWrite: 0 };
}

export default async function reply(context, faux) {
  const { child, first, at } = asked(context);
  note({ model: faux.model, child, asked: first });
  const results = context.messages.slice(at + 1).filter((m) => m.role === "toolResult");
  if (!child) {
    if (results.length) return faux.message(`Results: ${results.map((m) => textOf(m)).join(" | ")}`);
    const delegate = /^Delegate (\[.*\])$/.exec(first);
    if (delegate) return faux.message(JSON.parse(delegate[1]).map((args) => faux.toolCall("subagent", args)), { stopReason: "toolUse" });
    return faux.message("Answered.");
  }
  const say = /^Say (.*)$/.exec(first);
  if (say) return faux.message(say[1]);
  const hold = /^Hold (.*)$/.exec(first);
  if (hold) {
    note({ held: hold[1] });
    const release = process.env[RELEASE_ENV];
    while (!(release && existsSync(release))) {
      if (faux.signal?.aborted) return faux.message("(aborted)");
      await sleep(25, faux.signal);
    }
    return faux.message(hold[1]);
  }
  const read = /^Read (\d+) times (\S+)$/.exec(first);
  if (read) {
    const n = Number(read[1]);
    const refused = results.filter((m) => textOf(m).startsWith(REFUSED)).length;
    if (results.length >= n || refused > 0) return faux.message(`Read ${results.length} of ${n}; refused ${refused}`);
    // Its siblings' requests are all out (held) before its first read, so each read is judged beside their holds.
    if (results.length === 0) {
      for (const end = Date.now() + 60_000; logged().filter((line) => "held" in line).length < 3 && Date.now() < end && !faux.signal?.aborted; ) await sleep(25, faux.signal);
    }
    return faux.message(faux.toolCall("read", { path: read[2] }), { stopReason: "toolUse" });
  }
  return faux.message("Child answered.");
}
