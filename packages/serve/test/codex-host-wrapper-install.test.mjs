// A Codex install puts the code-mode host's jail wrapper where Codex looks for its host first
// (@parcha/agentrun-harness-codex's host-jail): its entry's `finish` writes it into the staged tree, before `lacking`
// checks the tree, and with the script jail required an install without it is not whole. A tree with no package layout,
// or no host, gets none and is whole: the adapter refuses its code-mode turns where the jail is required.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CODE_MODE_HOST_WRAPPER_SHA256 } from "@parcha/agentrun-harness-codex";
import { HARNESS_INSTALLS } from "../dist/harness-install.js";
import { codexTarget } from "../../run-adapters-codex/dist/binary.js";
import { CODE_MODE_HOST_WRAPPER } from "../../run-adapters-codex/dist/host-jail.js";

const PIN = "0.179.0";
const TARGET = codexTarget();
const skip = (process.platform !== "linux" || !TARGET) && "the wrapper is installed on Linux only";
const CODEX = HARNESS_INSTALLS.codex;
const pins = TARGET && { version: PIN, platform: TARGET.pkg, target: TARGET.target };
const HOST = "codex-code-mode-host";

/** An install tree as npm leaves Codex's: the launcher at the pin, and this platform's package with its binary, and as
 *  asked its package layout (codex-package.json, codex-resources/) and its code-mode host. */
function tree(t, { layout = true, host = true } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-codex-wrapper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const launcher = join(dir, "node_modules", "@openai", "codex");
  mkdirSync(launcher, { recursive: true });
  writeFileSync(join(launcher, "package.json"), JSON.stringify({ name: "@openai/codex", version: PIN }));
  const platform = join(dir, "node_modules", "@openai", `codex-${TARGET.pkg}`);
  const vendor = join(platform, "vendor", TARGET.target);
  mkdirSync(join(vendor, "bin"), { recursive: true });
  writeFileSync(join(platform, "package.json"), JSON.stringify({ name: "@openai/codex", version: `${PIN}-${TARGET.pkg}` }));
  writeFileSync(join(vendor, "bin", "codex"), "#!/bin/sh\n", { mode: 0o755 });
  if (host) writeFileSync(join(vendor, "bin", HOST), "#!/bin/sh\n", { mode: 0o755 });
  if (layout) {
    writeFileSync(join(vendor, "codex-package.json"), "{}");
    mkdirSync(join(vendor, "codex-resources"));
  }
  return { dir, wrapper: join(vendor, "codex-resources", HOST) };
}

/** Runs `fn` with the script jail set to `value` (unset for undefined). */
function withJail(t, value, fn) {
  const saved = process.env.AGENTRUN_SCRIPT_JAIL;
  t.after(() => (saved === undefined ? delete process.env.AGENTRUN_SCRIPT_JAIL : (process.env.AGENTRUN_SCRIPT_JAIL = saved)));
  if (value === undefined) delete process.env.AGENTRUN_SCRIPT_JAIL;
  else process.env.AGENTRUN_SCRIPT_JAIL = value;
  return fn();
}

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

test("with the script jail required, a Codex install without the host's wrapper is not whole, and its finish writes the pinned wrapper", { skip }, (t) => {
  const { dir, wrapper } = tree(t);
  withJail(t, "required", () => {
    assert.equal(CODEX.lacking(dir, pins), "its code-mode host's jail wrapper");
    CODEX.finish(dir, pins);
    assert.equal(sha256(wrapper), CODE_MODE_HOST_WRAPPER_SHA256);
    assert.equal(statSync(wrapper).mode & 0o777, 0o755);
    assert.equal(CODEX.lacking(dir, pins), undefined, "whole once the wrapper is in");
  });
});

test("with the script jail off or unset, an install without the wrapper is whole; finish writes it all the same", { skip }, (t) => {
  for (const value of [undefined, "off"]) {
    const { dir, wrapper } = tree(t);
    withJail(t, value, () => {
      assert.equal(CODEX.lacking(dir, pins), undefined, `AGENTRUN_SCRIPT_JAIL=${value}`);
      CODEX.finish(dir, pins);
      assert.equal(sha256(wrapper), CODE_MODE_HOST_WRAPPER_SHA256);
    });
  }
});

test("a wrapper that is not the pinned one, another release's, makes the install not whole whatever the jail's setting, and finish replaces it", { skip }, (t) => {
  for (const value of ["required", "off", undefined]) {
    const { dir, wrapper } = tree(t);
    writeFileSync(wrapper, "#!/bin/sh\nexec \"$@\"\n", { mode: 0o755 });
    withJail(t, value, () => {
      assert.equal(CODEX.lacking(dir, pins), "its code-mode host's jail wrapper", `AGENTRUN_SCRIPT_JAIL=${value}`);
      CODEX.finish(dir, pins);
      assert.equal(sha256(wrapper), CODE_MODE_HOST_WRAPPER_SHA256);
      assert.equal(CODEX.lacking(dir, pins), undefined);
    });
  }
});

test("a wrapper an earlier release wrote, with another memory limit, without the flag that holds stop signals, or both, is replaced whatever the jail's setting", { skip }, (t) => {
  const data = (text) => text.replace("--data 1610612736", "--data 4294967296");
  const stops = (text) => text.replace(" --hold-stops", "");
  const earlier = { "another memory limit": data(CODE_MODE_HOST_WRAPPER), "no --hold-stops": stops(CODE_MODE_HOST_WRAPPER), both: data(stops(CODE_MODE_HOST_WRAPPER)) };
  assert.equal(new Set([CODE_MODE_HOST_WRAPPER, ...Object.values(earlier)]).size, 4, "each differs from this release's and from the others");
  for (const [what, text] of Object.entries(earlier)) for (const value of ["required", "off", undefined]) {
    const { dir, wrapper } = tree(t);
    writeFileSync(wrapper, text, { mode: 0o755 });
    withJail(t, value, () => {
      assert.equal(CODEX.lacking(dir, pins), "its code-mode host's jail wrapper", `${what}, AGENTRUN_SCRIPT_JAIL=${value}`);
      CODEX.finish(dir, pins);
      assert.equal(sha256(wrapper), CODE_MODE_HOST_WRAPPER_SHA256);
      assert.equal(CODEX.lacking(dir, pins), undefined);
    });
  }
});

test("the package's own host in codex-resources/ too is whole with the script jail off or unset, and lacks the wrapper with it required", { skip }, (t) => {
  const { dir, wrapper } = tree(t);
  writeFileSync(wrapper, readFileSync(join(wrapper, "..", "..", "bin", HOST)), { mode: 0o755 });
  for (const value of [undefined, "off"]) withJail(t, value, () => assert.equal(CODEX.lacking(dir, pins), undefined, `AGENTRUN_SCRIPT_JAIL=${value}`));
  withJail(t, "required", () => assert.equal(CODEX.lacking(dir, pins), "its code-mode host's jail wrapper"));
});

test("a Codex package with no package layout, or no code-mode host, gets no wrapper and is whole", { skip }, (t) => {
  for (const shape of [{ layout: false }, { host: false }]) {
    const { dir, wrapper } = tree(t, shape);
    withJail(t, "required", () => {
      CODEX.finish(dir, pins);
      assert.throws(() => statSync(wrapper), { code: "ENOENT" }, JSON.stringify(shape));
      assert.equal(CODEX.lacking(dir, pins), undefined, JSON.stringify(shape));
    });
  }
});
