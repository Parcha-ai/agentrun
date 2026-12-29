// A model that answers every turn "Done." and notes, as a line of the file AGENTRUN_TEST_FAUX_REQUESTS names, all it was
// asked with: the tools it was offered, by name with their descriptions and inputs, and every message's text.
import { appendFileSync } from "node:fs";
import { REQUESTS_ENV } from "./faux-requests.mjs";

const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));

export default function reply(context, faux) {
  const tools = [...(context.tools ?? []), ...context.messages.flatMap((m) => m.toolsAdded ?? [])].map(({ name, description, parameters }) => ({ name, description, parameters }));
  appendFileSync(process.env[REQUESTS_ENV], `${JSON.stringify({ system: context.systemPrompt, tools, messages: context.messages.map((m) => [m.role, textOf(m)]) })}\n`);
  return faux.message("Done.");
}
