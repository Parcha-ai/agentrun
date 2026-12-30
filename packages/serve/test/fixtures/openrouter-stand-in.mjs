// A stand-in OpenRouter for openrouter-data-run.test.mjs, preloaded (NODE_OPTIONS --import) into the server and every
// run's process, so it sits under the server's own hold on fetch: no request leaves the machine. Each model request is
// written down with the process that sent it, in the folder the preload's address names (?dir=: a run's process gets an
// allow-listed environment, so a variable would not reach it). A file `no-host` there makes every model request meet
// OpenRouter's no-host answer. It also writes down what a run's process is given (its environment, its arguments, and
// each byte it reads of its secrets' pipe), and takes a made-up store address into the server on SIGUSR2.
import fs, { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const dir = new URL(import.meta.url).searchParams.get("dir");
const real = globalThis.fetch;

const pipe = Number(process.env.AGENTRUN_SECRETS_FD ?? NaN);
if (dir && Number.isInteger(pipe)) {
  const read = fs.readSync;
  // Linux shows both as other processes read them; where there is no /proc (macOS), the process's own view as it starts.
  const shown = (name, own) => (existsSync(`/proc/self/${name}`) ? readFileSync(`/proc/self/${name}`, "utf8") : own.join("\0"));
  const given = { environment: shown("environ", Object.entries(process.env).map(([name, value]) => `${name}=${value}`)), arguments: shown("cmdline", [process.execPath, ...process.execArgv, ...process.argv.slice(1)]), pipe: "" };
  fs.readSync = (fd, buffer, offset, length, position) => {
    const got = read(fd, buffer, offset, length, position);
    if (fd === pipe) {
      given.pipe += Buffer.from(buffer.buffer, buffer.byteOffset + offset, got).toString("utf8");
      writeFileSync(`${dir}/given-${process.pid}.json`, JSON.stringify(given));
    }
    return got;
  };
  syncBuiltinESMExports();
}
const later = dir && new URL(import.meta.url).searchParams.get("store");
if (later) process.on("SIGUSR2", () => { process.env.AGENTRUN_STORE_URL = later; writeFileSync(`${dir}/store-taken`, ""); });
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return real(input, init);
  if (url.hostname !== "openrouter.ai") return new Response("no network in this test", { status: 599 });
  if ((init?.method ?? input.method ?? "GET") !== "POST") return Response.json({ data: [] });
  const body = typeof init?.body === "string" ? init.body : init?.body ? new TextDecoder().decode(init.body) : await input.text();
  appendFileSync(`${dir}/sent.jsonl`, `${JSON.stringify({ pid: process.pid, path: url.pathname, body })}\n`);
  if (existsSync(`${dir}/no-host`)) return Response.json({ error: { code: 404, message: "No endpoints found matching your data policy (Paid model training)." } }, { status: 404 });
  const usage = { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9, cost: 0.000002, is_byok: false };
  const chunk = (fields) => `data: ${JSON.stringify({ id: "gen-1", object: "chat.completion.chunk", model: "stand-in", ...fields })}\n\n`;
  const events = chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "Done." } }] }) + chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage }) + "data: [DONE]\n\n";
  return new Response(events, { headers: { "content-type": "text/event-stream" } });
};
