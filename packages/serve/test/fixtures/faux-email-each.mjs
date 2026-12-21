// faux-email.mjs's model, with the calls of every user message in turn: each message's `Email calls: <json>` line adds
// its calls after those of the messages before it, so a follow-up message that opens an ended run again makes its own
// calls, counted past every call already answered. A run whose first message alone lists calls behaves as faux-email's.
import reply from "./faux-email.mjs";

const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));

export default function replyEach(context, faux) {
  const calls = context.messages.filter((m) => m.role === "user").flatMap((m) => {
    const listed = /^Email calls: (\[.*\])$/m.exec(textOf(m));
    return listed ? JSON.parse(listed[1]) : [];
  });
  if (!calls.length) return reply(context, faux);
  const first = context.messages.find((m) => m.role === "user");
  return reply({ ...context, messages: context.messages.map((m) => (m === first ? { ...m, content: `Email calls: ${JSON.stringify(calls)}` } : m)) }, faux);
}
