// Run in image-custody's disposable container before any jobs start. The image
// supplies two distinct users and the same account helper the runner uses.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { mirrorThreads, ROLLOUT } from "/opt/agentrun/packages/serve/dist/runner/pane-loop.js";
import { RUN_SLOTS, Slots, takePaneSlot } from "/opt/agentrun/packages/serve/dist/runner/run-child-host.js";

const helper = "/usr/local/bin/agentrun-runas";
const isolation = { kind: "uid", helper, first: RUN_SLOTS - 1, slots: 1 };
const slot = await takePaneSlot(isolation, new Slots(isolation.first, isolation.slots), console.error);
assert.ok(slot);
const outside = mkdtempSync("/tmp/pane-other-");
try {
  const sessions = join(slot.root, "sessions");
  mkdirSync(sessions);
  const { slot: number, uid } = await slot.prepare();
  assert.notEqual(uid, process.getuid());
  const file = join(sessions, "conversation.jsonl");
  const text = '{"turn":1}\n';
  execFileSync(helper, ["run", String(number), "--", "/bin/sh", "-c", 'umask 077; cat > "$1"', "write", file], { input: text, env: { PATH: "/usr/bin:/bin" } });
  assert.equal(statSync(file).uid, uid);
  assert.throws(() => readFileSync(file), { code: "EACCES" });

  // Same inode, owner and group. Moving it out of the home must prevent sharing.
  const moved = join(outside, "other.jsonl");
  renameSync(file, moved);
  assert.equal(await slot.share(moved), false);
  assert.equal(statSync(moved).mode & 0o777, 0o600);
  renameSync(moved, file);

  const journal = [];
  const sizes = new Map();
  const put = async (path, text) => journal.push({ kind: ROLLOUT, data: { path, text } });
  await mirrorThreads(slot.root, sizes, put, { share: slot.share });
  assert.equal(statSync(file).mode & 0o777, 0o640);
  assert.equal(readFileSync(file, "utf8"), text);
  await mirrorThreads(slot.root, sizes, put, { share: slot.share });
  assert.deepEqual(journal, [{ kind: ROLLOUT, data: { path: "conversation.jsonl", text } }]);
} finally {
  await slot.release();
  rmSync(outside, { recursive: true, force: true });
}
