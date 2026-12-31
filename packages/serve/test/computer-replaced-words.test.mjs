// The words a run resumed on a fresh computer is told (computer-deps.ts): the owner's ready line, and the one note the
// model's next request carries (computerReplacedNote), by kind and mode, exactly. The note names no cause (a lost runner,
// a crash, a server's stop and a park all leave a fresh computer) and is labelled as the server's, as the cap's wrap-up is.
import assert from "node:assert/strict";
import { test } from "node:test";
import "../dist/workspace/index.js";
import { computerReadyTells, computerReadyWords, computerReplacedNote } from "../dist/workspace/computer-deps.js";

const HELLO = { os: "linux", arch: "amd64" };

test("the owner's ready line on a fresh computer: it's a new one, the one before gone with what was on it; in Mode 2 with the folder mounted, the run folder is kept", () => {
  for (const kind of ["desktop", "sandbox", "phone"]) {
    const ready = computerReadyWords({ provider: "E2B", kind, hello: HELLO, replaced: { kind } });
    assert.equal(ready, `The ${kind} is ready: Linux (amd64), from E2B. It's a new ${kind}: the one before is gone, with what was on it.`);
    const kept = computerReadyWords({ provider: "E2B", kind, hello: HELLO, replaced: { kind, folder: "archil" } });
    assert.equal(kept, `The ${kind} is ready: Linux (amd64), from E2B. It's a new ${kind}: the one before is gone, with what was on it. The run folder is kept.`);
  }
});

test("the owner's ready line on a fresh computer whose kept one another runner still holds and ends: it's a new one, and never that the one before is gone", () => {
  const why = (kind) => `The ${kind} wasn't kept: another runner kept it and couldn't take the run, so that runner ends it.`;
  for (const kind of ["desktop", "sandbox", "phone"]) {
    for (const held of [{}, { folder: "archil" }]) {
      const folder = held.folder ? " The run folder is kept." : "";
      const ready = computerReadyWords({ provider: "Docker", kind, hello: HELLO, replaced: { kind, ...held, elsewhere: true } });
      assert.doesNotMatch(ready, /is gone/, `the one before is still there for its runner to end, so never said gone: ${ready}`);
      assert.equal(ready, `The ${kind} is ready: Linux (amd64), from Docker. ${why(kind)} It's a new ${kind}; nothing on the one before comes with it.${folder}`);
      // Its provider refused it too, and that runner, still there, ends it: said as that runner's, the end the same.
      const both = computerReadyWords({ provider: "Docker", kind, hello: HELLO, replaced: { kind, ...held, elsewhere: true, refused: true } });
      assert.equal(both, ready, `refused, and still there for its runner to end: ${both}`);
    }
  }
});

test("the owner's ready line on a fresh computer whose kept one its provider refused: serve's words, never the provider's; a runner gone says so first", () => {
  for (const kind of ["desktop", "sandbox", "phone"]) {
    const refused = computerReadyWords({ provider: "Docker", kind, hello: HELLO, replaced: { kind, refused: true } });
    assert.equal(refused, `The ${kind} is ready: Linux (amd64), from Docker. The ${kind} wasn't kept: it couldn't be taken back. It's a new ${kind}: the one before is gone, with what was on it.`);
    const lost = computerReadyWords({ provider: "Docker", kind, hello: HELLO, replaced: { kind, lost: true, refused: true } });
    assert.equal(lost, `The ${kind} is ready: Linux (amd64), from Docker. The ${kind} wasn't kept: the runner that kept it is gone. It's a new ${kind}: the one before is gone, with what was on it.`);
  }
});

test("the model's note, each kind and mode, exactly", () => {
  const screen = "AgentRun server note: your computer was replaced. The earlier one is gone, with its screen and refs. Look at the screen again before acting.";
  for (const kind of ["desktop", "phone"]) {
    assert.equal(computerReplacedNote({ kind }), screen, `${kind}, Mode 1`);
    for (const folder of ["archil", "sync"]) {
      assert.equal(computerReplacedNote({ kind, folder }), `${screen} The run folder is kept.${folder === "archil" ? " What a program you had left running wrote last may be missing." : ""}`, `${kind}, ${folder}`);
      assert.match(computerReadyWords({ provider: "E2B", kind, hello: HELLO, replaced: { kind, folder } }), / The run folder is kept\.$/, `${kind}'s row, ${folder}`);
    }
  }
  assert.equal(computerReplacedNote({ kind: "sandbox" }), "AgentRun server note: your computer was replaced. The earlier one is gone, with its files and processes. Check its files again before relying on them.", "sandbox, Mode 1");
  for (const folder of ["bind", "archil"]) {
    assert.equal(computerReplacedNote({ kind: "sandbox", folder }), "AgentRun server note: your computer was replaced. The earlier one is gone, with its files and processes. The run folder is kept; anything outside it is gone." + (folder === "archil" ? " What a program you had left running wrote last may be missing." : ""), `sandbox, ${folder}`);
  }
  assert.equal(computerReplacedNote({ kind: "sandbox", folder: "bind" }, { root: "/workspace", cwd: "/workspace", run: "/workspace/runs/r/work" }), "AgentRun server note: your computer was replaced. The earlier one is gone, with its files and processes. Everything under /workspace is kept; anything outside it is gone.", "a run on its agent's one folder: more than the run's own is kept");
  assert.equal(computerReplacedNote({ kind: "sandbox", folder: "sync" }), "AgentRun server note: your computer was replaced. The earlier one is gone, with its files and processes. The new one starts with the run folder as it was last saved; anything outside it is gone.", "sandbox, synced");
});

test("a new computer that took the mounted folder while the one before was still being paused: what was saved is there, the newest changes may be missing, to the person and the model", () => {
  const kept = "The run folder is kept as it was last saved; the newest changes made on the one before may be missing.";
  for (const kind of ["sandbox", "desktop", "phone"]) {
    const replaced = { kind, folder: "archil", unsaved: true };
    const said = { provider: "Archil", kind, hello: HELLO, replaced };
    assert.equal(computerReadyWords(said), `The ${kind} is ready: Linux (amd64), from Archil. It's a new ${kind}: the one before is gone, with what was on it. ${kept}`);
    assert.equal(computerReadyTells(said), "computer_replaced_folder_kept");
  }
  assert.equal(computerReplacedNote({ kind: "sandbox", folder: "archil", unsaved: true }), `AgentRun server note: your computer was replaced. The earlier one is gone, with its files and processes. ${kept} Anything outside it is gone. Check its files again before relying on them.`);
  assert.equal(computerReplacedNote({ kind: "desktop", folder: "archil", unsaved: true }), `AgentRun server note: your computer was replaced. The earlier one is gone, with its screen and refs. Look at the screen again before acting. ${kept}`);
});

test("the model's note on a sandbox whose folder was bound from this machine and found here: it says the folder is kept and to check its files, and the owner's row stays as it was", () => {
  const replaced = { kind: "sandbox", folder: "bind", found: true };
  assert.equal(computerReplacedNote(replaced), "AgentRun server note: your computer was replaced. The earlier one is gone, with its files and processes. The run folder is kept; anything outside it is gone. Check its files again before relying on them.");
  const said = { provider: "E2B", kind: "sandbox", hello: HELLO, replaced };
  assert.equal(computerReadyWords(said), "The sandbox is ready: Linux (amd64), from E2B. It's a new sandbox: the one before is gone, with what was on it. The run folder is kept.");
  assert.equal(computerReadyTells(said), "computer_replaced_folder_kept");
});

test("a new sandbox's row and its step's name say what became of the run's folder: kept where it is the same folder, as it was last saved where it is a copy, nothing where it isn't known", () => {
  const said = (folder) => ({ provider: "E2B", kind: "sandbox", hello: HELLO, replaced: { kind: "sandbox", ...(folder ? { folder } : {}) } });
  const row = "The sandbox is ready: Linux (amd64), from E2B. It's a new sandbox: the one before is gone, with what was on it.";
  assert.deepEqual(["bind", "archil", "sync", undefined].map((folder) => [computerReadyWords(said(folder)), computerReadyTells(said(folder))]), [
    [`${row} The run folder is kept.`, "computer_replaced_folder_kept"],
    [`${row} The run folder is kept.`, "computer_replaced_folder_kept"],
    [`${row} It starts with the run folder as it was last saved.`, "computer_replaced_folder_kept"],
    [row, "computer_replaced"],
  ]);
});
