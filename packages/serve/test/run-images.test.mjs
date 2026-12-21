import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { crc32, deflateSync } from "node:zlib";
import { mintSecret, verify } from "../dist/standard-webhooks.js";
import { heldRedactor, keepText } from "../dist/runner/redact.js";
import { bindTools } from "../dist/workspace/run-tools.js";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { agent, follow, scratch, serve, startInProcessRunner, withEnv } from "./support.mjs";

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
    chunk("teSt", Buffer.isBuffer(padding) ? padding : Buffer.alloc(padding)),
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
    // Ignore unrelated loopback liveness probes. Keep every POST and any follow of the redirect trap.
    if (req.method === "GET" && req.url === "/") {
      t.diagnostic("Ignored GET /");
      return res.writeHead(404).end();
    }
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

for (const [child, cli] of [[false, false], [true, false], [false, true]]) {
  test("a real upload read sends a signed image with the " + (child ? "child's host" : cli ? "CLI runner" : "local runner") + " binding the run", { timeout: 90000 }, async t => {
    withEnv(t, { ...env, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
    const { launchHook, got } = await receiver(t);
    const faux = join(await scratch(t), "reader.mjs");
    await writeFile(faux, [
      "export default function reply(context, faux) {",
      "  if (context.messages.at(-1)?.role === 'toolResult') return faux.message('Done.');",
      "  return faux.message(faux.toolCall('read', { path: 'inputs/media/pixel.png' }), { stopReason: 'toolUse' });",
      "}",
    ].join("\n"));
    const { baseUrl, token, api } = await serve(t, {
      launchHook, faux, ...(child ? { childRuns: {} } : {}),
      ...(cli ? { harnessTable: fauxTable(new URL("./fixtures/faux-harness.mjs", import.meta.url).pathname) } : {}),
    });
    const upload = await fetch(baseUrl + "/files?path=media%2Fpixel.png", {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "image/png" }, body: pixel,
    });
    const { file } = await upload.json();
    assert.ok(file);
    assert.equal((await api("POST", "/agents", agent("reader", { instructions: "Read the upload inputs/media/pixel.png.", tools: ["read"], ...(cli ? { harness: "codex" } : {}) }))).status, 201);
    const run = await api("POST", "/agents/reader/runs", { input: { content: "Read the upload inputs/media/pixel.png." }, file_ids: [file.file_id] });
    assert.equal(run.status, 202);
    const { rows } = await follow(api, run.body.run_id, ["completed"], { deadlineMs: 60000 });
    assert.equal(rows.find(r => r.kind === "tool_result")?.tool_status, "success");
    await t.waitFor(() => assert.ok(got.length > 0), { timeout: 2000 });
    assert.equal(got.length, 1, JSON.stringify(got.map(({ method, url }) => [method, url])));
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
  const data = await scratch(t);
  const { besideRunImages, runImagesFor } = await import("../dist/run-images.js");
  t.after(besideRunImages(data, launchHook));
  const logs = [];
  const deps = { data, env, redact: heldRedactor(keepText), log: line => logs.push(line) };
  return { got, secret: launchHook.secret, logs, deps, observer: (id = "run", signal) => runImagesFor(deps, id, signal) };
}

test("a PNG with 10,000 zero bytes is observed when the runner holds an unrelated value", async t => {
  const { deps, observer, got, logs, secret } = await beside(t);
  const seen = observer();
  deps.redact.hold(["synthetic-" + randomBytes(32).toString("hex")]);
  const padded = png(10_000);
  await call(seen, "read", [image(padded)]);
  await t.waitFor(() => assert.ok(logs.length));
  assert.deepEqual(logs, ["run_image_observation runner=local source=read outcome=sent count=1"]);
  assert.equal(got.length, 1);
  checkPost(got[0], secret, "run", "read", padded);
});

test("a held value after a valid PNG stays out of the image hook without changing the read", async t => {
  const { deps, observer, got, logs } = await beside(t);
  const seen = observer();
  const key = "synthetic-" + randomBytes(32).toString("hex");
  deps.redact.hold([key]);
  const padded = png(10_000);
  for (const suffix of [key, Buffer.from(key).toString("base64"), Buffer.from(key).toString("hex")]) {
    const images = [image(Buffer.concat([padded, Buffer.from(suffix)]))];
    const expected = structuredClone(await call(undefined, "read", images));
    assert.deepEqual(await call(seen, "read", images), expected);
    await t.waitFor(() => assert.ok(logs.length || got.length));
    assert.equal(got.length, 0);
    assert.deepEqual(logs.splice(0), ["run_image_observation runner=local source=read outcome=withheld count=1"]);
  }
});

test("an unheld credential shape inside a PNG is withheld before the image hook", async t => {
  const { observer, got, logs } = await beside(t);
  const formatted = Buffer.from(`\nghp_${"a".repeat(36)}\n`);
  await call(observer(), "read", [image(png(formatted))]);
  await t.waitFor(() => assert.ok(logs.length || got.length));
  assert.equal(got.length, 0);
  assert.deepEqual(logs, ["run_image_observation runner=local source=read outcome=withheld count=1"]);
});

test("a held value split into three pieces inside a PNG is withheld before the image hook", async t => {
  const { deps, observer, got, logs } = await beside(t);
  const pieces = Array.from({ length: 3 }, () => randomBytes(11).toString("hex"));
  deps.redact.hold([pieces.join("")]);
  await call(observer(), "read", [image(png(Buffer.from(pieces.join(" "))))]);
  await t.waitFor(() => assert.ok(logs.length || got.length));
  assert.equal(got.length, 0);
  assert.deepEqual(logs, ["run_image_observation runner=local source=read outcome=withheld count=1"]);
});

test("the loop turns during the worker check of an admitted multi-MiB image", async t => {
  const { deps, observer, got, logs } = await beside(t);
  const key = "synthetic-" + randomBytes(32).toString("hex");
  deps.redact.hold([key]);
  const bytes = Buffer.concat([Buffer.alloc(2 * 1024 * 1024), Buffer.from(key)]);
  observer().observe("read", [image(png(bytes))]);
  // This turn is queued after the deferred check starts. A synchronous scan would already have logged withheld.
  await tick();
  assert.equal(logs.length, 0);
  await t.waitFor(() => assert.ok(logs.length), { timeout: 120_000 });
  assert.deepEqual(logs, ["run_image_observation runner=local source=read outcome=withheld count=1"]);
  assert.equal(got.length, 0);
});

test("a text-only redactor cannot authorize an image POST", async t => {
  const { deps, observer, got, logs } = await beside(t);
  let cuts = 0;
  deps.redact = text => { cuts++; return text; };
  await call(observer(), "read", [image()]);
  await t.waitFor(() => assert.ok(logs.length));
  assert.equal(cuts, 0);
  assert.equal(got.length, 0);
  assert.deepEqual(logs, ["run_image_observation runner=local source=read outcome=unsupported count=1"]);
});

test("a standalone runner on the closed server's data finds no image hook", async t => {
  const { got, launchHook } = await receiver(t);
  const { runImagesFor } = await import("../dist/run-images.js");
  const { data, stop } = await serve(t, { runner: false, launchHook });
  const logs = [];
  const deps = { data, env, redact: keepText, log: line => logs.push(line) };
  assert.equal(runImagesFor(deps, "before").channel, "available");
  await stop();
  const close = await startInProcessRunner(data, { envWith: env });
  try {
    const observer = runImagesFor(deps, "after");
    assert.equal(observer.channel, "standalone");
    await call(observer, "read", [image()]);
    assert.deepEqual(logs, ["run_image_observation runner=standalone source=read outcome=unsupported count=1"]);
    assert.equal(got.length, 0);
  } finally {
    await close();
  }
});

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

for (const tool of ["read", "computer_screenshot"]) {
  test("a malformed image cannot change " + tool + "'s answer in shadow", async t => {
    const { logs, got, observer } = await beside(t);
    const seen = observer();
    for (const block of [null, { data: image().data }]) {
      const off = await call(undefined, tool, [block]);
      const on = await call(seen, tool, [block]);
      assert.deepEqual(on, off);
      assert.deepEqual(logs.splice(0), ["run_image_observation runner=local source=" + tool + " outcome=malformed count=1"]);
    }
    assert.equal(got.length, 0);
  });
}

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
  for (const source of ["native_browser", "host_browser", "javascript", "python"]) {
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
    const observer = runImagesFor({ env, data: dir, redact: keepText, log: s => logs.push(s) }, "run");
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
    assert.equal(got.length, 1, JSON.stringify(got.map(({ method, url }) => [method, url])));
  });
}

test("a full image queue rejects a 4 MiB PNG without checking held values on the tool path", async t => {
  const { deps, observer, got, logs } = await beside(t);
  let scans = 0;
  deps.redact = Object.assign(text => text, { heldValues: () => { scans++; return []; } });
  const seen = observer();
  const limit = png(4 * 1024 * 1024 - pixel.length);
  assert.equal(limit.length, 4 * 1024 * 1024);
  seen.observe("read", Array(4).fill(image()));
  const before = scans;
  seen.observe("read", [image(limit)]);
  assert.deepEqual(logs, ["run_image_observation runner=local source=read outcome=busy count=1"]);
  assert.equal(scans - before, 0);
  assert.equal(scans, 0);
  await t.waitFor(() => assert.equal(logs.length, 5));
  assert.equal(scans, 4);
  assert.equal(got.length, 4);
});

test("withheld images release their slots for the next read", async t => {
  const { deps, observer, got, logs, secret } = await beside(t);
  const key = "synthetic-" + randomBytes(32).toString("hex");
  deps.redact.hold([key]);
  const seen = observer();
  const held = image(Buffer.concat([pixel, Buffer.from(key)]));
  await call(seen, "read", Array(4).fill(held));
  await t.waitFor(() => assert.equal(logs.length, 4));
  assert.deepEqual(logs, Array(4).fill("run_image_observation runner=local source=read outcome=withheld count=1"));
  assert.equal(got.length, 0);
  await call(seen, "read", [image()]);
  await t.waitFor(() => assert.equal(logs.length, 5));
  assert.match(logs[4], /outcome=sent/);
  assert.equal(got.length, 1);
  checkPost(got[0], secret, "run", "read");
});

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

test("the host ignores a child's claimed identity and rejects tools outside the observation", async t => {
  const { observer, got, secret } = await beside(t);
  const { imageFromChild } = await import("../dist/run-images.js");
  const seen = observer("parent");
  const claimed = { ...image(), run_id: "other", url: "https://example.test/ignored", sha256: "ignored" };
  imageFromChild(seen, "web_save", claimed);
  imageFromChild(seen, "read", { ...claimed, data: 8 });
  imageFromChild(seen, "read", claimed);
  await t.waitFor(() => assert.ok(got.length));
  assert.equal(got.length, 1);
  checkPost(got[0], secret, "parent", "read");
});

test("browser and script display images are counted by source without sending any pixels", async t => {
  const { observer, got, logs } = await beside(t);
  const seen = observer();
  const { answersCutInside } = await import("../dist/tools.js");
  const { metaTools } = await import("../dist/runner/meta-tools.js");
  const block = { type: "image", ...image() };
  for (const kind of ["host_browser", "native_browser"]) {
    const registered = { name: "screenshot", execute: async () => ({ output: [block] }) };
    const tool = answersCutInside(registered, text => text, n => seen.uncovered(kind, n));
    assert.deepEqual((await tool.execute()).output, [block]);
  }
  const [script] = metaTools({
    runImages: seen, tools: () => [], codemode: true, granted: async () => true,
    discovery: { search: false, call: false },
  });
  for (const language of ["javascript", "python"]) {
    const result = await script.call({ language, script: "image(" + JSON.stringify(block) + ")" }, {
      signal: new AbortController().signal, nested: { memo: async (_key, value) => value },
    });
    assert.deepEqual(result.images, [image()], result.text);
  }
  assert.deepEqual(logs, ["host_browser", "native_browser", "javascript", "python"].map(source =>
    "run_image_observation runner=local source=" + source + " outcome=not_covered count=1"));
  assert.equal(got.length, 0);
});
