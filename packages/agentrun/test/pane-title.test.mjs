// A pane run's title when --task names none: the TUI and where it was started, the checkout's GitHub repo, else the
// folder's name.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { paneTitle } from "../lib/pane.mjs";
import { checkout } from "./pane-support.mjs";

test("a pane's title names the TUI and the GitHub repo it was started in, else its folder, else the TUI's session alone", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentrun-pane-title-"));
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" };
  const github = checkout(join(dir, "a"), "git@github.com:acme/widget.git");
  const other = checkout(join(dir, "b"), "https://gitlab.com/acme/widget.git");
  const notes = join(dir, "notes");
  mkdirSync(notes);
  assert.equal(paneTitle("Codex", { ...env, GIT_DIR: github }, notes), "Codex · acme/widget", "the repo over the folder");
  assert.equal(paneTitle("Codex", { ...env, GIT_DIR: other }, notes), "Codex · notes", "an origin not on GitHub: the folder");
  assert.equal(paneTitle("Codex", { ...env, GIT_DIR: join(dir, "none") }, notes), "Codex · notes", "no checkout: the folder");
  assert.equal(paneTitle("Codex", { ...env, GIT_DIR: join(dir, "none") }, "/"), "Codex session", "no name to give: the TUI's session");
});
