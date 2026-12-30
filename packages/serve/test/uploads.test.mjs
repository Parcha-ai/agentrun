// Uploads: POST /v2/files reserves a file, PUT /v2/files/{file_id} sends its bytes (streamed, checked against the
// reservation), and a run's file_ids are copied into its work/inputs/ before its process starts. The console's session
// sends the bytes as any content type, from the page's own origin only.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { mock, test } from "node:test";
import { ROUTES, takesBytes } from "../dist/server.js";
import { cutFileText } from "../dist/run-file-cut.js";
import { MAX_FILES_PER_RUN, MAX_UPLOAD_BYTES, pathProblem, placeRunInputs, suffixed, Uploads, uploadTestHooks } from "../dist/uploads.js";
import { workspaceAt } from "../dist/workspace/index.js";
import { schemaProblems } from "./schema-support.mjs";
import { agent, call, cookieOf, FAST_BEATS, follow, runDir, runIds, scratch, serve, storeRun } from "./support.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
/** A test password, not a real one. */
const pw = (name) => `not-a-secret-${name}`;
const UUID7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A PUT of `chunks` (a Buffer, or Buffers written one after another) to `path` on the server at `port`. */
function put(port, path, chunks, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: "PUT", path, agent: false, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const parts = [];
      res.on("data", (chunk) => parts.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(parts).toString("utf8");
        let json;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.once("error", reject);
    (async () => {
      for (const chunk of Buffer.isBuffer(chunks) ? [chunks] : chunks) if (!req.write(chunk)) await new Promise((done) => req.once("drain", done));
      req.end();
    })().catch(reject);
  });
}

/** The server's token as a Bearer header. */
const bearer = (server) => ({ authorization: `Bearer ${server.token}` });

/** A file reserved and sent with the server's token: its ready File. */
async function upload(server, path, bytes, extra = {}) {
  const made = await server.api("POST", "/files", { path, size_bytes: bytes.length, ...extra });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const sent = await put(server.port, made.body.upload.url, bytes, { ...bearer(server), "content-type": "application/octet-stream" });
  assert.equal(sent.status, 200, sent.text);
  return sent.json;
}

const fileList = async (api, runId) => {
  const list = await api("GET", `/runs/${runId}/files`);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  return list.body.files;
};

test("reserve, then send the bytes: pending, then ready, binary-safe, kept 0600 under files/<id>/, the answers the contract's", async (t) => {
  // Under a permissive umask, so the mode seen is the one the write asks for, not what the umask leaves of it.
  const umask = process.umask(0o022);
  t.after(() => process.umask(umask));
  const server = await serve(t);
  const doc = await (await fetch(`${server.baseUrl}/openapi.json`)).json();
  const check = (name, value) => assert.deepEqual(schemaProblems(doc, { $ref: `#/components/schemas/${name}` }, value), [], `${name}: ${JSON.stringify(value)}`);
  // Every byte value, then random ones.
  const bytes = Buffer.concat([Buffer.from(Array.from({ length: 256 }, (_, i) => i)), randomBytes(70_000)]);
  const made = await server.api("POST", "/files", { path: "data/blob.bin", size_bytes: bytes.length, content_type: "application/x-test" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  check("FileUpload", made.body);
  const { file, upload: where } = made.body;
  assert.match(file.file_id, UUID7, "a UUIDv7, as the store mints agent and run ids");
  assert.deepEqual({ ...file, file_id: undefined, created_at: undefined }, { file_id: undefined, path: "data/blob.bin", size_bytes: bytes.length, content_type: "application/x-test", sha256: null, status: "pending", created_at: undefined, expires_at: null });
  assert.deepEqual([where.method, where.url], ["PUT", `/v2/files/${file.file_id}`], "a path from the server's root");
  assert.ok(Date.parse(where.expires_at) > Date.parse(file.created_at));
  const sent = await put(server.port, where.url, [bytes.subarray(0, 1000), bytes.subarray(1000)], { ...bearer(server), "content-type": "application/octet-stream" });
  assert.equal(sent.status, 200, sent.text);
  check("File", sent.json);
  assert.deepEqual(sent.json, { ...file, sha256: sha(bytes), status: "ready" });
  const dir = join(server.data, "files", file.file_id);
  assert.deepEqual((await readdir(dir)).sort(), ["bytes", "file.json"], "no temporary file left");
  assert.ok((await readFile(join(dir, "bytes"))).equals(bytes), "the bytes as sent");
  assert.deepEqual(JSON.parse(await readFile(join(dir, "file.json"), "utf8")), sent.json);
  for (const name of ["bytes", "file.json"]) assert.equal((await stat(join(dir, name))).mode & 0o777, 0o600, name);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  // A content type is optional; with none it is the path's extension's (empty.txt is text/plain). A reservation is a
  // create: Idempotency-Key replays it.
  const once = await server.api("POST", "/files", { path: "empty.txt", size_bytes: 0 }, { "idempotency-key": "k1" });
  const again = await server.api("POST", "/files", { path: "empty.txt", size_bytes: 0 }, { "idempotency-key": "k1" });
  assert.deepEqual([once.status, again.status, again.headers.get("idempotent-replayed")], [201, 201, "true"]);
  assert.equal(again.body.file.file_id, once.body.file.file_id);
  assert.equal(once.body.file.content_type, "text/plain; charset=utf-8");
  const empty = await put(server.port, `/v2/files/${once.body.file.file_id}`, Buffer.alloc(0), bearer(server));
  assert.deepEqual([empty.status, empty.json.status, empty.json.sha256], [200, "ready", sha(Buffer.alloc(0))], "an empty file, with no content type sent");
});

test("a reservation is checked as the contract's FileCreate: 422 by field, 400 for a path that is not a file path, 413 over the limit", async (t) => {
  const { api } = await serve(t);
  const refused = async (body, status, code) => {
    const answer = await api("POST", "/files", body);
    assert.deepEqual([answer.status, answer.body.error?.code], [status, code], JSON.stringify(body));
    return answer.body.error;
  };
  assert.deepEqual((await refused({ size_bytes: 1 }, 422, "input_invalid")).fields.map((f) => [f.field, f.reason]), [["path", "missing"]]);
  assert.deepEqual((await refused({ path: "a", size_bytes: -1, sha256: "ABC", extra: 1 }, 422, "input_invalid")).fields.map((f) => [f.field, f.reason]), [["extra", "not_allowed"], ["size_bytes", "wrong_type"], ["sha256", "bad_format"]]);
  for (const path of ["/abs.txt", "a//b.txt", "a/", "../up.txt", "a/./b", ".hidden", "a/.git/config", "back\\slash", "nul\0", "x".repeat(256), "a".repeat(1025)]) await refused({ path, size_bytes: 1 }, 400, "invalid_file_path");
  const over = await refused({ path: "big.bin", size_bytes: MAX_UPLOAD_BYTES + 1 }, 413, "payload_too_large");
  assert.deepEqual(over.details, { limit: "max_upload_bytes" });
  assert.equal((await api("POST", "/files", { path: "max.bin", size_bytes: MAX_UPLOAD_BYTES })).status, 201, "the limit itself is taken");
  assert.equal((await api("POST", "/files", { path: "folders/keep/their/names.txt", size_bytes: 1 })).status, 201);
  // Within 1024 characters and 255 bytes a segment, but a run's copy of it would be past the longest path the system opens.
  const deep = Array.from({ length: 16 }, () => "\u{1d49c}".repeat(63)).join("/");
  assert.equal([...deep].length, 1023);
  assert.match((await refused({ path: deep, size_bytes: 1 }, 400, "invalid_file_path")).message, /too long for this server's disk/);
  // A content type is any string, as the contract has it.
  const typed = await api("POST", "/files", { path: "typed.txt", size_bytes: 1, content_type: `text/plain; ${"x=y; ".repeat(100)}charset=utf-8` });
  assert.equal(typed.status, 201, JSON.stringify(typed.body));
});

test("a PUT is checked against its reservation: over the limit 413, a wrong length or hash 422 at the field, the same bytes again change nothing, other bytes are 422, an unknown file 404", async (t) => {
  const server = await serve(t);
  const { api, port } = server;
  const hello = Buffer.from("hello");
  const made = (await api("POST", "/files", { path: "a.txt", size_bytes: 5, sha256: sha(hello) })).body.file;
  const at = `/v2/files/${made.file_id}`;
  const record = async () => JSON.parse(await readFile(join(server.data, "files", made.file_id, "file.json"), "utf8"));
  const field = (answer) => [answer.status, answer.json?.error?.code, answer.json?.error?.fields?.map((f) => f.field)];
  assert.deepEqual(field(await put(port, at, Buffer.from("hell"), bearer(server))), [422, "input_invalid", ["size_bytes"]], "short");
  assert.deepEqual(field(await put(port, at, Buffer.from("hello!"), bearer(server))), [422, "input_invalid", ["size_bytes"]], "long");
  assert.deepEqual(field(await put(port, at, Buffer.from("jello"), bearer(server))), [422, "input_invalid", ["sha256"]], "the reserved hash");
  // Over the limit, streamed: read to its end and refused, only the reserved length ever written.
  const mib = Buffer.alloc(2 ** 20);
  const huge = await put(port, at, [...Array.from({ length: MAX_UPLOAD_BYTES / mib.length }, () => mib), Buffer.from("x")], bearer(server));
  assert.deepEqual([huge.status, huge.json.error.code, huge.json.error.details], [413, "payload_too_large", { limit: "max_upload_bytes" }]);
  assert.equal((await record()).status, "pending", "every refusal leaves the file pending");
  assert.deepEqual(await readdir(join(server.data, "files", made.file_id)), ["file.json"], "and no bytes, temporary or not");
  const sent = await put(port, at, hello, bearer(server));
  assert.deepEqual([sent.status, sent.json.status], [200, "ready"]);
  // Ready: the same bytes again are a no-op; any others are refused, and the bytes stay.
  const same = await put(port, at, hello, bearer(server));
  assert.deepEqual([same.status, same.json], [200, sent.json]);
  assert.deepEqual(field(await put(port, at, Buffer.from("world"), bearer(server))), [422, "input_invalid", ["sha256"]]);
  assert.deepEqual(field(await put(port, at, Buffer.from("hello, world"), bearer(server))), [422, "input_invalid", ["size_bytes"]]);
  assert.equal(await readFile(join(server.data, "files", made.file_id, "bytes"), "utf8"), "hello");
  // With no hash reserved, a ready file is checked against its own: other bytes of the same length are refused too.
  const plain = await upload(server, "b.txt", Buffer.from("abc"));
  assert.equal(plain.sha256, sha(Buffer.from("abc")));
  assert.deepEqual(field(await put(port, `/v2/files/${plain.file_id}`, Buffer.from("xyz"), bearer(server))), [422, "input_invalid", ["sha256"]]);
  // Two PUTs at once with other bytes: one makes it ready, the other is checked against it.
  const raced = (await api("POST", "/files", { path: "c.txt", size_bytes: 3 })).body.file;
  const both = await Promise.all(["aaa", "bbb"].map((text) => put(port, `/v2/files/${raced.file_id}`, Buffer.from(text), bearer(server))));
  assert.deepEqual(both.map((b) => b.status).sort(), [200, 422], both.map((b) => b.text).join("\n"));
  const won = both.find((b) => b.status === 200).json;
  assert.equal(sha(await readFile(join(server.data, "files", raced.file_id, "bytes"))), won.sha256);
  assert.deepEqual(await readdir(join(server.data, "files", raced.file_id)).then((names) => names.sort()), ["bytes", "file.json"]);
  // No such file.
  for (const id of ["no-such-file", "0190a0a0-0000-7000-8000-000000000000"]) assert.deepEqual(field(await put(port, `/v2/files/${id}`, hello, bearer(server))), [404, "not_found", undefined]);
  assert.equal((await put(port, at, hello)).status, 401, "a PUT needs the credential");
  const kept = await api("GET", `/files/${made.file_id}`);
  assert.deepEqual([kept.status, kept.body.status], [200, "ready"], "GET reads the file's record");
});

test("a run's file_ids are copied into its work/inputs/ before its first turn, folders kept, never linked, and read through its files", async (t) => {
  const dir = await scratch(t);
  // A model that reads the first file through the run's read tool and answers what it read.
  const reader = join(dir, "faux-reader.mjs");
  await writeFile(reader, `const textOf = (m) => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));
export default function reply(context, faux) {
  const last = context.messages.at(-1);
  if (last?.role === "toolResult") return faux.message(\`Read: \${textOf(last)}\`);
  return faux.message(faux.toolCall("read", { path: "inputs/notes.txt" }), { stopReason: "toolUse" });
}
`);
  const server = await serve(t, { faux: reader });
  const { api } = server;
  const notes = Buffer.from("The answer is in the notes: 42.\n");
  const blob = randomBytes(40_000);
  const a = await upload(server, "notes.txt", notes, { content_type: "text/plain" });
  const b = await upload(server, "docs/2026/blob.bin", blob);
  assert.equal((await api("POST", "/agents", agent("reader", { tools: ["read"] }))).status, 201);
  const run = await api("POST", "/agents/reader/runs", { input: { content: "Read the notes." }, file_ids: [a.file_id, b.file_id] });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  assert.deepEqual([run.body.input, run.body.file_ids], [{ content: "Read the notes." }, [a.file_id, b.file_id]], "the run serves the input and the files it was started with, in order");
  const work = join(runDir(server.data, run.body.run_id), "work");
  // Copied when the runner claims the run, before its first turn: the run reads them.
  await follow(api, run.body.run_id, ["completed"]);
  const listed = await fileList(api, run.body.run_id);
  assert.deepEqual(listed.filter((f) => f.path.startsWith("inputs/")).map((f) => [f.path, f.size_bytes]), [["inputs/docs/2026/blob.bin", blob.length], ["inputs/message.md", Buffer.byteLength("Read the notes.")], ["inputs/notes.txt", notes.length]]);
  const raw = await fetch(`${server.baseUrl}/runs/${run.body.run_id}/files/inputs/docs/2026/blob.bin`, { headers: bearer(server) });
  assert.equal(raw.status, 200);
  assert.ok(Buffer.from(await raw.arrayBuffer()).equals(blob), "binary-safe, read through the run's files");
  assert.match((await api("GET", `/runs/${run.body.run_id}`)).body.result.final_answer, /The answer is in the notes: 42\./, "the run read its file at inputs/<path>");
  // A copy, not a link: its own inode, one link, and a write to it leaves the upload as it was.
  const copy = await stat(join(work, "inputs", "notes.txt"));
  const kept = await stat(join(server.data, "files", a.file_id, "bytes"));
  assert.deepEqual([copy.nlink, copy.ino === kept.ino], [1, false]);
  await writeFile(join(work, "inputs", "notes.txt"), "changed by the run");
  assert.ok((await readFile(join(server.data, "files", a.file_id, "bytes"))).equals(notes));
  // The same file reaches another run as it was uploaded.
  const second = await api("POST", "/agents/reader/runs", { input: { content: "Read the notes." }, file_ids: [a.file_id] });
  assert.equal(second.status, 202);
  await follow(api, second.body.run_id, ["completed"]);
  assert.ok((await readFile(join(runDir(server.data, second.body.run_id), "work", "inputs", "notes.txt"))).equals(notes));
});

test("a run's hold of its files goes at its claim's copy; one left by a run that ended unclaimed, or is gone, goes at the next start", async (t) => {
  const data = join(await scratch(t), "agents");
  const first = await serve(t, { data });
  const notes = await upload(first, "notes.txt", Buffer.from("held\n"));
  assert.equal((await first.api("POST", "/agents", agent("holder"))).status, 201);
  const run = await first.api("POST", "/agents/holder/runs", { input: { content: "Hello." }, file_ids: [notes.file_id] });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await follow(first.api, run.body.run_id, ["completed"]);
  const held = join(data, "files", ".held");
  assert.deepEqual(await readdir(held), [], "the claim's copy let go of the run's hold");
  // A hold whose run is no run of this server's (one that ended before any claim leaves its hold the same way).
  await new Uploads(join(data, "files")).hold("01a1c9c0-0000-7000-8000-000000000000", [notes.file_id]);
  assert.deepEqual(await readdir(held), ["01a1c9c0-0000-7000-8000-000000000000"]);
  await first.close();
  await serve(t, { data });
  assert.deepEqual(await readdir(held), [], "the next start let go of it");
  assert.equal((await readFile(join(data, "files", notes.file_id, "bytes"), "utf8")), "held\n", "and the upload itself stays");
});

test("placing a run's inputs says how many uploads it copied: all of them at its first claim, none at a resumed claim that finds them there", async (t) => {
  const data = join(await scratch(t), "agents");
  const server = await serve(t, { data, runner: false });
  const [a, b] = [await upload(server, "notes.txt", Buffer.from("one\n")), await upload(server, "more/data.csv", Buffer.from("a,b\n"))];
  const runId = "01a1c9c0-0000-7000-8000-0000000000aa";
  const work = await scratch(t);
  await new Uploads(join(data, "files")).hold(runId, [a.file_id, b.file_id]);
  assert.equal(await placeRunInputs(data, runId, workspaceAt(work), [a.file_id, b.file_id], "Read the notes."), 2);
  assert.equal(await placeRunInputs(data, runId, workspaceAt(work), [a.file_id, b.file_id], "Read the notes."), 0, "resumed: inputs/ is there, nothing copied");
  assert.equal(await placeRunInputs(data, "01a1c9c0-0000-7000-8000-0000000000ab", workspaceAt(await scratch(t)), [], "No files."), 0, "a message alone copies no upload");
});

test("a claim that finds inputs/ there while the run still holds all its uploads places those that are missing: after a runner that ended midway, and beside a folder of that name the run came with", async (t) => {
  const data = join(await scratch(t), "agents");
  const server = await serve(t, { data, runner: false });
  const files = [await upload(server, "notes.txt", Buffer.from("one\n")), await upload(server, "more/data.csv", Buffer.from("a,b\n")), await upload(server, "last.txt", Buffer.from("three\n"))];
  const ids = files.map(({ file_id }) => file_id);
  const uploads = new Uploads(join(data, "files"));
  const placed = async (runId, before) => {
    const work = await scratch(t);
    await uploads.hold(runId, ids);
    for (const [path, body] of Object.entries(before)) await workspaceAt(work).write(path, Buffer.from(body));
    const count = await placeRunInputs(data, runId, workspaceAt(work), ids, "Read the notes.");
    assert.deepEqual(await uploads.holders(), [], "the hold goes once all are there");
    assert.equal(await placeRunInputs(data, runId, workspaceAt(work), ids, "Read the notes."), 0, "and the next claim copies nothing");
    const at = async (path) => (await readFile(join(work, "inputs", path))).toString();
    return { count, names: (await readdir(join(work, "inputs"))).sort(), at };
  };
  const midway = await placed("01a1c9c0-0000-7000-8000-0000000000ac", { "inputs/notes.txt": "one\n" });
  assert.deepEqual([midway.count, midway.names], [2, ["last.txt", "message.md", "more", "notes.txt"]], "the one already there is not doubled");
  assert.deepEqual([await midway.at("notes.txt"), await midway.at("more/data.csv"), await midway.at("last.txt")], ["one\n", "a,b\n", "three\n"]);
  const own = await placed("01a1c9c0-0000-7000-8000-0000000000ad", { "inputs/notes.txt": "the project's own\n" });
  assert.deepEqual([own.count, own.names], [3, ["last.txt", "message.md", "more", "notes-2.txt", "notes.txt"]]);
  assert.deepEqual([await own.at("notes.txt"), await own.at("notes-2.txt")], ["the project's own\n", "one\n"], "nothing written over");
  const longer = await placed("01a1c9c0-0000-7000-8000-0000000000ae", { "inputs/notes.txt": "one\nand more\n", "inputs/last.txt/in": "a folder\n" });
  assert.deepEqual([longer.count, longer.names], [3, ["last-2.txt", "last.txt", "message.md", "more", "notes-2.txt", "notes.txt"]], "a longer file and a folder of a file's name are not it");
  const suffixed = await placed("01a1c9c0-0000-7000-8000-0000000000af", { "inputs/notes.txt": "the project's own\n", "inputs/notes-2.txt": "one\n" });
  assert.deepEqual([suffixed.count, suffixed.names], [2, ["last.txt", "message.md", "more", "notes-2.txt", "notes.txt"]], "one placed under a suffix before is not doubled");
});

test("two uploads of one name that a claim placed before it ended are not placed again by the next, nor one named as the run's message is", async (t) => {
  const data = join(await scratch(t), "agents");
  const server = await serve(t, { data, runner: false });
  const files = [await upload(server, "notes.txt", Buffer.from("one\n")), await upload(server, "notes.txt", Buffer.from("two\n")), await upload(server, "notes.txt", Buffer.from("one\n")), await upload(server, "message.md", Buffer.from("mine\n"))];
  const ids = files.map(({ file_id }) => file_id);
  const uploads = new Uploads(join(data, "files"));
  const runId = "01a1c9c0-0000-7000-8000-0000000000b0";
  const work = await scratch(t);
  await uploads.hold(runId, ids);
  const { files: held, bytesOf } = await uploads.heldFiles(runId, ids);
  await uploads.copyInto(work, held, bytesOf);
  const names = ["message-2.md", "notes-2.txt", "notes-3.txt", "notes.txt"];
  assert.deepEqual((await readdir(join(work, "inputs"))).sort(), names);
  assert.equal(await placeRunInputs(data, runId, workspaceAt(work), ids, ""), 0);
  assert.deepEqual((await readdir(join(work, "inputs"))).sort(), names);
  assert.deepEqual(await uploads.holders(), []);
});

test("a copy that fails ends the run failed with why, its first turn never sent, and the server keeps serving", async (t) => {
  const server = await serve(t);
  const { api } = server;
  const notes = await upload(server, "notes.txt", Buffer.from("never copied\n"));
  assert.equal((await api("POST", "/agents", agent("unlucky"))).status, 201);
  uploadTestHooks.beforeCopy = () => {
    throw new Error("no space left on the test's disk");
  };
  t.after(() => void (uploadTestHooks.beforeCopy = undefined));
  const run = await api("POST", "/agents/unlucky/runs", { input: { content: "Hello." }, file_ids: [notes.file_id] });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  // The copy is the runner's, at its claim, before the first turn.
  const { rows } = await follow(api, run.body.run_id, ["failed"]);
  const read = (await api("GET", `/runs/${run.body.run_id}`)).body;
  assert.deepEqual([read.status, read.error?.code], ["failed", "run_failed"], JSON.stringify(read));
  assert.match(read.error.message, /^The run's files could not be copied into its workspace: no space left on the test's disk/);
  assert.equal(storeRun(server.data, run.body.run_id)?.state, "failed", "the store has its end");
  assert.deepEqual(rows.filter((r) => ["final_answer", "text_block", "tool_use"].includes(r.kind)), [], "no turn ran");
  assert.deepEqual(await readdir(join(server.data, "files", ".held")).catch(() => []), [], "and its hold of the file went with it");
  const message = await api("POST", `/runs/${run.body.run_id}/messages`, { content: "Go on." });
  assert.equal(message.status, 409, "a failed run takes no message");
  uploadTestHooks.beforeCopy = undefined;
  const next = await api("POST", "/agents/unlucky/runs", { input: { content: "Hello." }, file_ids: [notes.file_id] });
  assert.equal(next.status, 202);
  await follow(api, next.body.run_id, ["completed"]);
});

test("a message sent while a run's files are still being copied waits for them: no turn starts before the copy is done, then the run reads its file and answers both", { timeout: 90_000 }, async (t) => {
  const dir = await scratch(t);
  // A model that reads the uploaded file once per message, and answers with what it read.
  const reader = join(dir, "faux-reader.mjs");
  await writeFile(reader, `const textOf = (m) => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));
export default function reply(context, faux) {
  const last = context.messages.at(-1);
  if (last?.role === "toolResult") return faux.message(\`Read: \${textOf(last)}\`);
  return faux.message(faux.toolCall("read", { path: "inputs/notes.txt" }), { stopReason: "toolUse" });
}
`);
  const server = await serve(t, { faux: reader, runnerTiming: FAST_BEATS });
  const { api, runnerBeats } = server;
  const notes = await upload(server, "notes.txt", Buffer.from("The answer is in the notes: 42.\n"));
  assert.equal((await api("POST", "/agents", agent("patient", { tools: ["read"] }))).status, 201);
  // The copy starts, and is held until the test lets it go.
  const [copying, gate] = [Promise.withResolvers(), Promise.withResolvers()];
  uploadTestHooks.beforeCopy = () => {
    copying.resolve();
    return gate.promise;
  };
  t.after(() => {
    uploadTestHooks.beforeCopy = undefined;
    gate.resolve();
  });
  const run = await api("POST", "/agents/patient/runs", { input: { content: "Read the notes." }, file_ids: [notes.file_id] });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await copying.promise;
  const sent = await api("POST", `/runs/${run.body.run_id}/messages`, { content: "And say them again." });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  // Three polls of the runner with the message in and the copy still held: a turn that didn't wait would show by now.
  for (let since = runnerBeats(), i = 0; runnerBeats() < since + 3; i++) {
    assert.ok(i < 400, "the runner polls");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const held = (await api("GET", `/runs/${run.body.run_id}/timeline`)).body.rows;
  assert.deepEqual(held.filter((r) => ["final_answer", "text_block", "tool_use"].includes(r.kind)), [], "no turn starts while the copy is held");
  gate.resolve();
  const { rows } = await follow(api, run.body.run_id, ["completed", "failed"]);
  const read = (await api("GET", `/runs/${run.body.run_id}`)).body;
  assert.equal(read.status, "completed", JSON.stringify(read));
  assert.deepEqual(rows.filter((r) => r.kind === "tool_result").map((r) => r.tool_status).filter((status) => status !== "success"), [], "every read found the file");
  assert.match(read.result.final_answer, /The answer is in the notes: 42\./, "the run read its file");
  const said = rows.filter((r) => r.kind === "user_message").map((r) => r.text).join("\n");
  assert.ok(said.includes("Read the notes.") && said.indexOf("And say them again.") > said.indexOf("Read the notes."), `both messages reached the run, in order: ${said}`);
});

test("a name taken already gets the next suffix, the same for the same files in the same order", async (t) => {
  const server = await serve(t);
  const { api } = server;
  const files = [];
  for (const [path, text] of [["report.pdf", "first"], ["report.pdf", "second"], ["docs", "a file named docs"], ["docs/x.txt", "x in docs"], ["docs/y.txt", "y in docs"], ["archive.tar.gz", "tarball"], ["archive.tar.gz", "another tarball"]]) files.push({ ...(await upload(server, path, Buffer.from(text))), text });
  assert.equal((await api("POST", "/agents", agent("dupes"))).status, 201);
  const expected = [["inputs/report.pdf", "first"], ["inputs/report-2.pdf", "second"], ["inputs/docs", "a file named docs"], ["inputs/docs-2/x.txt", "x in docs"], ["inputs/docs-2/y.txt", "y in docs"], ["inputs/archive.tar.gz", "tarball"], ["inputs/archive.tar-2.gz", "another tarball"]];
  for (let i = 0; i < 2; i++) {
    const run = await api("POST", "/agents/dupes/runs", { input: { content: "Hello." }, file_ids: files.map((f) => f.file_id) });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    await follow(api, run.body.run_id, ["completed"]);
    const work = join(runDir(server.data, run.body.run_id), "work");
    const found = [];
    for (const [path, text] of expected) found.push([path, await readFile(join(work, path), "utf8")]);
    assert.deepEqual(found, expected);
    // The run's message is beside them, at the one name no upload takes.
    assert.deepEqual((await fileList(api, run.body.run_id)).map((f) => f.path).filter((p) => p.startsWith("inputs/")).sort(), [...expected.map(([p]) => p), "inputs/message.md"].sort());
  }
  // The rules, alone: the suffix goes before the last extension and keeps a name within 255 bytes.
  assert.deepEqual([suffixed("a.txt", 1), suffixed("a.txt", 2), suffixed("README", 3), suffixed("a.b.c", 2)], ["a.txt", "a-2.txt", "README-3", "a.b-2.c"]);
  const long = suffixed(`${"é".repeat(125)}.txt`, 12);
  assert.ok(Buffer.byteLength(long) <= 255 && long.endsWith("-12.txt"), long);
  // A long extension is cut too when the stem cannot make room.
  const ext = suffixed(`a.${"x".repeat(253)}`, 2);
  assert.ok(Buffer.byteLength(ext) <= 255 && ext.startsWith("a-2."), ext);
  assert.deepEqual([pathProblem("a/b.txt"), pathProblem("ünïcode/名前.txt")], [undefined, undefined]);
});

test("upload.expires_at is advisory: the answer carries it, as the contract requires, and a PUT after it is still taken", async (t) => {
  const server = await serve(t);
  const made = await server.api("POST", "/files", { path: "late.txt", size_bytes: 5 });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const { file, upload: where } = made.body;
  assert.ok(Date.parse(where.expires_at) > Date.parse(file.created_at), "the contract's required time is there");
  assert.equal(file.expires_at, null, "and the file promises no deletion");
  assert.deepEqual(Object.keys(JSON.parse(await readFile(join(server.data, "files", file.file_id, "file.json"), "utf8"))).filter((key) => key.includes("expire")), ["expires_at"], "the record keeps no deadline but the File's null");
  // A day past the time the answer gave: nothing refuses the bytes.
  mock.timers.enable({ apis: ["Date"], now: Date.parse(where.expires_at) + 86_400_000 });
  t.after(() => mock.timers.reset());
  const late = await put(server.port, where.url, Buffer.from("hello"), bearer(server));
  mock.timers.reset();
  assert.deepEqual([late.status, late.json?.status], [200, "ready"], late.text);
});

test("a reservation with no content_type takes its path's extension's type, as a run's files are served; a named one wins", async (t) => {
  const { api } = await serve(t);
  const typeOf = async (body) => {
    const made = await api("POST", "/files", { size_bytes: 1, ...body });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return made.body.file.content_type;
  };
  assert.equal(await typeOf({ path: "plan.md" }), "text/markdown; charset=utf-8");
  assert.equal(await typeOf({ path: "docs/REPORT.CSV" }), "text/csv; charset=utf-8", "by the extension in any case");
  assert.equal(await typeOf({ path: "data.xyz" }), "application/octet-stream", "an extension not known");
  assert.equal(await typeOf({ path: "Makefile" }), "application/octet-stream", "no extension");
  assert.equal(await typeOf({ path: "plan.md", content_type: "text/x-custom" }), "text/x-custom", "a named type wins");
});

test("an extension that names an object's own property (.constructor, .__proto__, .toString) is not known: octet-stream, and the file takes its bytes", async (t) => {
  const server = await serve(t);
  for (const path of ["report.constructor", "notes.__proto__", "a.toString", "b.hasOwnProperty"]) {
    const made = await server.api("POST", "/files", { path, size_bytes: 2 });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.file.content_type, "application/octet-stream", path);
    const sent = await put(server.port, `/v2/files/${made.body.file.file_id}`, Buffer.from("ok"), bearer(server));
    assert.deepEqual([sent.status, sent.json?.status, sent.json?.content_type], [200, "ready", "application/octet-stream"], `${path}: ${sent.text}`);
  }
});

test("a refusal that points at an upload route names it in full, under /v2", async (t) => {
  const server = await serve(t);
  const { api } = server;
  assert.equal((await api("POST", "/agents", agent("pointed"))).status, 201);
  const pending = (await api("POST", "/files", { path: "later.txt", size_bytes: 5 })).body.file;
  const answer = await api("POST", "/agents/pointed/runs", { input: { content: "Hello." }, file_ids: ["no-such-file", pending.file_id] });
  assert.equal(answer.status, 422, JSON.stringify(answer.body));
  const [unknown, notReady] = answer.body.error.fields.map((f) => f.message);
  assert.match(unknown, /reserve it with POST \/v2\/files\./);
  assert.ok(notReady.includes(`PUT /v2/files/${pending.file_id}`), notReady);
});

test("file_ids naming an unknown, pending or repeated file, or more than max_files_per_run, are refused 422 at file_ids before anything starts", async (t) => {
  const server = await serve(t);
  const { api } = server;
  assert.equal((await api("POST", "/agents", agent("refused"))).status, 201);
  const ready = await upload(server, "ok.txt", Buffer.from("ok"));
  const pending = (await api("POST", "/files", { path: "later.txt", size_bytes: 5 })).body.file;
  const refused = async (file_ids) => {
    const answer = await api("POST", "/agents/refused/runs", { input: { content: "Hello." }, file_ids });
    assert.deepEqual([answer.status, answer.body.error?.code], [422, "input_invalid"], JSON.stringify(answer.body));
    return answer.body.error.fields.map((f) => [f.field, f.reason]);
  };
  assert.deepEqual(await refused([ready.file_id, "no-such-file", pending.file_id]), [["file_ids[1]", "not_an_option"], ["file_ids[2]", "invalid"]]);
  assert.deepEqual(await refused([ready.file_id, ready.file_id]), [["file_ids", "duplicate"]]);
  assert.deepEqual(await refused([7, "../x"]), [["file_ids[0]", "wrong_type"], ["file_ids[1]", "wrong_type"]]);
  assert.deepEqual(await refused("not a list"), [["file_ids", "wrong_type"]]);
  const many = [];
  for (let i = 0; i <= MAX_FILES_PER_RUN; i++) many.push((await upload(server, `f${i}.txt`, Buffer.from(String(i)))).file_id);
  assert.deepEqual(await refused(many), [["file_ids", "too_many"]]);
  assert.deepEqual((await api("GET", "/agents/refused/runs")).body.runs, [], "no run");
  assert.deepEqual(runIds(server.data), [], "and no run directory");
  // At the limit, it starts.
  const full = await api("POST", "/agents/refused/runs", { input: { content: "Hello." }, file_ids: many.slice(0, MAX_FILES_PER_RUN) });
  assert.equal(full.status, 202, JSON.stringify(full.body));
  await follow(api, full.body.run_id, ["completed"]);
  // Each file, and the run's message beside them (inputs/message.md).
  assert.equal((await fileList(api, full.body.run_id)).filter((f) => f.path.startsWith("inputs/")).length, MAX_FILES_PER_RUN + 1);
  // None at all starts as a run with no file_ids does: its inputs folder holds its message alone.
  const none = await api("POST", "/agents/refused/runs", { input: { content: "Hello." }, file_ids: [] });
  assert.equal(none.status, 202, JSON.stringify(none.body));
  await follow(api, none.body.run_id, ["completed"]);
  assert.deepEqual(await readdir(join(runDir(server.data, none.body.run_id), "work", "inputs")), ["message.md"]);
});

test("the console's session sends a file's bytes: a PUT to a route marked raw takes any content type from the page's own origin; without it, or from another, it is no credential; nothing else changes", async (t) => {
  const server = await serve(t, { accounts: true, openSetup: true });
  const page = `http://127.0.0.1:${server.port}`;
  const made = await call(server.port, { method: "POST", path: "/v2/setup", headers: { "content-type": "application/json", origin: page }, body: { password: pw("owner") } });
  assert.equal(made.status, 201, made.text);
  const cookie = cookieOf(made);
  const reserve = async (path, size) => {
    const answer = await call(server.port, { method: "POST", path: "/v2/files", headers: { cookie, origin: page, "content-type": "application/json" }, body: { path, size_bytes: size } });
    assert.equal(answer.status, 201, answer.text);
    return answer.json.file;
  };
  const bytes = Buffer.from([0, 1, 2, 255, 254, 10, 13]);
  const file = await reserve("from-console.bin", bytes.length);
  const at = `/v2/files/${file.file_id}`;
  assert.equal((await put(server.port, at, bytes, { cookie, "content-type": "application/octet-stream" })).status, 401, "no Origin: the cookie is no credential");
  assert.equal((await put(server.port, at, bytes, { cookie, "content-type": "application/octet-stream", origin: "https://evil.example" })).status, 401, "another origin's cookie is no credential");
  assert.equal(JSON.parse(await readFile(join(server.data, "files", file.file_id, "file.json"), "utf8")).status, "pending");
  const sent = await put(server.port, at, bytes, { cookie, "content-type": "application/octet-stream", origin: page });
  assert.deepEqual([sent.status, sent.json?.status], [200, "ready"], sent.text);
  // Any content type: a browser sends a file's own.
  const pdf = await reserve("doc.pdf", 4);
  assert.equal((await put(server.port, `/v2/files/${pdf.file_id}`, Buffer.from("%PDF"), { cookie, "content-type": "application/pdf", origin: page })).status, 200);
  // A JSON route keeps the JSON rule, a POST and every other PUT included.
  assert.equal((await call(server.port, { method: "POST", path: "/v2/agents", headers: { cookie, origin: page, "content-type": "text/plain" }, body: JSON.stringify(agent("a0")) })).status, 401, "a non-JSON POST to a route not marked raw is still no credential");
  assert.equal((await call(server.port, { method: "POST", path: "/v2/agents", headers: { cookie, origin: page, "content-type": "application/json" }, body: agent("a1") })).status, 201);
  assert.equal((await call(server.port, { method: "PUT", path: "/v2/agents/a1/definition", headers: { cookie, origin: page, "content-type": "text/plain" }, body: JSON.stringify(agent("a1")) })).status, 401, "another PUT takes JSON only");
  // The token is unchanged: any content type, or none, and no Origin.
  const other = (await server.api("POST", "/files", { path: "by-token.bin", size_bytes: 3 })).body.file;
  assert.equal((await put(server.port, `/v2/files/${other.file_id}`, Buffer.from("abc"), bearer(server))).status, 200);
  // The mark: on uploadFile alone, and only a PUT may carry it.
  assert.deepEqual(ROUTES.filter((r) => r.raw).map((r) => `${r.method} ${r.name}`), ["POST createFile", "PUT uploadFile"]);
  assert.ok(ROUTES.filter((r) => r.raw).every((r) => r.method === "PUT" || r.method === "POST"), "only a PUT or a POST carries the mark");
  assert.deepEqual([takesBytes("PUT", "/files/x"), takesBytes("POST", "/files/x"), takesBytes("POST", "/files"), takesBytes("GET", "/files"), takesBytes("DELETE", "/files/x"), takesBytes("PUT", "/agents/x/home"), takesBytes("PUT", "/agents/x/definition"), takesBytes("POST", "/agents")], [true, false, true, false, false, false, false, false]);
});

// A run's message with a lone surrogate inside a held value: the matcher reads a lone surrogate as nothing, so the value
// reads whole in the message, and the run view, its timeline and its stream withhold it. UTF-8 has no bytes for one:
// written as it was, the file held a U+FFFD there, which shows, so the file's cut read and a share's export showed both
// halves around a character the person never wrote. Left out, the file holds the value whole and its cut cuts it; a
// surrogate pair is a character and stays.
test("a lone surrogate in a run's message is left out of inputs/message.md, so a held value split by one is cut there as in the message", async (t) => {
  const dir = await scratch(t);
  const [head, rest] = ["Qm7XcV2nLp9T", "wR4kB8yHs3Df"];
  await placeRunInputs(dir, "run-message-surrogate", workspaceAt(dir), [], `Say: ${head}\ud800${rest}, and \udfff alone, and a pair \ud83d\ude00 stays`);
  const text = await readFile(join(dir, "inputs", "message.md"), "utf8");
  const cut = cutFileText(text, [`${head}${rest}`]);
  assert.equal(cut.includes(head) || cut.includes(rest), false, cut);
  assert.equal(text, `Say: ${head}${rest}, and  alone, and a pair \ud83d\ude00 stays`);
});
