import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
  const { readFile } = await import("node:fs/promises");
  const text = await readFile(new URL("../docker/Dockerfile", import.meta.url), "utf8");
  const section = text.slice(text.indexOf("mkdir /tmp/audio"), text.indexOf("COPY packages/serve/docker/audio-samples.c"));
  assert.match(section, /--disable-protocols/);
  assert.match(section, /--disable-network/);
  assert.deepEqual(section.match(/--enable-\S+/g), ["--enable-cross-compile", "--enable-demuxer=mov", "--enable-decoder=aac"]);
  assert.match(text, /RUN node \/opt\/agentrun\/packages\/serve\/docker\/audio-samples-check.mjs/);
});
