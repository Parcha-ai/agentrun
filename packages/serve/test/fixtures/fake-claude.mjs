#!/usr/bin/env node
// A stand-in for the Claude Code CLI under a pane's terminal host (pane-loop.test.mjs): it keeps its conversations where
// Claude Code does (its home's .claude/projects/<its working directory, each character but a letter or digit made
// `-`>/<id>.jsonl) and says on its screen what it was started on. A new conversation is one line; `--resume ID` appends a
// line to that one and says how many it has now. A new one also says its output bound (CLAUDE_CODE_MAX_OUTPUT_TOKENS). It runs until it is signalled.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const folder = join(process.env.HOME ?? "", ".claude", "projects", process.cwd().replace(/[^A-Za-z0-9]/g, "-"));
mkdirSync(folder, { recursive: true });
const at = args.indexOf("--resume");
const resume = at >= 0 ? args[at + 1] : undefined;
if (resume) {
  appendFileSync(join(folder, `${resume}.jsonl`), `${JSON.stringify({ resumed: true })}\n`);
  const lines = readFileSync(join(folder, `${resume}.jsonl`), "utf8").split("\n").filter(Boolean).length;
  process.stdout.write(`RESUMED ${resume} LINES ${lines}\r\n`);
} else {
  const id = `conv-${process.pid}`;
  appendFileSync(join(folder, `${id}.jsonl`), `${JSON.stringify({ seen: 0, model: process.env.ANTHROPIC_MODEL ?? null })}\n`);
  process.stdout.write(`NEW ${id} OUTPUT ${process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS ?? "unset"}\r\n`);
}
for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"]) process.on(signal, () => process.exit(0));
setInterval(() => undefined, 60_000);
