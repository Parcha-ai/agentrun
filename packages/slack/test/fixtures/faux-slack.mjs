// The end-to-end test's faux model. A run told "Fetch <url> once." is the tool gate's faux model's (it calls web_fetch,
// which waits on an approval). Any other run answers with every word its person's messages asked it to say, so a reply
// that reached the same run shows the earlier words too, and with what an agent must never be able to post: a channel
// ping, a user ping by id and by @, and a link.
import gate from "../../../serve/test/fixtures/faux-gate.mjs";

const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));

export default function reply(context, faux) {
  const users = context.messages.filter((m) => m.role === "user").map(textOf);
  if (/Fetch \S+ once\./.test(users[0] ?? "")) return gate(context, faux);
  const said = new Set(users.flatMap((text) => [...text.matchAll(/\bsay ([a-z]+)/g)].map((match) => match[1])));
  return faux.message(`You said ${[...said].join(", ")}. Hey <!channel> and @U0PERSON02 & <@U0PERSON01>, see <https://evil.example|this>.`);
}
