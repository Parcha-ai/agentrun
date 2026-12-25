// The pinned OpenCode asks no package registry for anything: left to itself it installs its plugin package at every start,
// and npm's audit of that install holds its one thread for about two minutes. The registry here is a stand-in on
// loopback, which OpenCode is pointed at through the host's confinement. An `npm install` the agent runs still works.
//
// Without the pinned binary this skips; with AGENTRUN_OPENCODE_REQUIRE_BINARY=1 (CI) it fails.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { findOpenCode } from "../dist/harness-opencode/binary.js";
import { openCodeAdapter } from "../dist/harness-opencode/index.js";
import { verifyOpenCodeBinary } from "../dist/harness-opencode/verify.js";

const pinned = verifyOpenCodeBinary(findOpenCode());
const skip = pinned instanceof Error && process.env.AGENTRUN_OPENCODE_REQUIRE_BINARY !== "1" ? pinned.message : false;
const ROOT = mkdtempSync(join(tmpdir(), "agentrun-opencode-no-install-"));
after(() => rmSync(ROOT, { recursive: true, force: true }));

function answer(step, i) {
  const item = step.call
    ? { type: "function_call", id: `fc_${i}`, call_id: `call_${i}`, name: step.call, arguments: "{}", status: "completed" }
    : { type: "message", id: `msg_${i}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: step.text, annotations: [] }] };
  const response = { id: `resp_${i}`, object: "response", created_at: 1, model: "gpt-test", output: [] };
  const events = [{ type: "response.created", response: { ...response, status: "in_progress" } }];
  if (step.call) {
    events.push({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } });
    events.push({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: "{}" });
  } else {
    events.push({ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } });
    events.push({ type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
    events.push({ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: step.text });
    events.push({ type: "response.output_text.done", item_id: item.id, output_index: 0, content_index: 0, text: step.text });
  }
  events.push({ type: "response.output_item.done", output_index: 0, item });
  events.push({ type: "response.completed", response: { ...response, status: "completed", usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

/** A registry that holds one package, `tiny`, and keeps the path of every request under its own unguessable one: a program
 *  of the machine that tries each new port asks for `/`. */
async function registry(t) {
  const made = join(ROOT, "tiny");
  mkdirSync(join(made, "package"), { recursive: true });
  writeFileSync(join(made, "package", "package.json"), JSON.stringify({ name: "tiny", version: "1.0.0" }));
  execFileSync("tar", ["-czf", join(made, "tiny.tgz"), "-C", made, "package"]);
  const asked = [];
  const root = `/${randomUUID()}`;
  const server = createServer((req, res) => {
    const path = req.url.startsWith(`${root}/`) ? req.url.slice(root.length) : undefined;
    if (path) asked.push(path);
    if (path === "/tiny.tgz") return void res.end(readFileSync(join(made, "tiny.tgz")));
    res.setHeader("content-type", "application/json");
    if (path === "/tiny") return void res.end(JSON.stringify({ name: "tiny", "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": { name: "tiny", version: "1.0.0", dist: { tarball: `${url}/tiny.tgz` } } } }));
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}${root}`;
  return { url, asked };
}

const logOf = (dir) => readdirSync(dir, { recursive: true }).filter((f) => f.endsWith("opencode.log")).map((f) => readFileSync(join(dir, f), "utf8")).join("");

test("the pinned OpenCode asks no package registry for anything, with nothing cached, and an npm install the agent runs still works", { skip, timeout: 120_000 }, async (t) => {
  const { url, asked } = await registry(t);
  const sessionsDir = join(ROOT, "sessions");
  const work = mkdtempSync(join(ROOT, "work-"));
  const script = [{ call: "hands_install" }, { text: "Installed." }, { call: "hands_settled" }, { text: "Still here." }];
  let requests = 0;
  const fetch = async () => new Response(answer(script[requests] ?? { text: "spare" }, requests++), { status: 200, headers: { "content-type": "text/event-stream" } });
  // Until OpenCode's log says its own install is over: what it asks a registry for, it has asked by then.
  const settled = async () => {
    for (const end = Date.now() + 60_000; Date.now() < end; await sleep(50)) if (logOf(sessionsDir).includes("background dependency install failed")) return;
    throw new Error("OpenCode's log never said its install was over");
  };
  const before = [];
  const tool = (name, call) => ({ name, description: name, inputSchema: { type: "object", properties: {} }, replay: "safe", call });
  const tools = [
    tool("install", async () => {
      await settled();
      before.push([...asked]);
      const env = { ...process.env, npm_config_registry: url, npm_config_cache: join(ROOT, "npm-cache"), npm_config_audit: "false", npm_config_userconfig: join(ROOT, "none") };
      await promisify(execFile)("npm", ["install", "--prefix", work, "tiny"], { cwd: work, env });
      asked.length = 0;
      return { text: "done" };
    }),
    tool("settled", async () => (await settled(), { text: "done" })),
  ];
  const adapter = openCodeAdapter({
    model: "gpt-test",
    provider: { origin: "https://provider.invalid", credential: () => "provider-secret" },
    price: () => 0.001,
    sessionsDir,
    fetch,
    confine: ({ command, args }) => ({ command: "env", args: [`npm_config_registry=${url}`, command, ...args] }),
  });
  const io = { writer: await memorySessionStore().open("s"), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, cwd: work, onEvent: () => {} };
  const session = await adapter.open({ key: "s", label: "task", system: ["You install things."], tools, context: "fresh" }, io);
  await session.send("Install tiny.");
  assert.deepEqual(await session.turnEnd(), { status: "completed" });
  await session.send("And now?");
  assert.deepEqual(await session.turnEnd(), { status: "completed" });
  await session.close();

  assert.deepEqual(before, [[]], "OpenCode asked the registry for nothing in its first start");
  assert.deepEqual(asked, [], "nor in the follow-up's");
  assert.ok(existsSync(join(work, "node_modules", "tiny", "package.json")), "the agent's own npm install worked");
  assert.equal(requests, 4, "each turn's requests, and no other");
});
