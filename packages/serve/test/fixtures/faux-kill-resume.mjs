// A faux model for a runner killed whole with runs in hand (runner-group-kill.test.mjs), loaded in each run's own
// process, $0.0012 a request. The person's message is JSON: { name, dir, grow? }. The first request makes one paid
// call of a saved MCP server (fixtures/fake-mcp-server.mjs), which counts it. The second writes <dir>/<name>.asked, takes 64 MiB every 100 ms up to 512 MiB
// when the run is to `grow` (then writes <dir>/<name>.grown), and answers "Worked <name>" once <dir>/go exists.
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { personText } from "./faux-model.mjs";

export { cost, usage } from "./faux-tools-cost.mjs";
const held = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default async function reply(context, faux) {
  const { name, dir, grow } = JSON.parse(personText(context.messages.find((m) => m.role === "user")).trim());
  const at = (kind) => join(dir, `${name}.${kind}`);
  if (!context.messages.some((m) => m.role === "toolResult")) {
    return faux.message(faux.toolCall("mcp__fake__paid", { query: name }), { stopReason: "toolUse" });
  }
  appendFileSync(at("asked"), "asked\n");
  while (!existsSync(join(dir, "go"))) {
    if (faux.signal?.aborted) return faux.message("", { stopReason: "aborted" });
    if (grow && held.length < 8) {
      held.push(Buffer.alloc(64 * 1024 * 1024, 1));
      if (held.length === 8) writeFileSync(at("grown"), "");
    }
    await sleep(100);
  }
  return faux.message(`Worked ${name}`);
}
