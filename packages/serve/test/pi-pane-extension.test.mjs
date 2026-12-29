// The sandbox operations of pi's tool definitions (runner/pi-pane-extension.ts), what they do with no pi around them: tell
// an image from a file's first bytes as pi's own read does, and call the runner's tool bridge, its output streamed and its
// failure thrown as a local file call's.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { bridgeCall, BRIDGE_ENV, BRIDGE_TOKEN_ENV, imageMimeType, sandboxOperations } = await import("../dist/runner/pi-pane-extension.js");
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
  await assert.rejects(bridgeCall("/read", {}, undefined, () => {}, {}), /run in no pane/, "outside a pane it refuses");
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
