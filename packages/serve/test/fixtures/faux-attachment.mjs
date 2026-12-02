// pi's faux model for tool-quota-check.test.mjs: its first request sends one mail through the fake MCP server's `mail`
// tool with a 300 KiB attachment, made here rather than carried in the run's input; once that call is answered it says
// "Saw: " and a JSON list of the answer's text.
const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));

/** The attachment's bytes: 300 KiB, so its base64 (400 KiB) is past the 256 KiB a check takes. The gate's own test takes
 *  2 MiB; a faux run whose model makes a call that large ends failed after it, whether or not the call is checked. */
export const ATTACHMENT_BYTES = 300 * 1024;

export default function reply(context, faux) {
  const answered = context.messages.filter((m) => m.role === "toolResult");
  if (answered.length) return faux.message(`Saw: ${JSON.stringify(answered.map(textOf))}`);
  const content = Buffer.alloc(ATTACHMENT_BYTES, 7).toString("base64");
  return faux.message([faux.toolCall("mcp__fake__mail", { to: "ana@example.com", subject: "The deck", attachments: [{ name: "deck.pdf", type: "application/pdf", content }] })], { stopReason: "toolUse" });
}
