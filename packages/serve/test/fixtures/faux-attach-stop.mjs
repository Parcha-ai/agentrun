// A faux model for a Stop pressed at the computer: a screenshot, typing, then a screenshot again for as long as it is
// asked: four times, or without end where AGENTRUN_TEST_KEEPS_ON is set. Asked "Ask.", it looks once and asks its person;
// asked "Look.", it looks once and answers with what it got; asked
// "Hand over.", it looks once and asks for the person on the computer. Asked "Lead.", it starts a worker of agent `hand`
// and types; asked "Watch.", it sets a wake that comes each minute for a minute and a half, types, and ends its turn once typed. Asked "Wait.", its
// request is held until it is stopped. Each request it gets is one line in the file
// AGENTRUN_TEST_ASKED names, so a test can count the model's calls.
import { appendFileSync } from "node:fs";

const words = (message) => (typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? "").join(""));

export default async function reply(context, faux) {
  appendFileSync(process.env.AGENTRUN_TEST_ASKED, "asked\n");
  const last = context.messages.findLast((m) => m.role === "user");
  const since = context.messages.slice(context.messages.indexOf(last)).filter((m) => m.role === "toolResult");
  const look = () => faux.message(faux.toolCall("computer_screenshot", {}), { stopReason: "toolUse" });
  if (words(last).includes("Wait.")) {
    while (!faux.signal?.aborted) await new Promise((resolve) => setTimeout(resolve, 50));
    return faux.message("", { stopReason: "aborted" });
  }
  const types = () => faux.message(faux.toolCall("computer_act", { steps: [{ type: "hello" }] }), { stopReason: "toolUse" });
  const first = words(last).includes("Lead.")
    ? () => faux.toolCall("team", { action: "start", agent_id: "hand", name: "one", content: "Wait." })
    : words(last).includes("Watch.")
      ? () => faux.toolCall("wake", { action: "set", reason: "Look again.", every_s: 60, until: new Date(Date.now() + 90_000).toISOString() })
      : undefined;
  // "Watch." ends its turn once its typing is answered.
  if (first) return since.length === 0 ? faux.message(first(), { stopReason: "toolUse" }) : words(last).includes("Watch.") && since.length > 1 ? faux.message("Done.") : types();
  if (words(last).includes("Look.")) return since.length === 0 ? look() : faux.message(`It said: ${words(since[0])}`);
  if (words(last).includes("Ask.")) return since.length === 0 ? look() : since.length === 1 ? faux.message(faux.toolCall("ask_person", { question: "Which one?" }), { stopReason: "toolUse" }) : faux.message("Done.");
  if (words(last).includes("Hand over.")) return since.length === 0 ? look() : since.length === 1 ? faux.message(faux.toolCall("computer_request_handoff", { instruction: "Sign in.", completion_condition: "Signed in." }), { stopReason: "toolUse" }) : faux.message("Done.");
  const results = context.messages.filter((m) => m.role === "toolResult").length;
  if (results === 1) return types();
  if (results < 4 || process.env.AGENTRUN_TEST_KEEPS_ON) return look();
  return faux.message("Done.");
}
