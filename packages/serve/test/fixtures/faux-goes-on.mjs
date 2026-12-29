// A model for a run the server keeps going: a run's turn answers "Turn over.", or fails, or says nothing, or waits until
// a file exists (one mark in `<file>.waits` per request), as its first message's lines say; the reader of its end answers
// as the file AGENTRUN_TEST_READER names says (`{answer, reason}`, read at each request; `hold`: it waits until that file
// exists), and each reader's request is kept whole in `<file>.asked`.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { personOf, personText } from "./faux-model.mjs";

/** The tools a request offers: pi-ai hands a model them in its system messages. */
const offered = (context) => context.messages.flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : [])).map(({ name }) => name);
const reads = (context) => offered(context).includes("answer") && !offered(context).includes("wake");

export default async function reply(context, faux) {
  if (reads(context)) {
    const file = process.env.AGENTRUN_TEST_READER;
    appendFileSync(`${file}.asked`, `${JSON.stringify({ system: context.messages.filter(({ role }) => role === "system").map(({ content, sections }) => ({ content, sections })), tools: offered(context), messages: context.messages.filter(({ role }) => role !== "system").map(({ role, content }) => ({ role, content })) })}\n`);
    const { answer, reason, hold, text } = JSON.parse(readFileSync(file, "utf8"));
    while (hold && !existsSync(hold)) {
      if (faux.signal?.aborted) return faux.message("", { stopReason: "aborted" });
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return text !== undefined ? faux.message(text) : faux.message(faux.toolCall("answer", { reason, answer }), { stopReason: "toolUse" });
  }
  const first = personText(personOf(context)[0]);
  const calls = JSON.parse(/^Calls (\[.*\])$/m.exec(first)?.[1] ?? "[]");
  const results = context.messages.filter(({ role }) => role === "toolResult").length;
  if (results < calls.length) return faux.message(faux.toolCall(...calls[results]), { stopReason: "toolUse" });
  const wait = /^Wait for (.+)$/m.exec(first)?.[1];
  if (wait) appendFileSync(`${wait}.waits`, ".");
  while (wait && !existsSync(wait)) {
    if (faux.signal?.aborted) return faux.message("", { stopReason: "aborted" });
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const fails = /^Fail with (.+)$/m.exec(first)?.[1];
  if (fails) return faux.message("", { stopReason: "error", errorMessage: fails });
  return faux.message(/^Say nothing\.$/m.test(first) ? "" : "Turn over.");
}

export function script(spec) {
  const text = spec.system.join("\n");
  if (/^End interrupted\.$/m.test(text)) return [{ say: "I begin.", usd: 0.001 }, { end: true, turn: "interrupted", usd: 0.001 }];
  const calls = JSON.parse(/^Calls (\[.*\])$/m.exec(text)?.[1] ?? "[]");
  return [...calls.map(([call, args]) => ({ call, args, usd: 0.001 })), { say: /^Say nothing\.$/m.test(text) ? "" : "Turn over.", usd: 0.001 }, { say: "Turn over.", usd: 0.001 }];
}
