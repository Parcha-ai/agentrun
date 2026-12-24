import assert from "node:assert/strict";
import { paneCatalog } from "../dist/runner/codex-attach.js";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openSqliteStore } from "../dist/store/sqlite/store.js";
import { resolveRunnerLoop } from "../dist/runner/harness-loops.js";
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

function claimDeps(kind) {
  return { env: { ...strict, AGENTRUN_SERVE_HARNESSES: "codex,claude-agent,opencode" }, store: {
    runs: { get: async id => ({ id, revisionId: "pinned" }) },
    agents: { revision: async id => { assert.equal(id, "pinned"); return kind && { id, kind, body: {} }; } },
  } };
}

test("strict confinement resumes a parked workflow by its pinned revision even with a Codex label", async () => {
  const launch = { documents: "/fixture", place: { mode: "runner" } };
  const place = await staysInRunner(claimDeps("workflow"), "codex", launch, "parked", { kind: "uid" });
  assert.equal(place.stays, true);
  for (const kind of ["agentic", undefined]) {
    await assert.rejects(staysInRunner(claimDeps(kind), "codex", launch, "parked", { kind: "uid" }), /descendants/);
  }
});

test("both dispatch paths use a pinned workflow with a CLI harness label", async t => {
  const data = mkdtempSync(join(tmpdir(), "parked-"));
  const store = await openSqliteStore({ dataDir: data, role: "server" });
  t.after(async () => { await store.close(); rmSync(data, { recursive: true, force: true }); });
  const deps = { data, store, env: strict, sealKey: Buffer.alloc(32) };
  const launch = { input: {}, title: "resume", place: { mode: "runner" } };
  await store.agents.create({ id: "agent", name: "agent" }, { id: "wf", kind: "workflow", body: { workflow: "flow main {}" } });
  await store.runs.create({ id: "parked", agentId: "agent", revisionId: "wf" });
  await store.agents.create({ id: "cli", name: "cli" }, { id: "ordinary", kind: "agentic", body: { harness: "codex" } });
  await store.runs.create({ id: "command", agentId: "cli", revisionId: "ordinary" });
  for (const keysCounted of [false, true]) {
    const resolve = resolveRunnerLoop(deps, { keysCounted });
    assert.equal(typeof await resolve("codex", launch, "parked"), "function");
    await assert.rejects(resolve("codex", launch, "command"), /descendants/);
  }
});

test("strict CLI claim refuses before issuing credentials", async () => {
  for (const harness of ["codex", "claude-agent", "opencode"]) {
    await assert.rejects(staysInRunner(claimDeps("agentic"), harness, {}, "example", { kind: "uid" }), { name: "ClaimRefused", message: /descendants/ });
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
  const requireLoopback = await checkPaneFiles(held, shared);
  const local = await checkPaneFiles(held, () => ({}));
  assert.equal(local, false);
  assert.equal(requireLoopback, true);
  const privatePty = ptyProgramIn({ file: cli.program, ...cli }, held, jail, { ...cli, requireLoopback: local });
  assert.ok(!privatePty.args.includes("--require-loopback"));
  assert.equal((await once(spawnPane({ ...cli, requireLoopback: local }, held, jail), "exit"))[0], 0);
  assert.match(paneIsolationLine(held), /loopback/);
  const pty = ptyProgramIn({ file: cli.program, ...cli }, held, jail, { ...cli, requireLoopback });
  assert.ok(pty.args.includes("--require-loopback"));
  assert.deepEqual(pty.args.slice(-4), [cli.program, ...cli.args]);
  assert.equal((await once(spawnPane({ ...cli, requireLoopback }, held, jail), "exit"))[0], 126);
});

test("strict mode permits remote connector dispatch without granting a local native CLI", async () => {
  const deps = claimDeps("agentic");
  const remote = { connector_id: "fixture", target_id: "project" };
  for (const harness of ["codex", "claude-agent"]) {
    const place = await staysInRunner(deps, harness, { native: { remote } }, "connected", { kind: "uid" });
    assert.equal(place.stays, true);
    await assert.rejects(staysInRunner(deps, harness, { native: {} }, "local", { kind: "uid" }), /descendants/);
  }
});

test("a confined pane never runs the optional catalog command outside its jail", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pane-catalog-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const binary = join(cwd, "codex"), marker = join(cwd, "called");
  writeFileSync(binary, '#!/bin/sh\n: > "$(dirname "$0")/called"\n', { mode: 0o755 });
  await paneCatalog(binary, "gpt-6.3-astra", "/usr/bin:/bin", undefined, true);
  assert.equal(existsSync(marker), false);
  await paneCatalog(binary, "gpt-6.3-astra", "/usr/bin:/bin", undefined, false);
  assert.equal(existsSync(marker), true);
});
