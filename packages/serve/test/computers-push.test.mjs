// POST /v2/computers/held/{id}/push (computers-push.ts): the archive read, `ignore` applied, files_hash over paths,
// modes and bytes, the push sent through the computer's tar.push calls, and a push of the same files again answered
// unchanged with nothing sent. A fake computer takes the calls; the archive it is sent is read back.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { test } from "node:test";
import { tarOf, untar } from "@parcha/agentrun-computer";
import { memoryWalks } from "./computers-held-fixture.mjs";

const { filesHash, ignored, ignorePatterns, pushAnswer, pushOf } = await import("../dist/computers-push.js");

const file = (name, text, mode = 0o644, mtime = 1_700_000_000) => ({ name, type: "file", mode, mtime, body: Buffer.from(text) });
const dir = (name, mtime = 1_700_000_000) => ({ name, type: "dir", mode: 0o755, mtime });
const TREE = [dir("app"), file("app/main.py", "print('hi')\n"), file("app/run.sh", "#!/bin/sh\n", 0o755), { name: "app/link", type: "symlink", mode: 0o777, mtime: 0, link: "main.py" }, dir("app/node_modules"), file("app/node_modules/x.js", "x"), file("app/a.pyc", "\0")];

/** A computer that takes tar.push.begin/write/end, keeping what it was sent; `refuse`: an end refused in those words. */
function fakeComputer({ refuse } = {}) {
  const calls = [];
  const sent = [];
  return {
    calls,
    received: () => untar(Buffer.concat(sent)),
    client: {
      call: async (method, params) => {
        calls.push(method);
        if (method === "tar.push.begin") return { ok: true, value: { id: "push-1" } };
        if (method === "tar.push.write") return sent.push(Buffer.from(params.data, "base64")), { ok: true, value: {} };
        if (method === "tar.push.end") return refuse ? { ok: false, error: { code: "denied", message: refuse } } : { ok: true, value: { entries: untar(Buffer.concat(sent)).length } };
        return assert.fail(`no ${method}`);
      },
    },
  };
}

const query = (fields) => {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) for (const one of [value].flat()) search.append(name, one);
  return search;
};

test("files_hash is over names, kinds, permission bits and bytes: not the archive's order, times, owners or gzip; a byte, a mode or a name changed changes it", () => {
  const hash = (entries, zip = false) => pushOf(zip ? gzipSync(tarOf(entries)) : tarOf(entries), []).filesHash;
  const base = hash(TREE);
  assert.match(base, /^[0-9a-f]{64}$/);
  assert.equal(hash([...TREE].reverse()), base, "order");
  assert.equal(hash(TREE.map((one) => ({ ...one, mtime: 42 }))), base, "times");
  assert.equal(hash(TREE, true), base, "gzip");
  assert.equal(hash(TREE.map((one) => ({ ...one, name: `./${one.name}` }))), base, "a ./ before each name");
  assert.notEqual(hash(TREE.map((one) => (one.name === "app/main.py" ? { ...one, body: Buffer.from("print('ho')\n") } : one))), base, "a byte");
  assert.notEqual(hash(TREE.map((one) => (one.name === "app/main.py" ? { ...one, mode: 0o600 } : one))), base, "a mode");
  assert.notEqual(hash(TREE.map((one) => (one.name === "app/main.py" ? { ...one, name: "app/Main.py" } : one))), base, "a name");
  assert.notEqual(hash(TREE.map((one) => (one.name === "app/link" ? { ...one, link: "run.sh" } : one))), base, "a link's target");
  // Spelled out, as the route's description gives it: sorted by name, each kind's letter, name, mode in octal, then a
  // file's length and bytes or a link's target, each part ended by NUL.
  const spelled = createHash("sha256").update(["d", "b", "755", "", "f", "b/a", "644", "2", "xy", "l", "c", "777", "b/a", ""].join("\x00")).digest("hex");
  assert.equal(filesHash([{ name: "c", type: "symlink", mode: 0o777, link: "b/a" }, { name: "b/a", type: "file", mode: 0o644, body: Buffer.from("xy") }, { name: "b", type: "dir", mode: 0o755 }]), spelled);
});

/** A one-entry archive whose entry is a hard link (type flag 1), its header's checksum made again. */
function hardLinkTar() {
  const tar = tarOf([file("hard", "")]);
  tar[156] = "1".charCodeAt(0);
  tar.fill(" ", 148, 156);
  const sum = tar.subarray(0, 512).reduce((total, byte) => total + byte, 0);
  tar.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return tar;
}

test("ignore: a pattern with no / matches any one part, one with a / the path from the top; a folder matched leaves out all in it; * stays in a part, ** crosses parts", () => {
  const out = (patterns, name) => ignored(name, ignorePatterns(patterns));
  assert.ok(out(["node_modules"], "app/node_modules/x.js"));
  assert.ok(out(["*.pyc"], "app/a.pyc"));
  assert.ok(!out(["*.pyc"], "app/a.py"));
  assert.ok(out(["app/node_modules"], "app/node_modules/deep/x.js"));
  assert.ok(!out(["node_modules/x.js"], "app/node_modules/x.js"), "a / pattern is from the top");
  assert.ok(out(["app/*/x.js"], "app/node_modules/x.js"));
  assert.ok(!out(["app/*.js"], "app/node_modules/x.js"), "* stays in one part");
  assert.ok(out(["app/**.js"], "app/node_modules/x.js"), "** crosses parts");
  assert.ok(out(["a?p"], "app/x"));
  assert.ok(!out(["a.p"], "app/x"), "a . is a dot, not any character");
  assert.throws(() => ignorePatterns([""]), (error) => error.code === "input_invalid");
  assert.throws(() => ignorePatterns(Array.from({ length: 101 }, (_, i) => `p${i}`)), (error) => error.code === "input_invalid");

  const pushed = pushOf(tarOf(TREE), ignorePatterns(["node_modules", "*.pyc"]));
  assert.deepEqual(untar(pushed.tar).map((one) => one.name).sort(), ["app", "app/link", "app/main.py", "app/run.sh"]);
  assert.deepEqual([pushed.files, pushed.bytes], [2, "print('hi')\n".length + "#!/bin/sh\n".length]);
});

test("a push sends the archive through tar.push, its entries' modes and bytes kept and their times zeroed; the same files again answer unchanged with nothing sent, unless force; other files push again", async () => {
  const walks = memoryWalks();
  const computer = fakeComputer();
  const body = gzipSync(tarOf(TREE));
  const first = await pushAnswer(computer.client, walks, "run-1", body, query({ to: "/home/user/app", ignore: "node_modules,*.pyc" }));
  assert.deepEqual({ ...first, files_hash: undefined }, { id: "run-1", to: "/home/user/app", files_hash: undefined, files: 2, bytes: 22, unchanged: false, entries: 4 });
  assert.deepEqual(computer.calls, ["tar.push.begin", "tar.push.write", "tar.push.end"]);
  const got = computer.received();
  assert.deepEqual(got.map((one) => [one.name, one.type, one.mode, one.mtime ?? 0]).sort(), [["app", "dir", 0o755, 0], ["app/link", "symlink", 0o777, 0], ["app/main.py", "file", 0o644, 0], ["app/run.sh", "file", 0o755, 0]]);
  assert.equal(Buffer.from(got.find((one) => one.name === "app/main.py").body).toString(), "print('hi')\n");

  const again = await pushAnswer(computer.client, walks, "run-1", tarOf([...TREE].reverse()), query({ to: "/home/user/app", ignore: ["node_modules", "*.pyc"] }));
  assert.deepEqual([again.unchanged, again.entries, again.files_hash], [true, 0, first.files_hash]);
  assert.equal(computer.calls.length, 3, "nothing sent");

  const forced = await pushAnswer(computer.client, walks, "run-1", body, query({ to: "/home/user/app", ignore: "node_modules,*.pyc", force: "true" }));
  assert.deepEqual([forced.unchanged, forced.entries], [false, 4]);
  const elsewhere = await pushAnswer(computer.client, walks, "run-1", body, query({ to: "/home/user/other", ignore: "node_modules,*.pyc" }));
  assert.equal(elsewhere.unchanged, false, "another folder is another push");
  const other = await pushAnswer(computer.client, walks, "run-2", body, query({ to: "/home/user/app", ignore: "node_modules,*.pyc" }));
  assert.equal(other.unchanged, false, "another computer is another push");
  const changed = await pushAnswer(computer.client, walks, "run-1", tarOf([...TREE, file("app/new.txt", "n")]), query({ to: "/home/user/app", ignore: "node_modules,*.pyc" }));
  assert.equal(changed.unchanged, false);
  const back = await pushAnswer(computer.client, walks, "run-1", body, query({ to: "/home/user/app", ignore: "node_modules,*.pyc" }));
  assert.equal(back.unchanged, false, "only the last push's hash is the one compared");
});

test("a computer's refusal is 409 push_refused in its words and keeps no hash, so the next push is sent", async () => {
  const walks = memoryWalks();
  const refused = fakeComputer({ refuse: "permission denied: /root/app" });
  await assert.rejects(pushAnswer(refused.client, walks, "run-1", tarOf(TREE), query({ to: "/root/app" })), (error) => (assert.equal(error.code, "push_refused"), assert.match(error.message, /permission denied/), assert.equal(error.extra.details.code, "denied"), true));
  const next = fakeComputer();
  assert.equal((await pushAnswer(next.client, walks, "run-1", tarOf(TREE), query({ to: "/root/app" }))).unchanged, false);
});

test("what a push refuses before anything is sent: no to, a relative or .. to, force not a boolean (422); a body that is no archive, a .. or absolute name, a hard link (400)", async () => {
  const computer = fakeComputer();
  const push = (body, fields) => pushAnswer(computer.client, memoryWalks(), "run-1", body, query(fields));
  const code = (expected) => (error) => (assert.equal(error.code, expected, error.message), true);
  await assert.rejects(push(tarOf(TREE), {}), code("input_invalid"));
  await assert.rejects(push(tarOf(TREE), { to: "app" }), code("input_invalid"));
  await assert.rejects(push(tarOf(TREE), { to: "/home/../etc" }), code("input_invalid"));
  await assert.rejects(push(tarOf(TREE), { to: "/a", force: "yes" }), code("input_invalid"));
  await assert.rejects(push(Buffer.from("not a tar at all, just some words that are long enough".repeat(20)), { to: "/a" }), code("bad_request"));
  await assert.rejects(push(gzipSync(Buffer.from("x")).subarray(0, 8), { to: "/a" }), code("bad_request"));
  await assert.rejects(push(tarOf([file("../escape", "x")]), { to: "/a" }), code("bad_request"));
  await assert.rejects(push(tarOf([file("/etc/passwd", "x")]), { to: "/a" }), code("bad_request"));
  await assert.rejects(push(hardLinkTar(), { to: "/a" }), code("bad_request"));
  assert.deepEqual(computer.calls, [], "nothing sent");
});
