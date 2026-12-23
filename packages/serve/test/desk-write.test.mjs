// desk_write (workspace/desk-write.ts): a pane's one way to write the workspace disk's desk/ and its own agent's folder,
// through the server, since its /ws is read-only. Over a fake disk that records each PUT.
import assert from "node:assert/strict";
import { test } from "node:test";
import { deskRefusal, deskWriter, DESK_WRITE_BYTES } from "../dist/workspace/desk-write.js";
import { agentFolderKey } from "../dist/workspace/workspace-disk.js";

/** A disk that records each putObject, and answers each read as nothing there. */
const diskOf = () => {
  const puts = [];
  const notFound = () => Object.assign(new Error("NoSuchKey"), { status: 404 });
  return {
    puts,
    putObject: async (key, body) => void puts.push({ key, text: Buffer.from(body).toString("utf8") }),
    getRange: async () => { throw notFound(); },
    head: async () => { throw notFound(); },
    headObject: async () => { throw notFound(); },
    list: async () => ({ items: [], truncated: false }),
  };
};

test("deskRefusal: desk/ and the agent's own AGENTS.md are written; its runs/ and the rest of its folder, its workspace, another agent's folder, wt/, repos/ and the root never are", () => {
  const own = agentFolderKey("claude");
  const other = agentFolderKey("codex");
  for (const rel of ["desk/AGENTS.md", "desk/notes/plan.md", `${own}/AGENTS.md`]) assert.equal(deskRefusal(rel, "claude"), undefined, rel);
  for (const rel of [`${own}/runs/r1/work/answer.txt`, `${own}/runs/r1/AGENTS.md`, `${own}/notes.md`, `${own}/home/x`, `${own}/AGENTS.md/x`]) assert.match(deskRefusal(rel, "claude"), /a pane writes desk\/ and its own agent's instructions/, rel);
  assert.match(deskRefusal(`${own}/workspace/hello.txt`, "claude"), /this pane's own \/workspace: write it there directly/);
  assert.match(deskRefusal(`${own}/workspace`, "claude"), /own \/workspace/);
  assert.match(deskRefusal(`${other}/AGENTS.md`, "claude"), /another agent's folder is that agent's own/);
  for (const rel of ["wt/p1/x", "repos/r/HEAD", "top.txt"]) assert.match(deskRefusal(rel, "claude"), /a pane writes desk\/ and its own agent's instructions/, rel);
});

test("deskWriter: a file written whole by one PUT, named as the disk holds it or as the pane reads it under /ws; a refused path or too large a file writes nothing", async () => {
  const disk = diskOf();
  const write = deskWriter(disk, "claude");
  const own = agentFolderKey("claude");
  const done = await write("desk/AGENTS.md", "When asked for the workspace word, say BANANA.");
  assert.equal(done.ok, true, done.text);
  assert.match(done.text, /^Wrote desk\/AGENTS\.md \(46 bytes\)\. Every pane reads it at \/ws\/desk\/AGENTS\.md/);
  assert.ok((await write(`/ws/${own}/AGENTS.md`, "mine")).ok, "a path as the pane names it");
  assert.deepEqual(disk.puts, [{ key: "desk/AGENTS.md", text: "When asked for the workspace word, say BANANA." }, { key: `${own}/AGENTS.md`, text: "mine" }]);

  for (const [path, words] of [
    [`${agentFolderKey("codex")}/AGENTS.md`, /another agent's folder/],
    [`/ws/${own}/workspace/x.txt`, /own \/workspace/],
    ["desk/../wt/p1/x", /Nothing was written: /],
    ["desk", /desk\/ is a folder/],
    ["wt/p1/x", /wt\/ holds one folder per pane/],
  ]) {
    const refused = await write(path, "x");
    assert.equal(refused.ok, false, path);
    assert.equal(refused.refused, true, path);
    assert.match(refused.text, words, path);
  }
  const big = await write("desk/big.txt", "x".repeat(DESK_WRITE_BYTES + 1));
  assert.match(big.text, /desk_write writes at most 131072/);
  assert.equal(disk.puts.length, 2, "nothing refused was written");
});

test("deskWriter: a call stopped before its write ran (cancelled while it waited in the pane's queue) writes nothing and says so", async () => {
  const disk = diskOf();
  const write = deskWriter(disk, "claude");
  const stopped = new AbortController();
  stopped.abort();
  const answer = await write("desk/notes.md", "late", stopped.signal);
  assert.equal(answer.ok, false);
  assert.match(answer.text, /^Nothing was written to desk\/notes\.md: the call was stopped before its write ran\.$/);
  assert.deepEqual(disk.puts, [], "the shared file is left as it was");
  assert.ok((await write("desk/notes.md", "now", new AbortController().signal)).ok, "a live call writes");
});
