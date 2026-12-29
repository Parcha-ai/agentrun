import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { falJob } from "../dist/fal-gateway.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { enableFalVoices } from "../dist/workspace/fal-voices.js";
import { runScript } from "../dist/runner/meta-tools.js";
import { bookedIn } from "../dist/paid-calls.js";
import { specFor, toolNames } from "./runner-spec-support.mjs";

const origin = "https://gateway.invalid";
const model = "fal-ai/elevenlabs/tts";
const request = "sample-job-123456";
const url = "https://v3.fal.media/files/example/cue.wav";
const name = `fal-${request}-1.wav`;
const wave = Buffer.concat([
  Buffer.from("52494646c400000057415645666d74201000000001000100401f0000803e00000200100064617461a0000000", "hex"),
  Buffer.alloc(160),
]);
const hello = {
  protocol: "0.3", version: "0.3.0", kind: "embedded", os: "esp-idf", arch: "xtensa", groups: ["wasm"],
  device: { maker: "M5Stack", model: "StackChan K151" }, features: { "wasm.named": true, "wasm.voice_ulaw8": true },
};
const submit = { model, input: { text: "Hello" } };

async function setup(t, { bytes = wave, file = url, field = "audio", declared = "audio/wav", uploads = [], gateway = true, tools = ["fal"], board = hello } = {}) {
  const sent = [], charges = [], posts = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const route = String(input);
    if (route === origin + "/fal-submit/" + model) {
      posts.push(init.method);
      return Response.json({ request_id: request });
    }
    const job = origin + "/fal-requests/fal-ai/elevenlabs/requests/" + request;
    if (route === job + "/status") return Response.json({ status: "COMPLETED" });
    if (route === job) return Response.json({ [field]: { url: file, content_type: declared } });
    return new Response("", { status: 503 });
  });
  const paid = { admit: async () => ({}), settle: async (_id, usd) => void charges.push(usd) };
  const { spec, workFolder } = await specFor(t, {
    body: {
      computer: { kind: "embedded", provider: "cmp-aaaaaaaaaaaaaaaa" }, tools,
      toolSettings: { embedded: { permission: "allow" }, fal: { models: [model], only_listed: true } },
    },
    uploads,
    ...(gateway ? { modelKey: { origin, key: "synthetic-fixture" } } : {}),
    env: { AGENT_MODEL_BASE_URL: origin, AGENT_FAL_PRICES: JSON.stringify({ [model]: 0.01 }) },
    ledger: { paid },
    deps: { evalFakes: () => ({ web: { save: { answers: [{ url: file, base64: bytes.toString("base64"), content_type: "audio/wav" }] } } }) },
    computer: () => ({ computerForClaim: async () => ({
      computer: { kind: "embedded", hello: board, computer: { client: { async call(method, params) {
        sent.push({ method, params });
        const bytes = Buffer.from(params.module, "base64");
        return { ok: true, value: { tool: params.tool, moduleBytes: bytes.length, moduleSha256: createHash("sha256").update(bytes).digest("hex"),
          sequence: 1, outcome: "completed", result: 1, runtimeUs: 72, elapsedMs: 15, effects: [{ kind: "clip", value: 3 }], effectsApplied: true } };
      } } } }, release: async () => {},
    }) }),
  });
  const signal = new AbortController().signal;
  const script = (code) => runScript(code, spec.session.tools, {
    memo: async (_, value) => value,
    async call(tool, args, callId) {
      assert.equal(await spec.gate({ callId, tool, args }), "allow");
      const bound = spec.session.tools.find((item) => item.name === tool);
      return { ...await bookedIn({ call: callId, paid }, () => bound.call(args, { callId, signal, attempt: 0 })), fresh: true };
    },
  }, signal);
  return { spec, script, workFolder, posts, sent, charges };
}

test("one Code Mode script plays an approved WAV from its own gateway job without file tools", async (t) => {
  const { spec, script, posts, sent, charges } = await setup(t);
  assert.deepEqual(toolNames(spec).filter((n) => /^(bash|read|write|web_save|web_fetch)$/.test(n)), []);
  const answer = await script(`
    const job = await tools.fal(${JSON.stringify(submit)});
    if (!job.ok || !job.files.length) return job;
    const voice_file = job.files[0].path.split("/").pop();
    return await tools.computer_wasm_run({ preset: "mail", voice_file });
  `);
  assert.ok(!answer.isError, answer.text);
  assert.match(answer.text, /effectsApplied/);
  assert.deepEqual(posts, ["POST"]);
  assert.deepEqual(charges, [0.01]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, "wasm.run");
  assert.deepEqual(Object.keys(sent[0].params).sort(), ["module", "tool"]);
  const guest = new WebAssembly.Module(Buffer.from(sent[0].params.module, "base64"));
  const [voice] = WebAssembly.Module.customSections(guest, "board.voice.ulaw8");
  assert.deepEqual(Buffer.from(voice), Buffer.alloc(80, 0xff));
});

const play = (file = name) => `return await tools.computer_wasm_run({ preset: "mail", voice_file: ${JSON.stringify(file)} });`;
const job = (args = submit) => `return await tools.fal(${JSON.stringify(args)});`;

test("only fresh saves for a submission in this claim authorize a voice", async (t) => {
  for (const [reason, options] of [
    ["kept", {}], ["collection only", {}], ["metadata link", { field: "metadata" }], ["outside fal storage", { file: "https://other.invalid/test.wav" }],
    ["conflicting upload", { uploads: [{ path: name, text: wave, contentType: "audio/wav" }] }],
    ["too large", { bytes: Buffer.concat([wave, Buffer.alloc(66_001)]) }],
    ["wrong sample rate", { bytes: Buffer.from(wave) }],
  ]) await t.test(reason, async (t) => {
    if (reason === "wrong sample rate") options.bytes.writeUInt32LE(44100, 24);
    const { script, workFolder, sent, posts } = await setup(t, options);
    if (reason === "kept") {
      mkdirSync(join(workFolder, "media"), { recursive: true });
      writeFileSync(join(workFolder, "media", name), wave);
    }
    const collect = reason === "collection only";
    const saved = await script(job(collect ? { model, request_id: request } : submit));
    assert.match(saved.text, /"ok":\s*true/, saved.text);
    assert.ok(saved.text.includes("media/" + name), saved.text);
    if (reason === "kept") assert.match(saved.text, /"kept":\s*true/);
    const denial = await script(play());
    assert.equal(denial.isError, true, denial.text);
    assert.equal(sent.length, 0);
    assert.equal(posts.length, collect ? 0 : 1);
  });
});

test("only this claim can play the saved bytes, even if a file at that path changes", async (t) => {
  const first = await setup(t);
  const saved = await first.script(job());
  assert.ok(saved.text.includes("media/" + name), saved.text);
  writeFileSync(join(first.workFolder, "media", name), "replacement");
  for (const file of ["media/" + name, "../" + name, url]) {
    const denial = await first.script(play(file));
    assert.equal(denial.isError, true, denial.text);
  }
  const other = await setup(t);
  assert.equal((await other.script(play())).isError, true);
  assert.equal(other.sent.length, 0);
  const answer = await first.script(play());
  assert.ok(!answer.isError, answer.text);
  assert.equal(first.sent.length, 1);
  const guest = new WebAssembly.Module(Buffer.from(first.sent[0].params.module, "base64"));
  assert.deepEqual(Buffer.from(WebAssembly.Module.customSections(guest, "board.voice.ulaw8")[0]), Buffer.alloc(80, 0xff));
});

test("same-run fal guidance requires the tool, a run gateway key and voice support", async (t) => {
  const prompt = async (options) => (await setup(t, options)).spec.session.system.join("\n");
  const guidance = /same-run fal WAV/i;
  assert.doesNotMatch(await prompt({ tools: [] }), guidance);
  assert.doesNotMatch(await prompt({ gateway: false }), guidance);
  assert.doesNotMatch(await prompt({ board: { ...hello, features: { "wasm.named": true } } }), guidance);
  assert.match(await prompt({}), guidance);
});

test("a 16 kHz audio_file output plays under the same device limits", async (t) => {
  const bytes = Buffer.from(wave);
  bytes.writeUInt32LE(16000, 24);
  bytes.writeUInt32LE(32000, 28);
  const { script, sent } = await setup(t, { bytes, field: "audio_file" });
  const saved = await script(job());
  assert.ok(saved.text.includes("media/" + name), saved.text);
  const answer = await script(play());
  assert.ok(!answer.isError, answer.text);
  const guest = new WebAssembly.Module(Buffer.from(sent[0].params.module, "base64"));
  const [voice] = WebAssembly.Module.customSections(guest, "board.voice.ulaw8");
  assert.deepEqual(Buffer.from(voice), Buffer.alloc(40, 0xff));
});

for (const stop of ["before download", "before saving", "never"]) {
  test(`a deferred voice is available only to the claim still holding delivery (stop: ${stop})`, async (t) => {
    const folder = mkdtempSync(join(tmpdir(), "voice-delivery-"));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const work = localWorkspace(folder);
    const voices = enableFalVoices(work);
    voices.submitted(model, request);
    let downloads = 0;
    const answer = await falJob({ model, request_id: request }, {
      route: "gateway", base: origin, key: () => "synthetic-fixture", deadlineMs: 0, models: [model], work,
      checkDelivery: async () => {
        if (stop === "before download" || (downloads && stop === "before saving")) throw new Error("delivery stopped");
      },
      fetch: async (path, init) => {
        assert.equal(init.method, "GET");
        if (path.endsWith("/status")) return Response.json({ status: "COMPLETED" });
        assert.ok(path.endsWith("/requests/" + request));
        return Response.json({ audio: { url, content_type: "audio/wav" } });
      },
      guard: {
        lookup: async () => ["93.184.216.40"],
        fetchImpl: async () => {
          downloads++;
          return new Response(wave, { headers: { "content-type": "audio/wav" } });
        },
      },
    });
    assert.equal(answer.ok, true);
    assert.equal(downloads, stop === "before download" ? 0 : 1);
    const completed = stop === "never";
    assert.deepEqual(answer.files.map((file) => file.path), completed ? ["media/" + name] : []);
    assert.equal(existsSync(join(folder, "media", name)), completed);
    assert.deepEqual(voices.read(name), completed ? Uint8Array.from(wave) : undefined);
    if (!completed) assert.match(answer.unsaved[0].error, /delivery stopped/);
  });
}

test("a WAV saved under its detected extension plays even when the declaration differs", async (t) => {
  const { script, sent } = await setup(t, { declared: "audio/mpeg", file: url.replace(".wav", ".mp3") });
  const answer = await script(job());
  assert.ok(answer.text.includes("media/" + name), answer.text);
  const result = await script(play());
  assert.ok(!result.isError, result.text);
  assert.equal(sent.length, 1);
});

test("new voice jobs keep earlier clips and pending submissions", () => {
  const voices = enableFalVoices({});
  voices.submitted(model, "pending");
  for (let i = 0; i < 9; i++) {
    voices.submitted(model, String(i));
    voices.saved(model, String(i), i + ".wav", wave);
  }
  voices.saved(model, "pending", "pending.wav", wave);
  for (const file of ["0.wav", "8.wav", "pending.wav"]) assert.deepEqual(voices.read(file), Uint8Array.from(wave));
});
