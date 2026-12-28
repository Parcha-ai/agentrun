// `agentrun team run`: one map agent's run per line of a JSONL file, then one reducer run given every result as a file.
// Against a fake server in this process: a start answers its run already ended (completed, or failed for an input that
// says FAIL), so each rule is seen whole: a line with no completed run stops the reduce, a re-run under the same batch
// starts nothing it started before, --retry-failed counts its new runs before it starts them, collect hands the failed
// lines on, every line is checked before any run starts, and a concurrency 429 is waited out under the same key.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { cli, scratch } from "./support.mjs";

const SCHEMA = { type: "object", required: ["company"], properties: { company: { type: "string" }, depth: { type: "string", enum: ["quick", "deep"] } }, additionalProperties: false };

/** The fake: agents `mapper` (SCHEMA), `plain` (no input_schema) and `reducer`; every request kept. */
async function fake(t, { limitOnce = false, workMs = 0, heldByOther = false, holdLagMs = 0, rateOnce = 0, keepHeld = true, heldTurn = false } = {}) {
  // control.heldByOther may be turned on mid-test: the balance held by a run outside any batch from then on.
  const control = { heldByOther };
  const rated = new Set();
  const heldKeys = new Map();
  const runs = new Map();
  const keys = new Map();
  const files = new Map();
  const seen = { starts: [], uploads: [], requests: [] };
  let limited = !limitOnce;
  const agents = { mapper: { input_schema: SCHEMA }, plain: {}, reducer: {} };
  const token = randomBytes(16).toString("hex");
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, "http://fake");
    const path = url.pathname.replace(/^\/v2/, "");
    seen.requests.push(`${req.method} ${path}`);
    const send = (status, value, headers = {}) => res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(value));
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: { code: "unauthorized", message: "no key" } });
    let m;
    if (req.method === "GET" && path === "/runs" && url.searchParams.get("scope") === "active") {
      // The workspace's runs going: the batch's, and when the balance is held outside the batch, that run.
      const going = [...runs.values()].filter((run) => run.status === "working" || run.status === "queued");
      if (control.heldByOther) going.push({ run_id: "outside-1", agent_id: "other", status: "working" });
      return send(200, { runs: going.slice(0, Number(url.searchParams.get("limit") ?? 100)), next_cursor: null });
    }
    if (req.method === "GET" && path === "/runs") {
      const [key, value] = (url.searchParams.get("label") ?? "").split(":");
      const agent = url.searchParams.get("agent");
      const archived = url.searchParams.get("archived") === "true";
      const listed = [...runs.values()].filter((run) => run.agent_id === agent && run.labels?.[key] === value && Boolean(run.archived_at) === archived);
      // control.archiveOnList: that run is archived just after a list of the unarchived ones holds it (a race).
      if (!archived && control.archiveOnList && runs.has(control.archiveOnList)) runs.get(control.archiveOnList).archived_at = new Date().toISOString();
      return send(200, { runs: listed.map((run) => ({ ...run })), next_cursor: null });
    }
    if (req.method === "GET" && (m = path.match(/^\/agents\/([^/]+)$/))) {
      const agent = agents[decodeURIComponent(m[1])];
      return agent ? send(200, { agent_id: m[1], definition: { id: m[1], ...agent } }) : send(404, { error: { code: "not_found", message: "no such agent" } });
    }
    if (req.method === "POST" && (m = path.match(/^\/agents\/([^/]+)\/runs$/))) {
      const agentId = decodeURIComponent(m[1]);
      const key = req.headers["idempotency-key"];
      // control.gone: that agent was read, then went before its start.
      if (control.gone === agentId) {
        delete agents[agentId];
        return send(404, { error: { code: "not_found", message: "Nothing here has that id." } });
      }
      if (!limited) {
        limited = true;
        return send(429, { error: { code: "rate_limited", message: "at the limit", retryable: true, retry_after_ms: 50, details: { reason: "concurrency_limit_exceeded", in_flight: 4, limit: 4 } } });
      }
      if (keys.has(key)) return send(202, runs.get(keys.get(key)), { "idempotent-replayed": "true" });
      // Hosted keeps a held refusal under its key and gives it again to that key for good, with no replay mark.
      if (heldKeys.has(key)) {
        seen.heldReplays = (seen.heldReplays ?? 0) + 1;
        return send(402, heldKeys.get(key));
      }
      // The plan's run rate: each agent's first start is refused once, with a wait past the bound runs start waits.
      if (rateOnce && !rated.has(agentId)) {
        rated.add(agentId);
        seen.rated = (seen.rated ?? 0) + 1;
        return send(429, { error: { code: "rate_limited", message: "You've reached your free plan's limit of 5 runs per 10 minutes. Add funds to raise it.", retryable: true, retry_after_ms: rateOnce } });
      }
      // Hosted's free tier: each run holds the workspace's whole balance, so a start while one is going is refused;
      // its hold is let go holdLagMs after it ends (hosted settles the run's spend first).
      if (control.heldByOther || [...runs.values()].some((run) => run.status === "working" || Date.now() - run.endedAt < holdLagMs)) {
        seen.held = (seen.held ?? 0) + 1;
        const refusal = { error: { code: "insufficient_credits", message: "Another run in this workspace is holding $19.93 of its $19.94. It frees when that run ends, or add credits.", retryable: false, details: { reason: "quota_exceeded", held_elsewhere: true } } };
        if (keepHeld) heldKeys.set(key, refusal);
        return send(402, refusal);
      }
      const start = JSON.parse(body.toString("utf8"));
      const id = `run-${runs.size + 1}`;
      const text = JSON.stringify(start.input);
      // FAIL fails a line's first run; FAIL2 its first retry too (the line's runs so far, by its labels).
      const before = [...runs.values()].filter((run) => run.labels?.team === start.labels?.team && run.labels?.["team-line"] === start.labels?.["team-line"] && run.labels?.["team-input"] === start.labels?.["team-input"]).length;
      const fails = text.includes("FAIL") && before < (text.includes("FAIL2") ? 2 : 1);
      const ended = fails ? "failed" : "completed";
      const run = { run_id: id, agent_id: agentId, created_at: new Date(Date.now() + runs.size).toISOString(), labels: start.labels, status: workMs ? "working" : ended, ...(heldTurn ? { state: "idle" } : {}), input: start.input, file_ids: start.file_ids ?? [], result: fails ? null : { final_answer: `done ${text}` }, ...(fails ? { error: { code: "model_failed", message: "the model failed" } } : {}) };
      if (!workMs) run.endedAt = Date.now();
      if (!workMs) run.ended_at = new Date(run.endedAt).toISOString();
      runs.set(id, run);
      keys.set(key, id);
      if (workMs) setTimeout(() => ((run.status = ended), (run.endedAt = Date.now()), (run.ended_at = new Date(run.endedAt).toISOString())), workMs);
      // LOSTREAD: a run that starts and goes on, whose wait's reads are refused (422): the start is not the line's refusal.
      if (text.includes("LOSTREAD")) run.status = "working";
      seen.starts.push({ agent: agentId, key, input: start.input, file_ids: start.file_ids, labels: start.labels });
      return send(202, run);
    }
    if (req.method === "GET" && (m = path.match(/^\/runs\/([^/]+)\/timeline$/))) {
      const run = runs.get(decodeURIComponent(m[1]));
      if (!run) return send(404, { error: { code: "not_found", message: "no run" } });
      if (JSON.stringify(run.input).includes("LOSTREAD")) return send(422, { error: { code: "invalid_request", message: "this read was refused" } });
      // Long-polled: held until the run ends or the wait asked for passes.
      const until = Date.now() + Number(url.searchParams.get("wait_ms") ?? 0);
      while (run.status === "working" && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
      return send(200, { rows: [], drop: [], next_after: 1, has_more: false, final: run.status !== "working", status: run.status, state: run.state, poll_after_ms: 50 });
    }
    if (req.method === "GET" && (m = path.match(/^\/runs\/([^/]+)$/))) {
      const run = runs.get(decodeURIComponent(m[1]));
      return run ? send(200, run) : send(404, { error: { code: "not_found", message: "no run" } });
    }
    if (req.method === "POST" && path === "/files") {
      const key = req.headers["idempotency-key"];
      if (!files.has(key)) {
        files.set(key, `file-${files.size + 1}`);
        seen.uploads.push({ path: url.searchParams.get("path"), text: body.toString("utf8") });
      }
      return send(201, { file: { file_id: files.get(key), path: url.searchParams.get("path") } });
    }
    return send(404, { error: { code: "not_found", message: `${req.method} ${path}` } });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => (server.closeAllConnections(), server.close()));
  const { dir, env } = scratch("team");
  const base = `http://127.0.0.1:${server.address().port}/v2`;
  const agentrun = async (args) => {
    const out = await cli({ ...env, AGENTRUN_API_KEY: token }, ["team", "run", ...args, "--base-url", base]);
    assert.ok(!`${out.out}${out.err}`.includes(token), "the key is never printed");
    return out;
  };
  const inputs = (lines) => {
    const file = join(dir, `inputs-${Math.random().toString(16).slice(2)}.jsonl`);
    writeFileSync(file, `${lines.join("\n")}\n`);
    return file;
  };
  return { seen, runs, agentrun, inputs, control };
}

const THREE = [JSON.stringify({ company: "Acme" }), JSON.stringify({ company: "FAIL Globex" }), JSON.stringify({ company: "Initech" })];

test("one of 3 inputs fails: no upload, no reducer, exit 1 naming the line; the same --batch again starts no run", { timeout: 60_000 }, async (t) => {
  const { seen, agentrun, inputs } = await fake(t);
  const file = inputs(THREE);
  const args = ["--map", "mapper", "--inputs", file, "--reduce", "reducer", "--batch", "b1"];
  const out = await agentrun(args);
  assert.equal(out.code, 1, out.err);
  assert.equal(seen.starts.length, 3);
  assert.ok(seen.starts.every((s) => s.agent === "mapper"), "the reducer is never started");
  assert.equal(seen.uploads.length, 0, "nothing is uploaded");
  assert.match(out.err, /^Line 2: run run-2 failed/m);
  assert.match(out.err, /--batch b1/);
  const again = await agentrun(args);
  assert.equal(again.code, 1, again.err);
  assert.equal(seen.starts.length, 3, "a re-run replays each line's run: no second run");
  assert.deepEqual(seen.starts.map((s) => s.key), [1, 2, 3].map((n) => seen.starts[n - 1].key));
  assert.match(seen.starts[0].key, /^map-b1-1-[0-9a-f]{32}$/);
  assert.deepEqual(seen.starts[1].labels, { team: "b1", "team-line": "2", "team-input": seen.starts[1].key.split("-").at(-1) }, "each map run carries its batch, line and input's hash (its key's)");
});

test("every input completes: the results uploaded once in input order, the reducer started with them; --wait --json reports the batch", { timeout: 60_000 }, async (t) => {
  const { seen, agentrun, inputs } = await fake(t);
  const file = inputs([JSON.stringify({ company: "Acme" }), "", JSON.stringify({ company: "Initech", depth: "deep" })]);
  const out = await agentrun(["--map", "mapper", "--inputs", file, "--reduce", "reducer", "--batch", "b2", "--wait", "--json"]);
  assert.equal(out.code, 0, out.err);
  const printed = JSON.parse(out.out);
  assert.equal(printed.batch, "b2");
  assert.deepEqual(printed.lines.map((l) => [l.line, l.status]), [[1, "completed"], [3, "completed"]], "a blank line is no input; lines keep the file's numbers");
  assert.equal(printed.reduce.status, "completed");
  assert.equal(seen.uploads.length, 1);
  assert.equal(seen.uploads[0].path, "results.jsonl");
  const results = seen.uploads[0].text.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(results.map((r) => [r.line, r.run_id, r.status]), [[1, "run-1", "completed"], [3, "run-2", "completed"]]);
  assert.match(results[0].result.final_answer, /Acme/);
  const reduce = seen.starts.at(-1);
  assert.equal(reduce.agent, "reducer");
  assert.deepEqual(reduce.file_ids, ["file-1"]);
  assert.match(reduce.key, /^reduce-b2-[0-9a-f]{32}$/);
  assert.deepEqual(reduce.labels, { team: "b2", "team-results": reduce.key.split("-").at(-1) }, "the reducer run carries its results' hash (its key's)");
  const again = await agentrun(["--map", "mapper", "--inputs", file, "--reduce", "reducer", "--batch", "b2", "--wait", "--json"]);
  assert.equal(again.code, 0, again.err);
  assert.equal(seen.starts.length, 3, "a re-run of a finished batch starts nothing");
  assert.equal(seen.uploads.length, 1, "and uploads nothing new");
});

test("--on-item-failure collect: the failed line goes to the reducer, marked failed with its error", { timeout: 60_000 }, async (t) => {
  const { seen, agentrun, inputs } = await fake(t);
  const out = await agentrun(["--map", "mapper", "--inputs", inputs(THREE), "--reduce", "reducer", "--batch", "b3", "--on-item-failure", "collect"]);
  assert.equal(out.code, 0, out.err);
  const results = seen.uploads[0].text.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(results.map((r) => [r.line, r.status]), [[1, "completed"], [2, "failed"], [3, "completed"]]);
  assert.equal(results[1].error.code, "model_failed");
  assert.equal(seen.starts.at(-1).agent, "reducer");
  assert.match(seen.starts.at(-1).input.content, /1 of 3 lines failed/);
});

test("--retry-failed counts its new runs first, starts one for the failed line, and a re-run after it starts none", { timeout: 60_000 }, async (t) => {
  const { seen, agentrun, inputs } = await fake(t);
  const file = inputs(THREE);
  const args = ["--map", "mapper", "--inputs", file, "--reduce", "reducer", "--batch", "b4"];
  assert.equal((await agentrun(args)).code, 1);
  const retried = await agentrun([...args, "--retry-failed"]);
  assert.equal(retried.code, 0, retried.err);
  assert.match(retried.err, /--retry-failed: 1 new run \(line 2\)/);
  const retry = seen.starts.find((s) => s.key.includes("-after-"));
  assert.match(retry.key, /^map-b4-2-[0-9a-f]{32}-after-run-2$/);
  assert.equal(seen.starts.filter((s) => s.agent === "mapper").length, 4);
  const again = await agentrun([...args, "--retry-failed"]);
  assert.equal(again.code, 0, again.err);
  assert.match(again.err, /--retry-failed: 0 new runs/);
  assert.equal(seen.starts.length, 5, "the 3 lines, the retry and the reducer: nothing more");
});

test("--retry-failed after a retry that failed too: one new run keyed after that retry, then none", { timeout: 60_000 }, async (t) => {
  const { seen, agentrun, inputs } = await fake(t);
  const args = ["--map", "mapper", "--inputs", inputs([JSON.stringify({ company: "Acme" }), JSON.stringify({ company: "FAIL2 Globex" })]), "--reduce", "reducer", "--batch", "b5", "--retry-failed"];
  const first = await agentrun(args);
  assert.equal(first.code, 1, first.err);
  assert.match(first.err, /--retry-failed: 1 new run \(line 2\)/);
  const second = await agentrun(args);
  assert.equal(second.code, 0, second.err);
  assert.match(second.err, /--retry-failed: 1 new run \(line 2\)/);
  const keys = seen.starts.filter((s) => s.agent === "mapper").map((s) => s.key);
  assert.equal(keys.length, 4);
  assert.match(keys[3], /^map-b5-2-[0-9a-f]{32}-after-run-3$/, "keyed after the failed retry");
  const third = await agentrun(args);
  assert.equal(third.code, 0, third.err);
  assert.match(third.err, /--retry-failed: 0 new runs/);
  assert.equal(seen.starts.filter((s) => s.agent === "mapper").length, 4, "the retry that held is replayed, not started again");
});

test("--retry-failed after a line was edited: the edited input's runs alone are its chain", { timeout: 60_000 }, async (t) => {
  const { seen, agentrun, inputs } = await fake(t);
  const run = (company) => agentrun(["--map", "mapper", "--inputs", inputs([JSON.stringify({ company: "Acme" }), JSON.stringify({ company })]), "--reduce", "reducer", "--batch", "b14", "--retry-failed"]);
  assert.equal((await run("FAIL Globex")).code, 0, "the old text's retry completed");
  const edited = await run("FAIL Hooli");
  assert.match(edited.err, /--retry-failed: 1 new run \(line 2\)/, "the edited input failed once: one new run, counted as one");
  assert.equal(edited.code, 0, edited.err);
  const keys = seen.starts.filter((s) => s.agent === "mapper").map((s) => s.key);
  assert.match(keys.at(-1), new RegExp(`^${keys.at(-2)}-after-run-\\d+$`), "keyed after the edited input's own failed run");
});

test("--retry-failed reads archived runs too: a chain with an archived link replays the retry that completed", { timeout: 60_000 }, async (t) => {
  const { seen, runs, agentrun, inputs } = await fake(t);
  const args = ["--map", "mapper", "--inputs", inputs([JSON.stringify({ company: "Acme" }), JSON.stringify({ company: "FAIL2 Globex" })]), "--reduce", "reducer", "--batch", "b15", "--retry-failed"];
  assert.equal((await agentrun(args)).code, 1);
  assert.equal((await agentrun(args)).code, 0);
  runs.get("run-3").archived_at = new Date().toISOString();
  const before = seen.starts.filter((s) => s.agent === "mapper").length;
  const again = await agentrun(args);
  assert.equal(again.code, 0, again.err);
  assert.match(again.err, /--retry-failed: 0 new runs/);
  assert.equal(seen.starts.filter((s) => s.agent === "mapper").length, before, "nothing started");
});

test("--retry-failed: a run archived between the two reads is counted once, and its retry is replayed", { timeout: 60_000 }, async (t) => {
  const { seen, control, agentrun, inputs } = await fake(t);
  const args = ["--map", "mapper", "--inputs", inputs([JSON.stringify({ company: "Acme" }), JSON.stringify({ company: "FAIL2 Globex" })]), "--reduce", "reducer", "--batch", "b17", "--retry-failed"];
  assert.equal((await agentrun(args)).code, 1);
  assert.equal((await agentrun(args)).code, 0);
  control.archiveOnList = "run-4";
  const before = seen.starts.filter((s) => s.agent === "mapper").length;
  const again = await agentrun(args);
  assert.equal(again.code, 0, again.err);
  assert.match(again.err, /--retry-failed: 0 new runs/);
  assert.equal(seen.starts.filter((s) => s.agent === "mapper").length, before, "the completed retry is replayed: nothing started");
});

test("every bad line is named in one pass and nothing starts: JSON that does not parse, and input the map agent's form refuses", { timeout: 60_000 }, async (t) => {
  const { seen, agentrun, inputs } = await fake(t);
  const file = inputs([JSON.stringify({ company: "Acme" }), "{not json", JSON.stringify({ depth: "quick" }), JSON.stringify({ company: "X", depth: "medium" }), JSON.stringify({ company: "Y", extra: 1 }), "42", JSON.stringify({ company: 7 })]);
  const out = await agentrun(["--map", "mapper", "--inputs", file, "--reduce", "reducer"]);
  assert.equal(out.code, 2, out.err);
  assert.equal(seen.starts.length, 0, "no run started");
  for (const line of [2, 3, 4, 5, 6, 7]) assert.match(out.err, new RegExp(`^Line ${line}: `, "m"));
  assert.doesNotMatch(out.err, /^Line 1: /m);
  assert.match(out.err, /^Line 3: .*company/m);
  assert.match(out.err, /^Line 4: .*depth/m);
  assert.match(out.err, /^Line 5: .*extra/m);
  assert.match(out.err, /^6 of 7 lines of /m, "each line counted once");
});

test("a blank message is a bad line, before any run, and an empty --reduce-input is refused", { timeout: 60_000 }, async (t) => {
  const { seen, agentrun, inputs } = await fake(t);
  const out = await agentrun(["--map", "plain", "--inputs", inputs([JSON.stringify({ content: "" }), JSON.stringify("  \n "), JSON.stringify({ content: "ok" })]), "--reduce", "reducer"]);
  assert.equal(out.code, 2, out.err);
  assert.match(out.err, /^Line 1: content is empty: a run needs a message to work on/m);
  assert.match(out.err, /^Line 2: an empty string/m);
  assert.match(out.err, /2 of 3 lines of /);
  const reduceBlank = await agentrun(["--map", "plain", "--inputs", inputs([JSON.stringify("ok")]), "--reduce", "reducer", "--reduce-input", "   "]);
  assert.equal(reduceBlank.code, 2, reduceBlank.err);
  assert.match(reduceBlank.err, /--reduce-input is empty/);
  assert.equal(seen.starts.length, 0, "nothing started");
});

test("a string line is the run's content; an agent with no input form takes it; an unknown agent stops before any run", { timeout: 60_000 }, async (t) => {
  const { seen, agentrun, inputs } = await fake(t);
  const file = inputs([JSON.stringify("Summarize Acme."), JSON.stringify({ content: "Summarize Initech." })]);
  const missing = await agentrun(["--map", "plain", "--inputs", file, "--reduce", "no-such-reducer"]);
  assert.notEqual(missing.code, 0);
  assert.equal(seen.starts.length, 0, "the reducer is read first: a typo costs no map run");
  const out = await agentrun(["--map", "plain", "--inputs", file, "--reduce", "reducer", "--batch", "b6"]);
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.starts.slice(0, 2).map((s) => s.input), [{ content: "Summarize Acme." }, { content: "Summarize Initech." }]);
  const structured = await agentrun(["--map", "mapper", "--inputs", inputs([JSON.stringify("Acme")]), "--reduce", "reducer"]);
  assert.equal(structured.code, 2, "a string is content, which mapper's form does not take");
});

test("an agent gone between its read and its start is named as missing, for a map line and for the reducer, with --wait or not", { timeout: 60_000 }, async (t) => {
  const line = (agent) => new RegExp(`agentrun team run: there is no agent ${agent} on this server, so no run was started\\. \`agentrun agents list --base-url http://127\\.0\\.0\\.1:\\d+/v2\` shows the ids: give one of them instead\\.$`, "gm");
  for (const [gone, wait] of [["plain", []], ["reducer", []], ["reducer", ["--wait"]]]) {
    const { seen, agentrun, inputs, control } = await fake(t);
    control.gone = gone;
    const out = await agentrun(["--map", "plain", "--inputs", inputs([JSON.stringify("Summarize Acme.")]), "--reduce", "reducer", ...wait]);
    assert.equal(out.code, 1, out.err);
    assert.equal(out.err.match(line(gone))?.length, 1, out.err);
    assert.ok(out.err.includes("Nothing here has that id."), out.err);
    assert.equal(seen.requests.filter((one) => one === `POST /agents/${gone}/runs`).length, 1);
    assert.equal(seen.requests.filter((one) => one === `GET /agents/${gone}`).length, 2, "the command's own read, then one after the 404");
  }
});

test("a start at the concurrency limit is waited out and sent again under the same key: one run", { timeout: 60_000 }, async (t) => {
  const { seen, agentrun, inputs } = await fake(t, { limitOnce: true });
  const out = await agentrun(["--map", "mapper", "--inputs", inputs([JSON.stringify({ company: "Acme" })]), "--reduce", "reducer", "--batch", "b7"]);
  assert.equal(out.code, 0, out.err);
  assert.match(out.err, /At the concurrency limit \(4 of 4 runs in flight\)/);
  assert.equal(seen.starts.filter((s) => s.agent === "mapper").length, 1);
});

test("a workspace whose balance one run holds: the batch narrows to one at a time, and every line starts once", { timeout: 60_000 }, async (t) => {
  const { seen, agentrun, inputs } = await fake(t, { workMs: 300 });
  const out = await agentrun(["--map", "mapper", "--inputs", inputs([1, 2, 3].map((n) => JSON.stringify({ company: `Co ${n}` }))), "--reduce", "reducer", "--batch", "b8", "--concurrency", "3"]);
  assert.equal(out.code, 0, out.err);
  assert.ok(seen.held >= 2, "the starts past the first were refused while it ran");
  assert.match(out.err, /^Line \d: waits for a run of this batch to end/m);
  const mapped = seen.starts.filter((s) => s.agent === "mapper");
  assert.deepEqual(mapped.map((s) => s.labels["team-line"]).sort(), ["1", "2", "3"], "each line started once");
  assert.equal(seen.starts.at(-1).agent, "reducer");
});

test("a start refused as held with no run going goes again under a new key (the server keeps the old key's refusal), and a resume walks to its run", { timeout: 60_000 }, async (t) => {
  const { seen, agentrun, inputs } = await fake(t, { holdLagMs: 400 });
  const out = await agentrun(["--map", "mapper", "--inputs", inputs([1, 2].map((n) => JSON.stringify({ company: `Co ${n}` }))), "--reduce", "reducer", "--batch", "b10", "--concurrency", "1"]);
  assert.equal(out.code, 0, out.err);
  assert.ok(seen.held >= 1, "line 2's first start came while line 1's hold was still held");
  assert.doesNotMatch(out.err, /insufficient_credits/, "the refusal while the hold clears is not the line's");
  assert.match(out.err, /^Line 2: the workspace's balance read as held with no run going .*under a new key, map-b10-2-[0-9a-f]{32}-h1\./m);
  const mapped = seen.starts.filter((s) => s.agent === "mapper").length;
  const resumed = await agentrun(["--map", "mapper", "--inputs", inputs([1, 2].map((n) => JSON.stringify({ company: `Co ${n}` }))), "--reduce", "reducer", "--batch", "b10", "--concurrency", "1"]);
  assert.equal(resumed.code, 0, resumed.err);
  assert.equal(seen.starts.filter((s) => s.agent === "mapper").length, mapped, "the resume follows line 2's run: nothing started");
  assert.match(resumed.err, /reducer: run run-\d+ of these results is there already: shown, not started again/);
});

test("a resume after a held start, where the server kept no refusal under the first key: the line's run is followed, no second run", { timeout: 60_000 }, async (t) => {
  // Staging, 01:34Z: the first key's refusal was not given again, so a walk from it started a second paid run.
  const { seen, agentrun, inputs } = await fake(t, { holdLagMs: 400, keepHeld: false });
  const args = ["--map", "mapper", "--inputs", inputs([1, 2].map((n) => JSON.stringify({ company: `Co ${n}` }))), "--reduce", "reducer", "--batch", "b18", "--concurrency", "1"];
  assert.equal((await agentrun(args)).code, 0);
  assert.ok(seen.held >= 1);
  const starts = seen.starts.length;
  // Past the hold: the first key, never kept, would start a run now.
  await new Promise((resolve) => setTimeout(resolve, 600));
  const resumed = await agentrun(args);
  assert.equal(resumed.code, 0, resumed.err);
  assert.equal(seen.starts.length, starts, "no map run and no reducer run started again");
  assert.deepEqual(seen.starts.filter((s) => s.agent === "mapper").map((s) => s.labels["team-line"]), ["1", "2"]);
});

test("the plan's run rate: a start refused with a wait is sent again under the same key once it is out, map and reduce", { timeout: 60_000 }, async (t) => {
  // A wait past the start's bound (--timeout 1 here, 120 s without one), which runs start gives up on: the batch waits.
  const { seen, agentrun, inputs } = await fake(t, { rateOnce: 1500 });
  const out = await agentrun(["--map", "mapper", "--inputs", inputs([JSON.stringify({ company: "Acme" })]), "--reduce", "reducer", "--batch", "b11", "--wait", "--timeout", "1"]);
  assert.equal(out.code, 0, out.err);
  assert.equal(seen.rated, 2, "the map's first start and the reducer's were each refused once");
  assert.match(out.err, /^Line 1: rate_limited: You've reached your free plan's limit of 5 runs per 10 minutes\. Sending the start again in 2 s with the same key, as the server asks\.$/m);
  assert.match(out.err, /^reducer: rate_limited: /m);
  assert.deepEqual(seen.starts.map((s) => s.agent), ["mapper", "reducer"], "one run each");
});

test("a map run and a reducer run a terminal holds open after a turn are waited for to their own end", { timeout: 60_000 }, async (t) => {
  // Working and idle with the turn's answer as its result (heldTurn) until each run ends.
  const { seen, runs, agentrun, inputs } = await fake(t, { workMs: 600, heldTurn: true });
  const out = await agentrun(["--map", "mapper", "--inputs", inputs([JSON.stringify({ company: "Acme" })]), "--reduce", "reducer", "--batch", "b19", "--wait"]);
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.starts.map((s) => s.agent), ["mapper", "reducer"]);
  assert.deepEqual([...runs.values()].map((run) => run.status), ["completed", "completed"]);
  assert.equal(JSON.parse(out.out).status, "completed", "the reducer's run is printed as it ended");
});

test("collect hands on only a line's own failure: a started run whose wait's reads were refused stops the batch", { timeout: 60_000 }, async (t) => {
  const { seen, agentrun, inputs } = await fake(t);
  const out = await agentrun(["--map", "mapper", "--inputs", inputs([JSON.stringify({ company: "LOSTREAD" })]), "--reduce", "reducer", "--batch", "b12", "--on-item-failure", "collect"]);
  assert.equal(out.code, 1, out.err);
  assert.match(out.err, /^Line 1: no completed run: /m);
  assert.ok(seen.starts.every((s) => s.agent === "mapper"), "the reducer is never started");
});

test("the resume command keeps the server and every option, quoted for a shell", { timeout: 60_000 }, async (t) => {
  const { agentrun, inputs } = await fake(t);
  const out = await agentrun(["--map", "mapper", "--inputs", inputs(THREE), "--reduce", "reducer", "--batch", "b13", "--on-item-failure", "fail", "--reduce-input", "Sum it up, don't pad", "--concurrency", "2"]);
  assert.equal(out.code, 1, out.err);
  const resume = out.err.match(/To resume it: (.+)$/m)[1];
  assert.match(resume, /^agentrun team run --map mapper --inputs \S+ --reduce reducer --batch b13 --concurrency 2 --on-item-failure fail --reduce-input 'Sum it up, don'\\''t pad' --base-url http:\/\/127\.0\.0\.1:\d+\/v2$/);
});

test("a resume at concurrency 1, a later line's run still going from before: the earlier line waits for it, then starts", { timeout: 60_000 }, async (t) => {
  const { seen, runs, agentrun, inputs } = await fake(t);
  const two = JSON.stringify({ company: "Co 2" });
  // An earlier command started line 2, and its run goes on; line 1 has none.
  const before = { run_id: "run-before", agent_id: "mapper", created_at: new Date().toISOString(), status: "working", input: { company: "Co 2" }, file_ids: [], result: { final_answer: "done Co 2" }, labels: { team: "b19", "team-line": "2", "team-input": createHash("sha256").update(two).digest("hex").slice(0, 32) } };
  runs.set(before.run_id, before);
  setTimeout(() => Object.assign(before, { status: "completed", endedAt: Date.now(), ended_at: new Date().toISOString() }), 700);
  const out = await agentrun(["--map", "mapper", "--inputs", inputs([JSON.stringify({ company: "Co 1" }), two]), "--reduce", "reducer", "--batch", "b19", "--concurrency", "1"]);
  assert.equal(out.code, 0, out.err);
  assert.match(out.err, /^Line 1: waits for run run-before of this batch to end/m);
  assert.deepEqual(seen.starts.map((s) => s.labels["team-line"] ?? "reduce"), ["1", "reduce"], "line 1 started once, line 2 followed its run");
});

test("after a replayed line, a start held by a run outside the batch fails at once: no new key, no wait", { timeout: 20_000 }, async (t) => {
  const { control, agentrun, inputs } = await fake(t);
  const acme = JSON.stringify({ company: "Acme" });
  assert.equal((await agentrun(["--map", "mapper", "--inputs", inputs([acme]), "--reduce", "reducer", "--batch", "b16"])).code, 0);
  control.heldByOther = true;
  const began = Date.now();
  const out = await agentrun(["--map", "mapper", "--inputs", inputs([acme, JSON.stringify({ company: "Initech" })]), "--reduce", "reducer", "--batch", "b16", "--concurrency", "1"]);
  assert.equal(out.code, 1, out.err);
  assert.match(out.err, /^Line 2: no run: insufficient_credits: /m);
  assert.doesNotMatch(out.err, /read as held with no run going/, "a run outside the batch is going: no new key, no wait");
  assert.ok(Date.now() - began < 10_000);
});

test("a balance held by a run outside the batch: the line fails in the server's words, no wait without end", { timeout: 60_000 }, async (t) => {
  const { agentrun, inputs } = await fake(t, { heldByOther: true });
  const out = await agentrun(["--map", "mapper", "--inputs", inputs([JSON.stringify({ company: "Acme" })]), "--reduce", "reducer", "--batch", "b9"]);
  assert.equal(out.code, 1, out.err);
  assert.match(out.err, /^Line 1: no run: insufficient_credits: Another run in this workspace is holding/m);
  const collected = await agentrun(["--map", "mapper", "--inputs", inputs([JSON.stringify({ company: "Acme" })]), "--reduce", "reducer", "--batch", "b9", "--on-item-failure", "collect"]);
  assert.equal(collected.code, 1, "a start refused for the workspace is no item's failure: collect stops too");
  assert.match(collected.err, /the reducer was not started/);
});

test("team run refuses, sending nothing, a missing flag, a concurrency out of range and a bad batch id", async () => {
  const { dir, env } = scratch("team-refused");
  const file = join(dir, "in.jsonl");
  writeFileSync(file, '"x"\n');
  const agentrun = (args) => cli(env, ["team", "run", ...args, "--base-url", "http://127.0.0.1:9/v2"]);
  for (const [args, said] of [
    [["--inputs", file, "--reduce", "r"], /--map/],
    [["--map", "m", "--reduce", "r"], /--inputs/],
    [["--map", "m", "--inputs", file], /--reduce/],
    [["--map", "m", "--inputs", file, "--reduce", "r", "--concurrency", "0"], /--concurrency/],
    [["--map", "m", "--inputs", file, "--reduce", "r", "--concurrency", "17"], /--concurrency/],
    [["--map", "m", "--inputs", file, "--reduce", "r", "--batch", "../x"], /--batch/],
    [["--map", "m", "--inputs", file, "--reduce", "r", "--on-item-failure", "skip"], /--on-item-failure/],
    [["--map", "m", "--inputs", file, "--reduce", "r", "--timeout", "5"], /--timeout goes with --wait/],
  ]) {
    const out = await agentrun(args);
    assert.equal(out.code, 2, `${args.join(" ")}: ${out.err}`);
    assert.match(out.err, said);
  }
});
