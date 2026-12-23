// `npm start -- OWNER/REPOSITORY` runs the whole demo: AgentRun, the board and a Rex server.
// Ctrl+C stops all three.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { AgentRun, isDead } from "./board/agentrun.mjs";
import { definitions } from "./board/agents.mjs";
import { Board } from "./board/board.mjs";
import { Clone } from "./board/clone.mjs";
import { exec } from "./board/exec.mjs";
import { GitHub, LABEL } from "./board/github.mjs";
import { Lead } from "./board/lead.mjs";
import { serve } from "./board/server.mjs";
import { Timeline } from "./board/timeline.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const WORK = join(HERE, ".work");
const MEDIA = join(WORK, "media");
const SOCKET = join(WORK, "rex.sock");
const TICK_MS = 500;

const children = [];

/** Checks what the demo needs before it starts anything. */
async function check(repo) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "")) throw new Error("usage: npm start -- OWNER/REPOSITORY");
  if (!process.env.OPENROUTER_API_KEY && !process.env.AGENTRUN_BASE_URL) {
    throw new Error("set OPENROUTER_API_KEY to a key from https://openrouter.ai/keys");
  }
  // A Unix socket's path has room for about 100 characters.
  if (SOCKET.length > 100) throw new Error(`move this example to a shorter path than ${HERE}`);

  const needs = [
    ["gh", ["auth", "status"], "sign in to GitHub with: gh auth login"],
    ["docker", ["info"], "start Docker"],
    ["rex", ["version"], "install Rex from https://www.superlogical.com/rex"],
  ];
  for (const [command, args, advice] of needs) {
    await exec(command, args).catch(() => {
      throw new Error(`${command} does not work here: ${advice}`);
    });
  }
}

/** Starts a server of the demo's, with its output in `.work/NAME.log`. */
function start(name, command, args, env) {
  const log = openSync(join(WORK, `${name}.log`), "w", 0o600);
  // In a process group of its own it does not get our Ctrl+C, so the runs can be cancelled first.
  const child = spawn(command, args, { env, detached: true, stdio: ["ignore", log, log] });
  closeSync(log);
  child.on("exit", () => stop(`${name} stopped: see .work/${name}.log`));
  child.on("error", (error) => stop(`${name} did not start: ${error.message}`));
  children.push(child);
}

/** Starts AgentRun, or finds the server AGENTRUN_BASE_URL and AGENTRUN_API_KEY name. */
async function openAgentRun() {
  const { AGENTRUN_BASE_URL: url, AGENTRUN_API_KEY: token } = process.env;
  if (url) return new AgentRun({ url, token });

  const data = join(WORK, "agentrun");
  const ready = join(data, ".server.json");
  rmSync(ready, { force: true });
  const args = ["--data", data, "--port", "0", "--max-runs", "12"];
  start("agentrun", join(HERE, "node_modules/.bin/agentrun"), args, {
    ...process.env,
    AGENTRUN_MCP_ALLOW_LOOPBACK: "1", // the agents' tools are the board's, on this machine
  });
  while (!existsSync(ready)) await sleep(200);
  const { base_url, token_file } = JSON.parse(readFileSync(ready, "utf8"));
  return new AgentRun({ url: base_url, token: readFileSync(token_file, "utf8").trim() });
}

/** Reads the issues, and serves the board to the agents and the views. */
async function openBoard(repo, agentrun) {
  const github = new GitHub(repo);
  const clone = new Clone(repo, join(WORK, "clone.git"));
  const issues = await github.issues();
  if (!issues.length) {
    throw new Error(`${repo} has no open issue with the label "${LABEL}": npm run seed -- ${repo} files some`);
  }
  await clone.open();

  const batch = randomBytes(4).toString("hex");
  const keys = { view: randomBytes(24).toString("hex"), lead: randomBytes(24).toString("hex") };
  const headers = { authorization: `Bearer ${keys.lead}` };
  const lead = new Lead({ agentrun, batch, mcpAuth: { backlog: { headers }, timeline: { headers } } });
  const timeline = new Timeline({ tell: (id, text) => board.mail(id, text) });
  const board = new Board({ batch, agentrun, github, clone, timeline, lead });
  board.add(issues);

  const { url } = await serve({ board, timeline, agentrun, mediaDir: MEDIA, keys });
  await agentrun.connect("backlog", `${url}/mcp/backlog`, headers);
  await agentrun.connect("timeline", `${url}/mcp/timeline`, headers);
  for (const definition of definitions()) await agentrun.define(definition);

  const secret = { mode: 0o600 };
  const setup = {
    url,
    key: keys.view,
    node: process.execPath,
    agentrun: { url: agentrun.url, token: agentrun.token },
  };
  writeFileSync(join(WORK, "board.json"), JSON.stringify(setup), secret);
  // The Rex blocks ask with curl, which reads the key from a file so that it is in no process's arguments.
  writeFileSync(join(WORK, "header"), `Authorization: Bearer ${keys.view}\n`, secret);
  return board;
}

async function openRex() {
  const { OPENROUTER_API_KEY: _, ...env } = process.env; // no terminal needs it
  const server = `unix://${SOCKET}`;
  start("rex", "rex", [
    "server", "run", "--listen", server, "--state-dir", join(WORK, "rex"),
    "--restore=false", "--config", join(HERE, "rex/init.lua"),
  ], { ...env, REX_SERVER: server, BACKLOG_WORK: WORK });
  while (!existsSync(SOCKET)) await sleep(200);

  const rex = (...args) => exec("rex", ["-S", server, "--autostart=false", ...args]);
  const session = (await rex("new", "backlog", "--window", "Start")).trim().split("\n").pop();
  await rex("do", "-s", session, "backlog");
  return server;
}

let board;
let stopping = false;

/** Ends the runs, since each holds a sandbox, and then the servers. */
async function stop(problem) {
  if (stopping) return;
  stopping = true;
  if (problem) console.error(problem);
  if (board) {
    const runs = [board.lead.run, ...board.cards.map((card) => card.run)].filter(Boolean);
    await Promise.allSettled(runs.map((run) => cancel(board.agentrun, run)));
  }
  for (const child of children) child.kill();
  process.exit(problem ? 1 : 0);
}

async function cancel(agentrun, id) {
  if (!isDead(await agentrun.run(id))) await agentrun.cancel(id);
}

async function main(repo) {
  await check(repo);
  for (const name of ["board.json", "header", "media", "clone.git", "rex", "rex.sock"]) {
    rmSync(join(WORK, name), { recursive: true, force: true });
  }
  mkdirSync(MEDIA, { recursive: true, mode: 0o700 });

  console.log("Starting AgentRun…");
  board = await openBoard(repo, await openAgentRun());
  const server = await openRex();
  console.log(`${board.cards.length} issues are on the board. To see it, add this server to the Rex app:

  rex hosts add backlog ${server}

Then open the session "backlog" there. Ctrl+C here stops everything.`);

  for (;;) {
    await board.inTurn(() => board.tick()).catch((error) => console.error(error.message));
    await board.lead.refresh().catch((error) => console.error(error.message));
    await sleep(TICK_MS);
  }
}

process.once("SIGINT", () => stop());
process.once("SIGTERM", () => stop());
main(process.argv[2]).catch((error) => stop(error.message));
