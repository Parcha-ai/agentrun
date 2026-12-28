// The first message is answered with a question that has choices; the next with its own words.
const text = m => typeof m.content === "string" ? m.content : m.content.map(c => c.text).join("");
export default function reply(context, faux) {
  const users = context.messages.filter(m => m.role === "user");
  if (users.length > 1) return faux.message(text(users.at(-1)));
  return faux.message(faux.toolCall("ask_person", { questions: [{ question: "Which region?", options: [{ label: "eu" }, { label: "us" }] }] }), { stopReason: "toolUse" });
}
