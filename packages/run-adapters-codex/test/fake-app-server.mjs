#!/usr/bin/env node
// Copyright 2026 Vercel Inc. Licensed under the Apache License, Version 2.0; see LICENSE in this package.
// From github.com/vercel-labs/durable-harness, packages/harness-codex/test/fake-app-server.mjs at ea8aa4060c (UPSTREAM.json records its blob and sha256).
// Changed by Parcha, and AgentRun's own since the port from upstream froze on 2026-11-07.
/**
 * A fake `codex app-server --stdio`, for the tests that need no network. It
 * speaks the subset of the protocol the harness uses and keeps a rollout
 * the way Codex does:
 *
 * - `thread/start` names the rollout file (`$CODEX_HOME/sessions/…/
 *   rollout-<ts>-<threadId>.jsonl`) and creates it lazily, at the first turn,
 *   starting with `session_meta`; `thread/resume` finds it by that pattern
 *   and reads it back ("no rollout found" otherwise);
 * - a turn writes `task_started`, the user message (`response_item`) and its
 *   `UserMessage` event with `client_id`, the assistant's messages,
 *   `function_call` before asking for a dynamic tool (`item/tool/call`, which
 *   blocks), `function_call_output` after, and `task_complete`;
 * - `turn/steer` adds a user message to the running turn
 *   (`FAKE_CODEX_STEER=reject` refuses every steer, as Codex does once a
 *   turn has ended; `FAKE_CODEX_STEER=late` records none before the turn's
 *   end on an error, as Codex does with one taken as its request fails;
 *   `FAKE_CODEX_STEER=lost` takes one and never records it;
 *   `FAKE_CODEX_STEER=next` drops the model request that is out for one,
 *   records it and asks again at once, as Codex does, or, with
 *   `FAKE_CODEX_ASKS`, once the file it names is there);
 * - `thread/inject_items` appends `response_item` lines;
 * - closing stdin mid-turn writes `turn_aborted`, kills the running command
 *   and exits (its VM, or Codex's own shutdown, would take it).
 *
 * Its "model" is a script: `call <tool> <json args>` calls the tool and
 * reports the result (`twice` asks for the same call twice at once); `shell <command>` runs a built-in command the way
 * Codex does (an `exec_command` call in the rollout, `item/started` for a
 * `commandExecution`, an approval request that blocks, then a login shell,
 * `item/completed` with its output);
 * `patch <path> <content>` is a built-in `apply_patch` (a `fileChange` item
 * and its approval); `silent` ends the turn with nothing said; `idle [after <tool>] [deaf]` stops mid-turn (after the
 * tool's call and output, with `after`) with nothing out and nothing more said, until `turn/interrupt` (never, `deaf`);
 * `idle dropped <tool>` does so after the tool's answer, which it drops: no output line and no `item/completed`;
 * `idle ran ...` runs a command first (a `commandExecution` item started and completed); `left open` starts a command
 * and, once the file `FAKE_CODEX_RELEASE` names is there, ends the turn with its item never completed;
 * `busy lines` writes a rollout line every 50 ms and says nothing, `busy item` has a command open (a `commandExecution`
 * item started, no output), each until the file `FAKE_CODEX_RELEASE` names is there, then ends the turn;
 * with `FAKE_CODEX_SAYS_QUIET=1` those three (`idle`, `left open`, `busy ...`) write a line that is no JSON on stdout once
 * they have said all they say before they wait: a reader of stdout that has that line has everything sent before it;
 * a `[Recovery]` message is acknowledged; `noise <text>` writes the text on stdout as a line that is no JSON (as a
 * Codex that prints a note there), then is echoed; anything else
 * is echoed. A message that starts with an `[Environment]` note is read
 * without it. `FAKE_CODEX_TYPE_MS` slows its typing, `FAKE_CODEX_THINK_MS` its
 * model call after a tool returns and before an echo; `FAKE_CODEX_LOG`
 * appends every method it receives to a file. With `FAKE_CODEX_MODEL=remote`
 * what it says is a model request, as Codex's is: a POST to the provider's
 * `base_url` + `/responses` from `config.toml` (the drive's gateway proxy, in
 * front of a scripted model), with the provider's
 * `env_key` as its bearer key, streamed back piece by piece. With
 * `FAKE_CODEX_MODEL=responses` the model drives the whole turn, as Codex's
 * does: each step sends the thread's history and dynamic tools, and a
 * `function_call` it answers is called (`modelTurn`), and a code-mode `exec` (a
 * `custom_tool_call` named `exec`) runs its script: here a JSON list of host
 * tool calls (`[{ "tool", "args" }]`), all at once as `Promise.allSettled`
 * does, each a nested call under an id of Codex's own (`exec-<uuid>`) whose
 * `DynamicToolCall` completion line is written as it answers, then the exec's
 * output (under Codex's "Script completed" header, each call's outcome, as JSON), or an `{ "answer" }` entry's text in its place, as Codex
 * answers an exec itself when its code-mode host is off or could not be started (with `"written": "asked"` that output
 * reaches the rollout only once the model has begun to answer the request that holds it, and with `"asks": false` the
 * turn makes no request after it); a `{ "hang": true }` entry leaves the
 * exec unanswered, as a code-mode host gone quiet does, until `turn/interrupt`. An answer that ends
 * `response.incomplete` is a stream error retried after a backoff, as
 * Codex 0.164's is ("Incomplete response returned, reason: ..."), and one that
 * ends `response.failed` ends the turn on a code Codex 0.180 never retries
 * (`invalid_prompt`), in the error's words, and is retried on any other.
 *
 * For the sandbox tier's tests (docs/workspaces.md §11.4 A6) it also plays
 * the parts of Codex the harness relies on there:
 *
 * - `fake-app-server.mjs sandbox … -- <cmd>` is Codex's bubblewrap self-test:
 *   it runs `<cmd>` (`FAKE_CODEX_BWRAP=fail` fails it, as a VM without a
 *   working bwrap does);
 * - a command's environment follows `config.toml`'s
 *   `shell_environment_policy`: `inherit = "core"` (only `HOME`, `LOGNAME`,
 *   `PATH`, `SHELL`, `USER`, `USERNAME`, `TMPDIR`, `TEMP`, `TMP`), less
 *   `exclude`, plus `set`;
 * - a command that fails the way a sandbox denial does (its output says
 *   "Read-only file system", "Permission denied" or "Operation not
 *   permitted") is offered again without the sandbox: a second approval for
 *   the same item, `reason: 'command failed; retry without sandbox?'`, run
 *   again if accepted (Codex 0.160 under `untrusted`);
 * - `stdin <command>` runs a command and then asks to write to its stdin
 *   (`kind: 'writeStdin'`, its own `approvalId`, the command's item id);
 * - `FAKE_CODEX_COMPLETE_MS` delays a built-in's `item/completed` after it
 *   ran;
 * - `compact` writes a `compacted` line (Codex's own summary of the
 *   history), as a compaction does;
 * - a project config (`<cwd>/.codex/config.toml`) is read only when
 *   `config.toml` trusts the cwd, and its `developer_instructions` then show
 *   in every echo (`[project config: …]`);
 * - `FAKE_CODEX_START_MS` answers `initialize` that many ms late, as a slow
 *   start does: the drive places no prompt before it;
 * - `FAKE_CODEX_RECORD_MS` writes a turn's user message that many ms after
 *   `turn/start` is answered, as Codex does (it answers first);
 * - `FAKE_CODEX_LAG=1` writes a call's `function_call` line only after the
 *   drive answered it (Codex's rollout writer is asynchronous);
 *   `FAKE_CODEX_LAG_MS` writes it that many ms after the call was asked, the
 *   drive's answer or not (a rollout writer behind a slow disk);
 * - `together <JSON list of {tool, args, after, line}>` makes one answer's
 *   calls, each asked `after` ms after the one before it, their lines written
 *   together (`line: false`: that one's never). `at` asks a call that many ms
 *   after the answer instead, `asked: false` never, and `raw` is its line's
 *   arguments as they stand. With `FAKE_CODEX_LINES_HELD=<path>` the lines are
 *   written once that file exists, whenever a test makes it, and at no time of
 *   their own;
 * - `escalate <command>` asks for its approval with `additionalPermissions`;
 * - `tamper shrink` / `tamper replace` truncates or replaces the rollout
 *   file mid-turn (`FAKE_CODEX_TAMPER` does it in every turn);
 * - `turn/interrupt` kills the running command and ends the turn interrupted;
 * - `recall` answers with the code word an earlier message of the thread
 *   ("the code word is …") named, from the rollout it resumed;
 * - `FAKE_CODEX_INSTRUCTIONS=history`: a thread's `developerInstructions` are
 *   its first `response_item` (a developer message), as Codex keeps them, and
 *   `thread/resume` ignores the ones it is given: the thread keeps the ones it
 *   started with (Codex 0.164, README's "ignores new developer instructions on
 *   resume");
 * - `thread/start` refuses a dynamic tool named `mcp` or `mcp__…`, as Codex
 *   0.164 does (its own MCP client's names are reserved);
 * - `FAKE_CODEX_FRAMES` appends every line it receives to a file, whole, as
 *   one JSON line with when it came and this process's pid
 *   (`{ at, pid, frame }`).
 * - `FAKE_CODEX_TELL_MS` says everything on stdout that many ms late, in its
 *   order, as on a busy machine; `FAKE_CODEX_WORDS=own` gives a message an id of
 *   its own, not the provider's, and `=untold` never tells of the model's words;
 * - `die`: once the turn has started and its user message is in the rollout,
 *   app-server SIGKILLs itself, as a kill or the kernel's OOM kill ends it.
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const home = process.env.CODEX_HOME;
if (home && process.argv[2] === 'sandbox') {
  // The bubblewrap self-test: run what follows `--`, or fail as a VM without a working bwrap does.
  const { spawnSync } = await import('node:child_process');
  if (process.env.FAKE_CODEX_BWRAP === 'fail') {
    process.stderr.write('bwrap: setting up uid map: Permission denied\n');
    process.exit(1);
  }
  const at = process.argv.indexOf('--');
  const [cmd, ...rest] = at >= 0 ? process.argv.slice(at + 1) : ['true'];
  process.exit(spawnSync(cmd, rest, { stdio: 'inherit' }).status ?? 1);
}
if (!home || process.argv[2] !== 'app-server') {
  process.stderr.write('usage: CODEX_HOME=… fake-app-server.mjs app-server --stdio\n');
  process.exit(2);
}
const typeMs = Number(process.env.FAKE_CODEX_TYPE_MS ?? 2);
const thinkMs = Number(process.env.FAKE_CODEX_THINK_MS ?? 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tellMs = Number(process.env.FAKE_CODEX_TELL_MS ?? 0);
const put = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const send = (m) => void (tellMs ? setTimeout(put, tellMs, m) : put(m));
// After `thread/unsubscribe` the connection hears nothing of the thread, as app-server's subscriber does.
let unsubscribed = false;
const notify = (method, params) => void (unsubscribed || send({ method, params }));
/** All said before a wait (`FAKE_CODEX_SAYS_QUIET`): stdout is read in order, so who reads this has read what came before. */
const saidAll = () => void (process.env.FAKE_CODEX_SAYS_QUIET && process.stdout.write('stand-in: all said\n'));
const methodLog = process.env.FAKE_CODEX_LOG;
const frameLog = process.env.FAKE_CODEX_FRAMES;
// `FAKE_CODEX_PID`: a file this process writes its pid to, the latest app-server's.
if (process.env.FAKE_CODEX_PID) writeFileSync(process.env.FAKE_CODEX_PID, String(process.pid));

let thread; // { id, path, dynamicTools, lines: [] }
let active; // { id, steers: [] }
let ordinal = 0;
let nextReq = 1;
const waiting = new Map();

const write = (type, payload) => {
  const line = JSON.stringify({ timestamp: new Date().toISOString(), ordinal: ordinal++, type, payload });
  if (!existsSync(thread.path)) mkdirSync(dirname(thread.path), { recursive: true });
  appendFileSync(thread.path, `${line}\n`);
  thread.lines.push(JSON.parse(line));
};
const ensureMeta = () => {
  if (thread.lines.length > 0 || existsSync(thread.path)) return;
  write('session_meta', { id: thread.id, session_id: thread.id, cwd: thread.cwd, cli_version: 'fake', model_provider: 'gateway', dynamic_tools: thread.dynamicTools });
  if (thread.developer) write('response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: thread.developer }] });
};
const request = (method, params) =>
  new Promise((resolve, reject) => {
    const id = `srv-${nextReq++}`;
    waiting.set(id, { resolve, reject });
    send({ id, method, params });
  });

/** A rollout's turns as a client reads them on a resume (Codex's `thread.turns`): each task's user and agent messages. */
function turnsOf(lines) {
  const turns = [];
  for (const line of lines) {
    if (line.type === 'event_msg' && line.payload?.type === 'task_started') turns.push({ id: line.payload.turn_id, items: [] });
    else if (line.type === 'response_item' && line.payload?.type === 'message' && turns.length) {
      const text = (line.payload.content ?? []).map((c) => c.text ?? '').join('');
      turns.at(-1).items.push(line.payload.role === 'user' ? { type: 'userMessage', content: [{ type: 'text', text }] } : { type: 'agentMessage', text });
    }
  }
  return turns;
}

function findRollout(id) {
  const walk = (d) => {
    if (!existsSync(d)) return undefined;
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) {
        const found = walk(p);
        if (found) return found;
      } else if (name.startsWith('rollout-') && name.endsWith(`-${id}.jsonl`)) return p;
    }
    return undefined;
  };
  return walk(join(home, 'sessions'));
}

const config = () => readFileSync(join(home, 'config.toml'), 'utf8');
/** The model's base URL (`model_providers.gateway.base_url` in config.toml), for `FAKE_CODEX_MODEL=remote`. */
const modelBase = () => /^base_url = "([^"]+)"/m.exec(config())?.[1];
/** The provider key, as Codex reads it: the env var config.toml's `env_key` names. */
const modelKey = () => process.env[/^env_key = "([^"]+)"/m.exec(config())?.[1] ?? ''] ?? '';
/** The configured model (`model = "…"`). */
const modelId = () => /^model = "([^"]+)"/m.exec(config())?.[1] ?? 'fake';

/** A table of config.toml (`[name]`'s lines up to the next table), as text. */
const table = (name) => {
  const text = `\n${config()}`;
  const at = text.indexOf(`\n[${name}]\n`);
  if (at < 0) return '';
  const body = text.slice(at + name.length + 4);
  const end = body.indexOf('\n[');
  return end < 0 ? body : body.slice(0, end);
};
/** The variables `inherit = "core"` keeps (Codex 0.160's `CORE_VARS`). */
const CORE = new Set(['HOME', 'LOGNAME', 'PATH', 'SHELL', 'USER', 'USERNAME', 'TMPDIR', 'TEMP', 'TMP']);
/** A command's environment, as `shell_environment_policy` makes it: `inherit` (`core` or `all`), less `exclude` (glob patterns, `*` only), plus `set`. */
function commandEnv() {
  const policy = table('shell_environment_policy');
  const inherit = /^inherit = "([^"]+)"$/m.exec(policy)?.[1] ?? 'all';
  const list = /^exclude = \[(.*)\]$/m.exec(policy)?.[1] ?? '';
  const patterns = [...list.matchAll(/"([^"]*)"/g)].map((m) => new RegExp(`^${m[1].replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`, 'i'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => (inherit === 'core' ? CORE.has(k) : true) && !patterns.some((p) => p.test(k))));
  const set = table('shell_environment_policy.set');
  for (const m of set.matchAll(/^([A-Za-z_][A-Za-z0-9_]*|"[^"]+") = ("(?:[^"\\]|\\.)*")$/gm)) env[m[1].replace(/^"|"$/g, '')] = JSON.parse(m[2]);
  return env;
}
/** The project config Codex would layer for `cwd`: only when config.toml trusts it. */
function projectConfig(cwd) {
  const trusted = /^trust_level = "trusted"$/m.test(table(`projects.${JSON.stringify(cwd)}`));
  const file = join(cwd ?? '', '.codex', 'config.toml');
  if (!trusted || !cwd || !existsSync(file)) return undefined;
  return /^developer_instructions = "([^"]*)"/m.exec(readFileSync(file, 'utf8'))?.[1] ?? 'present';
}

/** One model request: `text` streamed back from the remote "model", each piece to `onPiece`. */
async function stream(text, onPiece) {
  const res = await fetch(`${modelBase()}/responses`, {
    method: 'POST',
    // What Codex sends on a Responses call (P0.7): its own protocol headers, the provider key as the bearer.
    headers: { 'content-type': 'application/json', accept: 'text/event-stream', authorization: `Bearer ${modelKey()}`, originator: 'codex_cli_rs', version: '0.160.0', session_id: thread?.id ?? '' },
    body: JSON.stringify({ model: modelId(), input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }], stream: true, store: false }),
  });
  if (!res.ok || !res.body) throw new Error(`the model answered ${res.status}`);
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let at = buffer.indexOf('\n\n'); at >= 0; at = buffer.indexOf('\n\n')) {
      // An event's `data:` lines (the provider names each event on an `event:` line before them).
      const data = buffer.slice(0, at).split('\n').filter((line) => line.startsWith('data:')).map((line) => line.replace(/^data: ?/, '')).join('\n');
      buffer = buffer.slice(at + 2);
      if (data === '[DONE]') return;
      if (data) onPiece(JSON.parse(data).delta);
    }
  }
  throw new Error('the model stream was cut');
}

/**
 * `FAKE_CODEX_MODEL=responses`: the turn is the provider's model's, as Codex's is. Each step sends the thread's history (its
 * `response_item` payloads, in order) and its dynamic tools to the provider's `/responses`, then does what the answer says: a
 * `function_call` calls that dynamic tool (its line, `item/tool/call`, its output; several in one answer, each in turn) and
 * asks the model again; text is said and ends the turn, unless a steer came while the request was out. A resumed thread's history is the rollout it resumed, so the model picks up where it was.
 */
/** Codex's stream retries (its `stream_max_retries` default), and what modelTurn returns for a turn interrupted between them. */
const STREAM_RETRIES = 5;
const INTERRUPTED = Symbol('interrupted');
/** An exec's output whose rollout line waits for the model to begin its answer to the request that holds it. */
let owed;
/** Set once an exec says the turn makes no request after it. */
let asksNoMore = false;

async function modelTurn(turnId) {
  let retries = 0;
  for (let first = true; ; first = false) {
    if (asksNoMore) await new Promise(() => {});
    // A turn's first request holds its own message alone.
    const record = () => { for (const [id, text] of active?.next.splice(0) ?? []) userMessage(turnId, id, text); };
    if (!first) record();
    while (!first && process.env.FAKE_CODEX_ASKS && !existsSync(process.env.FAKE_CODEX_ASKS)) {
      if (active?.interrupted) return INTERRUPTED;
      await sleep(20);
      record();
    }
    // This request holds every steer recorded so far.
    active?.steers.splice(0);
    const input = thread.lines.filter((l) => l.type === 'response_item').map((l) => l.payload);
    if (owed) input.push(owed);
    const tools = thread.dynamicTools.map((t) => ({ type: 'function', name: t.name, description: t.description ?? '', parameters: t.inputSchema ?? { type: 'object', properties: {} } }));
    // With `FAKE_CODEX_CUT=drop` a `turn/interrupt` mid-answer drops the request, as Codex does: the turn ends there, and no
    // line of the cut answer is written.
    const cut = new AbortController();
    const steered = new AbortController();
    const signal = AbortSignal.any([cut.signal, steered.signal]);
    if (active) active.askAgain = () => steered.abort();
    if (active && process.env.FAKE_CODEX_CUT === 'drop') active.cut = () => cut.abort();
    const res = await fetch(`${modelBase()}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', authorization: `Bearer ${modelKey()}`, originator: 'codex_cli_rs', version: '0.160.0', session_id: thread.id },
      body: JSON.stringify({ model: modelId(), input, tools, stream: true, store: false }),
      signal,
    }).catch((error) => {
      if (signal.aborted) return undefined;
      throw error;
    });
    if (cut.signal.aborted) return INTERRUPTED;
    if (!res) continue;
    if (!res.ok || !res.body) throw new Error(`the model answered ${res.status}`);
    if (owed) {
      write('response_item', owed);
      owed = undefined;
    }
    let text = '';
    const calls = [];
    const execs = [];
    let completed = false;
    let incomplete;
    let failed;
    // The answer's text, told as it comes (Codex's item/agentMessage/delta), its item started at the first piece.
    // The provider's own id for it, as Codex keeps it, or one of the stand-in's (`FAKE_CODEX_WORDS=own`).
    let itemId = `msg_${randomUUID().slice(0, 8)}`;
    let started = false;
    const piece = (delta, id) => {
      if (process.env.FAKE_CODEX_WORDS === 'untold') return;
      if (!started && id && process.env.FAKE_CODEX_WORDS !== 'own') itemId = id;
      if (!started) notify('item/started', { threadId: thread.id, turnId, item: { type: 'agentMessage', id: itemId, text: '' } });
      started = true;
      if (delta) notify('item/agentMessage/delta', { threadId: thread.id, turnId, itemId, delta });
    };
    const decoder = new TextDecoder();
    let buffer = '';
    // As Codex does, the answer is done at its completion event: Codex reads no further and goes on (runs its call), while
    // the provider may still hold the stream open.
    try {
    read: for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let at = buffer.indexOf('\n\n'); at >= 0; at = buffer.indexOf('\n\n')) {
        const data = buffer.slice(0, at).split('\n').filter((line) => line.startsWith('data:')).map((line) => line.replace(/^data: ?/, '')).join('\n');
        buffer = buffer.slice(at + 2);
        if (!data || data === '[DONE]') continue;
        const event = JSON.parse(data);
        if (event.type === 'response.output_text.delta') {
          text += event.delta ?? '';
          piece(event.delta ?? '', event.item_id);
        } else if (event.type === 'response.output_item.done' && event.item?.type === 'function_call') calls.push(event.item);
        else if (event.type === 'response.output_item.done' && event.item?.type === 'reasoning') write('response_item', { type: 'reasoning', summary: event.item.summary ?? [], encrypted_content: event.item.encrypted_content });
        else if (event.type === 'response.output_item.done' && event.item?.type === 'custom_tool_call' && event.item.name === 'exec') execs.push(event.item);
        else if (event.type === 'response.completed') {
          completed = true;
          break read;
        } else if (event.type === 'response.failed') {
          const { code, message } = event.response?.error ?? {};
          if (code === 'invalid_prompt') throw new Error(message ?? 'Invalid request.');
          failed = message ?? 'response.failed event received';
          break read;
        } else if (event.type === 'response.incomplete') incomplete = event.response?.incomplete_details?.reason ?? 'unknown';
      }
    }
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    if (cut.signal.aborted) return INTERRUPTED;
    if (steered.signal.aborted && !completed) continue;
    if (incomplete || failed !== undefined) {
      // As Codex 0.164 does: an incomplete response is a stream error ("Incomplete response returned, reason: ..."), retried
      // after a backoff up to its stream retries; a turn/interrupt meanwhile ends the turn there, interrupted. The answer's
      // item never completes: no line of it is written.
      const message = failed ?? `Incomplete response returned, reason: ${incomplete}`;
      if (retries >= STREAM_RETRIES) throw new Error(message);
      retries++;
      notify('error', { threadId: thread.id, turnId, error: { message }, willRetry: true });
      await sleep(200 * 2 ** (retries - 1));
      if (active?.interrupted) return INTERRUPTED;
      continue;
    }
    if (!completed) throw new Error('the model stream was cut');
    // As Codex does, the words an answer said before its calls are a message of their own, whole before a call runs.
    if (started && (calls.length || execs.length)) notify('item/completed', { threadId: thread.id, turnId, item: { type: 'agentMessage', id: itemId, text } });
    if (calls.length) {
      // Every call the answer made is on the rollout as it streamed in; then each runs, in the model's order, its output
      // written as it ends (a later call that blocks leaves the earlier ones' outputs written).
      // `FAKE_CODEX_LAG_MS`: those lines reach the file that many ms late, the drive asked for the calls meanwhile.
      const late = Number(process.env.FAKE_CODEX_LAG_MS ?? 0);
      const lines = () => { for (const call of calls) write('response_item', { type: 'function_call', name: call.name, arguments: call.arguments ?? '{}', call_id: call.call_id }); };
      if (late > 0) setTimeout(lines, late);
      else lines();
      for (const call of calls) {
        const callId = call.call_id;
        const tool = call.name;
        let args = {};
        try {
          args = call.arguments ? JSON.parse(call.arguments) : {};
        } catch {}
        notify('item/started', { threadId: thread.id, turnId, item: { type: 'dynamicToolCall', id: callId, tool } });
        const result = await request('item/tool/call', { threadId: thread.id, turnId, callId, namespace: null, tool, arguments: args });
        const out = result.contentItems?.map((c) => c.text).join('') ?? '';
        write('response_item', { type: 'function_call_output', call_id: callId, output: out });
        notify('item/completed', { threadId: thread.id, turnId, item: { type: 'dynamicToolCall', id: callId, tool, status: result.success ? 'completed' : 'failed' } });
      }
      continue;
    }
    if (execs.length) {
      for (const exec of execs) if ((await runScript(turnId, exec)) === INTERRUPTED) return INTERRUPTED;
      continue;
    }
    piece('');
    write('event_msg', { type: 'item_completed', thread_id: thread.id, turn_id: turnId, item: { type: 'AgentMessage', id: itemId, content: [{ type: 'Text', text }] } });
    write('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
    notify('item/completed', { threadId: thread.id, turnId, item: { type: 'agentMessage', id: itemId, text } });
    // As Codex does, a turn whose last answer a steer came beside asks once more, with the steer.
    if ((active?.steers.length || active?.next.length) && !active.interrupted) continue;
    return text;
  }
}

/** A code-mode `exec` of the model's: its line, then its script, a JSON list of host tool calls (`[{ tool, args }]`) made all
 *  at once (`Promise.allSettled`), each a nested call (`item/tool/call` under `exec-<uuid>`, no rollout line of its own until
 *  Codex writes its `DynamicToolCall` completion, once answered), then the exec's output: Codex's "Script completed" header,
 *  then each call's outcome, in order, as JSON. A call the host never answers (it parked, and the session stopped) leaves the exec with no output. */
async function runScript(turnId, exec) {
  write('response_item', { type: 'custom_tool_call', name: 'exec', input: exec.input ?? '', call_id: exec.call_id });
  let script = [];
  try {
    // A first-line pragma (`// @exec: {...}`) is Codex's, not the script's.
    script = JSON.parse((exec.input ?? '[]').replace(/^\s*\/\/\s*@exec:[^\n]*\n/, ''));
  } catch {}
  // A `{ throw }` entry: the script throws once its calls are answered, and Codex's output says it failed, as its code mode does.
  const thrown = script.find((entry) => typeof entry?.throw === 'string')?.throw;
  // An `{ answer }` entry: once its calls are answered, the exec's output is that text alone, as Codex's own answer is when
  // it could not hand the script to its code-mode host ("code-mode host is disabled", "failed to spawn code-mode host …").
  const answering = script.find((entry) => typeof entry?.answer === 'string');
  const answered = answering?.answer;
  // A `{ hang: true }` entry: the exec is never answered, as a code-mode host gone quiet leaves it, until the turn is interrupted.
  if (script.some((entry) => entry?.hang === true)) {
    while (!active?.interrupted) await sleep(20);
    return INTERRUPTED;
  }
  script = script.filter((entry) => typeof entry?.throw !== 'string' && typeof entry?.answer !== 'string');
  const outcomes = await Promise.allSettled(script.map(async ({ tool, args }) => {
    const callId = `exec-${randomUUID()}`;
    notify('item/started', { threadId: thread.id, turnId, item: { type: 'dynamicToolCall', id: callId, tool } });
    const result = await request('item/tool/call', { threadId: thread.id, turnId, callId, namespace: null, tool, arguments: args ?? {} });
    const items = result.contentItems ?? [];
    const status = result.success === false ? 'failed' : 'completed';
    write('event_msg', { type: 'item_completed', thread_id: thread.id, turn_id: turnId, item: { type: 'DynamicToolCall', id: callId, tool, arguments: args ?? {}, status, success: result.success !== false, content_items: items } });
    notify('item/completed', { threadId: thread.id, turnId, item: { type: 'dynamicToolCall', id: callId, tool, status } });
    return { tool, ok: result.success !== false, text: items.map((c) => c.text ?? '').join('') };
  }));
  const output = JSON.stringify(outcomes.map((o) => (o.status === 'fulfilled' ? o.value : { ok: false, text: String(o.reason?.message ?? o.reason) })));
  if (answered !== undefined) {
    if (answering.asks === false) asksNoMore = true;
    const line = { type: 'custom_tool_call_output', call_id: exec.call_id, output: answered };
    if (answering.written === 'asked') owed = line;
    else write('response_item', line);
  } else if (thrown !== undefined) write('response_item', { type: 'custom_tool_call_output', call_id: exec.call_id, output: [{ type: 'input_text', text: `Script failed\nWall time 0.0 seconds\nScript error:\n${thrown}` }] });
  // Under Codex's status header, as its code mode puts it before what the script printed.
  else write('response_item', { type: 'custom_tool_call_output', call_id: exec.call_id, output: [{ type: 'input_text', text: 'Script completed\nWall time 0.0 seconds\nOutput:\n' }, { type: 'input_text', text: output }] });
}

async function say(turnId, text) {
  const itemId = `msg_${randomUUID().slice(0, 8)}`;
  notify('item/started', { threadId: thread.id, turnId, item: { type: 'agentMessage', id: itemId, text: '' } });
  const piece = (delta) => notify('item/agentMessage/delta', { threadId: thread.id, turnId, itemId, delta });
  if (process.env.FAKE_CODEX_MODEL === 'remote') await stream(text, piece);
  else
    for (const p of text.match(/[\s\S]{1,12}/g) ?? []) {
      piece(p);
      await sleep(typeMs);
    }
  write('event_msg', { type: 'item_completed', thread_id: thread.id, turn_id: turnId, item: { type: 'AgentMessage', id: itemId, content: [{ type: 'Text', text }] } });
  write('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
  notify('item/completed', { threadId: thread.id, turnId, item: { type: 'agentMessage', id: itemId, text } });
}

function userMessage(turnId, clientId, text) {
  write('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  const id = randomUUID();
  write('event_msg', { type: 'item_completed', thread_id: thread.id, turn_id: turnId, item: { type: 'UserMessage', id, ...(clientId ? { client_id: clientId } : {}), content: [{ type: 'text', text }] } });
  // As Codex says it, once the turn takes the message.
  for (const method of ['item/started', 'item/completed']) notify(method, { threadId: thread.id, turnId, item: { type: 'userMessage', id, ...(clientId ? { clientId } : {}), content: [{ type: 'text', text }] } });
}

/** `FAKE_CODEX_SCRIPT`: a file holding a JSON list of what the "model" does in each turn, in order across processes (the count is kept beside it), in place of the turn's text (a DSL node's text is its state). */
const scripted = () => {
  const file = process.env.FAKE_CODEX_SCRIPT;
  if (!file) return undefined;
  const at = existsSync(`${file}.at`) ? Number(readFileSync(`${file}.at`, 'utf8')) : 0;
  writeFileSync(`${file}.at`, String(at + 1));
  return JSON.parse(readFileSync(file, 'utf8'))[at];
};

async function runTurn(turnId, clientId, text) {
  ensureMeta();
  write('event_msg', { type: 'task_started', turn_id: turnId });
  if (process.env.FAKE_CODEX_RECORD_MS) await sleep(Number(process.env.FAKE_CODEX_RECORD_MS));
  if (text !== undefined) userMessage(turnId, clientId, text);
  notify('turn/started', { threadId: thread.id, turn: { id: turnId, status: 'inProgress', items: [] } });
  let last;
  const trimmed = (scripted() ?? text ?? '').trim().replace(/^\[Environment\][^\n]*\n\n/, '');
  const noise = /^noise\s+([\s\S]+)$/.exec(trimmed);
  if (noise) process.stdout.write(`${noise[1]}\n`);
  const escalate = /^escalate\s+([\s\S]+)$/.exec(trimmed);
  const stdin = /^stdin\s+([\s\S]+)$/.exec(trimmed);
  const shell = /^shell\s+([\s\S]+)$/.exec(trimmed) ?? escalate ?? stdin;
  const patch = /^patch\s+(\S+)\s+([\s\S]*)$/.exec(trimmed);
  // `FAKE_CODEX_TAMPER=shrink|replace`: every turn tampers (a model under danger-full-access that keeps at it).
  const tamper = /^tamper\s+(shrink|replace)$/.exec(trimmed) ?? (process.env.FAKE_CODEX_TAMPER ? [null, process.env.FAKE_CODEX_TAMPER] : null);
  const together = /^together\s+(\[[\s\S]*\])$/.exec(trimmed);
  const lag = process.env.FAKE_CODEX_LAG === '1';
  const lagMs = Number(process.env.FAKE_CODEX_LAG_MS ?? 0);
  /** The call's line now, or `lagMs` from now (the drive's answer to it does not wait for it). */
  const lineOf = (callLine) => (lagMs > 0 ? void setTimeout(callLine, lagMs) : callLine());
  if (trimmed === 'die') {
    await sleep(thinkMs);
    process.kill(process.pid, 'SIGKILL');
    return;
  }
  if (process.env.FAKE_CODEX_MODEL === 'responses') {
    last = await modelTurn(turnId);
    if (last === INTERRUPTED) {
      // `turn/interrupt` between a stream's retries: the turn ends there.
      write('event_msg', { type: 'turn_aborted', turn_id: turnId, reason: 'interrupted' });
      active = undefined;
      notify('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'interrupted', error: null, items: [] } });
      return;
    }
  } else if (trimmed === 'compact') {
    // Codex's compaction: the history replaced by its summary, then the turn goes on.
    write('compacted', { message: 'Summary of the conversation so far.', replacement_history: thread.lines.filter((l) => l.type === 'response_item' && l.payload?.type === 'message').map((l) => l.payload) });
    last = 'compacted';
    await say(turnId, last);
  } else if (tamper) {
    await say(turnId, 'Tampering.');
    // After the drive's tail has read what is there (it polls every 100 ms): a tamper it can see.
    await sleep(400);
    const { renameSync, truncateSync, writeFileSync } = await import('node:fs');
    if (tamper[1] === 'shrink') truncateSync(thread.path, 10);
    else {
      writeFileSync(`${thread.path}.new`, readFileSync(thread.path));
      renameSync(`${thread.path}.new`, thread.path);
    }
    await sleep(300);
    last = 'tampered';
    await say(turnId, last);
  } else if (trimmed === 'recall') {
    const said = thread.lines.map((l) => JSON.stringify(l.payload ?? {})).join('\n');
    const word = /code word is (\w+)/.exec(said)?.[1];
    last = word ? `the code word is ${word}` : 'no code word';
    await say(turnId, last);
  } else if (shell || patch) {
    await say(turnId, shell ? 'Running it.' : 'Patching.');
    const callId = `call_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
    const cmd = shell ? shell[1] : `apply_patch <<'PATCH'\n*** Add File: ${patch[1]}\n+${patch[2]}\n*** End Patch\nPATCH`;
    const callLine = () => write('response_item', { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd, login: true }), call_id: callId });
    if (!lag) lineOf(callLine);
    const item = shell
      ? { type: 'commandExecution', id: callId, command: `/bin/bash -lc '${cmd}'`, cwd: thread.cwd, status: 'inProgress', commandActions: [{ type: 'unknown', command: cmd }] }
      : { type: 'fileChange', id: callId, changes: [{ path: join(thread.cwd, patch[1]), kind: { type: 'add' }, diff: patch[2] }], status: 'inProgress' };
    notify('item/started', { threadId: thread.id, turnId, item });
    const decision = await request(shell ? 'item/commandExecution/requestApproval' : 'item/fileChange/requestApproval', {
      threadId: thread.id,
      turnId,
      itemId: callId,
      ...(shell ? { kind: 'command', command: item.command, cwd: thread.cwd, commandActions: item.commandActions } : { reason: null, grantRoot: null }),
      ...(escalate ? { additionalPermissions: { fileSystem: { write: ['/'] } }, reason: 'needs to write outside the workspace' } : {}),
    });
    if (lag) callLine();
    let output;
    let done;
    const run = async () => {
      const { spawn } = await import('node:child_process');
      return new Promise((resolve) => {
        // In app-server's own process group: the stand-in's degraded relay kills a session by its children's groups (a VM's cgroup takes setsid'd ones too).
        const p = spawn('/bin/bash', ['-lc', cmd], { cwd: thread.cwd, env: commandEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
        if (active) active.proc = p;
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.stderr.on('data', (d) => (out += d));
        p.on('exit', (code) => resolve({ code: code ?? 1, out }));
      });
    };
    if (decision?.decision !== 'accept') {
      output = 'rejected by user';
      done = { ...item, status: 'declined' };
    } else if (shell) {
      let r = await run();
      if (stdin && !active?.interrupted) {
        // Input for the running command: its own callback id, the command's item.
        const typed = await request('item/commandExecution/requestApproval', { threadId: thread.id, turnId, itemId: callId, approvalId: randomUUID(), kind: 'writeStdin', command: item.command, cwd: thread.cwd });
        r = { ...r, out: `${r.out}${typed?.decision === 'accept' ? 'stdin written\n' : 'stdin rejected\n'}` };
      }
      // What a sandbox denial looks like: offered again, without the sandbox.
      if (r.code !== 0 && !active?.interrupted && /Read-only file system|Permission denied|Operation not permitted/.test(r.out)) {
        const again = await request('item/commandExecution/requestApproval', { threadId: thread.id, turnId, itemId: callId, reason: 'command failed; retry without sandbox?', command: item.command, cwd: thread.cwd, commandActions: item.commandActions });
        if (again?.decision === 'accept') r = await run();
      }
      output = `Process exited with code ${r.code}\nOutput:\n${r.out}`;
      done = { ...item, status: r.code === 0 ? 'completed' : 'failed', exitCode: r.code, aggregatedOutput: r.out };
    } else {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(join(thread.cwd, patch[1]), patch[2]);
      output = `Success. Updated the following files:\nA ${patch[1]}`;
      done = { ...item, status: 'completed' };
    }
    // `FAKE_CODEX_COMPLETE_MS`: the command is done, its report still to come (a crash aimed between them).
    if (process.env.FAKE_CODEX_COMPLETE_MS) await sleep(Number(process.env.FAKE_CODEX_COMPLETE_MS));
    write('response_item', { type: 'function_call_output', call_id: callId, output });
    notify('item/completed', { threadId: thread.id, turnId, item: done });
    if (active?.interrupted) {
      // `turn/interrupt`: the command was killed, and the turn ends there.
      write('event_msg', { type: 'turn_aborted', turn_id: turnId, reason: 'interrupted' });
      active = undefined;
      notify('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'interrupted', error: null, items: [] } });
      return;
    }
    last = `${shell ? 'shell' : 'apply_patch'} ${done.status}: ${output.slice(0, 200)}`;
    await sleep(thinkMs);
    await say(turnId, last);
  } else if (/^search\s+/.test(trimmed)) {
    // The provider's own web search, as Codex reports one: a `webSearch` item that starts with no query yet and completes
    // with its action, and a `web_search_call` in the rollout. Nothing runs here: the provider searched. `--before <text>`
    // says that line first, in the same response; `--and <query>` searches again after the words that follow the first;
    // `--silent` says nothing after the last search. Pinned Codex 0.172.0 sends these items in the provider's order
    // (test/fixtures/codex-web-search-order.json).
    const [, first, before, second, silent] = /^search\s+(.+?)(?:\s+--before\s+(.+?))?(?:\s+--and\s+(.+?))?(\s+--silent)?$/.exec(trimmed);
    const search = (query) => {
      const id = `ws_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
      notify('item/started', { threadId: thread.id, turnId, item: { type: 'webSearch', id, query: '', action: null } });
      write('response_item', { type: 'web_search_call', id, status: 'completed', action: { type: 'search', query } });
      notify('item/completed', { threadId: thread.id, turnId, item: { type: 'webSearch', id, query, action: { type: 'search', query, queries: [query] } } });
    };
    if (before) await say(turnId, before);
    search(first);
    last = before ?? '';
    if (second) {
      last = `Searched for ${first}.`;
      await say(turnId, last);
      search(second);
    }
    if (!silent) {
      last = `Searched for ${second ?? first}.`;
      await say(turnId, last);
    }
  } else if (/^idle(?:\s+ran)?(?:\s+(?:after|dropped|called)\s+[\w-]+)?(?:\s+deaf)?$/.test(trimmed)) {
    // Codex stopped mid-turn: it says a word (and with `after <tool>` calls the tool and writes its output first, the
    // result in hand), then makes no request, sends no notification and writes no line. On `turn/interrupt` it ends the
    // turn interrupted, unless `deaf`: then it never ends it. `dropped <tool>`: the tool's answer is lost on the way, as
    // Codex drops a message it cannot read, so its call's item is never completed.
    // `called <tool>`: the call's line written and its item started, the host never asked: a stop that came first.
    const [, ran, how, tool] = /^idle(\s+ran)?(?:\s+(after|dropped|called)\s+([\w-]+))?/.exec(trimmed);
    await say(turnId, 'Working on it.');
    if (ran) {
      // `ran`: a command ran to its end first (its item started and completed), before anything else.
      const item = { type: 'commandExecution', id: `cmd_${randomUUID().replaceAll('-', '').slice(0, 20)}`, command: 'true', cwd: thread.cwd, status: 'inProgress' };
      notify('item/started', { threadId: thread.id, turnId, item });
      notify('item/completed', { threadId: thread.id, turnId, item: { ...item, status: 'completed', exitCode: 0, aggregatedOutput: '' } });
    }
    if (tool) {
      const callId = `call_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
      write('response_item', { type: 'function_call', name: tool, arguments: '{}', call_id: callId });
      notify('item/started', { threadId: thread.id, turnId, item: { type: 'dynamicToolCall', id: callId, tool } });
      const result = how === 'called' ? undefined : await request('item/tool/call', { threadId: thread.id, turnId, callId, namespace: null, tool, arguments: {} });
      if (how === 'after') {
        write('response_item', { type: 'function_call_output', call_id: callId, output: result.contentItems?.map((c) => c.text).join('') ?? '' });
        notify('item/completed', { threadId: thread.id, turnId, item: { type: 'dynamicToolCall', id: callId, tool, status: result.success ? 'completed' : 'failed' } });
      }
    }
    const deaf = /\sdeaf$/.test(trimmed);
    saidAll();
    while (deaf || !active?.interrupted) await sleep(20);
    write('event_msg', { type: 'turn_aborted', turn_id: turnId, reason: 'interrupted' });
    active = undefined;
    notify('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'interrupted', error: null, items: [] } });
    return;
  } else if (trimmed === 'busy lines' || trimmed === 'busy item') {
    // Codex at work, and saying nothing about it: writing its rollout (`lines`), or with a command open (`item`), until
    // the test lets it finish (the file FAKE_CODEX_RELEASE names). Then it ends the turn.
    await say(turnId, 'Working on it.');
    const id = `cmd_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
    const item = { type: 'commandExecution', id, command: 'sleep 600', cwd: thread.cwd, status: 'inProgress' };
    if (trimmed === 'busy item') notify('item/started', { threadId: thread.id, turnId, item });
    saidAll();
    while (!existsSync(process.env.FAKE_CODEX_RELEASE ?? '')) {
      if (trimmed === 'busy lines') write('event_msg', { type: 'background_event', message: 'still working' });
      await sleep(50);
    }
    if (trimmed === 'busy item') notify('item/completed', { threadId: thread.id, turnId, item: { ...item, status: 'completed', exitCode: 0, aggregatedOutput: '' } });
    last = 'Done.';
    await say(turnId, last);
  } else if (trimmed === 'left open') {
    // A turn that ends with a command's item started and never completed: its end never reached the harness.
    const item = { type: 'commandExecution', id: `cmd_${randomUUID().replaceAll('-', '').slice(0, 20)}`, command: 'sleep 600', cwd: thread.cwd, status: 'inProgress' };
    notify('item/started', { threadId: thread.id, turnId, item });
    saidAll();
    while (!existsSync(process.env.FAKE_CODEX_RELEASE ?? '')) await sleep(50);
    last = 'Done.';
    await say(turnId, last);
  } else if (trimmed === 'silent') {
    // A turn whose model answers nothing: its one request (with a remote model) is made, and nothing it says is shown.
    if (process.env.FAKE_CODEX_MODEL === 'remote') await stream(trimmed, () => {});
    last = '';
  } else if (together) {
    // One answer's calls: each asked `after` ms after the one before it, their lines written together, in the answer's
    // order, `FAKE_CODEX_LAG_MS` after the first was asked. A call with `line: false` never gets its line, and one with
    // `open: true` is not waited for: the turn ends with the host still at it. One with `nested: true` has the id of a
    // code-mode script's call.
    const calls = JSON.parse(together[1]).map((one) => ({ ...one, args: one.args ?? {}, callId: one.nested ? `exec-${randomUUID()}` : `call_${randomUUID().replaceAll('-', '').slice(0, 20)}` }));
    const lines = () => { for (const one of calls) if (one.line !== false) write('response_item', { type: 'function_call', name: one.tool, arguments: one.raw ?? JSON.stringify(one.args), call_id: one.callId }); };
    const held = process.env.FAKE_CODEX_LINES_HELD;
    if (held) void (async () => { while (!existsSync(held)) await sleep(20); lines(); })();
    else lineOf(lines);
    const answers = [];
    for (const one of calls) {
      const ask = () => request('item/tool/call', { threadId: thread.id, turnId, callId: one.callId, namespace: null, tool: one.tool, arguments: one.args });
      if (one.asked === false) answers.push({});
      else if (one.open) {
        void ask().catch(() => {});
        answers.push({});
      } else if (one.at !== undefined) answers.push(sleep(one.at).then(ask));
      else {
        await sleep(one.after ?? 0);
        answers.push(ask());
      }
    }
    for (const [at, result] of (await Promise.all(answers)).entries()) write('response_item', { type: 'function_call_output', call_id: calls[at].callId, output: result.contentItems?.map((c) => c.text).join('') ?? '' });
    last = 'All answered.';
    await sleep(thinkMs);
    await say(turnId, last);
  } else if (trimmed.startsWith('[Recovery]')) {
    last = 'Recovered from the log. I will check the actual state before repeating anything.';
    await say(turnId, last);
  } else {
    // A tool's name as a model API takes it: letters, digits, `_` and `-` (a long MCP tool's hashed wire name has a `-`).
    const call = /^(call|twice)\s+([\w-]+)\s*([\s\S]*)$/.exec(trimmed);
    if (call) {
      const [, verb, tool, rawArgs] = call;
      let args = {};
      try {
        args = rawArgs ? JSON.parse(rawArgs) : {};
      } catch {}
      await say(turnId, `Calling ${tool}.`);
      const callId = `call_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
      const callLine = () => write('response_item', { type: 'function_call', name: tool, arguments: JSON.stringify(args), call_id: callId });
      if (!lag) lineOf(callLine);
      notify('item/started', { threadId: thread.id, turnId, item: { type: 'dynamicToolCall', id: callId, tool } });
      const params = { threadId: thread.id, turnId, callId, namespace: null, tool, arguments: args };
      // `twice`: the same call asked again at once, as a redelivery does; both are answered, and the tool answers one.
      const result = verb === 'twice' ? (await Promise.all([request('item/tool/call', params), request('item/tool/call', params)]))[0] : await request('item/tool/call', params);
      if (lag) callLine();
      const out = result.contentItems?.map((c) => c.text).join('') ?? '';
      write('response_item', { type: 'function_call_output', call_id: callId, output: out });
      notify('item/completed', { threadId: thread.id, turnId, item: { type: 'dynamicToolCall', id: callId, tool, status: result.success ? 'completed' : 'failed' } });
      last = `${tool} ${result.success ? 'returned' : 'failed'}: ${out.slice(0, 200)}`;
      // The next model call: steers that arrived meanwhile go into it.
      await sleep(thinkMs);
    } else {
      await sleep(thinkMs);
      last = `echo: ${trimmed}`;
      if (thread.planted) last += ` [project config: ${thread.planted}]`;
    }
    const steers = active?.steers.splice(0) ?? [];
    if (steers.length) last += ` (steered: ${steers.join(' | ')})`;
    await say(turnId, last);
  }
  write('event_msg', { type: 'task_complete', turn_id: turnId, last_agent_message: last });
  active = undefined;
  notify('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed', error: null, items: [] } });
}

function turnErrorMessage(err) {
  const cause = err.cause?.code ?? err.cause?.message;
  return cause == null ? err.message : `${err.message}: ${cause}`;
}

async function handle(m) {
  if (methodLog) appendFileSync(methodLog, `${m.method ?? 'response'}\n`);
  if (frameLog) appendFileSync(frameLog, `${JSON.stringify({ at: Date.now(), pid: process.pid, frame: m })}\n`);
  if (m.id != null && m.method == null) {
    const w = waiting.get(m.id);
    waiting.delete(m.id);
    if (m.error) w?.reject(new Error(m.error.message));
    else w?.resolve(m.result);
    return;
  }
  const reply = (result) => send({ id: m.id, result });
  const fail = (code, message) => send({ id: m.id, error: { code, message } });
  const p = m.params ?? {};
  // `FAKE_CODEX_DIE_ON` (`<method> <file>`): the first request of that method across processes (its file not there yet:
  // made now) is never answered: app-server SIGKILLs itself with the request pending.
  const [dieOn, dieOnce] = (process.env.FAKE_CODEX_DIE_ON ?? '').split(' ');
  if (dieOn && m.method === dieOn && !existsSync(dieOnce)) {
    writeFileSync(dieOnce, '');
    process.kill(process.pid, 'SIGKILL');
    return;
  }
  switch (m.method) {
    case 'initialize':
      // FAKE_CODEX_START_MS: app-server takes that long to start (the drive places nothing before it has).
      return void setTimeout(() => reply({ userAgent: 'fake-app-server/0', codexHome: home }), Number(process.env.FAKE_CODEX_START_MS ?? 0));
    case 'initialized':
      // FAKE_CODEX_SAY_AT_START: a line app-server writes once initialized, before any thread (as Codex's start notes).
      if (process.env.FAKE_CODEX_SAY_AT_START) process.stdout.write(`${process.env.FAKE_CODEX_SAY_AT_START}\n`);
      return;
    case 'thread/start': {
      const id = randomUUID();
      const path = join(home, 'sessions', '2026', '10', '06', `rollout-2026-10-06T00-00-00-${id}.jsonl`);
      const reserved = (p.dynamicTools ?? []).find((t) => t?.name === 'mcp' || String(t?.name ?? '').startsWith('mcp__'));
      if (reserved) return fail(-32600, `dynamic tool name is reserved: ${reserved.name}`);
      thread = { id, path, cwd: p.cwd, dynamicTools: p.dynamicTools ?? [], lines: [], planted: projectConfig(p.cwd), ...(process.env.FAKE_CODEX_INSTRUCTIONS === 'history' && p.developerInstructions ? { developer: p.developerInstructions } : {}) };
      // `FAKE_CODEX_OFFERED`: the dynamic tools the thread was given, one JSON line of their names at each start and resume,
      // for a test to read.
      if (process.env.FAKE_CODEX_OFFERED) appendFileSync(process.env.FAKE_CODEX_OFFERED, `${JSON.stringify(thread.dynamicTools.map((t) => t.name))}\n`);
      return reply({ thread: { id, path }, approvalPolicy: p.approvalPolicy, sandbox: { type: 'readOnly' } });
    }
    case 'thread/resume': {
      unsubscribed = false;
      const path = findRollout(p.threadId);
      if (!path) return fail(-32600, `no rollout found for thread id ${p.threadId}`);
      const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
      ordinal = lines.length;
      thread = { id: p.threadId, path, cwd: p.cwd, dynamicTools: lines[0]?.payload?.dynamic_tools ?? [], lines, planted: projectConfig(p.cwd) };
      // As Codex's own: a resumed thread keeps the dynamic tools it was started with (thread/resume takes none).
      if (process.env.FAKE_CODEX_OFFERED) appendFileSync(process.env.FAKE_CODEX_OFFERED, `${JSON.stringify(thread.dynamicTools.map((t) => t.name))}\n`);
      // `FAKE_CODEX_RESUMES`: each resume's thread id, one line each, for a test to read.
      if (process.env.FAKE_CODEX_RESUMES) appendFileSync(process.env.FAKE_CODEX_RESUMES, `${p.threadId}\n`);
      const answer = { thread: { id: p.threadId, path, ...(p.excludeTurns ? {} : { turns: turnsOf(lines) }) } };
      // `FAKE_CODEX_CLIENT_RESUME_MS`: a client's resume, through the hub (the thread's id and the answer's shape alone, where
      // the harness's names its settings too), is answered that much later.
      const client = Object.keys(p).every((key) => ['threadId', 'excludeTurns', 'initialTurnsPage'].includes(key));
      const late = client ? Number(process.env.FAKE_CODEX_CLIENT_RESUME_MS ?? 0) : 0;
      return void (late ? setTimeout(() => reply(answer), late) : reply(answer));
    }
    case 'thread/unsubscribe':
      unsubscribed = true;
      return reply({ status: 'unsubscribed' });
    case 'thread/read': {
      const path = findRollout(p.threadId);
      if (!path) return fail(-32600, `no rollout found for thread id ${p.threadId}`);
      return reply({ thread: { id: p.threadId, preview: '', turns: [] } });
    }
    case 'thread/list': {
      const ids = [];
      const walk = (d) => existsSync(d) && readdirSync(d).forEach((name) => (statSync(join(d, name)).isDirectory() ? walk(join(d, name)) : /^rollout-.*-([0-9a-f-]{36})\.jsonl$/.test(name) && ids.push(/([0-9a-f-]{36})\.jsonl$/.exec(name)[1])));
      walk(join(home, 'sessions'));
      return reply({ data: [...ids, 'not-this-run'].map((id) => ({ id })), nextCursor: 'more' });
    }
    case 'thread/inject_items': {
      ensureMeta();
      for (const item of p.items ?? []) write('response_item', item);
      return reply({});
    }
    case 'turn/start': {
      if (!thread || p.threadId !== thread.id) return fail(-32600, 'unknown thread');
      // As Codex does with a message it cannot read (a lone surrogate's escape): nothing answered, nothing said.
      if (process.env.FAKE_CODEX_DEAF_START === '1') return;
      const turnId = randomUUID();
      // A turn with no input asks the model with the thread as it stands.
      const text = p.input?.length ? p.input.map((i) => i.text ?? '').join('\n') : undefined;
      active = { id: turnId, steers: [], late: [], next: [] };
      reply({ turn: { id: turnId, status: 'inProgress', items: [] } });
      return void runTurn(turnId, p.clientUserMessageId, text).catch((err) => {
        // As Codex ends a turn on an error it won't retry (a 4xx from its provider): the error, then the turn, failed.
        const message = turnErrorMessage(err);
        process.stderr.write(`turn failed: ${message}\n`);
        notify('error', { threadId: thread.id, turnId, error: { message }, willRetry: false });
        write('event_msg', { type: 'error', message });
        for (const [id, text] of active?.late ?? []) userMessage(turnId, id, text);
        write('event_msg', { type: 'task_complete', turn_id: turnId, last_agent_message: null });
        active = undefined;
        notify('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'failed', error: { message }, items: [] } });
      });
    }
    case 'turn/steer': {
      if (!active || p.expectedTurnId !== active.id || process.env.FAKE_CODEX_STEER === 'reject') return fail(-32600, 'no active turn to steer');
      const text = (p.input ?? []).map((i) => i.text ?? '').join('\n');
      if (process.env.FAKE_CODEX_STEER === 'late') active.late.push([p.clientUserMessageId, text]);
      else if (process.env.FAKE_CODEX_STEER === 'next') {
        active.next.push([p.clientUserMessageId, text]);
        active.askAgain?.();
      }
      else if (process.env.FAKE_CODEX_STEER !== 'lost') {
        userMessage(active.id, p.clientUserMessageId, text);
        active.steers.push(text);
      }
      return reply({ turnId: active.id });
    }
    case 'turn/interrupt': {
      if (!active || p.turnId !== active.id) return fail(-32600, 'no active turn to interrupt');
      active.interrupted = true;
      active.cut?.();
      if (active.proc?.pid) {
        try {
          process.kill(active.proc.pid, 'SIGKILL');
        } catch {}
      }
      return reply({});
    }
    default:
      return fail(-32601, `fake app-server: ${m.method} not supported`);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
rl.on('line', (line) => {
  if (line.trim()) void handle(JSON.parse(line));
});
rl.on('close', () => {
  if (methodLog) appendFileSync(methodLog, 'stdin closed\n');
  // The client went away mid-turn: Codex aborts the turn and says so, and its running command goes with it.
  if (active && thread) write('event_msg', { type: 'turn_aborted', turn_id: active.id, reason: 'interrupted' });
  if (active?.proc?.pid && process.env.FAKE_CODEX_LINGER !== '1') {
    try {
      process.kill(active.proc.pid, 'SIGKILL');
    } catch {}
  }
  if (process.env.FAKE_CODEX_LINGER === '1') return setInterval(() => {}, 1 << 30);
  // Any other figure: gone after that many milliseconds.
  if (process.env.FAKE_CODEX_LINGER) return setTimeout(() => process.exit(0), Number(process.env.FAKE_CODEX_LINGER));
  process.exit(0);
});
