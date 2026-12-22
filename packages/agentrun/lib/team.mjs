// `agentrun team run --map AGENT --inputs FILE.jsonl --reduce AGENT`: docs/cloud.md's "Fan out, then combine" with
// separate runs, as one command. One run of the map agent per line of FILE (POST /agents/{agent_id}/runs, up to
// --concurrency at once), each under an Idempotency-Key of the batch, the line's number and its text. Every run carries
// the label team:BATCH (a map run team-line:N and team-input:HASH too, the reducer's team-results:HASH), and the same
// command with the same --batch reads them first: a line with a run follows its newest one rather than starting another,
// and --retry-failed keys a failed line's new run after it. Every run is started and waited for
// as `runs start --wait` does it (cli.mjs startAndWait: a retryable refusal sent again under the same key, a concurrency
// 429 waited out on its Retry-After). Then the results go up as one file, results.jsonl (POST /files, --attach's upload),
// and one run of the reducer gets it in file_ids. --on-item-failure is the workflow map node's onItemFailure: `fail`, the
// default, starts no reduce while any line has no completed run; `collect` hands the failed lines to the reducer, marked
// failed. Every line is read and checked against the map agent's input form before any run starts. No server API of its
// own: a team the server runs waits for swarms.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { backoff, pause, waitRun } from "./follow.mjs";

/** Exits: 0 the reducer's run started (completed, with --wait); 1 a line has no completed run (fail), a line could not
 *  be followed, or the reducer's run failed; 2 refused before any run (a flag, a line, an agent); 8 a line's run, or the
 *  reducer's with --wait, waits on a person. A refusal of the server's is its own exit code (runs start's). */
const REFUSED = 2;
const PERSON_EXIT = 8;
const MAX_LINES = 10_000;
const MAX_CONCURRENCY = 16;
const DEFAULT_CONCURRENCY = 4;
const BATCH = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RESULTS = "results.jsonl";
const ON_ITEM_FAILURE = ["fail", "collect"];
const PERSON = new Set(["input_required", "paused"]);
const ENDED_BADLY = new Set(["failed", "cancelled"]);
/** The refusals of a start that are its line's: the server refused the input itself. */
const LINE_REFUSED = new Set([400, 422]);
/** The labels every run of a batch carries: the batch's id, and a map run's line (GET /runs?label=team:BATCH lists them). */
const TEAM_LABEL = "team";
const LINE_LABEL = "team-line";
/** A map run's input, by its hash (the key's): a line edited under the same batch is a new input, with its own runs. */
const INPUT_LABEL = "team-input";
/** A reducer run's results file, by its hash: the same results find the same reducer run. */
const RESULTS_LABEL = "team-results";
/** Runs in the order they started. */
const byStart = (a, b) => String(a.created_at).localeCompare(String(b.created_at));
/** The most runs of a batch --retry-failed reads: every line's first run and up to 4 retries of each. */
const MAX_LISTED = MAX_LINES * 5;
const sha = (text) => createHash("sha256").update(text).digest("hex");

/** The map run's Idempotency-Key for line `n` of batch `batch`: the docs script's shape. */
const inputHash = (text) => sha(text).slice(0, 32);
export const mapKey = (batch, n, text) => `map-${batch}-${n}-${inputHash(text)}`;

/** The lines of a JSONL file: `{ lines, bad }`. Each line that is not blank is one run's `input`: a JSON object as
 *  given, or a JSON string as `{content}`. Line numbers are the file's own (a blank line keeps its number). */
export function linesOf(text) {
  const lines = [];
  const bad = [];
  text.split("\n").forEach((raw, i) => {
    const line = raw.replace(/\r$/, "");
    if (!line.trim()) return;
    const n = i + 1;
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      return void bad.push({ n, why: "not JSON" });
    }
    if (typeof value === "string") return value.trim() ? void lines.push({ n, text: line, input: { content: value } }) : void bad.push({ n, why: "an empty string" });
    if (value === null || typeof value !== "object" || Array.isArray(value)) return void bad.push({ n, why: "neither a JSON object (the run's input) nor a string (its content)" });
    lines.push({ n, text: line, input: value });
  });
  return { lines, bad };
}

/** The JSON type of a value, as a schema's `type` names it. */
const typeOf = (value) => (value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value);
const takes = (type, value) => (Array.isArray(type) ? type : [type]).some((one) => one === typeOf(value) || (one === "number" && typeof value === "number"));

/** What an agent's input form (its `input_schema`, else `{content: string}`) plainly refuses in `input`, in words: a
 *  required field missing, a field of the wrong type or out of its enum, one it does not name when it takes no others,
 *  and the server's rule for `content` (required when the form has no field of its own, else content or one of them).
 *  Only what is plain at the top level: the server checks the whole schema at the start, and a line it refuses then
 *  counts as a failed line. */
export function inputMisses(input, schema) {
  const form = schema !== null && typeof schema === "object" && !Array.isArray(schema) ? schema : { type: "object", required: ["content"], properties: { content: { type: "string" } } };
  const properties = form.properties !== null && typeof form.properties === "object" ? form.properties : {};
  const own = Object.keys(properties).filter((name) => name !== "content");
  const misses = [];
  const required = Array.isArray(form.required) ? form.required : [];
  for (const name of required) if (input[name] === undefined) misses.push(`${name} is required`);
  if (!own.length && input.content === undefined && !required.includes("content")) misses.push("content is required");
  if (own.length && !required.length && input.content === undefined && !own.some((name) => input[name] !== undefined)) misses.push(`it gives none of content, ${own.join(", ")}`);
  if (input.content !== undefined && typeof input.content !== "string") misses.push("content is text");
  // The server's blank-input rule (serve validate.ts blankInputIssue): content blank and no other field given.
  if (typeof input.content === "string" && input.content.trim() === "" && !Object.entries(input).some(([name, value]) => name !== "content" && value !== undefined)) misses.push("content is empty: a run needs a message to work on");
  for (const [name, value] of Object.entries(input)) {
    const field = properties[name];
    if (field === undefined) {
      if (form.additionalProperties === false && name !== "content") misses.push(`${name} is not a field of this agent's input`);
      continue;
    }
    if (field === null || typeof field !== "object") continue;
    if (field.type !== undefined && !takes(field.type, value)) misses.push(`${name} is ${Array.isArray(field.type) ? field.type.join(" or ") : field.type}, not ${typeOf(value)}`);
    else if (Array.isArray(field.enum) && !field.enum.some((one) => JSON.stringify(one) === JSON.stringify(value))) misses.push(`${name} is one of ${field.enum.map((one) => JSON.stringify(one)).join(", ")}`);
  }
  return misses;
}

/** An agent's input form, from its read: an agentic definition's input_schema, or a workflow's input schema. */
function formOf(agent) {
  const definition = agent?.definition ?? agent;
  if (definition?.input_schema) return definition.input_schema;
  const workflow = definition?.workflow;
  const id = workflow?.input?.schemaId;
  if (workflow && typeof workflow === "object") return typeof id === "string" ? workflow.schemas?.[id] : undefined;
  return undefined;
}

/** `items` through `work`, at most `n` at once, each answer in its item's place. `work(item, others)` answering
 *  `{ again: true }` puts its item back first in line and its worker stops: one fewer at once, for good. It does so
 *  only while `others()` (another item at work), so one worker always remains; an item put back after every other
 *  worker stopped is taken up by a new round of the workers left. */
async function pool(items, n, work) {
  const out = new Array(items.length);
  const queue = items.map((_, i) => i);
  let width = Math.min(n, items.length);
  let busy = 0;
  while (queue.length) {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(width, queue.length)) }, async () => {
      while (queue.length) {
        const i = queue.shift();
        busy++;
        const got = await work(items[i], () => busy > 1);
        busy--;
        if (got?.again) {
          queue.unshift(i);
          width = Math.max(1, width - 1);
          return;
        }
        out[i] = got;
      }
    }));
  }
  return out;
}

/** A client whose run is kept (`print`), whose refusal is kept beside its words, and whose words are held until
 *  `flush` writes them to stderr under `prefix`: a start put back (pool's `again`) says only that it waits. */
/** Whether a refused answer is a start's (POST /agents/{id}/runs), not a later read of the run it started. */
function startRefusal(response) {
  try {
    return /\/agents\/[^/]+\/runs$/.test(new URL(response.url).pathname);
  } catch {
    return false;
  }
}

function lineClient(cli, target, io, prefix) {
  const kept = { said: "", run: undefined, refusal: undefined };
  const stderr = { isTTY: false, write: (text) => ((kept.said += String(text)), true) };
  const base = cli.clientOf(target, { stdin: io.stdin, stdout: io.stdout, stderr });
  // Only the start's own refusal is kept: a refused read of a run that was started says nothing of the line's input.
  const refused = (response, bytes) => {
    if (startRefusal(response)) {
      try {
        kept.refusal = { status: response.status, error: JSON.parse(bytes.toString("utf8"))?.error };
      } catch {
        kept.refusal = { status: response.status };
      }
    }
    return base.refused(response, bytes);
  };
  const flush = () => kept.said && io.stderr.write(kept.said.replace(/^(?=.)/gm, prefix));
  return { client: { ...base, refused, print: (value) => (kept.run = value) }, kept, flush };
}

/** A start refused because the workspace's balance is held by runs going on (hosted's 402 insufficient_credits with
 *  `details.held_elsewhere`: "it frees when that run ends"): the workspace holds no more runs at once. */
const heldElsewhere = (refusal) => refusal?.status === 402 && refusal.error?.details?.held_elsewhere === true;
/** The key of a start's try after `n` refusals as held. The server keeps a refused start's answer under its key and
 *  may give it again to that key for good (hosted does, at times, and marks no replay), so a start refused as held
 *  goes again under a new key: `<key>-h<n>`. A later run of the command finds the run by the batch's labels, not by
 *  walking the keys again: a key once refused may start a run when sent later. */
export const heldKey = (key, n) => (n ? `${key}-h${n}` : key);
/** How many times a start refused as held while no run is going is sent again, under a new key each time, before that
 *  refusal is the start's: the backoff between them comes to about 3.5 minutes. */
const MAX_HELD_TRIES = 12;

/** The runs going in the workspace (GET /runs?scope=active, one page of 100): a list, or undefined when unread. */
async function going(cli, target, io) {
  const read = await call(cli, target, io, "GET", "/runs?scope=active&limit=100");
  return read.refused || !Array.isArray(read.answer?.runs) ? undefined : read.answer.runs;
}

/** A start refused as held (heldElsewhere) with none of the batch's workers' runs going: `{ wait, why }` to send it
 *  again, under the next key, or undefined when the refusal is the start's. By the runs going in the workspace:
 *  - one outside the batch (no team:<held.batch> label), or none read: the refusal is the start's;
 *  - the batch's own only (a run an earlier command started, followed by a line not yet taken up): wait for it to end,
 *    as long as it takes, then the next key;
 *  - none: the refusal is one the server kept under the key, or a hold not yet let go: the next key, at most
 *    MAX_HELD_TRIES times. */
async function heldAgain(cli, target, io, held) {
  const runs = await going(cli, target, io);
  if (runs === undefined || runs.some((run) => run.labels?.[TEAM_LABEL] !== held.batch)) return undefined;
  if (runs.length) {
    held.ours = (held.ours ?? 0) + 1;
    const wait = backoff(held.ours);
    return { wait, why: `waits for run ${runs[0].run_id} of this batch to end: it holds the workspace's balance; sending the start again in ${wait / 1000} s under a new key, ${heldKey(held.key, held.n)}.` };
  }
  if (held.idle >= MAX_HELD_TRIES) return undefined;
  held.idle++;
  const wait = backoff(held.idle);
  return { wait, why: `the workspace's balance read as held with no run going (an answer the server kept for that key, or a hold not yet let go); sending the start again in ${wait / 1000} s under a new key, ${heldKey(held.key, held.n)}.` };
}

/** A start refused at the plan's run rate (a 429 that is not the concurrency limit, whose run's end would free it):
 *  `{ wait, why }` with the server's retry_after_ms, which can be minutes, past the bound `runs start` waits a start
 *  for; the same key, as the server keeps no such refusal. Undefined for any other refusal. A concurrency 429 within
 *  that bound startAndWait waits out itself. */
function rateWait(refusal, tries) {
  const hint = refusal?.error?.retry_after_ms;
  if (!(refusal?.status === 429 && Number.isFinite(hint) && hint > 0)) return undefined;
  const wait = backoff(tries, hint);
  const said = String(refusal.error.message ?? "").split(/(?<=\.) /)[0];
  return { wait, why: `${refusal.error.code ?? "429"}${said ? `: ${said}` : ""} Sending the start again in ${Math.round(wait / 1000)} s with the same key, as the server asks.` };
}

/** The reducer's client: its words go to `io` as they come, but those of a start refused as held or at the run rate are
 *  kept in `kept.said` (the start may go again) with the refusal in `kept.refusal`. */
function reduceClient(cli, target, io) {
  const kept = { said: "", refusal: undefined, muted: false };
  const stderr = { isTTY: io.stderr.isTTY, write: (text) => (kept.muted ? ((kept.said += String(text)), true) : io.stderr.write(text)) };
  const base = cli.clientOf(target, { stdin: io.stdin, stdout: io.stdout, stderr });
  const refused = (response, bytes) => {
    if (startRefusal(response)) {
      let error;
      try {
        error = JSON.parse(bytes.toString("utf8"))?.error;
      } catch {}
      kept.refusal = { status: response.status, error };
      kept.muted = heldElsewhere(kept.refusal) || rateWait(kept.refusal, 1) !== undefined;
    }
    return base.refused(response, bytes);
  };
  return { client: { ...base, refused }, kept };
}

/** One start of `agent` with `body` under `key` (heldKey's, after `held.n` refusals as held), waited for as `runs start
 *  --wait` waits: `{ code, run, said, refusal, key }`. Refused as held, the key is spent (held.n goes up): `{ again: true }`
 *  while `others()` says another of the batch's runs is going (pool sends it again once one ends), else heldAgain's
 *  wait. Refused at the run rate, rateWait's. Any other refusal is the line's. */
async function startOne(cli, target, io, agent, body, key, timeout, prefix, others, held = { n: 0, idle: 0 }) {
  held.key = key;
  for (let tries = 1; ; tries++) {
    const req = { method: "POST", path: `/agents/${encodeURIComponent(agent)}/runs`, headers: { "Idempotency-Key": heldKey(key, held.n) }, body: JSON.stringify(body), type: "application/json" };
    const { client, kept, flush } = lineClient(cli, target, io, prefix);
    try {
      const code = await cli.startAndWait(client, req, agent, timeout, { turnEnd: false });
      let again = rateWait(kept.refusal, tries);
      if (heldElsewhere(kept.refusal)) {
        held.n++;
        if (others?.()) {
          io.stderr.write(`${prefix}waits for a run of this batch to end: the workspace's balance is held by the runs going on, so it holds no more at once (--max-cost-usd sets each run's cap, which lets more fit).\n`);
          return { again: true };
        }
        again = await heldAgain(cli, target, io, held);
        // The refusal is the start's: it is the spent key's, not the next one's.
        if (!again) held.n--;
      }
      if (again) {
        io.stderr.write(`${prefix}${again.why}\n`);
        await pause(again.wait);
        continue;
      }
      flush();
      return { code, run: kept.run, said: kept.said, refusal: kept.refusal, key: req.headers["Idempotency-Key"] };
    } catch (error) {
      flush();
      io.stderr.write(`${prefix}${error.message}\n`);
      return { code: error.code ?? 1, said: `${kept.said}${error.message}`, lost: true, key: req.headers["Idempotency-Key"] };
    }
  }
}

/** A run of the batch that is there already, followed as `runs wait` follows it (waitRun): `{ code, run, said }`. */
async function followOne(cli, target, io, runId, timeout, prefix) {
  const { client, kept, flush } = lineClient(cli, target, io, prefix);
  try {
    const code = await waitRun(client, runId, timeout, undefined, undefined, { turnEnd: false });
    flush();
    return { code, run: kept.run, said: kept.said };
  } catch (error) {
    flush();
    io.stderr.write(`${prefix}${error.message}\n`);
    return { code: error.code ?? 1, said: `${kept.said}${error.message}`, lost: true };
  }
}

/** One request whose refusal is kept, not printed: `{ answer }` or `{ refused: { status, code, message } }`. */
async function call(cli, target, io, method, path, headers = {}, body) {
  let refused;
  const client = {
    ...cli.clientOf(target, io),
    refused: (response, bytes) => {
      let error;
      try {
        error = JSON.parse(bytes.toString("utf8"))?.error;
      } catch {}
      refused = { status: response.status, code: error?.code ?? `http_${response.status}`, message: error?.message ?? `HTTP ${response.status}` };
      return 1;
    },
  };
  const got = await cli.request(client, { method, path, headers, ...(body === undefined ? {} : { body: JSON.stringify(body), type: "application/json" }) });
  if (got.code !== undefined) return { refused };
  try {
    return { answer: JSON.parse(got.bytes.toString("utf8")) };
  } catch {
    return { answer: undefined };
  }
}

/** The map agent's runs that carry the batch's label, every page, archived ones too (GET /runs lists those only with
 *  archived=true): a retry chain needs every link to rebuild its keys. `{ runs }`, or `{ refused }` (a page refused, or
 *  more runs than MAX_LISTED). */
async function batchRuns(cli, target, io, agent, batch) {
  const runs = [];
  const seen = new Set();
  for (const archived of ["false", "true"]) {
    let cursor;
    do {
      const query = new URLSearchParams({ agent, label: `${TEAM_LABEL}:${batch}`, archived, limit: "100", ...(cursor ? { cursor } : {}) });
      const read = await call(cli, target, io, "GET", `/runs?${query}`);
      if (read.refused) return { refused: read.refused };
      // A run archived between the two reads is listed by both: once only, or it would read as its own retry.
      for (const run of Array.isArray(read.answer?.runs) ? read.answer.runs : []) if (!seen.has(run.run_id)) seen.add(run.run_id), runs.push(run);
      cursor = typeof read.answer?.next_cursor === "string" && read.answer.next_cursor ? read.answer.next_cursor : undefined;
    } while (cursor && runs.length < MAX_LISTED);
    // Past MAX_LISTED a line's newest run may be on a page not read: refused, never a plan made from part of the list.
    if (cursor) return { refused: { code: "too_many_runs", message: `the batch has more than ${MAX_LISTED} runs; give the failed lines a new --batch` } };
  }
  return { runs };
}

/** A line's outcome in words, for the stop and the summary. */
/** One word for a POSIX shell: as it is when it needs no quote, else single-quoted. */
const shellWord = (word) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`);
/** The command that resumes the batch: this one, its --batch given, every option and the server it was sent to kept
 *  (--retry-failed left out; the stop line adds it when it applies). */
function resumeOf(values, batch) {
  const words = ["agentrun", "team", "run"];
  for (const name of ["map", "inputs", "reduce"]) words.push(`--${name}`, values[name]);
  words.push("--batch", batch);
  for (const name of ["concurrency", "on-item-failure", "max-cost-usd", "reduce-input", "wait", "timeout", "json", "base-url", "data"]) {
    if (values[name] === undefined || values[name] === false) continue;
    words.push(`--${name}`, ...(values[name] === true ? [] : [values[name]]));
  }
  return words.map(shellWord).join(" ");
}

function outcomeWords(row) {
  if (row.run) {
    const error = row.run.error ? `: ${row.run.error.code ?? ""}${row.run.error.message ? ` ${row.run.error.message}` : ""}`.trimEnd() : "";
    return PERSON.has(row.run.status) ? `run ${row.run.run_id} waits on a person` : `run ${row.run.run_id} ${row.run.status}${error}`;
  }
  const error = row.refusal?.error;
  if (error?.code || error?.message) return `no run: ${[error.code, error.message].filter(Boolean).join(": ")}`;
  // No refusal of the start: it may have started a run whose wait was lost; the CLI's last words say which.
  const said = row.said.trim().split("\n").filter(Boolean).at(-1) ?? `exit ${row.code}`;
  return `no completed run: ${said}`;
}

const HELP = [
  ["--map AGENT_ID", "the agent each line runs"],
  ["--inputs FILE", "a JSONL file: each line one run's input, a JSON object as given or a JSON string as {content}; blank lines skipped"],
  ["--reduce AGENT_ID", "the agent that combines them: one run, given results.jsonl (one {line, run_id, status, result} per line, in order) in file_ids"],
  ["--batch ID", "the batch's id (default: new, printed first); the same command with the same --batch replays the runs it started, never a second. Its runs carry the label team:ID (agentrun runs list --label team:ID)"],
  ["--concurrency N", `map runs at once, 1 to ${MAX_CONCURRENCY} (default ${DEFAULT_CONCURRENCY}); a start over the workspace's run limit waits for a slot`],
  ["--on-item-failure fail|collect", "as a workflow map node's: fail (default) starts no reduce while a line has no completed run; collect gives the reducer the failed lines too (a run that failed or was cancelled, an input the server refused), marked failed; a start refused for the workspace stops both"],
  ["--retry-failed", "a line whose run failed or was cancelled gets one new run (counted and printed before any starts); without it a re-run replays the failed run"],
  ["--max-cost-usd USD", "each run's spend cap, the map's and the reducer's (default: the agent's or the server's). On a workspace whose runs each hold its balance, a cap lets more run at once"],
  ["--reduce-input TEXT", "the reducer run's content (default: says where the results are)"],
  ["--wait", "wait for the reducer's run as runs start --wait does: exit 0 completed, 1 failed, 8 waits on a person"],
  ["--timeout SECONDS", "with --wait: each run's wait, the map's and the reducer's (runs go on past it)"],
  ["--json", "print the batch as JSON: its id, each line's run and status, the results file and the reducer's run"],
  ["Cost", "every line is a paid run of the map agent, and the reduce one of the reducer; --retry-failed pays for each new run. A re-run under the same --batch replays, at no cost, the runs it started"],
];

export const TEAM_RUN = {
  command: ["team", "run"],
  pathParams: [],
  summary: "Run one agent once per line of a JSONL file, then one reducer agent over all their results (map, then reduce)",
  route: "POST /agents/{agent_id}/runs per line, POST /files, then POST /agents/{agent_id}/runs for the reducer",
  help: HELP,
  options: { map: { type: "string" }, inputs: { type: "string" }, reduce: { type: "string" }, batch: { type: "string" }, concurrency: { type: "string" }, "on-item-failure": { type: "string" }, "retry-failed": { type: "boolean" }, "max-cost-usd": { type: "string" }, "reduce-input": { type: "string" }, wait: { type: "boolean" }, timeout: { type: "string" }, json: { type: "boolean" } },
  async run({ values, env, io, cli }) {
    for (const name of ["map", "inputs", "reduce"]) if (!values[name]) throw cli.fail(REFUSED, `team run needs --${name}: ${HELP.find(([flag]) => flag.startsWith(`--${name} `))[1]}.`);
    const concurrency = values.concurrency === undefined ? DEFAULT_CONCURRENCY : Number(values.concurrency);
    if (!(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= MAX_CONCURRENCY)) throw cli.fail(REFUSED, `--concurrency ${values.concurrency}: a whole number from 1 to ${MAX_CONCURRENCY}.`);
    const batch = values.batch ?? randomBytes(8).toString("hex");
    if (!BATCH.test(batch)) throw cli.fail(REFUSED, `--batch ${batch}: 1 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit.`);
    const onItemFailure = values["on-item-failure"] ?? "fail";
    if (!ON_ITEM_FAILURE.includes(onItemFailure)) throw cli.fail(REFUSED, `--on-item-failure ${onItemFailure}: fail or collect, as a workflow map node's onItemFailure.`);
    if (values.timeout !== undefined && !values.wait) throw cli.fail(REFUSED, "--timeout goes with --wait.");
    const cap = values["max-cost-usd"] === undefined ? undefined : Number(values["max-cost-usd"]);
    if (cap !== undefined && !(Number.isFinite(cap) && cap > 0)) throw cli.fail(REFUSED, `--max-cost-usd ${values["max-cost-usd"]}: each run's cap is dollars above 0.`);
    const capped = cap === undefined ? {} : { max_cost_usd: cap };
    const seconds = values.timeout === undefined ? undefined : Number(values.timeout);
    if (seconds !== undefined && !(Number.isFinite(seconds) && seconds > 0)) throw cli.fail(REFUSED, `--timeout ${values.timeout}: seconds above 0.`);
    const timeout = seconds === undefined ? undefined : seconds * 1000;
    let text;
    try {
      text = readFileSync(values.inputs, "utf8");
    } catch (error) {
      throw cli.fail(REFUSED, `--inputs ${values.inputs} cannot be read (${error.code ?? error.message}).`);
    }
    const { lines, bad } = linesOf(text);
    if (!lines.length && !bad.length) throw cli.fail(REFUSED, `--inputs ${values.inputs} has no lines.`);
    if (lines.length + bad.length > MAX_LINES) throw cli.fail(REFUSED, `--inputs ${values.inputs} has ${lines.length + bad.length} lines; a batch takes at most ${MAX_LINES}.`);

    const target = cli.targetOf(values, env);
    // Both agents read before any run: one that is not there, or a line the map agent's form refuses, costs no run.
    const agents = {};
    for (const role of ["map", "reduce"]) {
      const read = await call(cli, target, io, "GET", `/agents/${encodeURIComponent(values[role])}`);
      if (read.refused) throw cli.fail(read.refused.status === 404 ? REFUSED : 1, `--${role} ${values[role]}: ${read.refused.code}: ${read.refused.message.replace(/\.$/, "")}. No run was started.`);
      agents[role] = read.answer;
    }
    const total = lines.length + bad.length;
    const form = formOf(agents.map);
    for (const line of lines) {
      const misses = inputMisses(line.input, form);
      if (misses.length) bad.push({ n: line.n, why: `${misses.join("; ")} (agent ${values.map}'s input form)` });
    }
    if (bad.length) {
      for (const one of bad.sort((a, b) => a.n - b.n)) io.stderr.write(`Line ${one.n}: ${one.why}.\n`);
      throw cli.fail(REFUSED, `${bad.length} of ${total} lines of ${values.inputs} can't be a run's input; no run was started.`);
    }
    const reduceContent = values["reduce-input"];
    if (reduceContent !== undefined && reduceContent.trim() === "") throw cli.fail(REFUSED, "--reduce-input is empty: the reducer's run needs a message to work on. No run was started.");
    const reduceForm = formOf(agents.reduce);
    const reduceMisses = inputMisses({ content: reduceContent ?? "x" }, reduceForm);
    if (reduceMisses.length) throw cli.fail(REFUSED, `--reduce ${values.reduce}: its input form does not take a run of content alone (${reduceMisses.join("; ")}). No run was started.`);
    const again = resumeOf(values, batch);
    io.stderr.write(`Batch ${batch}: ${lines.length} line${lines.length === 1 ? "" : "s"} on ${values.map}, ${concurrency} at a time. Its runs carry the label ${TEAM_LABEL}:${batch}. To resume it: ${again}\n`);
    const keyOf = (line) => mapKey(batch, line.n, line.text);
    const mapBody = (line) => ({ input: line.input, ...capped, labels: { [TEAM_LABEL]: batch, [LINE_LABEL]: String(line.n), [INPUT_LABEL]: inputHash(line.text) } });
    // Each start's refusals as held so far (startOne), by its first key: a start put back keeps its count.
    const helds = new Map();
    const heldOf = (key) => helds.get(key) ?? helds.set(key, { n: 0, idle: 0, batch }).get(key);
    // The batch's runs so far, by its label, archived ones too, read before any start. A line with a run of its input
    // follows the newest one and starts none, whatever key started it: the server need not give a key's refusal again,
    // so a key once refused may start a run later, and only the runs themselves say which line has one.
    const listed = await batchRuns(cli, target, io, values.map, batch);
    if (listed.refused) throw cli.fail(1, `GET /runs (label ${TEAM_LABEL}:${batch}): ${listed.refused.code}: ${listed.refused.message}. No run was started.`);
    const newestOf = (line) => listed.runs.filter((run) => run.labels?.[LINE_LABEL] === String(line.n) && run.labels?.[INPUT_LABEL] === inputHash(line.text)).sort(byStart).at(-1);
    const mapLine = async (line, key, others) => {
      const got = await startOne(cli, target, io, values.map, mapBody(line), key, timeout, `Line ${line.n}: `, others, heldOf(key));
      return got.again ? got : { line, ...got };
    };
    let rows = await pool(lines, concurrency, async (line, others) => {
      const newest = newestOf(line);
      return newest ? { line, key: null, ...(await followOne(cli, target, io, newest.run_id, timeout, `Line ${line.n}: `)) } : mapLine(line, keyOf(line), others);
    });

    if (values["retry-failed"]) {
      // A line whose newest run failed or was cancelled: one new run, keyed after that run.
      const failed = rows.filter((row) => ENDED_BADLY.has(row.run?.status));
      io.stderr.write(`--retry-failed: ${failed.length} new run${failed.length === 1 ? "" : "s"}${failed.length ? ` (line${failed.length === 1 ? "" : "s"} ${failed.map((row) => row.line.n).join(", ")})` : ""}, each a paid run of ${values.map}.\n`);
      const retried = await pool(failed, concurrency, (row, others) => mapLine(row.line, `${keyOf(row.line)}-after-${row.run.run_id}`, others));
      const byLine = new Map(retried.map((row) => [row.line.n, row]));
      rows = rows.map((row) => byLine.get(row.line.n) ?? row);
    }

    const completed = (row) => row.run?.status === "completed" && row.code === 0;
    // A failed item: its run failed or was cancelled, or the server refused its start for the line's own input (400, 422).
    // A start refused for the workspace (401, 402, 403, 429, ...) is no item's failure: collect stops on it as fail does.
    const failedItem = (row) => !row.lost && (ENDED_BADLY.has(row.run?.status) || (row.run === undefined && LINE_REFUSED.has(row.refusal?.status)));
    const stops = rows.filter((row) => !completed(row) && !(onItemFailure === "collect" && failedItem(row)));
    const summary = rows.map((row) => ({ line: row.line.n, key: row.key, run_id: row.run?.run_id ?? null, status: row.run?.status ?? "not started", ...(completed(row) ? {} : { error: outcomeWords(row) }) }));
    if (stops.length) {
      for (const row of stops) io.stderr.write(`Line ${row.line.n}: ${outcomeWords(row)}.\n`);
      const person = stops.every((row) => PERSON.has(row.run?.status));
      io.stderr.write(`${stops.length} of ${rows.length} lines have no completed run, so the reducer was not started${onItemFailure === "fail" ? " (--on-item-failure fail)" : ""}. ${person ? "Answer them, then run" : "Run"} it again to resume: ${again}${!person && stops.some((row) => ENDED_BADLY.has(row.run?.status)) ? " --retry-failed (a new paid run for each failed line)" : ""}\n`);
      if (values.json) io.stdout.write(`${JSON.stringify({ batch, map: values.map, reduce_agent: values.reduce, on_item_failure: onItemFailure, lines: summary, reduce: null }, null, 2)}\n`);
      return person ? PERSON_EXIT : 1;
    }

    // The results, in input order: a completed line's result, a collected failed line's error.
    const results = rows.map((row) => (completed(row)
      ? { line: row.line.n, run_id: row.run.run_id, status: "completed", result: row.run.result ?? null }
      : { line: row.line.n, run_id: row.run?.run_id ?? null, status: row.run?.status ?? "not started", error: row.run?.error ?? { message: outcomeWords(row) } }));
    const bytes = Buffer.from(`${results.map((one) => JSON.stringify(one)).join("\n")}\n`);
    const failedCount = results.filter((one) => one.status !== "completed").length;
    const up = await cli.uploaded(cli.clientOf(target, io), RESULTS, bytes, `team-${batch}`);
    if (up.code !== undefined) return io.stderr.write(`The results were not uploaded, so the reducer was not started. Run it again to resume: ${again}\n`), up.code;
    if (up.id === undefined) return io.stderr.write("The server's answer to the results' upload names no file_id; the reducer was not started.\n"), 1;
    const content = reduceContent ?? `Combine the results in inputs/${RESULTS}: one JSON line per input, in input order, each {line, run_id, status, result}.${failedCount ? ` ${failedCount} of ${results.length} lines failed: those have status ${"failed"} (or cancelled, or not started) and an error in place of a result.` : ""}`;
    const resultsHash = sha(bytes).slice(0, 32);
    const body = { input: { content }, file_ids: [up.id], ...capped, labels: { [TEAM_LABEL]: batch, [RESULTS_LABEL]: resultsHash } };
    const reduceKey = `reduce-${batch}-${resultsHash}`;
    // A reducer run of these results there already is followed (with --wait) or shown, never started again.
    const reduceListed = await batchRuns(cli, target, io, values.reduce, batch);
    if (reduceListed.refused) return io.stderr.write(`GET /runs (label ${TEAM_LABEL}:${batch}): ${reduceListed.refused.code}: ${reduceListed.refused.message}. The reducer was not started; run it again to resume: ${again}\n`), 1;
    const reduced = reduceListed.runs.filter((one) => one.labels?.[RESULTS_LABEL] === resultsHash).sort(byStart).at(-1);
    io.stderr.write(`Every line has its run${failedCount ? ` (${failedCount} failed, collected)` : ""}; results uploaded as ${RESULTS} (${up.id}); starting ${values.reduce}.\n`);
    // The reducer's start, or its run with --wait, printed as runs start prints it; with --json, kept for the summary.
    let out = "";
    let run;
    const reduceIo = values.json ? { stdin: io.stdin, stdout: { isTTY: false, write: (text) => ((out += String(text)), true) }, stderr: io.stderr } : io;
    let code;
    const held = { n: 0, idle: 0, key: reduceKey, batch };
    const print = values.json && values.wait ? { print: (value) => (run = value) } : {};
    if (reduced) {
      io.stderr.write(`${values.reduce}: run ${reduced.run_id} of these results is there already: ${values.wait ? "followed" : "shown"}, not started again.\n`);
      const client = { ...cli.clientOf(target, reduceIo), ...print };
      if (values.wait) code = await waitRun(client, reduced.run_id, timeout, undefined, undefined, { turnEnd: false });
      else {
        const read = await call(cli, target, io, "GET", `/runs/${encodeURIComponent(reduced.run_id)}`);
        if (read.refused) io.stderr.write(`GET /runs/${reduced.run_id}: ${read.refused.code}: ${read.refused.message}\n`);
        else client.print(read.answer);
        code = read.refused ? 1 : 0;
      }
    }
    for (let tries = 1; !reduced; tries++) {
      const req = { method: "POST", path: `/agents/${encodeURIComponent(values.reduce)}/runs`, headers: { "Idempotency-Key": heldKey(reduceKey, held.n) }, body: JSON.stringify(body), type: "application/json" };
      const { client, kept } = reduceClient(cli, target, reduceIo);
      code = values.wait ? await cli.startAndWait({ ...client, ...print }, req, values.reduce, timeout, { turnEnd: false }) : await cli.keyedStart(client, req);
      let again = rateWait(kept.refusal, tries);
      if (heldElsewhere(kept.refusal)) {
        held.n++;
        again = await heldAgain(cli, target, io, held);
      }
      if (!again) {
        if (kept.said) io.stderr.write(kept.said);
        break;
      }
      out = "";
      io.stderr.write(`${values.reduce}: ${again.why}\n`);
      await pause(again.wait);
    }
    if (!values.json) return code;
    let reduce = run ?? null;
    if (!values.wait) {
      try {
        reduce = JSON.parse(out);
      } catch {}
    }
    io.stdout.write(`${JSON.stringify({ batch, map: values.map, reduce_agent: values.reduce, on_item_failure: onItemFailure, lines: summary, results_file_id: up.id, reduce }, null, 2)}\n`);
    return code;
  },
};
