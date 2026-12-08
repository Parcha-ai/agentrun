// A stand-in for a pane's CLI (or for any other local process that read its environment): it sends one request to the
// model proxy CALLER_URL names, under the key CALLER_KEY names, writes the answer's status and body to CALLER_OUT, and
// then stays up until it is ended, as a CLI does.
import { writeFileSync } from "node:fs";

const res = await fetch(`${process.env.CALLER_URL}/v1/messages`, {
  method: "POST",
  headers: { authorization: `Bearer ${process.env.CALLER_KEY}`, "content-type": "application/json", "anthropic-version": "2023-06-01" },
  body: JSON.stringify({ model: process.env.CALLER_MODEL, max_tokens: 64, messages: [{ role: "user", content: "hi" }] }),
}).catch((error) => ({ status: 0, text: async () => String(error) }));
writeFileSync(process.env.CALLER_OUT, JSON.stringify({ status: res.status, body: (await res.text()).slice(0, 500) }));
setInterval(() => undefined, 60_000);
