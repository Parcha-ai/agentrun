// A file in the run's folder given to a fal job as file://cwd/<path> (fal-workspace-input.ts): fal fetches its input
// files by URL and a run's folder has none, so the tool uploads each such file to fal's storage through the model
// gateway on the run's own key (<gateway>/grep/fal/upload) and sends fal the URL it answers. Every refusal comes before
// any hold: nothing is submitted and nothing is booked. The gateway is a recording fake.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { localWorkspace } from "../dist/workspace/index.js";
import { bookedIn } from "../dist/paid-calls.js";
import { FAL_TOOL, falJob, falToolOf } from "../dist/fal-gateway.js";
import { FAL_WORKSPACE_FILES_MAX } from "../dist/fal-workspace-input.js";

const BASE = "https://gw.example";
const KEY = "sk-run-key-1";
const MODEL = "fal-ai/nano-banana-2/edit";
const REQ = "4b9c1d2e-0f3a-4c5b-9d6e-7f8a9b0c1d2e";
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 64 }, (_, i) => (i * 37) & 0xff)]);
const JPG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...Array.from({ length: 64 }, (_, i) => (i * 11) & 0xff)]);
const STORED = (n) => `https://v3.fal.media/files/ref/${n}.png`;

/** A recording gateway: the uploads it takes (each file's bytes, type and the key), and every other call, answered from
 *  `routes`. `upload` answers an upload (the stored file's receipt by default). */
function gateway(routes = {}, upload) {
  const calls = [];
  const uploads = [];
  const fetch = async (input, init = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const auth = new Headers(init.headers ?? {}).get("authorization");
    calls.push({ method, url, auth, redirect: init.redirect, body: init.body instanceof FormData ? undefined : init.body === undefined ? undefined : String(init.body) });
    if (method === "POST" && url === `${BASE}/grep/fal/upload`) {
      const file = init.body.get("file");
      const bytes = new Uint8Array(await file.arrayBuffer());
      uploads.push({ bytes, type: file.type, auth });
      if (upload) return upload(uploads.length);
      return Response.json({ url: STORED(uploads.length), content_type: file.type, size_bytes: bytes.byteLength });
    }
    const answer = routes[`${method} ${url}`];
    return answer ? answer() : Response.json({ detail: "no such route" }, { status: 404 });
  };
  return { calls, uploads, fetch };
}
const submits = (calls) => calls.filter((c) => c.method === "POST" && c.url.startsWith(`${BASE}/fal-submit/`));
/** fal's answers to a submit that is still running at the deadline: the job is made, and nothing is downloaded. */
const queued = { [`POST ${BASE}/fal-submit/${MODEL}`]: () => Response.json({ request_id: REQ }), [`GET ${BASE}/fal-requests/fal-ai/nano-banana-2/requests/${REQ}/status`]: () => Response.json({ status: "IN_QUEUE" }) };

function ledger() {
  const admits = [];
  return { admits, paid: { admit: async (request) => (admits.push(request), {}), settle: async () => {} } };
}
/** The run's folder with `files` ({path: bytes}) in it. */
function folder(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fal-ws-in-"));
  for (const [path, bytes] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), bytes);
  }
  return localWorkspace(dir);
}
const NO_DEFAULT = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "states no default" }) };
const deps = (over = {}) => ({ base: BASE, key: () => KEY, wait: async () => {}, deadlineMs: 0, lengths: NO_DEFAULT, models: [MODEL], prices: { prices: new Map([[MODEL, 0.08]]) }, ...over });
const run = (book, input, given) => bookedIn({ call: "call-1", paid: book.paid }, () => falJob({ model: MODEL, input }, given));

test("a run's own file as file://cwd/<path>: uploaded to fal's storage on the run's key, and fal is sent the URL it answers", async () => {
  const gw = gateway(queued);
  const book = ledger();
  const work = folder({ "refs/approved style.png": PNG });
  const answer = await run(book, { prompt: "the hero, same camera", image_urls: ["file://cwd/refs/approved style.png"] }, deps({ fetch: gw.fetch, work }));
  assert.equal(answer.pending, true, JSON.stringify(answer));
  assert.equal(gw.uploads.length, 1);
  assert.deepEqual(gw.uploads[0].bytes, PNG, "the file's own bytes");
  assert.equal(gw.uploads[0].type, "image/png");
  assert.equal(gw.uploads[0].auth, `Bearer ${KEY}`, "on the run's own key");
  assert.equal(gw.calls[0].redirect, "error", "a redirect is never followed with the key");
  const [submit] = submits(gw.calls);
  assert.deepEqual(JSON.parse(submit.body), { prompt: "the hero, same camera", image_urls: [STORED(1)] }, "fal is sent the stored copy's URL");
  assert.equal(book.admits.length, 1, "booked once, as any job");
  assert.equal(book.admits[0].tool, FAL_TOOL);
});

test("each file is uploaded once however often it is named; a public URL, a nested field and words that merely mention a path go as they are", async () => {
  const gw = gateway(queued);
  const work = folder({ "media/a.png": PNG, "inputs/b.jpg": JPG });
  const input = {
    prompt: "keep the look of file://cwd/media/a.png",
    image_urls: ["file://cwd/media/a.png", "https://example.com/c.png", "file://cwd/inputs/b.jpg"],
    image_url: "FILE://CWD/media/a.png",
    loras: [{ path: "https://example.com/lora.safetensors" }],
    reference: { image_url: "file://cwd/media/a.png" },
  };
  const answer = await run(ledger(), input, deps({ fetch: gw.fetch, work }));
  assert.equal(answer.pending, true, JSON.stringify(answer));
  assert.deepEqual(gw.uploads.map((u) => u.type), ["image/png", "image/jpeg"]);
  assert.deepEqual(JSON.parse(submits(gw.calls)[0].body), {
    prompt: "keep the look of file://cwd/media/a.png",
    image_urls: [STORED(1), "https://example.com/c.png", STORED(2)],
    image_url: STORED(1),
    loras: [{ path: "https://example.com/lora.safetensors" }],
    reference: { image_url: STORED(1) },
  });
  assert.deepEqual(input.image_urls[0], "file://cwd/media/a.png", "the caller's input is never changed");
});

const refusedUnsent = async (input, over, words) => {
  const gw = gateway(queued, over.upload);
  const book = ledger();
  const answer = await run(book, input, deps({ fetch: gw.fetch, work: over.work ?? folder({ "refs/style.png": PNG, "notes.txt": "plain words" }), ...(over.deps ?? {}) }));
  assert.equal(answer.ok, false, JSON.stringify(answer));
  assert.match(answer.refused, words);
  assert.match(answer.refused, /Nothing was sent/);
  assert.equal(submits(gw.calls).length, 0, "no job submitted");
  assert.equal(book.admits.length, 0, "nothing held or booked");
  return { answer, gw };
};

test("a path outside the run's folder is refused unread and unsent", async () => {
  for (const path of ["file://cwd/../other/style.png", "file://cwd//etc/passwd", "file://cwd/refs/%2e%2e/%2e%2e/x.png", "file://cwd/refs\\style.png", "file://cwd/"]) {
    const { gw } = await refusedUnsent({ prompt: "x", image_url: path }, {}, /is no path in this run's folder/);
    assert.equal(gw.uploads.length, 0, path);
  }
});

test("a file that is not there, or is not an image, audio or video, is refused unsent, naming it", async () => {
  await refusedUnsent({ prompt: "x", image_url: "file://cwd/refs/missing.png" }, {}, /refs\/missing\.png is not a file in this run's folder/);
  const { gw } = await refusedUnsent({ prompt: "x", image_url: "file://cwd/notes.txt" }, {}, /notes\.txt is not an image, audio or video file/);
  assert.equal(gw.uploads.length, 0);
});

test("a server on its own fal key has no upload: a run's file is refused unsent, asking for a public URL", async () => {
  await refusedUnsent({ prompt: "x", image_url: "file://cwd/refs/style.png" }, { deps: { route: "direct", base: "https://queue.fal.run" } }, /public URL/);
});

test("an upload the gateway refuses, or answers with a URL off fal's storage, is refused unsent and may be tried again", async () => {
  const failed = await refusedUnsent({ prompt: "x", image_url: "file://cwd/refs/style.png" }, { upload: () => new Response("busy", { status: 503 }) }, /could not be uploaded to fal's storage/);
  assert.equal(failed.answer.retryable, true);
  const elsewhere = await refusedUnsent({ prompt: "x", image_url: "file://cwd/refs/style.png" }, { upload: () => Response.json({ url: "https://example.com/x.png", content_type: "image/png", size_bytes: PNG.length }) }, /could not be uploaded to fal's storage/);
  assert.equal(elsewhere.answer.retryable, true);
});

test("a gateway that does not take uploads on this run's key is refused unsent, asking for a public URL, and is not tried again", async () => {
  for (const status of [401, 403, 404, 405]) {
    const { answer } = await refusedUnsent({ prompt: "x", image_url: "file://cwd/refs/style.png" }, { upload: () => Response.json({ detail: "no" }, { status }) }, /takes no uploads on this run's key[^]*public URL/);
    assert.equal(answer.retryable, undefined, String(status));
  }
});

test(`more than ${FAL_WORKSPACE_FILES_MAX} of the run's files in one job is refused unsent`, async () => {
  const files = Object.fromEntries(Array.from({ length: FAL_WORKSPACE_FILES_MAX + 1 }, (_, i) => [`refs/${i}.png`, PNG]));
  const { gw } = await refusedUnsent({ prompt: "x", image_urls: Object.keys(files).map((p) => `file://cwd/${p}`) }, { work: folder(files) }, new RegExp(`at most ${FAL_WORKSPACE_FILES_MAX}`));
  assert.equal(gw.uploads.length, 0);
});

test("the fal tool tells the model it can give a file in the run's folder as file://cwd/<path>", () => {
  const tool = falToolOf({ env: { AGENT_MODEL_BASE_URL: BASE } }, () => folder(), async () => ({}));
  assert.match(tool.description, /file:\/\/cwd\/<path>/);
  assert.doesNotMatch(tool.description, /give input files as public URLs\./);
});
