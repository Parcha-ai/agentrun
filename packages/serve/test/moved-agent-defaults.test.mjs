// An agent moved from a source has that source's tools alone (default-tools.ts movedWhy): a move made before web_search
// and web_fetch became defaults denied neither, and none denied the browser, so its runs get no default its source lacked,
// each left out with why. A tool its source has is one the move named, so it stands. An agent never moved is unchanged.
// A binding on the revision that does not read is never taken for no move: its defaults are withheld and the run starts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { serve, withEnv } from "./support.mjs";
import { offlineBrowserbase } from "./fixtures/offline-browserbase.mjs";

// Browserbase, which a server holding a test key for it asks, is answered here, off the network.
const browserbase = offlineBrowserbase();

const { BY_DEFAULT, defaultTools, runRevision } = await import("../dist/default-tools.js");
const { sourcePolicy } = await import("../dist/source-sync/destination.js");
const { readLaunchBody } = await import("../dist/run-launch.js");
const { sourceSnapshotDigest } = await import("../dist/native/source-snapshot-types.js");
const { commitSourceSnapshot } = await import("../dist/source-sync/snapshots.js");
const { sourceWorkspace } = await import("../dist/source-sync/workspace.js");

const HARNESS_IDS = ["pi", "codex", "claude-agent"];
const PLACES = [{ mode: "runner" }, { mode: "sandbox", box: "docker" }];
const BB = { BROWSERBASE_API_KEY: "fake-test-key", BROWSERBASE_PROJECT_ID: "fake-project" };
const KEYS = ["BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID", "KERNEL_API_KEY", "PARALLEL_API_KEY", "FIRECRAWL_API_KEY"];
const binding = { id: "a".repeat(64), snapshot: "b".repeat(64), project: "c".repeat(64), configuration: "d".repeat(64) };
const MOVED = "its agent was moved from a source that does not have it";
const UNREAD = "couldn't confirm this moved agent's source allows it";
const why = (tool, reason) => `${tool} is on by default, and this run has none: ${reason}`;
const sorted = (list) => [...list].sort();
const on = (harness, more = {}) => ({ kind: "agentic", body: { instructions: "Answer.", tools: ["read"], harness, ...more } });

/** A codex source's move as sourcePolicy makes it, with its default denies taken off: the shape of a move made before
 *  this server's web tools were defaults (destination.ts denied none of them then). */
function movedBefore(capabilities, permissions = {}) {
  const snapshot = { source: { runtime: "codex" }, configuration: { tools: [], permissions: { sandbox_mode: "danger-full-access", approval_policy: "never", web_search: "disabled", project_trust: "trusted", ...permissions },
    native_tools: { version: "0.171.0", complete: true, source: "versioned-runtime", capabilities, disabled: [] } } };
  const policy = sourcePolicy(snapshot, [{ id: "docker", available: true, network: "allowlist" }], []);
  assert.equal(policy.blockers, undefined, JSON.stringify(policy.blockers));
  const toolSettings = Object.fromEntries(Object.entries(policy.toolSettings).filter(([name]) => !BY_DEFAULT.includes(name)));
  return { tools: policy.tools, toolSettings };
}

test("(1) a revision moved before its source's missing tools became defaults gets no web or browser default, each left out with why, on every harness and place", () => {
  const before = movedBefore(["file_read", "file_write"]);
  for (const harness of HARNESS_IDS) for (const place of PLACES) {
    const at = `${harness} ${place.mode}`;
    const plain = defaultTools(BB, on(harness, before), place, {});
    assert.ok(plain.granted.length > 0, `${at}: without its binding the same body gets defaults, so the move is what withholds them`);
    const moved = defaultTools(BB, on(harness, { ...before, sourceSync: binding }), place, {});
    assert.deepEqual(moved.granted, [], at);
    for (const tool of plain.granted) assert.equal(moved.leftOut.find((one) => one.tool === tool)?.why, why(tool, MOVED), `${at}: ${tool}`);
    assert.ok(!runRevision(on(harness, { ...before, sourceSync: binding }), { defaultTools: moved.granted, toolsLeftOut: moved.leftOut }).body.tools.some((tool) => BY_DEFAULT.includes(tool)), at);
  }
});

test("(2) a moved revision whose source has web search or the browser keeps it: the move named it, so no default is taken away", () => {
  const searching = movedBefore(["file_read", "web_search"], { web_search: "live" });
  assert.ok(searching.tools.includes("web_search"), JSON.stringify(searching.tools));
  for (const harness of HARNESS_IDS) for (const place of PLACES) {
    const at = `${harness} ${place.mode}`;
    const body = on(harness, { ...searching, sourceSync: binding });
    const { granted, leftOut } = defaultTools(BB, body, place, {});
    assert.ok(!leftOut.some((one) => one.tool === "web_search"), `${at}: ${JSON.stringify(leftOut)}`);
    assert.ok(runRevision(body, { defaultTools: granted, toolsLeftOut: leftOut }).body.tools.includes("web_search"), at);
    // A source whose move named the browser (or an owner's edit that names it since) keeps it the same way.
    const browsing = on(harness, { ...searching, tools: [...searching.tools, "browser"], sourceSync: binding });
    const withBrowser = defaultTools(BB, browsing, place, {});
    assert.ok(!withBrowser.leftOut.some((one) => one.tool === "browser"), `${at}: ${JSON.stringify(withBrowser.leftOut)}`);
    assert.ok(runRevision(browsing, { defaultTools: withBrowser.granted, toolsLeftOut: withBrowser.leftOut }).body.tools.includes("browser"), at);
  }
});

test("(3) an agent never moved is unchanged: web on by default, and a move made since stays silent behind its denies", () => {
  for (const harness of HARNESS_IDS) {
    const { granted } = defaultTools(BB, on(harness), { mode: "runner" }, {});
    for (const tool of ["web_search", "web_fetch"]) assert.ok(granted.includes(tool), `${harness}: ${tool}`);
  }
  const deny = Object.fromEntries(BY_DEFAULT.map((tool) => [tool, { permission: "deny" }]));
  assert.deepEqual(defaultTools(BB, on("pi", { sourceSync: binding, toolSettings: deny }), { mode: "runner" }, {}), { granted: [], leftOut: [] });
});

test("(4) a binding on the revision that does not read is never taken for no move: its defaults are withheld, saying so", () => {
  for (const unread of [{ id: "x" }, null, "a".repeat(64), { ...binding, extra: "e".repeat(64) }]) {
    const { granted, leftOut } = defaultTools(BB, on("pi", { sourceSync: unread }), { mode: "runner" }, {});
    assert.deepEqual(granted, [], JSON.stringify(unread));
    assert.deepEqual(sorted(leftOut.map((one) => one.tool)), sorted(BY_DEFAULT), JSON.stringify(unread));
    for (const { tool, why: said } of leftOut) assert.equal(said, why(tool, UNREAD));
  }
});

test("a run of a moved agent starts without the defaults its source lacked, and one whose binding does not read starts too, its record saying why", { timeout: 120_000 }, async (t) => {
  withEnv(t, BB, KEYS);
  const { api, store, data } = await serve(t);
  const before = movedBefore(["file_read", "file_write"]);
  // The moved agent's committed source snapshot, as its move leaves it: its binding names the snapshot's digest.
  const bytes = Buffer.from("kept\n"), sha256 = createHash("sha256").update(bytes).digest("hex");
  const value = { version: 1, complete: true, source: { runtime: "codex", machine_id: "fixture", project: "/fixture/project", selector: { kind: "project" } },
    entries: [{ path: "project/keep.txt", role: "project", type: "file", mode: 0o644, bytes: bytes.length, sha256 }], blobs: { [sha256]: bytes.toString("base64") },
    instructions: { text: "", layers: [] }, skills: [], configuration: { model: "fixture-model", tools: [], permissions: {}, credentials: [] }, project: { git: null }, blockers: [] };
  const pinned = { ...value, digest: sourceSnapshotDigest(value) };
  const start = async (id, body) => {
    if (body.sourceSync?.project === pinned.digest) await commitSourceSnapshot((await sourceWorkspace(store, id, { data, sealKey: undefined, env: {} })).workspace, pinned);
    await store.agents.create({ id, name: id }, { id: `${id}-1`, kind: "agentic", body: { instructions: "Answer.", skills: {}, ...body } });
    const run = await api("POST", `/agents/${id}/runs`, { input: { content: "Answer soon." } });
    assert.equal(run.status, 202, `${id}: never refused for a default it withholds: ${JSON.stringify(run.body)}`);
    const { body: launch } = await store.runs.launch(run.body.run_id);
    await api("POST", `/runs/${run.body.run_id}/cancel`, {});
    return { launch, tools: runRevision({ body }, readLaunchBody(launch)).body.tools };
  };
  const plain = await start("never-moved", { tools: before.tools, toolSettings: before.toolSettings });
  assert.ok(plain.tools.includes("web_search") && plain.tools.includes("web_fetch"), JSON.stringify(plain.tools));
  for (const [id, sourceSync, reason] of [["moved-before", { ...binding, snapshot: pinned.digest, project: pinned.digest }, MOVED], ["binding-unread", { id: "x" }, UNREAD]]) {
    const { launch, tools } = await start(id, { ...before, sourceSync });
    assert.ok(!tools.some((tool) => BY_DEFAULT.includes(tool)), `${id}: ${JSON.stringify(tools)}`);
    for (const tool of ["web_search", "web_fetch"]) assert.equal(launch.tools_left_out?.find((one) => one.tool === tool)?.why, why(tool, reason), `${id}: ${JSON.stringify(launch.tools_left_out)}`);
  }
});

test("nothing above reached browserbase.com: its answers to a test key were given here", () => {
  assert.deepEqual(browserbase.refused, []);
});
