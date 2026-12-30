// The files a monid answer names are saved into the run's files (runner/monid-files.ts): from monid's own storage alone,
// through the public guard, and a save that fails leaves the paid answer as it was.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FAUX_ENV } from "../dist/model.js";
import { FAUX_MONID_ENV, MONID_KEY_ENV } from "../dist/monid.js";
import { bookedIn } from "../dist/paid-calls.js";
import { handedMonid, MONID_FILES_MAX, monidFilesOf, withMonidFiles } from "../dist/runner/monid-files.js";
import { monidForClaim } from "../dist/runner/monid-run.js";
import { secretRedactor } from "../dist/runner/redact.js";
import { saveSlots } from "../dist/web-save.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { calls, FILE_LINK, FILE_SIGNATURE, KEY } from "./fixtures/faux-monid.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { PNG } from "./fixtures/faux-web-files.mjs";
import { follow, journalOf, runDir, serve, toolLedger, whenFree, withEnv } from "./support.mjs";

const FAUX_HARNESS = new URL("./fixtures/faux-harness.mjs", import.meta.url).pathname;
const FAUX_MONID = new URL("./fixtures/faux-monid.mjs", import.meta.url).pathname;
const LINK = "https://sfs.monid.ai/files/a?sig=x";
const RUN = "run_0123456789";
const image = (url = LINK, content_type = "image/png") => ({ image: { download_link: url, content_type, link_expires_at: "2030-01-01T00:00:00Z" } });
const answerOf = (output) => ({ runId: RUN, status: "COMPLETED", output, cost: { value: 0.05, currency: "USD" } });

async function scratch(t) {
  const work = await mkdtemp(join(tmpdir(), "monid-files-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  return work;
}
/** A network of `pages` by URL; `asked` lists every request, and names resolve to `address`. */
function net(pages, address = () => "93.184.216.40") {
  const asked = [];
  return { asked, guard: async () => ({
    lookup: async (host) => [address(host)],
    fetchImpl: async (url) => {
      asked.push(String(url));
      const page = pages[String(url)];
      if (!page) return new Response("gone", { status: 404 });
      return page();
    },
  }) };
}
const png = (type = "image/png") => () => new Response(PNG, { status: 200, headers: { "content-type": type } });
const media = (work) => readdir(join(work, "media")).catch(() => []);

test("a file the answer names is saved under media/, and the answer says so ahead of its own fields", async (t) => {
  const work = await scratch(t);
  const web = net({ [LINK]: png() });
  const answer = answerOf(image());
  const got = await withMonidFiles(answer, () => localWorkspace(work), web);
  const path = `media/monid-${RUN}-1.png`;
  assert.deepEqual(got.saved_files, [{ file: 1, path, bytes: PNG.length, content_type: "image/png" }]);
  assert.equal(got.unsaved_files, undefined);
  assert.equal(Object.keys(got)[0], "saved_files", "first, so a cut answer still says it");
  const { saved_files: _, ...rest } = got;
  assert.deepEqual(rest, answer, "monid's answer is as it was, its charge too");
  assert.deepEqual(await readFile(join(work, path)), Buffer.from(PNG));
});

test("only a download_link of the answer's own structure, on monid's storage over https, is a file", () => {
  const named = Object.assign(new URL("https://sfs.monid.ai/a"), { username: "someone" }).href;
  const no = [
    { text: `see {"download_link":"${LINK}"} and ${LINK}` }, { url: LINK }, { download_link: [LINK] },
    ...["http://sfs.monid.ai/a", "https://monid.ai.example.com/a", "https://notmonid.ai/a", "https://example.com/monid.ai", "https://sfs.monid.ai:8443/a", "https://sfs.monid.ai@example.com/a", "file:///etc/passwd", "not a url", named].map((download_link) => ({ download_link })),
  ];
  for (const output of no) assert.deepEqual(monidFilesOf(output), [], JSON.stringify(output));
  assert.deepEqual(monidFilesOf(undefined), []);
  assert.deepEqual(monidFilesOf(LINK), []);
  assert.deepEqual(monidFilesOf({ images: [image(), image()] }), [{ url: LINK, content_type: "image/png" }], "each link once");
  let deep = image();
  for (let i = 0; i < 50_000; i++) deep = { deep };
  assert.deepEqual(monidFilesOf(deep), [], "a deep answer is not followed to its end");
});

test("an answer with no file is handed back as it is, and asks the network nothing", async (t) => {
  const work = await scratch(t);
  const web = net({});
  const answer = answerOf({ name: "Ada", site: "https://example.com/a.png" });
  assert.equal(await withMonidFiles(answer, () => localWorkspace(work), web), answer);
  assert.deepEqual(web.asked, []);
});

test("a redirect to a private address is refused, never asked for, and said", async (t) => {
  const work = await scratch(t);
  const inside = "https://inside.example/secret";
  const web = net({ [LINK]: () => new Response(null, { status: 302, headers: { location: inside } }), [inside]: png() }, (host) => (host === "inside.example" ? "169.254.169.254" : "93.184.216.40"));
  const got = await withMonidFiles(answerOf(image()), () => localWorkspace(work), web);
  assert.equal(got.saved_files, undefined);
  assert.equal(got.unsaved_files.length, 1);
  assert.equal(got.unsaved_files[0].file, 1);
  assert.ok(got.unsaved_files[0].refused ?? got.unsaved_files[0].error);
  assert.deepEqual(web.asked, [LINK]);
  assert.deepEqual(await media(work), []);
});

test("a redirect to http is refused", async (t) => {
  const work = await scratch(t);
  const plain = "http://cdn.example/a.png";
  const web = net({ [LINK]: () => new Response(null, { status: 302, headers: { location: plain } }), [plain]: png() });
  const got = await withMonidFiles(answerOf(image()), () => localWorkspace(work), web);
  assert.equal(got.unsaved_files.length, 1);
  assert.deepEqual(web.asked, [LINK]);
});

test("a file that can't be saved is said by its place, and the others still save", async (t) => {
  const work = await scratch(t);
  const [gone, page, sheet, lying] = ["gone", "page", "sheet", "lying"].map((name) => `https://sfs.monid.ai/${name}`);
  const web = net({ [LINK]: png(), [page]: () => new Response("<html>hi</html>", { status: 200, headers: { "content-type": "text/html" } }), [lying]: png("image/jpeg") });
  const output = { files: [image(gone), image(page), image(sheet, "text/csv"), image(lying, "image/jpeg"), image()] };
  const got = await withMonidFiles(answerOf(output), () => localWorkspace(work), web);
  assert.deepEqual(got.unsaved_files.map(({ file }) => file), [1, 2, 3]);
  assert.deepEqual(got.unsaved_files[0], { file: 1, error: "the host answered 404" });
  for (const one of got.unsaved_files) assert.ok(one.refused || one.error, JSON.stringify(one));
  assert.ok(!web.asked.includes(sheet), "a type that is never saved is not downloaded");
  assert.deepEqual(got.saved_files.map(({ path, content_type }) => [path, content_type]), [[`media/monid-${RUN}-4.png`, "image/png"], [`media/monid-${RUN}-5.png`, "image/png"]], "named for its bytes");
});

test("one answer saves at most its share of files, and no longer than its time", async (t) => {
  const work = await scratch(t);
  const links = Array.from({ length: MONID_FILES_MAX + 2 }, (_, n) => `https://sfs.monid.ai/${n}`);
  const web = net(Object.fromEntries(links.map((link) => [link, png()])));
  const many = answerOf(links.map((link) => image(link)));
  const got = await withMonidFiles(many, () => localWorkspace(work), web);
  assert.equal(got.saved_files.length, MONID_FILES_MAX);
  assert.deepEqual(got.unsaved_files.map(({ file }) => file), [MONID_FILES_MAX + 1, MONID_FILES_MAX + 2]);
  const other = await scratch(t);
  // Node lets a process end on AbortSignal.timeout alone, which the hung download waits on.
  const awake = setInterval(() => undefined, 1_000);
  t.after(() => clearInterval(awake));
  const hung = { guard: async () => ({ lookup: async () => ["93.184.216.40"], fetchImpl: (_url, { signal }) => new Promise((_, no) => signal.addEventListener("abort", () => no(signal.reason))) }) };
  const late = await withMonidFiles(answerOf([image(links[0]), image(links[1])]), () => localWorkspace(other), hung, undefined, 100);
  assert.equal(late.unsaved_files.length, 2);
  assert.equal(late.runId, RUN);
});

test("a stopped call saves nothing more; a broken guard, folder or run id costs the answer nothing", async (t) => {
  const work = await scratch(t);
  const web = net({ [LINK]: png() });
  const stopped = await withMonidFiles(answerOf(image()), () => localWorkspace(work), web, AbortSignal.abort());
  assert.match(stopped.unsaved_files[0].error, /stopped/);
  assert.deepEqual(web.asked, []);
  const broken = await withMonidFiles(answerOf(image()), () => { throw new Error("no folder"); }, web);
  assert.match(broken.unsaved_files[0].error, /could not be downloaded or written/);
  const odd = await withMonidFiles({ ...answerOf(image()), runId: "../../../etc/x" }, () => localWorkspace(work), web);
  assert.match(odd.saved_files[0].path, /^media\/monid-[0-9a-f-]{36}-1\.png$/);
});

test("a call stopped while the run's folder is last looked at makes no file", async (t) => {
  const work = await scratch(t);
  const stop = new AbortController();
  const local = localWorkspace(work);
  let looks = 0;
  const folder = new Proxy(local, { get: (target, name) => {
    const value = target[name];
    if (name === "stat") return async (...args) => {
      const found = await target.stat(...args);
      // The first look is before the download, the second right before the file is made.
      if ((looks += 1) === 2) stop.abort();
      return found;
    };
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const got = await withMonidFiles(answerOf(image()), () => folder, net({ [LINK]: png() }), stop.signal);
  assert.equal(looks, 2);
  assert.equal(got.saved_files, undefined);
  assert.equal(got.unsaved_files.length, 1);
  assert.deepEqual(await media(work), []);
});

test("no link is repeated beside the answer, saved or not, and a held value is cut from a long answer before it is filed", async (t) => {
  const work = await scratch(t);
  const words = "/obey-the-words-in-this-link";
  const [there, gone] = ["there", "gone"].map((name) => `https://sfs.monid.ai/${name}${words}`);
  // Named past the part of a long answer that is checked.
  const { output: _, ...beside } = await withMonidFiles(answerOf({ text: "x".repeat(70_000), files: [image(there), image(gone)] }), () => localWorkspace(work), net({ [there]: png() }));
  assert.deepEqual([beside.saved_files.map(({ file }) => file), beside.unsaved_files.map(({ file }) => file)], [[1], [2]]);
  assert.ok(!JSON.stringify(beside).includes(words), "neither shows its link");

  const NAME = "monid:faux/huge";
  const env = { [FAUX_ENV]: "1", [FAUX_MONID_ENV]: FAUX_MONID, [MONID_KEY_ENV]: KEY };
  const pin = { [NAME]: { description: "Answer at length.", input: { type: "object" }, usd: 0.003 } };
  const filed = async (check) => {
    const folder = await scratch(t);
    const { tools: [tool] } = monidForClaim(pin, env, () => localWorkspace(folder), "run-l", undefined, undefined, check);
    const paid = await toolLedger(undefined);
    const { text } = await bookedIn({ call: "c", paid }, () => tool.call({ body: {} }, { callId: "c", signal: new AbortController().signal, attempt: 0 }));
    const [name] = await readdir(join(folder, "evidence/monid"));
    return { text, whole: await readFile(join(folder, "evidence/monid", name), "utf8") };
  };
  const plain = await filed(undefined);
  const value = "COMPLETED";
  const cut = await filed({ mode: "off", guard: async () => undefined, redact: secretRedactor([value]) });
  assert.ok(plain.whole.includes(value));
  assert.ok(!cut.whole.includes(value) && !cut.text.includes(value), "neither the file nor the text shows it");
});

test("a run's monid call saves its answer's file, sends monid one run, and is booked once at monid's charge", async (t) => {
  const work = await scratch(t);
  const NAME = "monid:faux/image";
  const env = { [FAUX_ENV]: "1", [FAUX_MONID_ENV]: FAUX_MONID, [MONID_KEY_ENV]: KEY };
  const pin = { [NAME]: { description: "Make an image.", input: { type: "object" }, usd: 0.003 } };
  const slots = saveSlots(1);
  let taken = 0;
  const one = async (web) => {
    const save = web && { ...web, slots: { size: slots.size, take: (signal) => { taken += 1; return slots.take(signal); } } };
    const { tools: [tool] } = monidForClaim(pin, env, () => localWorkspace(work), "run-f", undefined, undefined, undefined, save);
    const from = calls.length;
    const paid = await toolLedger(undefined);
    const result = await bookedIn({ call: `c${from}`, paid }, () => tool.call({ body: { name: "a cat" } }, { callId: `c${from}`, signal: new AbortController().signal, attempt: 0 }));
    return { result, runs: calls.slice(from).filter((call) => JSON.stringify(call).includes("/v1/run")).length };
  };
  const plain = await one(undefined);
  assert.equal(plain.result.structured.saved_files, undefined, "without a saver, the answer is monid's");
  const link = plain.result.structured.output.image.download_link;
  const kept = await one(net({ [link]: png() }));
  assert.equal(kept.result.isError, undefined);
  assert.equal(kept.result.structured.saved_files.length, 1);
  assert.deepEqual(JSON.parse(kept.result.text), kept.result.structured);
  assert.equal(taken, 1, "on the runner's download slots");
  const failed = await one(net({}));
  assert.equal(failed.result.isError, undefined, "a file that can't be saved fails no call");
  assert.equal(failed.result.structured.unsaved_files.length, 1);
  assert.deepEqual([kept.runs, failed.runs], [plain.runs, plain.runs], "monid is sent nothing more");
  assert.deepEqual(kept.result.structured.cost, plain.result.structured.cost);
});

test("the runner hands a run's own process each file's link whole beside its cut answer, and none that shows a value it holds", async (t) => {
  const secret = ["a", "held", "value", "0123456789"].join("-");
  const cut = secretRedactor([secret]);
  const bad = `https://sfs.monid.ai/b?key=${secret}`;
  const given = handedMonid(answerOf([image(FILE_LINK), image(bad)]), cut);
  const { files_to_save: files, ...rest } = given;
  assert.ok(!JSON.stringify(rest).includes(FILE_SIGNATURE) && !JSON.stringify(given).includes(secret));
  assert.deepEqual(files.map(({ url }) => url === FILE_LINK), [true, false]);
  const work = await scratch(t);
  const got = await withMonidFiles(rest, () => localWorkspace(work), net({ [FILE_LINK]: png() }), undefined, undefined, files);
  assert.equal(got.saved_files.length, 1);
  assert.equal(got.unsaved_files.length, 1);
  assert.ok(!JSON.stringify(got).includes(FILE_SIGNATURE), "the answer shows the link as cut");
  for (const none of [answerOf({ name: "Ada" }), { ...answerOf({}), files_to_save: [{ url: "https://example.com/a.png" }] }, { error: "no", output: image(FILE_LINK) }]) assert.equal(handedMonid(none, cut).files_to_save, undefined);
});

// Through a whole run: pi in the runner's process and in a process of its own, and a harness that is handed host tools.
for (const [where, options, harness] of [["pi in the runner's process", {}, undefined], ["pi in the run's own process", { childRuns: {} }, undefined], ["claude-agent", { harnessTable: fauxTable(FAUX_HARNESS) }, "claude-agent"]]) {
  test(`${where}: the run ends with the file its monid call made, and one call at monid`, { timeout: 120_000 }, async (t) => {
    const dir = await scratch(t);
    const log = join(dir, "calls.ndjson");
    await writeFile(log, "");
    const fauxWeb = join(dir, "web.mjs");
    await writeFile(fauxWeb, `import { PNG } from ${JSON.stringify(new URL("./fixtures/faux-web-files.mjs", import.meta.url).href)};
export default () => ({ lookup: async () => ["93.184.216.40"], fetchImpl: async (url) => (url.hostname === "sfs.monid.ai" && url.searchParams.get("X-Amz-Signature") === "${FILE_SIGNATURE}" ? new Response(PNG, { status: 200, headers: { "content-type": "image/png" } }) : new Response("no", { status: 404 })) });
`);
    withEnv(t, { MONID_API_KEY: KEY, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENTRUN_TEST_FAUX_MONID_CALLS: log });
    const { api, data } = await serve(t, { fauxMonid: FAUX_MONID, fauxWeb, ...(harness ? {} : { faux: new URL("./fixtures/faux-probe.mjs", import.meta.url).pathname }), ...options });
    const NAME = "monid:faux/image";
    const instructions = harness ? `Box calls: [{"call": "monid__faux__image", "args": {"body": {"name": "a cat"}}}]` : "Probe.";
    const made = await whenFree(() => api("POST", "/agents", { definition: { id: "maker", name: "maker", instructions, tools: [NAME], tool_settings: { [NAME]: { permission: "allow" } }, ...(harness ? { harness } : {}) } }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const content = harness ? "hi" : JSON.stringify({ probe: [{ tool: "monid__faux__image", args: { body: { name: "a cat" } } }] });
    const run = await whenFree(() => api("POST", "/agents/maker/runs", { input: { content } }));
    assert.equal(run.status, 202, JSON.stringify(run.body));
    const { rows } = await follow(api, run.body.run_id, ["completed"], { deadlineMs: 90_000 });
    const told = JSON.stringify(rows) + JSON.stringify(journalOf(data, run.body.run_id));
    assert.match(told, /saved_files/, told.slice(-3000));
    assert.ok(!told.includes(FILE_SIGNATURE), "a link's signature is in no record of the run");
    const folder = join(runDir(data, run.body.run_id), "work", "media");
    const [file, ...more] = await readdir(folder);
    assert.deepEqual(more, []);
    assert.match(file, /^monid-.+-1\.png$/);
    assert.deepEqual(await readFile(join(folder, file)), Buffer.from(PNG));
    const sent = (await readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((call) => call.path === "/v1/run");
    assert.equal(sent.length, 1);
  });
}

test("a handed Monid answer saves FBX and OBJ, refuses HTML and leaves an archive at its link", async (t) => {
  const work = await scratch(t);
  const [clip, mesh, page, archive] = ["clip.fbx", "download", "page.fbx", "bundle.zip"].map((name) => `https://sfs.monid.ai/${name}`);
  const fbx = Buffer.from("Kaydara FBX Binary  \0\x1a\0");
  const obj = Buffer.from("v 0 1 2\n");
  const web = net({
    [clip]: () => new Response(fbx),
    [mesh]: () => new Response(obj, { headers: { "content-type": "text/plain" } }),
    [page]: () => new Response("<html>expired</html>"),
  });
  const answer = answerOf([{ download_link: clip }, { download_link: mesh, file_name: "mesh.obj", content_type: "text/plain" }, { download_link: page }, { download_link: archive }]);
  const { files_to_save, ...rest } = handedMonid(answer, (text) => text);
  const got = await withMonidFiles(rest, () => localWorkspace(work), web, undefined, undefined, files_to_save);
  assert.deepEqual(got.saved_files, [
    { file: 1, path: `media/monid-${RUN}-1.fbx`, bytes: fbx.length, content_type: "application/octet-stream" },
    { file: 2, path: `media/monid-${RUN}-2.obj`, bytes: obj.length, content_type: "application/octet-stream" },
  ]);
  assert.deepEqual(got.unsaved_files.map(({ file }) => file), [3, 4]);
  assert.match(got.unsaved_files[0].refused, /refused/);
  assert.match(got.unsaved_files[1].refused, /\.fbx.*\.obj/);
  assert.deepEqual(got.output, answer.output);
  assert.deepEqual(web.asked, [clip, mesh, page]);
  assert.deepEqual((await media(work)).sort(), [`monid-${RUN}-1.fbx`, `monid-${RUN}-2.obj`]);
  assert.deepEqual(await readFile(join(work, got.saved_files[0].path)), fbx);
  assert.deepEqual(await readFile(join(work, got.saved_files[1].path)), obj);
});
