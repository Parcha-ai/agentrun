// `node agent.mjs TICKET` is an agent's pane: its own terminal, the question it waits on, or the run as it went.
import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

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
  const options = await board("/board").then(({ cards }) => cards.find((c) => c.id === id).options ?? [], () => []);
  const { name } = card.who, rl = createInterface({ input: process.stdin, output: process.stdout }), other = new AbortController();
  process.stdout.write(`\x1b[33m  ${name} is waiting on you\x1b[0m\n\n\x1b[1m  ${plain(question)}\x1b[0m\n\n${options.map((o, i) => `  \x1b[36m${i + 1}\x1b[0m  ${plain(o)}\n`).join("")}${options.length ? "\n\x1b[2m  A number, or your own words.\x1b[0m\n\n" : ""}`);
  const watch = setInterval(async () => { if ((await read(card.run).catch(() => undefined))?.status !== "input_required") other.abort(); }, 1000);
  const said = await rl.question("  ❯ ", { signal: other.signal }).catch((error) => { if (!other.signal.aborted) throw error; });
  clearInterval(watch); rl.close();
  if (said?.trim()) await board("/message", { ticket: id, text: options[said.trim() - 1] ?? said.trim() }).catch((error) => console.error(`  ${error.message}`));
  console.log(`\n\x1b[2m  Back to ${name}…\x1b[0m`);
  for (let i = 0; i < 30 && (await read(card.run)).status === "input_required"; i++) await pause(500);
}

/** The transcript of a run that is over. A message can open the run again, so this ends when it asks the person something: true then. */
async function transcript(run) {
  const shown = spawn(process.execPath, [fileURLToPath(new URL("follow.mjs", import.meta.url)), run], { stdio: "inherit" }), over = new Promise((done) => shown.on("exit", done).on("error", done));
  let asked = false;
  const watch = setInterval(async () => { const now = await read(run).catch(() => undefined); if (now?.status === "input_required" && now.pending?.question) { asked = true; shown.kill(); } }, 1000);
  await over; clearInterval(watch);
  return asked;
}

/** The pane takes its ticket's name once there is one. */
const name = (label) => { const { BACKLOG_REX: rex = "rex", BACKLOG_SESSION: session_id, REX_BLOCK: block_id } = process.env; if (session_id && block_id) execFile(rex, ["api", "call", "session.set_block_label", JSON.stringify({ session_id, block_id, label })], () => {}); };

let idle;
for (;;) {
  const card = (await board("/board")).cards.find((c) => c.id === id);
  if (!card) { console.error(`There is no #${id}.`); break; }
  // Before its ticket starts an agent has nothing to show, and its pane says so until it does.
  if (!card.run) {
    if (!idle) process.stdout.write(`\x1b[2J\x1b[H\n  \x1b[1m${card.who.name}\x1b[0m\x1b[2m · ${{ claude: "Claude Code", codex: "Codex", pi: "Pi" }[card.agent]}\n\n  Idle. Nothing assigned yet.\x1b[0m\n`);
    idle = true; await pause(400); continue;
  }
  if (idle) { name(`${card.who.name} #${id} ${card.title}`); idle = false; }
  const { status, pending } = await read(card.run);
  process.stdout.write(`\x1b[0m\x1b[2J\x1b[H\n\x1b[2m  ${card.who.name} is on #${id} ${card.title}\x1b[0m\n\n`);
  if (status === "input_required" && pending?.question) { await ask(card, pending.question); continue; }
  // A run that is over takes no terminal: its transcript stands in.
  if (["completed", "failed", "cancelled"].includes(status)) { if (await transcript(card.run)) continue; break; }
  await new Promise((done) => spawn(cli, [card.agent, "--run", card.run], { stdio: "inherit" }).on("exit", done).on("error", (error) => { console.error(error.message); done(); }));
  if ((await read(card.run)).status !== "input_required") break; // you left it, or it is over
}
