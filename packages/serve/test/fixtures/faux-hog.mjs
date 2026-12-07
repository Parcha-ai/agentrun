// A faux model for the runner's end before the OOM kill (runner-oom-victim.test.mjs), loaded in each run's own process:
// a person's first message "Hog" makes that process take 16 MiB every 320 ms (50 MiB a second, as a harness's CLI
// grows at its start) for as long as its turn goes, and never answer; "Work <ms>" answers "Worked" after <ms>.
const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));
const held = [];

export default async function reply(context, faux) {
  const asked = textOf(context.messages.find((m) => m.role === "user")).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
  const work = /^Work (\d+)/.exec(asked);
  return new Promise((resolve) => {
    let timer;
    if (asked.startsWith("Hog")) {
      const grow = () => {
        held.push(Buffer.alloc(16 * 1024 * 1024, 1));
        timer = setTimeout(grow, 320);
      };
      grow();
    } else timer = setTimeout(() => resolve(faux.message("Worked")), work ? Number(work[1]) : 0);
    faux.signal?.addEventListener("abort", () => (clearTimeout(timer), resolve(faux.message("", { stopReason: "aborted" }))), { once: true });
  });
}
