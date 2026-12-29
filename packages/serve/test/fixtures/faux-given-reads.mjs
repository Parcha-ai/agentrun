// Asks what its first message says, then makes the calls named there one after another, "$DIR" and "$NAME" in their arguments
// being the folder and the name of the file the answer brought, and says no more than that it is done.
const text = m => typeof m.content === "string" ? m.content : m.content.map(c => c.text).join("");
export default function reply(context, faux) {
  const users = context.messages.filter(m => m.role === "user");
  const { questions, calls } = JSON.parse(text(users[0]));
  if (users.length === 1) return faux.message(faux.toolCall("ask_person", { questions }), { stopReason: "toolUse" });
  const [, dir, name] = /"(inputs\/[^"/]+)\/([^"]+)"/.exec(text(users.at(-1)));
  const next = calls[context.messages.slice(context.messages.lastIndexOf(users.at(-1))).filter(m => m.role === "toolResult").length];
  if (!next) return faux.message("Done.");
  return faux.message(faux.toolCall(next[0], JSON.parse(JSON.stringify(next[1]).replaceAll("$DIR", dir).replaceAll("$NAME", name))), { stopReason: "toolUse" });
}
