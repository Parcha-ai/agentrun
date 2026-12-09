#!/usr/bin/env node
// A stand-in for agy (Antigravity's CLI) under a pane's terminal host (pane-loop.test.mjs): it keeps its conversations
// where agy does (its home's .gemini/antigravity-cli: conversations/<id>.db with its -shm beside it, brain/<id>/, and
// cache/last_conversations.json naming the last one of each working directory) and says on its screen what it was started
// on. A new conversation's file is 70 000 bytes (more than one piece of the state's mirror); `--conversation ID` adds
// 1 000 to that one and says its size now, and whether its brain folder is there. FAKE_AGY_GROW=N: each start also
// appends N fresh random bytes to the conversation's file, as a long session's store grows (none by default). It runs
// until it is signalled.
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const home = join(process.env.HOME ?? "", ".gemini", "antigravity-cli");
const conversations = join(home, "conversations");
mkdirSync(conversations, { recursive: true });
mkdirSync(join(home, "cache"), { recursive: true });
const lastFile = join(home, "cache", "last_conversations.json");
const remember = (id) => {
  const last = existsSync(lastFile) ? JSON.parse(readFileSync(lastFile, "utf8")) : {};
  writeFileSync(lastFile, JSON.stringify({ ...last, [process.cwd()]: id }));
};
const grow = Number(process.env.FAKE_AGY_GROW ?? 0);
const at = args.indexOf("--conversation");
const resume = at >= 0 ? args[at + 1] : undefined;
// The pane's MCP config, which agy reads at its start: what it names, as the screen's first word after the id.
const config = join(process.env.HOME ?? "", ".gemini", "config", "mcp_config.json");
const servers = existsSync(config) ? Object.keys(JSON.parse(readFileSync(config, "utf8")).mcpServers).sort().join(",") : "none";
if (resume) {
  const db = join(conversations, `${resume}.db`);
  if (!existsSync(db)) {
    process.stdout.write(`MISSING ${resume}\r\n`);
  } else {
    appendFileSync(db, Buffer.alloc(1_000, 2));
    if (grow > 0) appendFileSync(db, randomBytes(grow));
    remember(resume);
    process.stdout.write(`RESUMED ${resume} BYTES ${statSync(db).size} BRAIN ${existsSync(join(home, "brain", resume, "plan.md")) ? "yes" : "no"} MCP ${servers}\r\n`);
  }
} else {
  const id = `00000000-0000-4000-8000-${String(process.pid).padStart(12, "0")}`;
  writeFileSync(join(conversations, `${id}.db`), Buffer.alloc(70_000, 1));
  if (grow > 0) appendFileSync(join(conversations, `${id}.db`), randomBytes(grow));
  writeFileSync(join(conversations, `${id}.db-shm`), Buffer.alloc(32, 3));
  mkdirSync(join(home, "brain", id), { recursive: true });
  writeFileSync(join(home, "brain", id, "plan.md"), "# plan\n");
  remember(id);
  process.stdout.write(`NEW ${id} MCP ${servers}\r\n`);
}
for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"]) process.on(signal, () => process.exit(0));
setInterval(() => undefined, 60_000);
