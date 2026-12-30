// The names a call reaches the gate by, and the settings key each one is held to (tool-gate.ts settingsKeyOf): one
// mapping for every harness. pi calls a tool by its registration's name (the browser's run, snapshot and the rest; a
// monid endpoint's wire name is read back to its catalog name by the loop before the gate is asked); claude-agent and codex call the host tools by their catalog names; a CLI's own tools and an
// MCP server's tools have names of their own. Every one of them maps to a settings key, and a name nothing maps fails
// closed: ask, never allow.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_TOOLS } from "@parcha/agentrun-kernel/kernel";
import { BROWSER_TOOL_NAMES } from "@parcha/pi-browser";
import { wireName } from "../dist/catalog.js";
import { LIVE_TOOL } from "../dist/device-kinds/index.js";
import { hostToolNames, isTableTool } from "../dist/tool-list.js";
import * as gate from "../dist/tool-gate.js";
import { permissionsOf, SERVE_OWN_TOOLS } from "../dist/tool-plane.js";
import { builtinKeyOf, runnerGate } from "./gate-support.mjs";

const { deniedText, noApproverText } = gate;
/** The mapping on each built-in harness's facts. */
const keyOf = builtinKeyOf;
const isKey = (key) => typeof key === "string" && (isTableTool(key) || SERVE_OWN_TOOLS.includes(key) || /^monid:[a-z0-9][a-z0-9.-]*\/.+$/.test(key) || /^mcp:[a-z][a-z0-9-]*\/.+$/.test(key));
/** A monid endpoint as the gate is asked about it: by its catalog name, on every harness. */
const MONID = "monid:faux/person/enrich";
/** A host tool's settings key: its own name, or for a legacy name the capability the tool plane folds it into; a
 *  background tool is held to bash's, and the reading of a place the person shares to ask_person's. */
const folded = (name) => (BACKGROUND_TOOLS.includes(name) ? "bash" : name === LIVE_TOOL ? "ask_person" : name);

/** Every name a call reaches the gate by, on each harness, and the key it must map to. */
const NAMES = {
  pi: [
    ...["read", "write", "edit", "bash", "ask_person", "web_fetch", "web_search"].map((name) => [name, name]),
    ...BACKGROUND_TOOLS.map((name) => [name, "bash"]),
    [MONID, MONID],
    ...BROWSER_TOOL_NAMES.map((name) => [name, "browser"]),
    ["mcp:srv/echo", "mcp:srv/echo"],
  ],
  "claude-agent": [
    ...hostToolNames().flatMap((name) => [[name, folded(name)], [wireName(name), folded(name)]]),
    ["WebSearch", "web_search"], ["WebFetch", "web_fetch"], ["Bash", "bash"],
    ["mcp:srv/echo", "mcp:srv/echo"],
    [MONID, MONID],
  ],
  codex: [
    ...hostToolNames().flatMap((name) => [[name, folded(name)], [wireName(name), folded(name)]]),
    ["web_search", "web_search"], ["shell", "bash"],
    // The adapter's own read of a skill's file, from the session's copy of the run's skills: read's key.
    ["read_skill_file", "read"],
    ["mcp:srv/echo", "mcp:srv/echo"],
  ],
  opencode: [["read_skill_file", "read"], ["mcp:srv/echo", "mcp:srv/echo"]],
};

test("every name a call reaches the gate by, on every harness, maps to its settings key", () => {
  for (const [harness, names] of Object.entries(NAMES)) {
    for (const [name, key] of names) {
      const got = keyOf(harness, name);
      assert.ok(isKey(got), `${harness} ${name}: ${got}`);
      assert.equal(got, key, `${harness} ${name}`);
    }
  }
});

test("grep has read's setting on every harness, independent of bash", async () => {
  assert.equal(gate.defaultPermission("grep", { computer: false }), "allow");
  assert.equal(gate.permissionOf("grep", { read: { permission: "deny" } }), "deny");
  for (const harness of Object.keys(NAMES)) {
    assert.equal(keyOf(harness, "grep"), "read");
    const args = { pattern: "needle" };
    assert.equal(await runnerGate({ harness, settings: { bash: { permission: "deny" } } }).decide("grep", args), "allow");
    assert.equal(await runnerGate({ harness, settings: { read: { permission: "ask" } } }).decide("grep", args), "ask");
    const denied = runnerGate({ harness, settings: { read: { permission: "deny" } }, overrides: { read: { permission: "allow" } } });
    assert.match((await denied.decide("grep", args)).deny, /read/);
  }
});

test("a name nothing maps fails closed: it asks, and where no one can approve it is refused", async () => {
  assert.equal(keyOf("pi", "mystery_tool"), undefined);
  assert.equal(runnerGate().policy("mystery_tool"), "ask", "never allow");
  assert.deepEqual(await runnerGate({ approvers: false }).decide("mystery_tool", {}), { deny: noApproverText("mystery_tool") });
});

/** A run's gate on `harness`, its server settings `settings` (none: the default), and its answer for one call as the
 *  runner's loops ask it (RunGate.decide, the adapter loop's spec.gate): "allow" (it runs), "ask" (it waits for a person,
 *  under the name askedAs gives) or { deny } (refused, in those words). */
async function decideOn(t, harness, settings, name, args) {
  const runGate = runnerGate({ harness, settings });
  return { decided: await runGate.decide(name, args), askedAs: runGate.askedAs(name), policy: runGate.policy(name) };
}
const SKILL_READ = { skill: "status-report-format", path: "SKILL.md" };

test("read_skill_file, codex's and OpenCode's own read of a skill's file, is held to read's key: the default runs it, never asked", async (t) => {
  for (const harness of ["codex", "opencode"]) {
    const { decided, policy } = await decideOn(t, harness, undefined, "read_skill_file", SKILL_READ);
    assert.equal(policy, "allow", `${harness}: allowed, as read is`);
    assert.equal(decided, "allow", `${harness}: it runs, with no approval asked`);
  }
});

test("person_location runs with no approval asked, and is refused when ask_person is denied", async (t) => {
  for (const harness of ["claude-agent", "codex", "opencode", "pi"]) {
    const { decided, policy } = await decideOn(t, harness, undefined, "person_location", {});
    assert.deepEqual([policy, decided], ["allow", "allow"], harness);
    // Nor does what holds a name nothing maps, or a wildcard, reach it: no one to approve, every server's tools denied.
    const strict = runnerGate({ harness, approvers: false, settings: { "mcp:srv/*": { permission: "deny" }, "monid:faux/*": { permission: "deny" } } });
    assert.equal(await strict.decide("person_location", {}), "allow", harness);
    assert.deepEqual((await decideOn(t, harness, { ask_person: { permission: "deny" } }, "person_location", {})).decided, { deny: deniedText("ask_person") }, harness);
  }
});

test("read_skill_file is refused when the server denies read, in the deny words naming read's setting", async (t) => {
  for (const harness of ["codex", "opencode"]) {
    const { decided, policy } = await decideOn(t, harness, { read: { permission: "deny" } }, "read_skill_file", SKILL_READ);
    assert.equal(policy, "deny", harness);
    assert.deepEqual(decided, { deny: deniedText("read") }, harness);
  }
});

test("an agent's MCP tool whose wire name is read_skill_file (server read, tool skill_file) is asked by its catalog name, with its own key and setting: never read's", async (t) => {
  assert.equal(keyOf("opencode", "mcp:read/skill_file"), "mcp:read/skill_file");
  assert.equal(keyOf("opencode", "read_skill_file"), "read", "the adapter's own read of a skill's file");
  // Set to ask, as an MCP tool's default is: it waits for a person's approval, asked under its own key, never run as read.
  const { decided, askedAs, policy } = await decideOn(t, "opencode", { "mcp:read/skill_file": { permission: "ask" } }, "mcp:read/skill_file", { q: 1 });
  assert.equal(policy, "ask");
  assert.equal(decided, "ask", "it does not run: it waits for a person");
  assert.equal(askedAs, "mcp:read/skill_file", "asked under its own key");
});

test("the key only: read_skill_file's own path is no read path to the gate, so one that looks like it leaves the work folder is not refused here (the skill reader's own bounds are its own)", async (t) => {
  for (const harness of ["codex", "opencode"]) {
    for (const path of ["../x/SKILL.md", "/etc/passwd"]) {
      const { decided } = await decideOn(t, harness, undefined, "read_skill_file", { skill: "status-report-format", path });
      assert.equal(decided, "allow", `${harness} ${path}: the gate lets it through to the reader`);
    }
  }
});

/** A call of pi's registration `name` on a pi run with the server's `settings`: the gate's answer, and the key it is
 *  asked under. */
const onPi = async (settings, name) => {
  const runGate = runnerGate({ settings });
  return { decided: await runGate.decide(name, { q: 1 }), askedAs: runGate.askedAs(name) };
};

test("on pi, a monid endpoint set to deny, by its own key or its provider's wildcard, is refused by its settings key", async () => {
  for (const key of [MONID, "monid:faux/*"]) {
    const { decided } = await onPi({ [key]: { permission: "deny" } }, MONID);
    assert.deepEqual(decided, { deny: deniedText(MONID) }, key);
  }
});

test("on pi, a monid endpoint at its default asks: it waits for a person, asked under its own name", async () => {
  const { decided, askedAs } = await onPi(undefined, MONID);
  assert.deepEqual([decided, askedAs], ["ask", MONID]);
});

test("on pi, browser set to deny refuses each of its registrations, run and snapshot among them", async () => {
  for (const name of ["run", "snapshot"]) {
    const { decided } = await onPi({ browser: { permission: "deny" } }, name);
    assert.deepEqual(decided, { deny: deniedText("browser") }, name);
  }
});

test("on pi, the agent's ask for the person in its browser (browser_request_handoff) is held to the browser setting: deny refuses it, allow lets it run (the browser offers no ask)", async () => {
  assert.ok(BROWSER_TOOL_NAMES.includes("browser_request_handoff"), "pi-browser lists it");
  assert.equal(keyOf("pi", "browser_request_handoff"), "browser");
  assert.deepEqual((await onPi({ browser: { permission: "deny" } }, "browser_request_handoff")).decided, { deny: deniedText("browser") }, "deny: refused, never asked of the person");
  assert.equal((await onPi({ browser: { permission: "allow" } }, "browser_request_handoff")).decided, "allow", "allow: it runs");
  assert.deepEqual(permissionsOf("browser"), ["allow", "deny"], "the browser setting is allow or deny");
});

test("a name of a harness's own shape is no MCP tool by its shape: `<server>_<tool>` is unmapped, so it asks; a table tool's name stays the table tool's", () => {
  assert.equal(keyOf("opencode", "srv_echo"), undefined, "unmapped, so it asks");
  assert.equal(keyOf("opencode", "web_fetch"), "web_fetch");
  assert.equal(keyOf("opencode", "ask_person"), "ask_person");
});
