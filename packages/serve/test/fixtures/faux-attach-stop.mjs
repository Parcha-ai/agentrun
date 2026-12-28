// A faux model for a Stop pressed at the computer: a screenshot, typing, then a screenshot again for as long as it is
// asked. Each request it gets is one line in the file AGENTRUN_TEST_ASKED names, so a test can count the model's calls.
import { appendFileSync } from "node:fs";

export default function reply(context, faux) {
  appendFileSync(process.env.AGENTRUN_TEST_ASKED, "asked\n");
  const results = context.messages.filter((m) => m.role === "toolResult").length;
  if (results === 1) return faux.message(faux.toolCall("computer_act", { steps: [{ type: "hello" }] }), { stopReason: "toolUse" });
  if (results < 4) return faux.message(faux.toolCall("computer_screenshot", {}), { stopReason: "toolUse" });
  return faux.message("Done.");
}
