// What the terminal panes share: the board, AgentRun, and a way into an agent's own terminal.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentRun } from "../board/agentrun.mjs";

const WORK = process.env.BACKLOG_WORK ?? fileURLToPath(new URL("../.work", import.meta.url));
const CLI = fileURLToPath(new URL("../node_modules/.bin/agentrun", import.meta.url));
const setup = JSON.parse(readFileSync(join(WORK, "board.json"), "utf8"));

export const mediaDir = join(WORK, "media");
export const agentrun = new AgentRun(setup.agentrun);

/** Asks the board: a GET, or a POST when there is a body. */
export async function askBoard(path, body) {
  const response = await fetch(setup.url + path, {
    method: body ? "POST" : "GET",
    body: body && JSON.stringify(body),
    headers: { authorization: `Bearer ${setup.key}` },
  });
  const said = await response.json();
  if (!response.ok) throw new Error(said.error);
  return said;
}

/** Opens Claude Code, Codex or Pi on a run, in this terminal. Resolves when the person leaves it. */
export function attach(agent, run) {
  const env = { ...process.env, AGENTRUN_BASE_URL: agentrun.url, AGENTRUN_API_KEY: agentrun.token };
  const child = spawn(CLI, [agent, "--run", run], { stdio: "inherit", env });
  return new Promise((resolve, reject) => child.on("exit", resolve).on("error", reject));
}

/** An agent's words can hold terminal codes, and none is printed. */
export const plain = (text = "") => text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ").trim();
