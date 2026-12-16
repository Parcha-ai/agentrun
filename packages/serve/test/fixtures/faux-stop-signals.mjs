// A faux model for run-process-stop-signals.test.mjs, run in the run's own process. For a run whose first message reads
// "Hold the second request in <dir> for <ms> ms." (or "... ms, and leave a handle open."), each request's start is a
// line of <dir>/requests.jsonl ({at, pid, round}), and:
//   round 0: a write (a.md);
//   round 1: <dir>/asked made, holding this process's pid; the answer held <ms> (an abort of the request ends the hold
//            at once, said as a line of <dir>/aborted.jsonl), then another write (b.md). "leave a handle open" first
//            starts a timer of a minute that nothing clears, as a tool's open socket would keep a process alive;
//   round 2: "Done.".
// So a round-2 start is the loop going on past round 1, and its time says whether its runner was there to see it.
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));

export default function reply(context, faux) {
  const asked = /^Hold the second request in (\S+) for (\d+) ms(, and leave a handle open)?\.$/.exec(textOf(context.messages.find((m) => m.role === "user")));
  if (!asked) return faux.message("Done.");
  const [, dir, ms, linger] = asked;
  const round = context.messages.filter((m) => m.role === "toolResult").length;
  appendFileSync(join(dir, "requests.jsonl"), `${JSON.stringify({ at: Date.now(), pid: process.pid, round })}\n`);
  if (round === 0) return faux.message(faux.toolCall("write", { path: "a.md", content: "a" }), { stopReason: "toolUse" });
  if (round > 1) return faux.message("Done.");
  if (linger) setTimeout(() => {}, 60_000);
  writeFileSync(join(dir, "asked"), String(process.pid));
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(faux.message(faux.toolCall("write", { path: "b.md", content: "b" }), { stopReason: "toolUse" })), Number(ms));
    faux.signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      appendFileSync(join(dir, "aborted.jsonl"), `${JSON.stringify({ at: Date.now() })}\n`);
      resolve(faux.message("", { stopReason: "aborted" }));
    }, { once: true });
  });
}
