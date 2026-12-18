// A session file held in memory (memoryFile) reads as the same file on disk does, for each source a pane mirrors
// (Claude Code's, Codex's, pi's): serve's pane timeline reads a pane's transcript from the run's journal so, never
// writing it to a disk.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { memoryFile, openSession, readSession } from "../dist/index.js";
import { anthropicUsage, claudeAnswer, claudeFile, claudeUser, codexAnswer, codexContext, codexFile, codexMeta, codexTokens, codexUser, openaiUsage, piAnswer, piFile, piMeta, piUser, tempHome, writeJsonl } from "./fixtures.mjs";

/** What a read of the session says, but where its file is. */
const read = async (file, source) => {
  const { file: _, ...session } = await readSession(file, source);
  return session;
};

test("a session file in memory reads as the same file on disk, for Claude Code, Codex and pi", async (t) => {
  const home = await tempHome(t);
  const files = {
    "claude-code": [claudeFile(home), [claudeUser({ uuid: "u1", text: "hello" }), claudeAnswer({ uuid: "a1", msg: "m1", req: "r1", usage: anthropicUsage(10, 2), i: 1 })]],
    codex: [codexFile(home), [codexMeta("thread-1"), codexContext(), codexUser("hello"), codexAnswer("Done."), codexTokens(openaiUsage(10, 0, 2), openaiUsage(10, 0, 2))]],
    pi: [piFile(home), [piMeta(), piUser("hello"), piAnswer({ input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12 })]],
  };
  for (const [source, [file, records]] of Object.entries(files)) {
    await writeJsonl(file, records);
    const held = memoryFile(file.split("/").slice(-3).join("/"), await readFile(file));
    try {
      const fromDisk = await read(file, source);
      assert.ok(fromDisk.turns.length >= 2, `${source}: a turn read from disk`);
      assert.deepEqual(await read(held.file, source), fromDisk, `${source}: the same session from memory`);
    } finally {
      held.drop();
    }
  }
});

test("a memory file is read as its bytes from any position, its size theirs; dropped, it is no file", async () => {
  const held = memoryFile("x.jsonl", Buffer.from("héllo\n"));
  const handle = await openSession(held.file);
  assert.equal((await handle.stat()).size, 7);
  const buffer = Buffer.alloc(16);
  assert.equal((await handle.read(buffer, 0, 16, 1)).bytesRead, 6);
  assert.equal(buffer.subarray(0, 6).toString("utf8"), "éllo\n");
  assert.equal((await handle.read(buffer, 0, 16, 7)).bytesRead, 0, "nothing past its end");
  await handle.close();
  assert.notEqual(memoryFile("x.jsonl", Buffer.from("a\n")).file, held.file, "each its own name");
  held.drop();
  await assert.rejects(openSession(held.file), /ENOENT/);
});
