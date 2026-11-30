// A run's inputs/ holds what its caller gave it: the uploads and the message the server copies there before the run
// starts (uploads.ts), which the run's manifest lists as its input files on every turn (run-manifest.ts inputFiles). A file
// a tool makes is never one of those, so the tool gate refuses a save that lands at or under inputs/: a browser
// screenshot's save_as, computer_screenshot's save_as (as the kernel saves it: savePathOf) and web_save's path. The path is
// held as the filed-folder check holds it: `./`, `//`, `..` and absolute spellings by every name of the run's folder,
// each segment folded as a disk that folds names takes it. The agent's own write and edit are not refused there: editing
// a file it was given, in place, can be what it was asked to do.
import assert from "node:assert/strict";
import { test } from "node:test";
import { savePathOf } from "@parcha/agentrun-kernel/kernel";
import { runnerGate, verdictOf } from "./gate-support.mjs";

const RUN = "/nonexistent/run";
const ALLOW = { read: { permission: "allow" }, write: { permission: "allow" }, edit: { permission: "allow" }, bash: { permission: "allow" }, desktop: { permission: "allow" }, web_save: { permission: "allow" }, browser: { permission: "allow" } };
const NOT_RUN = "It was not run: nothing was sent and nothing was charged.";
/** The refusal of `tool` saving at `given`. */
const refusal = (tool, given) => `${tool} can't be called: ${given} is in inputs/, the folder of the files given to this run (its uploads and its message), so a file a tool makes is not saved there; give a path outside inputs/. ${NOT_RUN}`;

const gateOn = (harness = "pi") => runnerGate({ settings: ALLOW, harness, root: RUN, tools: ["read", "write", "edit", "bash", "web_save", "browser"] });

test("a browser screenshot's save_as at or under inputs/ is refused, by every spelling that lands there; one elsewhere, or with no save_as, runs", async () => {
  const gate = gateOn();
  for (const given of ["inputs/aq1-s1b-B2-c.png", "./inputs/x.png", "inputs//x.png", "notes/../inputs/x.png", "Inputs/x.png", `${RUN}/inputs/x.png`, "/workspace/inputs/x.png", "inputs/sub/x.png"]) {
    assert.equal(await verdictOf(gate, "screenshot", { save_as: given }), refusal("screenshot", given), `screenshot ${given}`);
  }
  for (const given of ["shots/walk.png", "x.png", "inputs-old/x.png", "my-inputs/x.png", "shots/inputs/x.png"]) {
    assert.equal(await verdictOf(gate, "screenshot", { save_as: given }), "allow", `screenshot ${given}`);
  }
  assert.equal(await verdictOf(gate, "screenshot", {}), "allow");
});

test("computer_screenshot's save_as is held as the kernel saves it: inputs/ and a ~ or file: prefix that normalizes into it are refused; one elsewhere runs as a shot with no save_as does", async () => {
  const gate = gateOn();
  for (const given of ["inputs/shot.png", "~/../inputs/shot.png", "file:x/../inputs/shot.png", "Inputs/sub/shot.png"]) {
    assert.equal(await verdictOf(gate, "computer_screenshot", { save_as: given }), refusal("computer_screenshot", given), `computer_screenshot ${given}`);
  }
  // An absolute save_as is never saved: the kernel refuses it itself, the one function its executor calls.
  assert.throws(() => savePathOf("/workspace/inputs/shot.png"), /relative to the run's folder/);
  const plain = await verdictOf(gate, "computer_screenshot", {});
  for (const given of ["shot.png", "shots/home.png", "~x/inputs/shot.png"]) {
    assert.equal(await verdictOf(gate, "computer_screenshot", { save_as: given }), plain, `${given} is saved outside inputs/`);
  }
});

test("web_save's path at or under inputs/ is refused; a bare name (saved under media/) and another folder are not", async () => {
  const gate = gateOn();
  for (const given of ["inputs/page.html", "./inputs/page.html", "INPUTS/page.html"]) {
    assert.equal(await verdictOf(gate, "web_save", { url: "https://example.com/page", path: given }), refusal("web_save", given), `web_save ${given}`);
  }
  for (const given of ["page.html", "pages/page.html", "inputs-copy/page.html"]) {
    assert.equal(await verdictOf(gate, "web_save", { url: "https://example.com/page", path: given }), "allow", `web_save ${given}`);
  }
});

test("controls: the agent's own read, write and edit of a file in inputs/ run, on pi and on claude-agent", async () => {
  const pi = gateOn();
  assert.equal(await verdictOf(pi, "read", { path: "inputs/brief.md" }), "allow");
  assert.equal(await verdictOf(pi, "write", { path: "inputs/brief.md", content: "x" }), "allow");
  assert.equal(await verdictOf(pi, "edit", { path: "inputs/brief.md", edits: [] }), "allow");
  const claude = gateOn("claude-agent");
  assert.equal(await verdictOf(claude, "Write", { file_path: "/workspace/inputs/brief.md", content: "x" }), "allow");
  assert.equal(await verdictOf(claude, "Edit", { file_path: "inputs/brief.md", old_string: "a", new_string: "b" }), "allow");
});
