const text = m => typeof m.content === "string" ? m.content : m.content.map(c => c.text).join("");
export default function reply(context, faux) {
  const users = context.messages.filter(m => m.role === "user");
  const calls = JSON.parse(text(users[0]).split("\n")[0].replaceAll("HELD_VALUE", process.env.FAUX_HELD_API_KEY ?? "held"));
  if (users.length === 1) return faux.message(calls.map(input => input === "read" ? faux.toolCall("read", { path: "example.txt" }) : faux.toolCall("ask_person", input)), { stopReason: "toolUse" });
  if (text(users.at(-1)) === "ask again") return faux.message(faux.toolCall("ask_person", { questions: [{ question: "Next?" }] }), { stopReason: "toolUse" });
  return faux.message(text(users.at(-1)));
}
