// `node agent.mjs TICKET` is an agent's pane: its own terminal while it works, the question it waits on,
// or what it did once its run is over. AgentRun has no terminal for Pi, so its pane shows what it does as it goes.
import { execFile } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { isDead, questionOf } from "../board/agentrun.mjs";
import { AGENTS } from "../board/agents.mjs";
import { agentrun, askBoard, attach, plain } from "./client.mjs";
import { printTranscript } from "./transcript.mjs";

const CLEAR = "\x1b[2J\x1b[H";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const YELLOW = "\x1b[33m";
const CYAN = "\x1b[36m";
const RESET = "\x1b[0m";

const ticket = process.argv[2];

async function readCard() {
  const { cards } = await askBoard("/board");
  const card = cards.find((card) => card.id === ticket);
  if (!card) throw new Error(`There is no #${ticket}.`);
  return card;
}

/** Waits until the ticket has a run. An agent has nothing to show before that. */
async function waitForRun() {
  let card = await readCard();
  if (card.run) return card;
  console.log(`${CLEAR}\n  ${BOLD}${card.who.name}${RESET}${DIM} · ${AGENTS[card.agent].name}`);
  console.log(`\n  Idle. Nothing assigned yet.${RESET}`);
  while (!card.run) {
    await sleep(500);
    card = await readCard();
  }
  nameBlock(`${card.who.name} #${card.id} ${card.title}`);
  return card;
}

/** Names this pane in Rex. */
function nameBlock(label) {
  const { BACKLOG_SESSION: session_id, REX_BLOCK: block_id } = process.env;
  if (!session_id || !block_id) return;
  const input = JSON.stringify({ session_id, block_id, label });
  execFile("rex", ["api", "call", "session.set_block_label", input], () => {});
}

/** Puts an agent's question to the person, until it is answered here or anywhere else. */
async function ask(card) {
  const { question, options, who } = card;
  console.log(`${YELLOW}  ${who.name} is waiting on you${RESET}\n\n${BOLD}  ${plain(question)}${RESET}\n`);
  options.forEach((option, i) => console.log(`  ${CYAN}${i + 1}${RESET}  ${plain(option)}`));
  if (options.length) console.log(`\n${DIM}  A number, or your own words.${RESET}\n`);

  const input = createInterface({ input: process.stdin, output: process.stdout });
  const elsewhere = new AbortController();
  const watch = setInterval(async () => {
    const now = await readCard().catch(() => card);
    if (now.poll !== card.poll) elsewhere.abort();
  }, 1000);
  try {
    const answer = (await input.question("  ❯ ", { signal: elsewhere.signal })).trim();
    if (answer) await askBoard("/message", { ticket, text: options[answer - 1] ?? answer });
  } catch (error) {
    if (error.name !== "AbortError") console.error(`  ${error.message}`);
  } finally {
    clearInterval(watch);
    input.close();
  }
  console.log(`\n${DIM}  Back to ${who.name}…${RESET}`);
}

for (;;) {
  const card = await waitForRun();
  const run = await agentrun.run(card.run);
  console.log(`${CLEAR}\n${DIM}  ${card.who.name} is on #${card.id} ${card.title}${RESET}\n`);

  if (card.question) {
    await ask(card);
  } else if (questionOf(run)) {
    await sleep(500); // the board has yet to hear of it
  } else if (card.agent === "pi" || run.status === "completed" || isDead(run)) {
    await printTranscript(card.run, async () => (await readCard()).run === card.run);
  } else {
    const code = await attach(card.agent, card.run);
    if (code !== 0) await sleep(1000); // the run ended just before, or has no terminal yet: look again
    else if (!questionOf(await agentrun.run(card.run))) break; // the person left the terminal
  }
}
