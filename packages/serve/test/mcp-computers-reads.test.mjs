// computers_call's pageable reads answer whole or capped, never cut inside a value. files.read and process.read keep the
// longest start of their bytes whose answer fits MAX_TEXT, as text where it is UTF-8 (cut on a character) and base64
// otherwise, with eof (or exited) false, nextOffset where to read on, and a note naming both. tar.pull.read asks the
// computer for no more than fits. An answer that fits today is answered as it was.
import assert from "node:assert/strict";
import { test } from "node:test";

const { computerTools } = await import("../dist/mcp-computers.js");
const { MAX_TEXT } = await import("../dist/mcp-tool.js");

const call = computerTools().find((one) => one.name === "computers_call");
const answered = (body) => ({ status: 200, headers: {}, bytes: Buffer.from(JSON.stringify(body)), tooBig: false });
const CHUNK = 512 * 1024;

/** A computer answering each call with `answer(body)`, every body it was sent recorded. */
function computer(answer) {
  const sent = [];
  return { sent, context: { call: async (request) => (sent.push(request.body), answered(answer(request.body))), origin: "http://serve.test", version: "0", requestId: "req_test" } };
}

/** Bytes that are not UTF-8 anywhere (0xff never is). */
const binary = (size) => Buffer.from(Array.from({ length: size }, (_, index) => (index % 3 === 0 ? ((index * 7) % 255) | 0x80 : 0xff)));

/** A computer holding a file of `content`, read as the protocol does: offset, length (512 KiB at most). */
const files = (content) => computer((body) => {
  assert.equal(body.method, "files.read");
  const { offset = 0, length = CHUNK } = body.params ?? {};
  assert.ok(length <= CHUNK);
  const part = content.subarray(offset, offset + length);
  return { ok: true, value: { data: part.toString("base64"), eof: offset + part.length >= content.length, size: content.length } };
});

const textOf = (result) => {
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, "text");
  return result.content[0].text;
};
const bytesOf = (value) => Buffer.from(value.data, value.encoding === "utf8" ? "utf8" : "base64");
const read = (server, offset, length) => call.run({ id: "run-1", method: "files.read", params: { path: "/f", offset, ...(length === undefined ? {} : { length }) } }, server.context);

/** A capped answer: whole JSON within MAX_TEXT, eof false, nextOffset past the bytes shown, the note naming both. */
function assertCapped(result, offset) {
  const text = textOf(result);
  assert.ok(Buffer.byteLength(text) <= MAX_TEXT, `${Buffer.byteLength(text)} bytes`);
  const body = JSON.parse(text);
  assert.deepEqual(result.structuredContent, body);
  const shown = bytesOf(body.value).length;
  assert.equal(body.value.eof, false);
  assert.equal(body.value.nextOffset, offset + shown);
  assert.ok(body.note.includes(String(shown)) && body.note.includes(String(offset + shown)), body.note);
  return body.value;
}

for (const length of [524288, 49152]) {
  test(`a binary files.read of ${length} bytes answers whole, with its capped length and next offset`, async () => {
    const content = binary(700_000);
    const server = files(content);
    const result = await read(server, 1000, length);
    const value = assertCapped(result, 1000);
    assert.equal(value.encoding, "base64");
    assert.deepEqual(bytesOf(value), content.subarray(1000, value.nextOffset));
    // The longest that fits: three bytes more (one base64 group) would not.
    const more = content.subarray(1000, value.nextOffset + 3).toString("base64");
    assert.ok(Buffer.byteLength(textOf(result)) - value.data.length + more.length > MAX_TEXT);
    assert.equal(server.sent[0].params.length, Math.min(length, MAX_TEXT));
  });
}

for (const [name, unit] of [["two-byte", "é"], ["three-byte", "中"], ["astral", "😀"], ["control", "\x01"], ["escaped", 'a"\\\n'], ["byte order mark", "﻿a"]]) {
  test(`${name} text at the boundary stays text, cut on a character, and reads on byte-exact`, async () => {
    const content = Buffer.from(unit.repeat(Math.floor(200_000 / Buffer.byteLength(unit))), "utf8");
    const server = files(content);
    const parts = [];
    for (let offset = 0; ; ) {
      const result = await read(server, offset, 524288);
      const body = JSON.parse(textOf(result));
      assert.equal(body.value.encoding, "utf8");
      assert.ok(Buffer.byteLength(textOf(result)) <= MAX_TEXT);
      parts.push(bytesOf(body.value));
      if (body.value.eof) {
        assert.equal(body.value.nextOffset, undefined);
        assert.equal(body.note, undefined);
        break;
      }
      const value = assertCapped(result, offset);
      // The next character would not fit as well.
      const following = [...content.subarray(value.nextOffset, value.nextOffset + 4).toString("utf8")][0];
      const more = { ...body, value: { ...value, data: value.data + following } };
      assert.ok(Buffer.byteLength(JSON.stringify(more)) > MAX_TEXT);
      offset = value.nextOffset;
    }
    assert.ok(Buffer.concat(parts).equals(content));
    assert.ok(parts.length > 1);
  });
}

test("a binary file read on by nextOffset comes back byte-exact", async () => {
  const content = binary(700_000);
  const server = files(content);
  const parts = [];
  for (let offset = 0; ; ) {
    const result = await read(server, offset, 524288);
    const value = JSON.parse(textOf(result)).value;
    parts.push(bytesOf(value));
    if (value.eof) break;
    offset = assertCapped(result, offset).nextOffset;
  }
  assert.ok(Buffer.concat(parts).equals(content));
});

for (const [name, content, offset, length] of [["small", Buffer.from("hello"), 0, undefined], ["ascii-60k", Buffer.alloc(60_000, "x"), 0, 524288], ["tail", Buffer.alloc(70_000, "x"), 69_000, undefined], ["binary-40k", binary(40_000), 0, 49152]]) {
  test(`a files.read that fits is answered as it always was: ${name}`, async () => {
    const result = await read(files(content), offset, length);
    const part = content.subarray(offset);
    let utf8;
    try {
      utf8 = new TextDecoder("utf-8", { fatal: true }).decode(part);
    } catch {}
    const value = utf8 === undefined ? { data: part.toString("base64"), eof: true, size: content.length, encoding: "base64" } : { data: utf8, eof: true, size: content.length, encoding: "utf8" };
    const expected = { ok: true, value };
    assert.deepEqual(result, { content: [{ type: "text", text: JSON.stringify(expected) }], structuredContent: expected });
  });
}

test("a read whose bytes begin with a byte order mark keeps it, as every other byte", async () => {
  const content = Buffer.from("\ufeffhello", "utf8");
  const result = await read(files(content), 0, undefined);
  assert.equal(result.structuredContent.value.encoding, "utf8");
  assert.ok(bytesOf(result.structuredContent.value).equals(content), JSON.stringify(result.structuredContent));
  const ran = await call.run({ id: "run-1", method: "exec.run", params: { argv: ["cat"] } }, computer(() => ({ ok: true, value: { exitCode: 0, stdout: content.toString("base64"), stderr: "" } })).context);
  assert.equal(ran.structuredContent.value.stdout, "\ufeffhello");
});

/** A process whose stdout is `content` and which has ended, its ring having dropped the first `dropped` bytes. */
const stream = (content, dropped = 0) => computer((body) => {
  assert.equal(body.method, "process.read");
  const { offset, maxBytes = CHUNK } = body.params;
  assert.ok(maxBytes <= CHUNK);
  const start = Math.max(offset, dropped);
  const part = content.subarray(start, start + maxBytes);
  const end = start + part.length;
  return { ok: true, value: { data: part.toString("base64"), nextOffset: end, dropped: start - offset, exited: end >= content.length, size: content.length } };
});
const processRead = (server, offset) => call.run({ id: "run-1", method: "process.read", params: { id: "p1", stream: "stdout", offset } }, server.context);

for (const [name, content] of [["binary", binary(300_000)], ["text", Buffer.from("é".repeat(150_000), "utf8")]]) {
  test(`a long ${name} process.read is capped with exited false and reads on byte-exact`, async () => {
    const server = stream(content);
    const parts = [];
    for (let offset = 0; ; ) {
      const result = await processRead(server, offset);
      const text = textOf(result);
      assert.ok(Buffer.byteLength(text) <= MAX_TEXT);
      const body = JSON.parse(text);
      parts.push(bytesOf(body.value));
      assert.ok(server.sent.at(-1).params.maxBytes <= MAX_TEXT);
      if (body.value.exited) {
        assert.equal(body.value.nextOffset, content.length);
        assert.equal(body.note, undefined);
        break;
      }
      assert.equal(body.value.nextOffset, offset + parts.at(-1).length);
      assert.ok(body.note.includes(String(parts.at(-1).length)) && body.note.includes(String(body.value.nextOffset)), body.note);
      offset = body.value.nextOffset;
    }
    assert.ok(Buffer.concat(parts).equals(content));
    assert.ok(parts.length > 2);
  });
}

test("a process.read that fits is answered as it always was", async () => {
  const result = await processRead(stream(Buffer.from("done\n")), 0);
  const expected = { ok: true, value: { data: "done\n", nextOffset: 5, dropped: 0, exited: true, size: 5, encoding: "utf8" } };
  assert.deepEqual(result, { content: [{ type: "text", text: JSON.stringify(expected) }], structuredContent: expected });
});

test("a capped process.read whose ring dropped bytes reads on from where its bytes end", async () => {
  const content = binary(300_000);
  const result = await processRead(stream(content, 5000), 0);
  const value = JSON.parse(textOf(result)).value;
  const shown = bytesOf(value);
  assert.deepEqual([value.dropped, value.nextOffset, value.exited], [5000, 5000 + shown.length, false]);
  assert.ok(shown.equals(content.subarray(5000, 5000 + shown.length)));
});

test("a tar.pull.read is read in answers that fit and comes back byte-exact; a smaller maxBytes goes as given", async () => {
  const archive = binary(400_000);
  let at = 0;
  const server = computer((body) => {
    assert.equal(body.method, "tar.pull.read");
    const part = archive.subarray(at, at + (body.params?.maxBytes ?? CHUNK));
    at += part.length;
    return { ok: true, value: { data: part.toString("base64"), eof: at >= archive.length } };
  });
  const parts = [];
  for (;;) {
    const result = await call.run({ id: "run-1", method: "tar.pull.read", params: { id: "t1" } }, server.context);
    const text = textOf(result);
    assert.ok(Buffer.byteLength(text) <= MAX_TEXT);
    const value = JSON.parse(text).value;
    parts.push(Buffer.from(value.data, "base64"));
    if (value.eof) break;
  }
  assert.ok(Buffer.concat(parts).equals(archive));
  const small = computer(() => ({ ok: true, value: { data: "aGk=", eof: true } }));
  const result = await call.run({ id: "run-1", method: "tar.pull.read", params: { id: "t1", maxBytes: 10 } }, small.context);
  assert.equal(small.sent[0].params.maxBytes, 10);
  assert.deepEqual(result.structuredContent, { ok: true, value: { data: "aGk=", eof: true } });
});

test("four-byte text at every alignment is cut on a character, never showing a replacement character, and reads on byte-exact", async () => {
  // `lead` ASCII bytes move where MAX_TEXT falls inside a four-byte character: a piece of one would cost three bytes
  // written (U+FFFD), less than the whole one, so it could fit where the character does not.
  for (let lead = 0; lead < 4; lead += 1) {
    const content = Buffer.concat([Buffer.alloc(lead, "a"), Buffer.from("😀".repeat(50_000), "utf8")]);
    const server = files(content);
    const parts = [];
    for (let offset = 0; ; ) {
      const value = JSON.parse(textOf(await read(server, offset, 524288))).value;
      assert.ok(!value.data.includes("\ufffd"), `lead ${lead}, offset ${offset}`);
      parts.push(bytesOf(value));
      if (value.eof) break;
      offset = value.nextOffset;
    }
    assert.ok(Buffer.concat(parts).equals(content), `lead ${lead}`);
  }
});

test("a read that begins with a byte order mark and crosses the cap keeps it, and its nextOffset counts its bytes", async () => {
  const content = Buffer.from(`﻿${"a".repeat(100_000)}`, "utf8");
  const first = JSON.parse(textOf(await read(files(content), 0, undefined))).value;
  assert.equal(first.encoding, "utf8");
  assert.ok(first.data.startsWith("﻿"));
  assert.equal(first.nextOffset, Buffer.byteLength(first.data));
  assert.ok(first.nextOffset < content.length);
  assert.ok(Buffer.from(first.data, "utf8").equals(content.subarray(0, first.nextOffset)));
  const value = JSON.parse(textOf(await processRead(stream(content), 0))).value;
  assert.ok(value.data.startsWith("﻿"));
  assert.equal(value.exited, false);
  assert.equal(value.nextOffset, Buffer.byteLength(value.data));
  assert.ok(Buffer.from(value.data, "utf8").equals(content.subarray(0, value.nextOffset)));
});

test("a method named for an inherited property is sent as given, never taken for a read", async () => {
  for (const method of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
    const server = computer(() => ({ ok: false, error: { code: "unknown_method", message: `no method ${method}` } }));
    const result = await call.run({ id: "run-1", method, params: { path: "/f" } }, server.context);
    assert.deepEqual(server.sent, [{ method, params: { path: "/f" } }], method);
    assert.equal(result.isError, true, method);
    assert.equal(result.structuredContent.error.code, "unknown_method", method);
  }
});
