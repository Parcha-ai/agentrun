// A model that asks what its first message says, then does one step for each file the test writes beside it, named by how
// many answers it has given: "look" reads the shared place, "wait" reads it once they have moved, "script" tries to from a program, "ask" asks in words,
// "ask live" for the shared place again, "fetch" makes a call the test has set to wait for an approval, and "told" ends
// with what the last look read, a place of just now or that none is shared, "heard" with what the last
// message said of the place, "words" with each "Word" and its number in any message to it, and any other text is its last answer. That it was called for a step is a file there too,
// `called-` and the step's name.
import { readFile, writeFile } from "node:fs/promises";

const text = (m) => (typeof m.content === "string" ? m.content : m.content.map((c) => c.text ?? "").join(""));
export default async function reply(context, faux) {
  const { steps, questions } = JSON.parse(text(context.messages.find((m) => m.role === "user")));
  const count = context.messages.filter((m) => m.role === "assistant").length;
  const call = (name, input) => faux.message(faux.toolCall(name, input), { stopReason: "toolUse" });
  if (count === 0 && questions) return call("ask_person", { questions });
  await writeFile(`${steps}/called-${count}`, "").catch(() => {});
  for (;;) {
    if (faux.signal?.aborted) return faux.message("", { stopReason: "aborted" });
    const step = await readFile(`${steps}/${count}`, "utf8").catch(() => undefined);
    if (step === "look") return call("person_location", {});
    if (step === "wait") return call("person_location", { moved_m: 100, wait_s: 60 });
    if (step === "script") return call("codemode", { script: "return JSON.stringify(await tools.person_location({}))" });
    if (step === "ask") return call("ask_person", { questions: [{ question: "Which way?" }] });
    if (step === "ask live") return call("ask_person", { questions });
    if (step === "fetch") return call("web_fetch", { url: "https://example.test/" });
    if (step === "fail") return faux.message("", { stopReason: "error", errorMessage: "invalid request" });
    if (step === "told") {
      const seen = text(context.messages.findLast((m) => m.role === "toolResult"));
      return faux.message(/^The newest, from \d+ s ago: .*latitude 52\.51,/.test(seen) ? "Just now." : /^The person no longer shares/.test(seen) ? "Not shared." : "Not known.");
    }
    if (step === "heard") {
      const said = text(context.messages.findLast((m) => m.role === "user"));
      return faux.message(said.includes("person_location") ? "To read." : /latitude 52\.52.*It is this one place/.test(said) ? "One place." : "Nothing.");
    }
    if (step === "words") return faux.message(context.messages.filter((m) => m.role === "user").flatMap((m) => text(m).match(/Word \d+/g) ?? []).join(", ") || "No word.");
    if (step) return faux.message(step);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
