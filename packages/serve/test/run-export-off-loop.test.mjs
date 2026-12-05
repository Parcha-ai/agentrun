// A run's export never holds the server's event loop: GET /v2/runs/{id}/export cut and read back a large run's bundle on
// the server's own thread, and the scrubber yields to nothing, so one export held every request for up to 58 s. The bundle is now made in the export worker
// (export-pool.ts). A scrub past its time budget answers 413 export_too_large (the run is too large to export, every time),
// not a 500; and an export that fails closed names what threw (its class, never its words) in its log line.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { test } from "node:test";
import { ApiError } from "../dist/errors.js";
import { ExportFailed, exportBundle } from "../dist/run-export.js";
import { server } from "./custody-support.mjs";
import { follow } from "./support.mjs";

/** A GET of /v2`path` with the server's token: its status, its body, and how long it took. */
function get(s, path) {
  const start = performance.now();
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: s.port, method: "GET", path: `/v2${path}`, agent: false, headers: { authorization: `Bearer ${s.token}` } }, (res) => {
      const parts = [];
      res.on("data", (chunk) => parts.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(parts).toString("utf8"), ms: performance.now() - start }));
    });
    req.once("error", reject).end();
  });
}

async function uploaded(s, path, text) {
  const bytes = Buffer.from(text);
  const made = await s.api("POST", "/files", { path, size_bytes: bytes.length, content_type: "text/plain" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const sent = await new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: s.port, method: "PUT", path: made.body.upload.url, agent: false, headers: { authorization: `Bearer ${s.token}`, "content-type": "application/octet-stream" } }, (res) => res.resume().on("end", () => resolve(res.statusCode)));
    req.once("error", reject).end(bytes);
  });
  assert.equal(sent, 200);
  return made.body.file?.file_id ?? made.body.file_id;
}

/** `bytes` of log-like text: paths, values and addresses the scrubber reads every rule over. */
function logText(bytes) {
  let text = "";
  while (text.length < bytes) text += `step ${randomBytes(4).toString("hex")}: wrote /srv/app/${randomBytes(3).toString("hex")}.yaml value=${randomBytes(8).toString("hex")} for qa@example.zz\n`;
  return text.slice(0, bytes);
}

test("an export of a large run holds the server's loop for no more than a moment, and a health check answers while it runs", { timeout: 240_000 }, async (t) => {
  const s = await server(t, { agentTools: [] });
  const files = [];
  for (let i = 0; i < 5; i++) files.push(await uploaded(s, `log-${i}.txt`, logText(250_000)));
  const gate = join(s.data, "..", `gate-${randomBytes(4).toString("hex")}`);
  writeFileSync(gate, "");
  const started = await s.api("POST", "/agents/alpha/runs", { input: { content: `Read the logs. Hold, then echo, until ${gate}.` }, file_ids: files });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await follow(s.api, runId, ["completed", "failed"], { deadlineMs: 60_000 });

  // One export first: the worker is made, and what the export reads of the store is warm.
  assert.equal((await get(s, `/runs/${runId}/export`)).status, 200);

  const delay = monitorEventLoopDelay({ resolution: 5 });
  delay.enable();
  const start = performance.now();
  let done = false;
  const exported = get(s, `/runs/${runId}/export`).finally(() => (done = true));
  const health = [];
  while (!done) {
    health.push(await get(s, "/health"));
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const answer = await exported;
  const exportMs = performance.now() - start;
  delay.disable();
  const heldMs = delay.max / 1e6;

  assert.equal(answer.status, 200, answer.text.slice(0, 300));
  assert.ok(exportMs > 300, `the export took ${Math.round(exportMs)} ms: long enough to hold the loop if it ran on it`);
  assert.ok(heldMs < 250, `the longest hold of the loop was ${Math.round(heldMs)} ms of a ${Math.round(exportMs)} ms export`);
  const carried = JSON.parse(answer.text).files.map((file) => file.path);
  for (let i = 0; i < 5; i++) assert.ok(carried.some((path) => path.endsWith(`log-${i}.txt`)), `log-${i}.txt is carried (${carried.join(", ")})`);
  const slowest = Math.max(...health.map((one) => one.ms));
  t.diagnostic(`export ${Math.round(exportMs)} ms; longest loop hold ${Math.round(heldMs)} ms; ${health.length} health checks, slowest ${Math.round(slowest)} ms`);
  assert.ok(health.every((one) => one.status === 200), "every health check answered 200");
  assert.ok(slowest < 500, `the slowest of ${health.length} health checks during the export took ${Math.round(slowest)} ms`);
});

/** An agentic run's export input with `files` text files (none read until the export carries them). */
function input(files, extra = {}) {
  return {
    runId: "run-budget",
    agent: { name: "alpha" },
    view: { kind: "agentic", status: "completed", title: "Read the logs" },
    rows: [{ kind: "message", text: "Read the logs." }],
    graph: null,
    files: files.map((text, i) => ({ path: `log-${i}.txt`, size: Buffer.byteLength(text), read: async () => Buffer.from(text) })),
    filesTruncated: false,
    held: [],
    restore: [],
    version: "test",
    ...extra,
  };
}

test("a scrub past its time budget refuses the export as too large (413 export_too_large), not a 500", async () => {
  const refused = await exportBundle(input([logText(200_000)], { budgetMs: 0 })).then(() => undefined, (error) => error);
  assert.ok(refused instanceof ApiError, `refused with an ApiError, not ${refused?.name}: ${refused?.message}`);
  assert.equal(refused.code, "export_too_large");
  assert.equal(refused.status, 413);
  assert.match(refused.message, /time budget/);
});

test("an export that fails closed names what threw by its class, never its words", async () => {
  const secret = `sk-proj-${randomBytes(24).toString("hex")}`;
  const scrub = async () => {
    throw new RangeError(`the text was ${secret}`);
  };
  const failed = await exportBundle(input([], { scrub })).then(() => undefined, (error) => error);
  assert.ok(failed instanceof ExportFailed, `failed closed, not ${failed?.name}`);
  assert.match(failed.message, /a scrub threw \(RangeError\)/);
  assert.ok(!failed.message.includes(secret), "the error's words stay out");
});

test("a cut pass the real scrubber fails names why: the final check's words, or a thrown error's class alone", async () => {
  const { scrub } = await import("../dist/secret-cut.js");
  const held = `held${randomBytes(12).toString("hex")}`;
  // A held value split by a NUL: the cut pass can't cut it in place, and the final check still reads it (secret-scrub's).
  const split = `printed ${held.slice(0, 8)}\u0000${held.slice(8)} end`;
  const failed = await exportBundle(input([], { rows: [{ kind: "message", text: split }], held: [held] })).then(() => undefined, (error) => error);
  assert.ok(failed instanceof ExportFailed, `failed closed, not ${failed?.name}`);
  assert.equal(failed.message, "the export failed closed: a scrub failed (Error: scrub: the cut text is not clean)");
  assert.ok(!failed.message.includes(held.slice(8)));
  const answered = await scrub(split, { mode: "cut", held: [held] });
  assert.deepEqual(answered, { ok: false, counts: {}, why: "Error: scrub: the cut text is not clean" });
});

test("the export worker answers a bundle as exportBundle does, and its refusals as the same errors", async () => {
  const { exportOffLoop } = await import("../dist/export-pool.js");
  const one = input([logText(20_000), "PGPASSWORD=hunter2hunter2 psql -h db\n"], { held: ["hunter2hunter2"] });
  const inline = await exportBundle(one);
  const { files, ...rest } = one;
  const offLoop = await exportOffLoop({ ...rest, files });
  assert.deepEqual(offLoop, inline, "the same body and digest");
  assert.ok(!offLoop.body.includes("hunter2hunter2"));

  // A call's context crosses too: an env command's output is a dump, and the value it printed is held on the second pass.
  const token = `tok${randomBytes(12).toString("hex")}`;
  const dumped = input([`the deploy used ${token} again\n`], {
    rows: [{ kind: "tool_result", tool_use_id: "tu_1", tool_status: "ok", tool_result_preview: `HOME=/root\nDEPLOY_TOKEN=${token}\n`, summary: "Bash: ok" }, { kind: "message", text: `It printed ${token}.` }],
    contexts: new Map([["tu_1", { command: "env" }]]),
  });
  const dumpedInline = await exportBundle(dumped);
  assert.deepEqual(await exportOffLoop(dumped), dumpedInline, "the same bundle with a call's context");
  assert.ok(!dumpedInline.body.includes(token), "the dumped value is cut everywhere");

  const refused = await exportOffLoop({ ...input([logText(200_000)]), budgetMs: 0 }).then(() => undefined, (error) => error);
  assert.ok(refused instanceof ApiError, `refused with an ApiError, not ${refused?.name}`);
  assert.equal(refused.code, "export_too_large");

  const restoreUnknown = await exportOffLoop({ ...input([]), restore: ["c_0123456789abcdef"] }).then(() => undefined, (error) => error);
  assert.ok(restoreUnknown instanceof ApiError);
  assert.equal(restoreUnknown.code, "bad_request");
});
