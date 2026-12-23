import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { codeTools } from "../dist/mcp-code.js";
import { scriptJailOf } from "../dist/runner/script-jail.js";
import { metaTools } from "../dist/runner/meta-tools.js";
import { staysInRunner } from "../dist/runner/run-child-host.js";
import { checkPaneFiles, paneIsolation, paneIsolationLine, spawnPane } from "../dist/runner/pane-jail.js";
import { ptyProgramIn } from "../dist/runner/pty-pane.js";
import { once } from "node:events";
import { harnessCheck } from "../dist/harness-check.js";

const missing = "/nonexistent/agentrun-jail";
const strict = { AGENTRUN_PROCESS_CONFINEMENT: "strict" };
test("a shared server or strict operator overrides off, even on the next script", async t => {
  assert.equal(scriptJailOf({}).mode, "off");
  assert.equal(scriptJailOf(strict).mode, "required");
  assert.equal(scriptJailOf({ AGENTRUN_PROCESS_CONFINEMENT: "typo" }).mode, "required");
  assert.equal(scriptJailOf({ AGENTRUN_SCRIPT_JAIL: "off" }, true).mode, "required");
  const original = { AGENTRUN_SCRIPT_JAIL: process.env.AGENTRUN_SCRIPT_JAIL, AGENTRUN_SCRIPT_JAIL_PATH: process.env.AGENTRUN_SCRIPT_JAIL_PATH };
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.AGENTRUN_SCRIPT_JAIL_PATH = missing;
  process.env.AGENTRUN_SCRIPT_JAIL = "off";
  const [, mcp] = codeTools([]);
  const result = await mcp.run({ code: "return 1" }, { shared: async () => true });
  assert.equal(result.isError, true);
  assert.match(result.structuredContent.text, /can't jail scripts/);
  const [tool] = metaTools({ shared: true, tools: () => [], granted: async () => true, codemode: true, discovery: {} });
  for (const language of ["javascript", "python"]) {
    const result = await tool.call({ language, script: "1" }, { signal: new AbortController().signal, nested: {} });
    assert.equal(result.isError, true);
    assert.match(result.text, /can't jail scripts/);
  }
});

test("strict CLI claim refuses before touching the store or issuing credentials", async () => {
  for (const harness of ["codex", "claude-agent", "opencode"]) {
    await assert.rejects(staysInRunner({ env: strict }, harness, {}, "example", { kind: "uid" }), { name: "ClaimRefused", message: /descendants/ });
  }
  const check = await harnessCheck({ env: strict, recipe: "unread.json" });
  assert.equal(check.refused.code, "process_confinement");
});

test("a tier alone cannot admit a shared pane and both launchers pin the loopback rule", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pane-gate-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const jail = join(cwd, "jail");
  const gate = network => writeFileSync(jail, `#!/bin/sh
echo "agentrun-jail: gate: tier B; ${network}" >&2
case " $* " in *" --require-loopback "*) exit 126;; esac
`, { mode: 0o755 });
  const cli = { program: "/bin/true", args: ["", "two words", "λ"], cwd, env: {}, read: [], write: [], connect: [41000] };
  const shared = () => ({ tokens: 2 });
  for (const network of ["network: TCP by port, any address: unavailable", "unknown"]) {
    gate(network);
    const isolation = await paneIsolation(jail, cli);
    await checkPaneFiles(isolation, () => ({}));
    await assert.rejects(checkPaneFiles(isolation, shared), /loopback/);
  }
  gate("network: TCP held to loopback");
  const held = await paneIsolation(jail, cli);
  await checkPaneFiles(held, shared);
  assert.match(paneIsolationLine(held), /loopback/);
  const pty = ptyProgramIn({ file: cli.program, ...cli }, held, jail, cli);
  assert.ok(pty.args.includes("--require-loopback"));
  assert.deepEqual(pty.args.slice(-4), [cli.program, ...cli.args]);
  assert.equal((await once(spawnPane(cli, held, jail), "exit"))[0], 126);
});
