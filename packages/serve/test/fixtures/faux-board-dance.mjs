// A scripted model only. The runner, compiler, attach socket and virtual device run for real.
import { readFileSync } from "node:fs";

const guest = (tool) => ({ tool, wat: readFileSync(new URL(`../../../../examples/board/${tool}.wat`, import.meta.url), "utf8") });
const stop = '(module (import "board" "emit" (func $emit (param i32 i32))) (func (export "run") (result i32) i32.const 2 i32.const 20 call $emit unreachable))';

export default function reply(context, faux) {
  if (context.messages.some((m) => m.role === "toolResult")) return faux.message("Read the device receipt.");
  const system = JSON.stringify([context.systemPrompt, ...context.messages.filter((m) => m.role === "system")]);
  if (!system.includes("board-wasm") || !system.includes("board.emit")) return faux.message("No device guidance.");
  const input = JSON.stringify(context.messages.filter((m) => m.role === "user"));
  let request = guest("dance");
  if (input.includes("Stop before returning")) request = { tool: "stop", wat: stop };
  if (input.includes("Play the mail cue.") && input.includes("email.received")) request = guest("mail");
  if (input.includes("board.double_clap")) {
    if (!system.includes("board.mic_peak") || !input.includes("untrusted")) return faux.message("Missing event context.");
    const event = /\b[0-9a-f]{32}\b/.exec(input)?.[0];
    if (!event) return faux.message("Missing clap ID.");
    request = { ...guest("clap"), event };
  }
  const script = `return await tools.computer_wasm_run(${JSON.stringify(request)})`;
  return faux.message(faux.toolCall("codemode", { script }), { stopReason: "toolUse" });
}
