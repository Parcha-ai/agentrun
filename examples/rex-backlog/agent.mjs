// `node agent.mjs TICKET` is an agent's pane: its own terminal, the question it waits on, or the run as it went.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";

const { AGENTRUN_BASE_URL: base, AGENTRUN_API_KEY: token, BACKLOG_WORK: work, BACKLOG_CLI: cli = "agentrun" } = process.env, id = process.argv[2];
const { url } = JSON.parse(readFileSync(join(work, "board.json"), "utf8"));
const authorization = readFileSync(join(work, "header"), "utf8").trim().slice("Authorization: ".length);
const board = async (path, body) => {
  const res = await fetch(url + path, { headers: { authorization }, ...(body && { method: "POST", body: JSON.stringify(body) }) }), said = await res.json();
  if (!res.ok) throw new Error(said.error ?? `the board answered ${res.status}`);
  return said;
};
const read = async (run) => (await fetch(`${base}/runs/${run}`, { headers: { authorization: `Bearer ${token}` } })).json();
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
// An agent's words can hold terminal codes; print none of them.
const plain = (s) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();

/** Its question, until it is answered: here, on a view, or by the main agent. */
async function ask(card, question) {
  const { name } = card.who, rl = createInterface({ input: process.stdin, output: process.stdout }), other = new AbortController();
  process.stdout.write(`\x1b[33m  ${name} is waiting on you\x1b[0m\n\n\x1b[1m  ${plain(question)}\x1b[0m\n\n`);
  const watch = setInterval(async () => { if ((await read(card.run).catch(() => undefined))?.status !== "input_required") other.abort(); }, 1000);
  const said = await rl.question("  ❯ ", { signal: other.signal }).catch((error) => { if (!other.signal.aborted) throw error; });
  clearInterval(watch); rl.close();
  if (said?.trim()) await board("/message", { ticket: id, text: said.trim() }).catch((error) => console.error(`  ${error.message}`));
  console.log(`\n\x1b[2m  Back to ${name}…\x1b[0m`);
  for (let i = 0; i < 30 && (await read(card.run)).status === "input_required"; i++) await pause(500);
}

for (;;) {
  const card = (await board("/board")).cards.find((c) => c.id === id);
  if (!card?.run && card?.column === "working") { await pause(300); continue; }
  if (!card?.run) { console.error(`No agent has #${id} yet.`); break; }
  const { status, pending } = await read(card.run);
  process.stdout.write(`\x1b[0m\x1b[2J\x1b[H\n\x1b[2m  ${card.who.name} is on #${id} ${card.title}\x1b[0m\n\n`);
  if (status === "input_required" && pending?.question) { await ask(card, pending.question); continue; }
  // Pi's terminal does not open on a run yet, and a finished run takes none.
  if (card.agent === "pi" || ["completed", "failed", "cancelled"].includes(status)) { process.argv[2] = card.run; await import("./follow.mjs"); break; }
  await new Promise((done) => spawn(cli, [card.agent, "--run", card.run], { stdio: "inherit" }).on("exit", done).on("error", (error) => { console.error(error.message); done(); }));
  if ((await read(card.run)).status !== "input_required") break; // you left it, or it is over
}
