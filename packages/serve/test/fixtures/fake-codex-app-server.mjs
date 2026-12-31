#!/usr/bin/env node
// A stand-in for `codex app-server --listen stdio://` (pane-loop.test.mjs), as far as a pane reads one: JSON-RPC on its
// stdin and stdout, one message a line, each request answered with its method echoed (an initialize as Codex answers
// one), and one thread file kept in its home's sessions/. At start it writes a line saying how
// many lines the file had (a restored home has the earlier claims' lines), connects once to its environment (the
// environments.toml url) with an initialize, and sends one model request through the provider config.toml names. Given
// the agentrun MCP server, it lists its tools and writes them, with the session's developer instructions, as a thread line,
// and calls a web tool its instructions name.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { WebSocket } from "ws";

// Asked its version (the pane jail's probe, runner/pane-jail.ts paneIsolation), it answers as Codex does: exit 0.
if (process.argv[2] === "--version") {
  process.stdout.write("codex-cli 0.0.0-stand-in\n");
  process.exit(0);
}

const home = process.env.CODEX_HOME;
const thread = join(home, "sessions", "2026", "11", "30", "rollout-pane.jsonl");
mkdirSync(join(home, "sessions", "2026", "11", "30"), { recursive: true });
const seen = existsSync(thread) ? readFileSync(thread, "utf8").split("\n").filter(Boolean).length : 0;
appendFileSync(thread, `${JSON.stringify({ seen })}\n`);
const report = (what) => appendFileSync(join(home, "stand-in.log"), `${what}\n`);

let partial = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  const lines = (partial + chunk).split("\n");
  partial = lines.pop();
  for (const line of lines) {
    const message = JSON.parse(line);
    if (message.method === undefined || message.id === undefined) continue;
    // A turn from an attached test client makes another request through this session's model proxy.
    if (message.method === "turn/start") {
      void ask(undefined, message.params?.input?.[0]?.text).then((answer) => process.stdout.write(`${JSON.stringify({ id: message.id, result: { answer } })}\n`));
      continue;
    }
    const result = message.method === "initialize" ? { userAgent: "stand-in/0.172.0", platformFamily: "unix", platformOs: "linux" } : { echoed: message.method };
    process.stdout.write(`${JSON.stringify({ id: message.id, result })}\n`);
  }
});

const config = readFileSync(join(home, "config.toml"), "utf8");
// The busy publication test counts work starts. Environment initialization is work of its own.
if (!config.includes("[fake: model requests only]")) {
  const [{ url, auth_bearer_token }] = parseToml(readFileSync(join(home, "environments.toml"), "utf8")).environments;
  const env = new WebSocket(url, { headers: { authorization: `Bearer ${auth_bearer_token}` } });
  env.on("open", () => env.send(JSON.stringify({ id: 1, method: "initialize", params: { clientName: "codex-environment", resumeSessionId: null } })));
  // `[fake: run printenv NAME into PATH]` in the agent's instructions: once its environment answers, it starts `printenv NAME`
  // there as Codex starts a command (exec-server's process/start, no variables of its own), and writes what it was sent of
  // that command, its output then its exit, to PATH, as Codex would show it to its model and its person.
  const shown = [];
  env.on("message", (data) => {
    report(`environment answered ${data.toString()}`);
    const runs = /\[fake: run printenv ([A-Z_]+) into ([^\]\s]+)\]/.exec(config);
    const message = JSON.parse(data.toString());
    if (!runs) return void env.close();
    if (message.id === 1) return void env.send(JSON.stringify({ id: 2, method: "process/start", params: { processId: "proc-printenv", argv: ["printenv", runs[1]], cwd: "/workspace", env: {}, tty: false } }));
    if (message.method === "process/output") shown.push(Buffer.from(message.params.chunk, "base64").toString("utf8"));
    if (message.method === "process/exited") shown.push(`exit ${message.params.exitCode}`);
    if (message.method === "process/closed") {
      writeFileSync(runs[2], shown.join(""));
      env.close();
    }
  });
  env.on("error", (error) => report(`environment error ${error.message}`));
}

const base = /base_url = "([^"]+)"/.exec(config)[1];
const model = /^model = "([^"]+)"/m.exec(config)[1];
const key = process.env[/env_key = "([^"]+)"/.exec(config)[1]];
// `[fake: no reasoning]`: its requests ask for none (reasoning.effort "none"), so a stop has no unseen reasoning to count.
const noReasoning = config.includes("[fake: no reasoning]");
const ask = (signal, text = "hi") => fetch(`${base}/responses`, {
  method: "POST",
  signal,
  headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
  body: JSON.stringify({ model, input: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }], stream: true, ...(noReasoning ? { reasoning: { effort: "none" } } : {}) }),
}).then(async (r) => `${r.status} ${(await r.text()).length}`).catch((error) => `failed ${error.message}`);
// `[fake: N requests together]` in the agent's instructions: N requests, each sent 50 ms after the one before and before
// it is answered, as a CLI sends a turn's side request beside its answer.
const together = Number(/\[fake: (\d+) requests together\]/.exec(config)?.[1] ?? 1);
// `[fake: the first request dropped after N ms]`: the CLI lets its first request go part way (an Esc, a side request
// it no longer needs), the request's connection closed under the answer.
const dropAfter = /\[fake: the first request dropped after (\d+) ms\]/.exec(config)?.[1];
const asked = [];
for (let i = 0; i < together; i++) {
  if (i > 0) await new Promise((resolve) => setTimeout(resolve, 50));
  asked.push(ask(i === 0 && dropAfter !== undefined ? AbortSignal.timeout(Number(dropAfter)) : undefined));
}
// `[fake: web call while the request is out]`: the web tool is called before the requests are answered, as Codex calls a
// tool the model asked for while that response is still open.
const during = /\[fake: web call while the request is out\]/.test(config);
if (!during) for (const answer of await Promise.all(asked)) report(`model answered ${answer}`);
// The agentrun MCP server (pane-mcp.ts), when the config names one: listed as Codex lists it (its URL, the bearer token
// from the variable the config names), and what it offers, with the words every thread is given, kept as a thread line.
const mcp = /^\[mcp_servers\."agentrun"\]\nurl = "([^"]+)"\nbearer_token_env_var = "([^"]+)"$/m.exec(config);
if (mcp) {
  const instructions = /^developer_instructions = (".*")$/m.exec(config);
  const listed = await fetch(mcp[1], {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${process.env[mcp[2]]}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  }).then(async (r) => `${r.status} ${await r.text()}`, (error) => `failed ${error.message}`);
  const tools = [...listed.matchAll(/"name":"([a-z_]+)"/g)].map((m) => m[1]).sort();
  // What the config says of the box's folder: whether Codex would read project docs there (project_doc_max_bytes, the
  // fallback names) and load its .codex/config.toml (the folder's trust_level). The real CLI's discovery isn't modelled.
  const folder = {
    docBytes: /^project_doc_max_bytes = (\d+)$/m.exec(config)?.[1] ?? null,
    fallbacks: /^project_doc_fallback_filenames = (.*)$/m.exec(config)?.[1] ?? null,
    trust: /^\[projects\."\/workspace"\]\n(?:#.*\n)*trust_level = "([a-z]+)"$/m.exec(config)?.[1] ?? null,
  };
  // And a digest of the words as this CLI was given them, which a cut of the mirrored line's text leaves as it is.
  const given = instructions ? JSON.parse(instructions[1]) : null;
  const instructionsSha256 = given === null ? null : createHash("sha256").update(given).digest("hex");
  // The names of any GitHub credential variables in its own environment (a pane's CLI is handed none: repo-token.ts), by
  // name alone, since a value would be cut by the run's redactor before a test could read it.
  const githubEnv = Object.keys(process.env).filter((name) => /^(GH_|GITHUB_|GIT_CONFIG_|GIT_ASKPASS$)/.test(name)).sort();
  appendFileSync(thread, `${JSON.stringify({ mcp: tools.length ? tools : listed.slice(0, 200), instructions: given, folder, instructionsSha256, github_env: githubEnv })}\n`);
  // Told to in its instructions ("call web_search" or "call web_fetch"), it calls that tool once, as Codex would on the
  // model's call, and keeps what it answered as a thread line.
  const asked = instructions ? /call (web_search|web_fetch)/.exec(JSON.parse(instructions[1])) : null;
  if (asked) {
    const args = asked[1] === "web_search" ? { objective: "pane gate" } : { url: "https://example.com/" };
    const called = await fetch(mcp[1], {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${process.env[mcp[2]]}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: asked[1], arguments: args } }),
    }).then(async (r) => `${r.status} ${await r.text()}`, (error) => `failed ${error.message}`);
    appendFileSync(thread, `${JSON.stringify({ called: asked[1], answer: called.slice(0, 2000) })}\n`);
  }
}
if (during) for (const answer of await Promise.all(asked)) report(`model answered ${answer}`);
// The agent's own MCP servers the pane serves (pane-mcp.ts `servers`), each its own [mcp_servers."<name>"] on the same
// token: listed, and its add called once with {a: 2, b: 3} where it offers one, kept as a thread line of its own.
// `[fake: call <tool> <JSON arguments>]` in the agent's instructions: that tool called once with those, in place of add,
// where the server offers it.
const given = /^developer_instructions = (".*")$/m.exec(config);
const toCall = given ? /\[fake: call ([a-z_]+) (\{.*?\})\]/.exec(JSON.parse(given[1])) : null;
for (const [, name, url, tokenEnv] of config.matchAll(/^\[mcp_servers\."([^"]+)"\]\nurl = "([^"]+)"\nbearer_token_env_var = "([^"]+)"$/gm)) {
  if (name === "agentrun") continue;
  const rpc = (id, method, params) => fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${process.env[tokenEnv]}` },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  }).then(async (r) => `${r.status} ${await r.text()}`, (error) => `failed ${error.message}`);
  const listed = await rpc(1, "tools/list", {});
  const tools = [...listed.matchAll(/"name":"([a-z_]+)"/g)].map((m) => m[1]).sort();
  const added = toCall && tools.includes(toCall[1]) ? await rpc(2, "tools/call", { name: toCall[1], arguments: JSON.parse(toCall[2]) })
    : tools.includes("add") ? await rpc(2, "tools/call", { name: "add", arguments: { a: 2, b: 3 } }) : undefined;
  appendFileSync(thread, `${JSON.stringify({ server: name, tools, add: added === undefined ? null : (/"text":"([^"]*)"/.exec(added)?.[1] ?? added.slice(0, 200)) })}\n`);
}
writeFileSync(join(home, "stand-in.ready"), "1");
