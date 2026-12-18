import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const input = Buffer.from([0, 0, 0, 16, ...Buffer.from("ftypM4A "), 0, 0, 0, 0]);

async function reader(t, code) {
  const dir = await mkdtemp(join(tmpdir(), "audio-reader-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binary = join(dir, "reader");
  await writeFile(binary, "#!" + process.execPath + "\n" + code, { mode: 0o700 });
  return binary;
}

test("the audio reader sees the bytes on stdin, no arguments and no inherited environment", async (t) => {
  const { audioSamples } = await import("../dist/audio-samples.js");
  const binary = await reader(t, `
    if (process.argv.length !== 2 || Object.keys(process.env).length) process.exit(1);
    if (require("node:fs").readFileSync(0).toString("hex") !== "${input.toString("hex")}") process.exit(1);
    console.log("2.500000");
  `);
  const signal = new AbortController().signal;
  assert.equal(await audioSamples(input, signal, { binary }), 2.5);
  assert.equal(await audioSamples(Buffer.from("not audio"), signal, { binary }), undefined);
  assert.equal(await audioSamples(input, AbortSignal.abort(), { binary }), undefined);
});

test("a missing, failed, noisy, cancelled or stalled audio reader leaves duration unknown", async (t) => {
  const { audioSamples } = await import("../dist/audio-samples.js");
  const controller = new AbortController();
  const { signal } = controller;
  assert.equal(await audioSamples(input, signal, { binary: join(tmpdir(), "absent", "no-reader") }), undefined);
  for (const code of [
    'console.error("3.000000")',
    'console.log("unknown")',
    'console.log("2.000000"); process.exitCode = 3',
    'console.log("0.000000")',
    'console.log("180.000001")',
    'console.log("1801.000000")',
    'console.log("1.000000\\n2.000000")',
    'console.log("9".repeat(1000))',
    'process.kill(process.pid, "SIGTERM")',
  ]) assert.equal(await audioSamples(input, signal, { binary: await reader(t, code) }), undefined, code);
  const binary = await reader(t, 'console.log("1.000000"); setInterval(() => {}, 1000)');
  assert.equal(await audioSamples(input, signal, { binary, timeout: 150 }), undefined);
  const pending = audioSamples(input, signal, { binary });
  controller.abort();
  assert.equal(await pending, undefined);
});

test("the decoder build adds no protocols or audio encoder and checks the final binary", async () => {
  const text = await readFile(new URL("../docker/Dockerfile", import.meta.url), "utf8");
  const section = text.slice(text.indexOf("mkdir /tmp/audio"), text.indexOf("COPY packages/serve/docker/audio-samples.c"));
  assert.match(section, /--disable-protocols/);
  assert.match(section, /--disable-network/);
  assert.deepEqual(section.match(/--enable-\S+/g), ["--enable-cross-compile", "--enable-demuxer=mov", "--enable-decoder=aac"]);
  assert.match(text, /RUN node \/opt\/agentrun\/packages\/serve\/docker\/audio-samples-check.mjs/);
});

test("two active readers leave a third file unread until completion or cancellation frees a slot", async (t) => {
  const { audioSamples } = await import("../dist/audio-samples.js");
  const first = new AbortController();
  const second = new AbortController();
  const waiting = await reader(t, 'setInterval(() => {}, 1000)');
  const ready = await reader(t, 'console.log("1.500000")');
  const read = () => audioSamples(input, new AbortController().signal, { binary: ready });
  const one = audioSamples(input, first.signal, { binary: waiting });
  const two = audioSamples(input, second.signal, { binary: waiting });
  try {
    assert.equal(await read(), undefined, "both slots held");
    first.abort();
    assert.equal(await one, undefined);
    assert.equal(await read(), 1.5, "cancellation released the first slot");
    assert.equal(await read(), 1.5, "completion released the same slot");
  } finally {
    first.abort();
    second.abort();
    await Promise.all([one, two]);
  }
  assert.deepEqual(await Promise.all([read(), read()]), [1.5, 1.5]);
});

test("aborting an active decode stops its process before the deadline", async (t) => {
  const { audioSamples } = await import("../dist/audio-samples.js");
  const { setTimeout: wait } = await import("node:timers/promises");
  const binary = await reader(t, `
    require("node:fs").writeFileSync(__filename + ".ready", String(process.pid));
    setInterval(() => {}, 1000);
  `);
  const controller = new AbortController();
  const pending = audioSamples(input, controller.signal, { binary, timeout: 15000 });
  try {
    const until = Date.now() + 5000;
    let pid;
    while (!pid && Date.now() < until) {
      pid = Number(await readFile(binary + ".ready", "utf8").catch(() => ""));
      if (!pid) await wait(10);
    }
    assert.ok(pid > 0, "the reader started");
    controller.abort();
    const gone = Date.now() + 2000;
    while (Date.now() < gone) {
      try { process.kill(pid, 0); } catch (error) {
        assert.equal(error.code, "ESRCH");
        assert.equal(await pending, undefined);
        return;
      }
      await wait(10);
    }
    assert.fail("the cancelled reader was still running");
  } finally {
    controller.abort();
  }
});

test("only clean audio asks for decoded M4A samples and keeps uncertain lengths estimated", async (t) => {
  const { default: childProcess } = await import("node:child_process");
  const { syncBuiltinESMExports } = await import("node:module");
  const { falQuote, falMeter } = await import("../dist/fal-price.js");
  const exec = childProcess.execFile;
  let runs = 0;
  let binary;
  const spy = t.mock.method(childProcess, "execFile", (name, ...args) => {
    assert.equal(name, "/usr/local/bin/agentrun-audio-samples");
    runs++;
    return exec(binary, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  const model = "veed/clean-audio";
  const job = { audio_url: "https://v3b.fal.media/files/b/x/song.m4a" };
  const rate = { unit: "minutes", unitPrice: 0.0125 };
  let reads = 0;
  const media = async () => { reads++; return input; };
  for (const [report, want] of [["0.400000", 1], ["60.250000", 1], ["119.900000", 2], ["120.400000", 2], ["122.000000", 3], ["180.000000", 3], ["180.100000", null], ["unknown", null]]) {
    binary = await reader(t, `console.log("${report}")`);
    const quote = await falQuote(model, job, rate, { media });
    assert.equal(quote.words.startsWith("estimated:"), want === null, report);
    assert.equal(quote.units, want ?? 30);
    assert.equal(quote.usd, want === null ? 0.375 : Number((want * 0.0125).toFixed(6)));
  }
  assert.equal(reads, 8);
  assert.equal(runs, 8);
  binary = await reader(t, 'console.log("122.000000")');
  const price = async () => ({ structuredContent: { prices: [{ endpoint_id: model, unit: "minutes", unit_price: 0.0125, currency: "USD" }] } });
  const quote = await falMeter({ media }).quote("run_model", { endpoint_id: model, input: job }, price, new AbortController().signal);
  assert.equal(quote.holdUsd, 0.0375);
  // OmniHuman reads the same audio input, but only Clean Audio can use the sample reader.
  const before = reads;
  const other = await falQuote("fal-ai/bytedance/omnihuman", { ...job, image_url: "https://v3b.fal.media/files/b/x/face.png" }, { unit: "seconds", unitPrice: 0.14 }, { media });
  assert.equal(reads, before + 1);
  assert.ok(other.words.startsWith("estimated:"), other.words);
  assert.equal(other.usd, 4.34);
  assert.equal(runs, 9, "no decoder for other models");

  const copied = "https://v3b.fal.media/files/b/up/input.m4a";
  const uploads = [];
  const ask = async (tool, args) => {
    if (tool === "get_pricing") return price();
    assert.equal(tool, "upload_file");
    uploads.push(args);
    return { structuredContent: { cdn_url: copied } };
  };
  const external = { audio_url: "https://media.example/clip" };
  const measured = await falMeter({ media }).quote("run_model", { endpoint_id: model, input: external }, ask, new AbortController().signal);
  assert.deepEqual(uploads, [{ file_name: "input.m4a", data: input.toString("base64") }]);
  assert.equal(measured.holdUsd, 0.0375);
  assert.equal(measured.args.input.audio_url, copied);
});
