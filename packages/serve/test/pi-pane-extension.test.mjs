// The pi pane's extension (runner/pi-pane-extension.ts), what it does with no pi around it: tell an image from a file's
// first bytes as pi's own read does, and call the runner's tool bridge, its output streamed and its failure thrown as a
// local file call's.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { default: piPane, bookedAnswer, bridgeCall, BRIDGE_ENV, BRIDGE_TOKEN_ENV, distinctOptions, imageMimeType, keptIn, NOT_KEPT, ownSessionFile, sandboxOperations, spillPaths, statedCostOf, usageOfEvent } = await import("../dist/runner/pi-pane-extension.js");
// pi's own check (its utils/mime.js, which its package does not export), read beside its entry.
const { detectSupportedImageMimeType } = await import(new URL("./utils/mime.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);

const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const ascii = (text) => [...text].map((c) => c.charCodeAt(0));
const chunk = (type, length) => [...u32(length), ...ascii(type), ...Array(length).fill(0), 0, 0, 0, 0];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

test("an image is told from a file's first bytes as pi's own read tells it: JPEG, PNG but not an animated one, GIF, WebP, BMP; anything else is text", () => {
  const cases = {
    jpeg: [0xff, 0xd8, 0xff, 0xe0, 0, 16],
    "jpeg-ls": [0xff, 0xd8, 0xff, 0xf7, 0, 16],
    png: [...PNG, ...chunk("IHDR", 13), ...chunk("IDAT", 4)],
    apng: [...PNG, ...chunk("IHDR", 13), ...chunk("acTL", 8), ...chunk("IDAT", 4)],
    "png-acTL-after-IDAT": [...PNG, ...chunk("IHDR", 13), ...chunk("IDAT", 4), ...chunk("acTL", 8)],
    "png-no-IHDR": [...PNG, ...chunk("IDAT", 13)],
    "png-short": [...PNG, 0, 0],
    gif87: ascii("GIF87a......"),
    gif89: ascii("GIF89a......"),
    webp: [...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBPVP8 ")],
    "riff-not-webp": [...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WAVEfmt ")],
    "bmp-header-only": [...ascii("BM"), ...Array(12).fill(0), 40, 0, 0, 0, ...Array(10).fill(0)],
    bmp: [...ascii("BM"), 0, 0, 0, 0, 0, 0, 0, 0, 54, 0, 0, 0, 40, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 24, 0, 0, 0],
    "bmp-core": [...ascii("BM"), 0, 0, 0, 0, 0, 0, 0, 0, 26, 0, 0, 0, 12, 0, 0, 0, 1, 0, 1, 0, 1, 0, 8, 0],
    "bmp-bad-depth": [...ascii("BM"), 0, 0, 0, 0, 0, 0, 0, 0, 54, 0, 0, 0, 40, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 7, 0, 0, 0],
    "bm-text": ascii("BM is a band name, and this is text."),
    text: ascii("hello, world\n"),
    empty: [],
  };
  for (const [name, bytes] of Object.entries(cases)) {
    const head = Buffer.from(bytes);
    assert.equal(imageMimeType(head), detectSupportedImageMimeType(head), name);
  }
  assert.equal(imageMimeType(Buffer.from(cases.png)), "image/png", "the PNG case is an image to both");
  assert.equal(imageMimeType(Buffer.from(cases.apng)), null, "the animated PNG case is none to both");
  assert.equal(imageMimeType(Buffer.from(cases.bmp)), "image/bmp", "the BMP case is an image to both");
  assert.equal(imageMimeType(Buffer.from(cases["bmp-core"])), "image/bmp", "an OS/2 BMP header too");
});

/** A stand-in bridge: each POST's path, bearer and body kept; its answer `answer(path, body)`'s lines. */
async function bridge(t, answer) {
  const asked = [];
  const server = createServer(async (req, res) => {
    // Only the bridge's POSTs are kept: a GET of another process's (a probe of new loopback listeners) is not one.
    if (req.method !== "POST") return void res.writeHead(404).end();
    let text = "";
    for await (const part of req) text += part;
    const body = JSON.parse(text);
    asked.push({ path: req.url, bearer: req.headers.authorization, body });
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    for (const line of answer(req.url, body)) res.write(`${JSON.stringify(line)}\n`);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pi-bridge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "token"), "the-token\n");
  return { asked, env: { [BRIDGE_ENV]: `http://127.0.0.1:${server.address().port}`, [BRIDGE_TOKEN_ENV]: join(dir, "token") } };
}

test("a bridge call sends the token its file holds, streams each piece of output as it comes, and answers its last line's value; a failure is thrown with its words and its code", async (t) => {
  const b64 = (text) => Buffer.from(text).toString("base64");
  const { asked, env } = await bridge(t, (path) =>
    path === "/read" ? [{ output: b64("one\n") }, { output: b64("two\n") }, { done: {} }]
    : path === "/exec" ? [{ output: b64("x") }, { done: { exitCode: 3 } }]
    : [{ failed: "ENOENT: no such file or directory, open '/workspace/none'", code: "ENOENT" }]);
  const parts = [];
  assert.deepEqual(await bridgeCall("/read", { path: "/workspace/a" }, undefined, (data) => parts.push(data.toString()), env), {});
  assert.deepEqual(parts, ["one\n", "two\n"]);
  assert.deepEqual(await bridgeCall("/exec", { command: "x", cwd: "/workspace" }, undefined, () => {}, env), { exitCode: 3 });
  await assert.rejects(bridgeCall("/probe", { path: "/workspace/none" }, undefined, () => {}, env), (error) => error.code === "ENOENT" && /no such file/.test(error.message));
  assert.deepEqual(asked.map((one) => [one.path, one.bearer]), [["/read", "Bearer the-token"], ["/exec", "Bearer the-token"], ["/probe", "Bearer the-token"]]);
  await assert.rejects(bridgeCall("/read", {}, undefined, () => {}, {}), /runs in no pane/, "outside a pane it refuses");
});

test("a tool call's operations probe a path once, whatever pi asks of it (access, then the image check), and a write asks again", async (t) => {
  const head = Buffer.from([...PNG, ...chunk("IHDR", 13), ...chunk("IDAT", 4)]);
  const { asked, env } = await bridge(t, (path, body) =>
    path === "/probe" ? [{ done: { readable: true, writable: body.path !== "/workspace/ro", head: head.toString("base64") } }] : [{ done: {} }]);
  const saved = { ...process.env };
  t.after(() => {
    for (const name of [BRIDGE_ENV, BRIDGE_TOKEN_ENV]) if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
  });
  Object.assign(process.env, env);
  const ops = sandboxOperations(undefined, "rw");
  await ops.access("/workspace/a.png");
  assert.equal(await ops.detectImageMimeType("/workspace/a.png"), "image/png");
  assert.equal(asked.filter((one) => one.path === "/probe").length, 1, "one probe for both");
  await ops.writeFile("/workspace/a.png", "text now");
  assert.deepEqual(asked.at(-1), { path: "/write", bearer: "Bearer the-token", body: { path: "/workspace/a.png", content: "text now" } });
  await ops.access("/workspace/a.png");
  assert.equal(asked.filter((one) => one.path === "/probe").length, 2, "a write's path is probed again");
  await assert.rejects(ops.access("/workspace/ro"), (error) => error.code === "EACCES", "an edit's file must be writable");
  await sandboxOperations(undefined, "r").access("/workspace/ro");
});

test("a switch goes only to a session file of the pane's own: a regular .jsonl whose real path is in its folder; a link, a file elsewhere, a climb out or one not there is refused", (t) => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pi-own-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessions = join(root, "sessions");
  const outside = join(root, "outside");
  mkdirSync(sessions);
  mkdirSync(outside);
  writeFileSync(join(sessions, "a.jsonl"), "{}\n");
  writeFileSync(join(sessions, "a.txt"), "{}\n");
  writeFileSync(join(outside, "secret.jsonl"), "{}\n");
  symlinkSync(join(outside, "secret.jsonl"), join(sessions, "link-out.jsonl"));
  symlinkSync(join(sessions, "a.jsonl"), join(sessions, "link-in.jsonl"));
  symlinkSync(outside, join(sessions, "sub"));
  // The pane's folder reached through a link of its own still holds its sessions.
  symlinkSync(sessions, join(root, "sessions-link"));

  assert.equal(ownSessionFile(join(sessions, "a.jsonl"), sessions), true);
  assert.equal(ownSessionFile(join(root, "sessions-link", "a.jsonl"), sessions), true);
  assert.equal(ownSessionFile(join(sessions, "a.jsonl"), join(root, "sessions-link")), true);
  for (const file of [
    join(outside, "secret.jsonl"),
    join(sessions, "link-out.jsonl"),
    join(sessions, "link-in.jsonl"),
    join(sessions, "sub", "secret.jsonl"),
    join(sessions, "..", "outside", "secret.jsonl"),
    join(sessions, "a.txt"),
    join(sessions, "gone.jsonl"),
    sessions,
    "/proc/self/environ",
    undefined,
    42,
  ]) assert.equal(ownSessionFile(file, sessions), false, String(file));

  // The extension's own hook: a new session goes ahead; a resume only to one of the pane's.
  const on = {};
  piPane({ registerTool() {}, registerCommand() {}, on: (name, handler) => void (on[name] = handler) });
  const ctx = { sessionManager: { getSessionDir: () => sessions } };
  const guard = on.session_before_switch;
  assert.equal(guard({ type: "session_before_switch", reason: "new" }, ctx), undefined);
  assert.equal(guard({ type: "session_before_switch", reason: "resume", targetSessionFile: join(sessions, "a.jsonl") }, ctx), undefined);
  assert.deepEqual(guard({ type: "session_before_switch", reason: "resume", targetSessionFile: join(sessions, "link-out.jsonl") }, ctx), { cancel: true });
  assert.deepEqual(guard({ type: "session_before_switch", reason: "resume", targetSessionFile: join(outside, "secret.jsonl") }, ctx), { cancel: true });
  assert.deepEqual(guard({ type: "session_before_switch", reason: "resume" }, ctx), { cancel: true });
});

test("pi's output files named in a result are each kept once and swapped for the sandbox's path, or for NOT_KEPT when the sandbox could not take one; a path elsewhere, or a result naming none, is left as it is", async () => {
  const dir = "/data/claims/c1/tmp";
  const bashFile = `${dir}/pi-bash-0123456789abcdef.log`;
  const mcpFile = `${dir}/pi-mcp-fedcba9876543210.txt`;
  const elsewhere = "/tmp/pi-bash-0000000000000000.log";
  assert.deepEqual(spillPaths(`Full output: ${bashFile}] and ${bashFile}, ${mcpFile}; ${elsewhere}`, dir), [bashFile, mcpFile]);
  const asked = [];
  const keep = async (from) => (asked.push(from), from === bashFile ? "/tmp/pi-bash-0123456789abcdef.log" : undefined);
  const result = { content: [{ type: "text", text: `[Full output: ${bashFile}]` }, { type: "text", text: `cut: ${mcpFile}` }], details: { fullOutputPath: bashFile } };
  assert.deepEqual(await keptIn(result, keep, dir), {
    content: [{ type: "text", text: "[Full output: /tmp/pi-bash-0123456789abcdef.log]" }, { type: "text", text: `cut: ${NOT_KEPT}` }],
    details: { fullOutputPath: "/tmp/pi-bash-0123456789abcdef.log" },
  });
  assert.deepEqual(asked, [bashFile, mcpFile]);
  assert.equal(await keptIn({ content: [{ type: "text", text: elsewhere }] }, keep, dir), undefined);
});

test("a pick's options are told apart: /tree's same prompt twice goes to the one picked, not the first; a repeat gets its count after it, past a line that already reads so", async () => {
  assert.deepEqual(distinctOptions(["* go", "  a", "* go", "* go"]), ["* go", "  a", "* go (2)", "* go (3)"]);
  assert.deepEqual(distinctOptions(["x", "x (2)", "x"]), ["x", "x (2)", "x (3)"], "a line that reads as a count already keeps it");
  assert.deepEqual(distinctOptions([]), []);

  const commands = {};
  piPane({ registerTool() {}, registerCommand: (name, command) => void (commands[name] = command), on() {} });
  const user = (id, text, children = []) => ({ entry: { id, type: "message", message: { role: "user", content: text } }, children });
  // "continue" twice on the branch: the pick of the second goes to the second.
  const tree = [user("m1", "start", [user("m2", "continue", [user("m3", "continue")])])];
  let asked;
  const went = [];
  const ctx = (answer) => ({
    sessionManager: { getBranch: () => [{ id: "m1" }, { id: "m2" }, { id: "m3" }], getTree: () => tree },
    ui: { select: async (_title, options) => ((asked = options), answer(options)), notify() {} },
    navigateTree: async (id) => void went.push(id),
  });
  await commands.tree.handler("", ctx((options) => options[2]));
  assert.deepEqual(asked, ["* start", "* continue", "* continue (2)"]);
  assert.deepEqual(went, ["m3"], "the second continue, as picked");
  await commands.tree.handler("", ctx((options) => options[1]));
  assert.deepEqual(went, ["m3", "m2"], "and the first, as picked");
  await commands.tree.handler("", ctx(() => undefined));
  assert.deepEqual(went, ["m3", "m2"], "a pick called off goes nowhere");
});

// An answer's stated cost, read as the run's model proxy books it: the same usage gives the same figure, or none, to both,
// so pi's footer says what the run booked.
test("an answer's stated cost is the figure the run's model proxy books from the same usage, or none where it books none", async () => {
  const { usageCostOf } = await import("@parcha/agentrun-kernel/testing");
  const usages = [
    { input_tokens: 10, output_tokens: 2, cost: 0.007 },
    { prompt_tokens: 10, completion_tokens: 2, cost: 0.007, is_byok: false },
    { cost: 0.001, is_byok: true, cost_details: { upstream_inference_cost: 0.006 } },
    { cost: 0.001, is_byok: true, cost_details: { upstream_inference_cost: null, upstream_inference_prompt_cost: 0.002, upstream_inference_completions_cost: 0.004 } },
    { cost: 0.001, is_byok: true, cost_details: { upstream_inference_prompt_cost: 0.002 } },
    { cost: 0.001, is_byok: true },
    { cost: 0 },
    { cost: -1 },
    { cost: "0.007" },
    { cost: 5000 },
    { input_tokens: 10, output_tokens: 2 },
  ];
  for (const usage of usages) {
    const stream = `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage })}\n\n`;
    assert.equal(statedCostOf(usage), usageCostOf(stream), JSON.stringify(usage));
  }
  assert.equal(statedCostOf({ cost: 0.001, is_byok: true, cost_details: { upstream_inference_cost: 0.006 } }), 0.007);
  assert.equal(statedCostOf(undefined), undefined);
});

test("a provider stream event's usage: a Messages event's, a Chat Completions chunk's, a Responses event's response's; none elsewhere", () => {
  assert.deepEqual(usageOfEvent({ type: "message_delta", usage: { output_tokens: 2, cost: 0.1 } }), { output_tokens: 2, cost: 0.1 });
  assert.deepEqual(usageOfEvent({ type: "message_start", message: { usage: { input_tokens: 3 } } }), { input_tokens: 3 });
  assert.deepEqual(usageOfEvent({ choices: [], usage: { prompt_tokens: 3, cost: 0.2 } }), { prompt_tokens: 3, cost: 0.2 });
  assert.deepEqual(usageOfEvent({ type: "response.completed", response: { usage: { input_tokens: 4 } } }), { input_tokens: 4 });
  for (const data of [undefined, null, "data", { choices: [{ delta: {} }] }, { usage: null }]) assert.equal(usageOfEvent(data), undefined, JSON.stringify(data));
});

test("an answer takes the booked figure as its cost where its provider stated one; a stopped one, another role, or none stated stays as pi priced it", () => {
  const priced = { role: "assistant", stopReason: "stop", usage: { input: 4000, output: 300, cost: { input: 0.001, output: 0.0003, cacheRead: 0, cacheWrite: 0, total: 0.0013 } } };
  const booked = bookedAnswer(priced, 0.007);
  assert.equal(booked.usage.cost.total, 0.007);
  assert.equal(booked.usage.cost.totalFromProvider, true);
  assert.equal(booked.usage.input, 4000, "its tokens as they were");
  assert.equal(priced.usage.cost.total, 0.0013, "the answer given is not changed");
  assert.equal(bookedAnswer(priced, undefined), undefined, "none stated: as pi priced it");
  assert.equal(bookedAnswer({ ...priced, stopReason: "aborted" }, 0.007), undefined, "stopped: the run books it by what it can have streamed");
  assert.equal(bookedAnswer({ ...priced, role: "user" }, 0.007), undefined);
  assert.equal(bookedAnswer({ ...priced, usage: { ...priced.usage, cost: { ...priced.usage.cost, total: 0.007 } } }, 0.007), undefined, "already the figure");
});
