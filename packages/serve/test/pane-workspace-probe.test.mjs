// The runner's pane_workspace line (pane-jail.ts paneWorkspaceLine): the jail's probe-workspace answer, said as
// `pane_workspace: namespace yes` or `no (...)`, asked once per runner process and jail, and never a failure: a jail
// that is missing, from before the probe, or silent is said as such.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { paneWorkspaceLine } from "../dist/runner/pane-jail.js";

test("pane_workspace says the jail's probe-workspace answer, asked once per jail; a missing jail, one without the probe and a refusal are said, never thrown", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pane-workspace-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const jail = (name, body) => {
    const file = join(root, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  };
  const asked = join(root, "asked");
  const yes = jail("yes", `echo "$1 $2" >> ${JSON.stringify(asked)}\necho "agentrun-jail: workspace namespace: yes"`);
  assert.equal(await paneWorkspaceLine(yes, root), "pane_workspace: namespace yes");
  assert.equal(await paneWorkspaceLine(yes, root), "pane_workspace: namespace yes");
  assert.equal(readFileSync(asked, "utf8"), `probe-workspace ${root}\n`, "asked once, with the folder");
  const refused = jail("refused", `echo "agentrun-jail: workspace namespace: no (private mounts: EPERM: operation not permitted)"`);
  assert.equal(await paneWorkspaceLine(refused, root), "pane_workspace: namespace no (private mounts: EPERM: operation not permitted)");
  const old = jail("old", `echo "agentrun-jail: usage: agentrun-jail exec ..." >&2\nexit 2`);
  assert.equal(await paneWorkspaceLine(old, root), "pane_workspace: namespace no (the jail has no workspace probe: exit 2)");
  const missing = join(root, "no-jail");
  assert.equal(await paneWorkspaceLine(missing, root), `pane_workspace: namespace no (no jail at ${missing} (ENOENT))`);
});
