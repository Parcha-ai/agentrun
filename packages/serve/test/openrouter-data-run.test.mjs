// AGENTRUN_OPENROUTER_DATA on a real server and a real run in its own process, against a stand-in OpenRouter
// (fixtures/openrouter-stand-in.mjs): the server's key is held, a key saved in the workspace is not, and a model no host
// is left for ends the run in words, asked once, with nothing booked.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { NO_HOST_WORDS } from "../dist/openrouter-data.js";

const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
const STAND_IN = new URL("./fixtures/openrouter-stand-in.mjs", import.meta.url).href;
const MODEL = "openrouter/inclusionai/ling-3.1-flash";

/** A server started by the CLI with the setting on and `keys` in its environment: its API, and what reached the stand-in. */
async function server(t, keys, stored) {
  const dir = mkdtempSync(join(tmpdir(), "openrouter-data-"));
  const token = keys.AGENTRUN_TOKEN ?? randomBytes(24).toString("hex");
  const log = join(dir, "sent.jsonl");
  const noHost = join(dir, "no-host");
  const env = { PATH: process.env.PATH, HOME: dir, AGENTRUN_BOXES: "none", AGENTRUN_TOKEN: token, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENTRUN_OPENROUTER_DATA: "no-training", NODE_OPTIONS: `--import ${STAND_IN}?dir=${encodeURIComponent(dir)}${stored ? `&store=${encodeURIComponent(stored)}` : ""}`, ...keys };
  const child = spawn(process.execPath, [CLI, "--data", join(dir, "data"), "--port", "0"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  t.after(async () => {
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    await exited;
    clearTimeout(timer);
    rmSync(dir, { recursive: true, force: true });
  });
  let out = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (out += chunk));
  for (const end = Date.now() + 60_000; !/^Open /m.test(out); await new Promise((resolve) => setTimeout(resolve, 100))) {
    assert.ok(Date.now() < end && child.exitCode === null, `the server did not start: ${out}`);
  }
  const base = /AGENTRUN_BASE_URL=(\S+)\/v2/.exec(out)[1];
  const call = async (method, path, body, headers = { authorization: `Bearer ${token}` }) => {
    const response = await fetch(`${base}/v2${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null, response };
  };
  const sent = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
  /** A run of a one-line agent, to its end. */
  const run = async (id, model = MODEL) => {
    const made = await call("POST", "/runs", { external: { source: "test", kind: "agent", id, version: 1 }, definition: { name: id, instructions: "Answer.", skills: [], tools: [], model, max_cost_usd: 0.5 }, input: { content: "Hi" } });
    assert.ok(made.status < 300, `${made.status}: ${JSON.stringify(made.body)}`);
    for (const end = Date.now() + 90_000; ; await new Promise((resolve) => setTimeout(resolve, 200))) {
      const got = (await call("GET", `/runs/${made.body.run_id ?? made.body.id}`)).body;
      if (["completed", "failed", "stopped", "cancelled", "incomplete"].includes(got.status)) return got;
      assert.ok(Date.now() < end, `still ${got.status}: ${out.slice(-3000)}`);
    }
  };
  /** What each run's process was given. */
  const given = () => readdirSync(dir).filter((name) => name.startsWith("given-")).map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")));
  const takeStore = async () => {
    child.kill("SIGUSR2");
    for (const end = Date.now() + 10_000; !existsSync(join(dir, "store-taken")); await new Promise((resolve) => setTimeout(resolve, 50))) assert.ok(Date.now() < end, "the store address was not taken");
  };
  return { base, token, call, sent, run, noHost, given, takeStore, pid: child.pid };
}

test("a run on the server's key asks only for hosts that do not train; with no host left it fails in words, asked once, nothing booked", { timeout: 240_000 }, async (t) => {
  const { sent, run, noHost, call, pid } = await server(t, { OPENROUTER_API_KEY: "not-a-secret" });
  const done = await run("held");
  assert.equal(done.status, "completed", JSON.stringify(done));
  assert.ok(sent().length > 0);
  for (const request of sent()) assert.equal(JSON.parse(request.body).provider?.data_collection, "deny", request.body);
  assert.ok(sent().some((request) => request.pid !== pid), "sent from the run's own process");

  // Booked at what the answer says it cost, not at the catalog price.
  assert.deepEqual([done.cost.usd, done.cost.basis], [0.000002, "reported"], JSON.stringify(done.cost));
  writeFileSync(noHost, "");
  const before = sent().length;
  const failed = await run("no-host");
  assert.equal(failed.status, "failed", JSON.stringify(failed));
  assert.ok(JSON.stringify(failed).includes(NO_HOST_WORDS), JSON.stringify(failed));
  assert.equal(sent().length - before, 1, "asked once");
  const usage = (await call("GET", `/runs/${failed.run_id}/usage`)).body;
  assert.deepEqual([failed.cost.usd, failed.cost.billable_usd, failed.cost.tokens.input, usage.total.usd], [0, 0, 0, 0], JSON.stringify(usage));
});

test("a run on a key saved in the workspace is that person's own: no provider field is added", { timeout: 180_000 }, async (t) => {
  const { base, token, sent, run, pid } = await server(t, {});
  const origin = new URL(base).origin;
  const opened = await fetch(`${base}/v2/setup`, { method: "POST", redirect: "manual", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", origin }, body: JSON.stringify({ password: `owner-${randomBytes(12).toString("hex")}` }) });
  const cookie = opened.headers.getSetCookie().map((line) => line.split(";")[0]).join("; ");
  const saved = await fetch(`${base}/v2/settings/tool-keys/openrouter`, { method: "PUT", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify({ values: { OPENROUTER_API_KEY: "not-a-secret" } }) });
  assert.equal(saved.status, 204, await saved.text());
  const done = await run("own");
  assert.equal(done.status, "completed", JSON.stringify(done));
  assert.ok(sent().length > 0);
  assert.ok(sent().some((request) => request.pid !== pid), "sent from the run's own process");
  for (const request of sent()) assert.equal(JSON.parse(request.body).provider, undefined, request.body);
});

const forms = (value) => [value, createHash("sha256").update(value).digest("hex"), createHash("sha256").update(value).digest("base64"), createHash("sha256").update(value).digest("base64url")];

test("a run's process is given nothing made from any other value the server holds, in its environment, arguments or pipe", { timeout: 180_000 }, async (t) => {
  const made = (what) => `made-up-${what}-${randomBytes(12).toString("hex")}`;
  const others = { AGENTRUN_TOKEN: made("token"), E2B_API_KEY: made("e2b"), DAYTONA_API_KEY: made("daytona") };
  const store = `postgres://agentrun:${made("password")}@db.invalid:5432/agentrun`;
  const key = made("openrouter");
  const { sent, run, given, takeStore, token } = await server(t, { OPENROUTER_API_KEY: key, ...others }, store);
  assert.equal(token, others.AGENTRUN_TOKEN);
  await takeStore();
  const done = await run("custody");
  assert.equal(done.status, "completed", JSON.stringify(done));
  assert.ok(sent().length > 0);
  assert.ok(given().length > 0, "a run's process was watched");
  for (const process of given()) {
    assert.match(process.pipe, /OPENROUTER_API_KEY=/);
    for (const [where, text] of Object.entries(process)) {
      for (const [name, value] of Object.entries({ ...others, AGENTRUN_STORE_URL: store })) {
        for (const form of forms(value)) assert.ok(!text.includes(form), `${name} in the ${where}`);
      }
    }
    // The server's OpenRouter key is named by its digest on the pipe alone.
    const digest = forms(key)[1];
    assert.ok(process.pipe.includes(`AGENTRUN_OPENROUTER_DATA_OWN=${digest}\0`), "the pipe names the key");
    assert.ok(!process.environment.includes(digest) && !process.arguments.includes(digest));
  }
});

test("with a provider's base address set to OpenRouter's, its key is held in a run's process as in the server", { timeout: 180_000 }, async (t) => {
  const { sent, run, noHost, pid } = await server(t, { ANTHROPIC_API_KEY: "not-a-secret", ANTHROPIC_BASE_URL: "https://openrouter.ai/api" });
  writeFileSync(noHost, "");
  const failed = await run("at-base", "anthropic/claude-sonnet-5-5");
  assert.equal(failed.status, "failed", JSON.stringify(failed));
  assert.equal(sent().length, 1);
  assert.equal(sent()[0].path, "/api/v1/messages");
  assert.notEqual(sent()[0].pid, pid);
  assert.deepEqual(JSON.parse(sent()[0].body).provider, { data_collection: "deny" });
});
