import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { crc32, deflateSync } from "node:zlib";
import { mintSecret, verify } from "../dist/standard-webhooks.js";
import { bindTools } from "../dist/workspace/run-tools.js";
import { agent, follow, scratch, serve, withEnv } from "./support.mjs";

function chunk(type, bytes) {
  const part = Buffer.alloc(12 + bytes.length);
  part.writeUInt32BE(bytes.length);
  part.write(type, 4);
  bytes.copy(part, 8);
  part.writeUInt32BE(crc32(part.subarray(4, -4)), part.length - 4);
  return part;
}

// A single gray pixel. Variable padding lets the queue tests vary byte pressure independently of count.
function png(padding = 0) {
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.from("00000001000000010800000000", "hex")),
    chunk("teSt", Buffer.alloc(padding)),
    chunk("IDAT", deflateSync(Buffer.from([0, 123]))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const pixel = png();
const image = (bytes = pixel) => ({ mimeType: "image/png", data: bytes.toString("base64") });
const env = { AGENTRUN_RUN_IMAGE_GUARD: "shadow" };
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function receiver(t, status = 202) {
  const secret = mintSecret();
  const got = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    got.push({ headers: req.headers, url: req.url, method: req.method, body: Buffer.concat(chunks) });
    if (status) res.writeHead(status, { location: "/unexpected" }).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  return { got, launchHook: { url: "http://127.0.0.1:" + server.address().port + "/hooks/launch-hook?private=query", secret } };
}

function checkPost({ headers, url, method, body }, secret, runId, tool, expected = pixel) {
  assert.equal(url, "/hooks/run-image");
  assert.equal(method, "POST");
  assert.equal(headers["content-type"], "application/octet-stream");
  assert.equal(verify(secret, headers, body, Date.now()), undefined);
  const split = body.indexOf(10);
  assert.ok(split > 0);
  assert.deepEqual(JSON.parse(body.subarray(0, split).toString()), {
    kind: "run_image", event_id: headers["webhook-id"], run_id: runId, tool,
    mime_type: "image/png", size_bytes: expected.length, sha256: sha(expected),
  });
  assert.deepEqual(body.subarray(split + 1), expected);
}

for (const child of [false, true]) {
  test("a real upload read sends a signed image with the " + (child ? "child's host" : "local runner") + " binding the run", { timeout: 90000 }, async t => {
    withEnv(t, { ...env, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
    const { launchHook, got } = await receiver(t);
    const faux = join(await scratch(t), "reader.mjs");
    await writeFile(faux, [
      "export default function reply(context, faux) {",
      "  if (context.messages.at(-1)?.role === 'toolResult') return faux.message('Done.');",
      "  return faux.message(faux.toolCall('read', { path: 'inputs/media/pixel.png' }), { stopReason: 'toolUse' });",
      "}",
    ].join("\n"));
    const { baseUrl, token, api } = await serve(t, { launchHook, faux, ...(child ? { childRuns: {} } : {}) });
    const upload = await fetch(baseUrl + "/files?path=media%2Fpixel.png", {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "image/png" }, body: pixel,
    });
    const { file } = await upload.json();
    assert.ok(file);
    assert.equal((await api("POST", "/agents", agent("reader", { tools: ["read"] }))).status, 201);
    const run = await api("POST", "/agents/reader/runs", { input: { content: "Read the pixel." }, file_ids: [file.file_id] });
    assert.equal(run.status, 202);
    const { rows } = await follow(api, run.body.run_id, ["completed"], { deadlineMs: 60000 });
    assert.equal(rows.find(r => r.kind === "tool_result")?.tool_status, "success");
    await t.waitFor(() => assert.ok(got.length > 0), { timeout: 2000 });
    assert.equal(got.length, 1);
    checkPost(got[0], launchHook.secret, run.body.run_id, "read");
  });
}

// The only fake is the registry boundary. Tool calls go through the same binding as the session.
function call(observer, name, images) {
  const registry = {
    list: () => [{ name, parameters: {}, description: "", replaySafe: true }],
    invoke: async () => ({ text: "ok", images, structured: { x: 1 } }),
  };
  const [tool] = bindTools({ hands: {}, names: [], surface: "tools" }, registry, [name], { writes: true, runImages: observer });
  return tool.call({}, { callId: "call", signal: new AbortController().signal });
}

async function beside(t, status = 202) {
  const { got, launchHook } = await receiver(t, status);
  const { data } = await serve(t, { launchHook, runner: false });
  const { runImagesFor } = await import("../dist/run-images.js");
  const logs = [];
  const deps = { data, env, log: line => logs.push(line) };
  return { got, secret: launchHook.secret, logs, deps, observer: (id = "run", signal) => runImagesFor(deps, id, signal) };
}

test("a silent receiver cannot delay a screenshot or change its result, and queued blocks are snapshots", async t => {
  const { got, secret, observer } = await beside(t, 0);
  const stop = new AbortController();
  t.after(() => stop.abort());
  const images = [image(), image(png(7))];
  const expected = structuredClone(images);
  const done = await Promise.race([call(observer("run", stop.signal), "computer_screenshot", images), tick("not returned")]);
  assert.deepEqual(done, { text: "ok", isError: false, images: expected, structured: { x: 1 } });
  images[0].data = "not the original";
  await t.waitFor(() => assert.ok(got.length === 2));
  const wanted = [pixel, png(7)];
  got.sort((a, b) => a.body.length - b.body.length);
  got.forEach((post, i) => checkPost(post, secret, "run", "computer_screenshot", wanted[i]));
  assert.notEqual(got[0].headers["webhook-id"], got[1].headers["webhook-id"]);
});

test("only shadow opts in, only read and screenshot send, and telemetry carries no content", async t => {
  const { deps, logs, got, observer } = await beside(t);
  const { runImagesFor } = await import("../dist/run-images.js");
  for (const mode of [undefined, "off", "gate", "invalid"]) {
    assert.equal(runImagesFor({ ...deps, env: { AGENTRUN_RUN_IMAGE_GUARD: mode } }, "run"), undefined);
  }
  const seen = observer();
  await call(seen, "computer_observe", [image()]);
  await call(seen, "read", []);
  await call(seen, "read", [{ mimeType: "image/png", data: "not a png" }]);
  await call(seen, "read", [image(png(4 * 1024 * 1024))]);
  for (const source of ["native_browser", "host_browser", "kernel", "python"]) {
    seen.uncovered(source, 2);
    assert.ok(logs.some(line => line.includes(source) && line.includes("not_covered") && line.includes("count=2")));
  }
  await t.waitFor(() => assert.ok(logs.some(line => line.includes("invalid"))));
  assert.ok(logs.some(line => line.includes("oversize")));
  assert.ok(logs.some(line => line.includes("other_host")));
  assert.equal(got.length, 0);
  for (const line of logs) assert.match(line, /^run_image_observation runner=local source=[a-z_]+ outcome=[a-z_]+ count=\d+$/);
});

test("standalone runners and a server without a hook count unsupported without storing pixels", async t => {
  const { data } = await serve(t, { runner: false });
  const { runImagesFor } = await import("../dist/run-images.js");
  const logs = [];
  for (const [dir, kind] of [[data, "local"], [await scratch(t), "standalone"]]) {
    const observer = runImagesFor({ env, data: dir, log: s => logs.push(s) }, "run");
    await call(observer, "read", [image()]);
    assert.ok(logs.some(s => s.includes("runner=" + kind) && s.includes("unsupported")));
  }
});

for (const [status, outcome] of [[404, "unsupported"], [302, "failed"], [500, "failed"]]) {
  test("an image hook answering " + status + " cannot redirect, retry or replace the image", async t => {
    const { observer, logs, got } = await beside(t, status);
    const images = [image()];
    assert.deepEqual((await call(observer(), "read", images)).images, images);
    await t.waitFor(() => assert.ok(logs.some(s => s.includes("outcome=" + outcome))));
    assert.equal(got.length, 1);
  });
}

test("one run cannot monopolize the observer, even across separate bindings, and cancellation releases slots", async t => {
  const { observer, got, logs } = await beside(t, 0);
  const stop = new AbortController();
  t.after(() => stop.abort());
  for (let i = 0; i < 5; i++) await call(observer("busy", stop.signal), "read", [image()]);
  await call(observer("other", stop.signal), "read", [image()]);
  assert.equal(logs.filter(line => line.includes("busy")).length, 1);
  await t.waitFor(() => assert.ok(got.length === 5));
  stop.abort();
  await t.waitFor(() => assert.ok(logs.filter(line => line.includes("cancelled")).length === 5));
  await call(observer("busy"), "read", [image()]);
  await t.waitFor(() => assert.ok(got.length === 6));
});

test("process count and byte limits and the per-run byte limit reject before any sends", async t => {
  const { observer, got, logs } = await beside(t);
  const stop = new AbortController();
  const big = image(png(3 * 1024 * 1024));
  const send = (id, images) => call(observer(id, stop.signal), "read", images);
  const busy = () => logs.filter(s => s.includes("outcome=busy")).length;
  for (let i = 0; i < 5; i++) await send("run" + i, [big, big]);
  assert.equal(busy(), 0);
  await send("run0", [big]); // 9 MiB for run0 and 33 MiB overall
  await send("other", [big]); // global byte limit alone
  assert.equal(busy(), 2);
  await send("first", Array(4).fill(image()));
  await send("second", Array(3).fill(image())); // seventeenth entry
  assert.equal(busy(), 3);
  stop.abort();
  await tick();
  const again = new AbortController();
  await call(observer("one", again.signal), "read", [big, big, big]);
  assert.equal(busy(), 4);
  again.abort();
  await tick();
  assert.equal(got.length, 0);
});
