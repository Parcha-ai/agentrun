// The main agent's pane: asks the board for its run, and opens Claude Code on it.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const { BACKLOG_WORK: work, BACKLOG_CLI: cli = "agentrun" } = process.env;
const { url } = JSON.parse(readFileSync(join(work, "board.json"), "utf8"));
const authorization = readFileSync(join(work, "header"), "utf8").trim().slice("Authorization: ".length);
const { run } = await (await fetch(`${url}/lead`, { method: "POST", headers: { authorization }, body: "{}" })).json();
spawn(cli, ["claude", "--run", run], { stdio: "inherit" }).on("exit", (code) => { process.exitCode = code ?? 1; });
