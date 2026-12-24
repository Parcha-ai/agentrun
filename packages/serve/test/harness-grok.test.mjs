// Grok Build in serve's harness table (harness-table.ts, harness-grok.ts): one built-in entry on the ACP adapter
// (grokAdapter), its install the binary `agentrun harness install grok` downloads and the runtime that binary lays beside
// it (installGrok), its model any one serve's model gateway lists, grok-4.7 by default.
//   - Installed and baked only where its pin holds the platform's release whole; elsewhere it says where it runs.
//   - The install, the bake and the check before each run, on a stand-in binary that lays a runtime as Grok's does.
// The last test installs the real 2.0.25 binary that AGENTRUN_TEST_GROK_BINARY names and runs one turn through serve on a
// fake gateway on loopback; it skips without it. Run it with no network, as this user (as root Grok starts its agent host
// with a flag of its own, and the process watch ends the run):
//   unshare -rn sh -c "ip link set lo up && exec unshare -U --map-user=$(id -u) --map-group=$(id -g) \
//     env AGENTRUN_TEST_GROK_BINARY=<binary> node --test test/harness-grok.test.mjs"
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { scratch } from "./support.mjs";

const [{ harnessIds, harnessOf }, { DATA_ENV }, { providerFor }, grok, { MODEL_PROVIDER }, { acpPackage }, { archivePlatform }] = await Promise.all([
  import("../dist/harness-table.js"), import("../dist/files.js"), import("../dist/provider.js"), import("../dist/harness-grok.js"), import("../dist/model.js"), import("../dist/acp-package.js"), import("../dist/harness-archive.js"),
]);
const { GROK, GROK_NO_GATEWAY, grokArchives, grokModel, grokOwned } = grok;
const acp = acpPackage();
const PLATFORM = archivePlatform();
/** Whether Grok's pin holds this host's platform: elsewhere (a Mac) it is refused before its install is looked at. */
const PINNED = Object.hasOwn(acp.GROK_PIN.releases, PLATFORM);
const OTHER = PLATFORM === "linux-x86_64" ? "linux-aarch64" : "linux-x86_64";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const REAL = process.env.AGENTRUN_TEST_GROK_BINARY;

/** A gateway on loopback that lists `ids` at GET /v1/models. */
async function gateway(t, ids) {
  const server = createServer((req, res) => res.end(JSON.stringify(req.url === "/v1/models" ? { data: ids.map((id) => ({ id })) } : {})));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test("Grok is one built-in entry: Grok Build on Messages, ACP's promises, a card; not listed until its pinned binary is installed", async (t) => {
  const data = join(await scratch(t), "agents");
  const env = { [DATA_ENV]: data, AGENT_MODEL_BASE_URL: "https://gateway.invalid" };
  const entry = harnessOf(env, "grok");
  assert.deepEqual([entry?.label, entry?.steer, entry?.runMib, entry?.facts?.wire], ["Grok Build", false, 320, "anthropic-messages"]);
  assert.deepEqual(entry.promises, { resume: "load", tool_gate: "permission", billing: "proxy" });
  assert.match(entry.card(env), /under xAI's terms, on a model of AgentRun's model gateway.*Grok's own tools are refused/);
  assert.ok(!harnessIds(env).includes("grok"));
  if (!PINNED) return assert.match(entry.hidden(env), /^ACP_BINARY_UNPINNED: Grok Build 2\.0\.25 has no release pinned for/);
  assert.match(entry.hidden(env), /HARNESS_NOT_INSTALLED: Grok Build 2\.0\.25 is not installed in .*agentrun harness install grok --data/);
  mkdirSync(join(data, "harnesses", "grok"), { recursive: true });
  writeFileSync(join(data, "harnesses", "grok", "grok"), "#!/bin/sh\necho not grok\n", { mode: 0o755 });
  assert.match(entry.hidden(env), /ACP_BINARY_MISMATCH/);
  assert.match((await entry.refusal({ [DATA_ENV]: data }, undefined, { atStart: false })).reason, /ACP_BINARY_MISMATCH/, "the install is asked before the gateway");
});

test("its model: grok-4.7 when the agent names none, any other the gateway lists, and nothing the gateway does not list or another provider serves", async (t) => {
  const env = { AGENT_MODEL_BASE_URL: await gateway(t, ["grok-4.7", "claude-sonnet-5-5"]), AGENT_MODEL_API_KEY: "fake-test-key" };
  const on = (modelId) => ({ model: { provider: MODEL_PROVIDER, modelId } });
  assert.deepEqual(await grokModel(env, undefined), on("grok-4.7"));
  assert.deepEqual(await grokModel(env, "agent-model/claude-sonnet-5-5"), on("claude-sonnet-5-5"));
  assert.deepEqual(await grokModel(env, "grok-4.7"), on("grok-4.7"));
  const unlisted = await grokModel(env, "agent-model/grok-9");
  assert.equal(unlisted.needs, "model");
  assert.match(unlisted.why, /agent-model\/grok-9 is not one: the gateway does not list grok-9/);
  assert.match((await grokModel(env, "anthropic/claude-sonnet-5-5")).why, /anthropic\/claude-sonnet-5-5 is not one\.$/);
  // Nothing answers there: a list that can't be read refuses no model of the gateway's, and still none of another provider's.
  const unread = { ...env, AGENT_MODEL_BASE_URL: "http://127.0.0.1:9" };
  assert.deepEqual(await grokModel(unread, undefined), { model: { provider: "agent-model", modelId: "grok-4.7" } });
  assert.equal("model" in (await grokModel(unread, "anthropic/claude-sonnet-5-5")), false);
  assert.deepEqual(await grokModel({}, undefined), { why: GROK_NO_GATEWAY, host: true });
  const entry = harnessOf(env, "grok");
  assert.equal(entry.runs(env, "agent-model/anything-it-may-list"), true);
  assert.equal(entry.runs(env, "anthropic/claude-sonnet-5-5"), false);
  assert.equal(entry.runs({}, "agent-model/grok-4.7"), false, "no gateway: none");
  assert.deepEqual(await entry.model(env, undefined, true), on("grok-4.7"));
  assert.equal(await entry.model(env, undefined, false), undefined);
  const provider = providerFor("anthropic-messages", env, { provider: MODEL_PROVIDER, modelId: "grok-4.7" }, "Grok Build");
  assert.deepEqual([provider.origin, provider.modelId, await provider.credential()], [env.AGENT_MODEL_BASE_URL, "grok-4.7", "fake-test-key"]);
});

/** A stand-in for Grok's binary (run-adapters-acp's test's): on `agent-host run --help` it lays a runtime under
 *  `$HOME/.grok/runtime/<hash>` with its `.unpacked` list and SHA256SUMS, as Grok's does. */
function standIn(dir, hash) {
  const files = ["node/bin/node", "host-dist/bin/xai-grok-agent-host.cjs", "grok-host-server.node"];
  writeFileSync(join(dir, "grok"), `#!/bin/sh
[ "$*" = "agent-host run --help" ] || exit 3
r="$HOME/.grok/runtime/${hash}"
for f in ${files.join(" ")}; do mkdir -p "$r/$(dirname "$f")"; echo "content of $f" > "$r/$f"; done
chmod +x "$r/node/bin/node" && cd "$r" && : > .unpacked && : > SHA256SUMS
for f in ${files.join(" ")}; do echo "$(stat -c %s "$f") $(stat -c %.9Y "$f" | tr -d .) $f" >> .unpacked; sha256sum "./$f" >> SHA256SUMS; done
`, { mode: 0o755 });
  return readFileSync(join(dir, "grok"));
}

/** A pin of the stand-in `bytes`, whole on `platform` with its runtime's digest `tree`, and its binary alone on `bare`. */
const pinOf = (bytes, hash, tree, platform, bare) => {
  const binary = { url: "https://grok.invalid/grok", size: bytes.length, sha256: sha256(bytes) };
  return { id: "grok", version: "2.0.25", releases: { [platform]: { ...binary, runtime: { hash, treeSha256: tree, nodeSha256: sha256("content of node/bin/node\n") } }, ...(bare ? { [bare]: binary } : {}) } };
};

test("installed and baked from the stand-in: downloaded and checked, its runtime laid by its binary, read-only; checked again at each run; baked with its two programs readable", { skip: process.platform !== "linux" && "runs a shell script" }, async (t) => {
  const top = await scratch(t);
  const hash = "a".repeat(64);
  const bytes = standIn(top, hash);
  const asked = [];
  const fetch = async (url) => (asked.push(String(url)), new Response(bytes));
  const data = join(top, "data");
  // The digest of what an install keeps, read from a first install's refusal: nothing is put in place off the pin.
  const off = await grokOwned(() => pinOf(bytes, hash, "0".repeat(64), PLATFORM)).install(data, { fetch }).catch((error) => error);
  assert.equal(off.code, "HARNESS_UNPACK_FAILED", off.message);
  assert.equal(existsSync(join(data, "harnesses", "grok")), false);
  const owned = grokOwned(() => pinOf(bytes, hash, /tree sha256 ([0-9a-f]{64})/.exec(off.message)[1], PLATFORM));
  assert.deepEqual(await owned.install(data, { fetch }), { version: "2.0.25", installed: "now", binary: join(data, "harnesses", "grok", "grok") });
  const rt = join(data, "harnesses", "grok", "runtime", hash);
  assert.deepEqual([lstatSync(join(rt, "node/bin/node")).mode & 0o777, lstatSync(join(rt, "grok-host-server.node")).mode & 0o777, lstatSync(join(data, "harnesses", "grok", "grok")).mode & 0o777], [0o555, 0o444, 0o555]);
  assert.equal((await owned.install(data, { fetch })).installed, "already");
  assert.equal(asked.length, 2, "a rerun downloads nothing");
  const env = { [DATA_ENV]: data };
  assert.deepEqual(await owned.missing(env), { binary: join(data, "harnesses", "grok", "grok"), sha256: sha256(bytes) });
  // An image's bake: laid the same way, sealed, its programs left readable, and found whole by a server of the image.
  const root = join(top, "h");
  const { at } = await owned.bake(root, { fetch });
  const seal = JSON.parse(readFileSync(`${at}.seal.json`, "utf8"));
  assert.deepEqual([seal.lock, seal.execOnly], [sha256(bytes), {}]);
  assert.equal(lstatSync(join(at, "runtime", hash, "node/bin/node")).mode & 0o777, 0o555, "readable: its process watch reads its exe");
  // (Not in a user namespace, where the folders above it are the overflow uid's and no look holds.)
  if (lstatSync("/").uid === 0) assert.deepEqual(await owned.bakedLook({ AGENTRUN_BAKED_HARNESSES: root, [DATA_ENV]: data }), { at }, "its file times as its list says");
  // A runtime file at another time than its list is refused at the next run, as Grok would unpack again.
  utimesSync(join(rt, "grok-host-server.node"), 1, 1);
  const moved = await owned.missing(env);
  assert.match(moved.missing?.message, /ACP_BINARY_MISMATCH: .*holds grok-host-server\.node at another size or time than its list says/);
  // And the install its refusal asks for lays it again: never "already" there.
  assert.equal((await owned.install(data, { fetch })).installed, "now");
  assert.equal((await owned.missing(env)).missing, undefined);
});

test("a platform whose runtime the pin does not hold (the binary alone) is not installed, not baked, and says where Grok runs; the real pin's whole platforms are those with a runtime", async (t) => {
  const asked = [];
  const pin = pinOf(Buffer.from("x"), "b".repeat(64), "0".repeat(64), OTHER, PLATFORM);
  const owned = grokOwned(() => pin);
  assert.deepEqual(Object.keys(grokArchives(pin).archives), [OTHER]);
  const data = join(await scratch(t), "data");
  const refused = await owned.install(data, { fetch: async (url) => (asked.push(url), new Response("x")) }).catch((error) => error);
  assert.equal(refused.code, "HARNESS_PLATFORM_UNSUPPORTED");
  assert.deepEqual([asked, existsSync(data)], [[], false], "nothing downloaded or laid");
  const words = `ACP_BINARY_UNPINNED: Grok Build 2.0.25 has no release pinned for ${PLATFORM}, so it does not run here; it runs on ${OTHER}`;
  assert.deepEqual(await owned.missing({ [DATA_ENV]: data }), { missing: { code: "ACP_BINARY_UNPINNED", message: words } });
  assert.equal(owned.hidden({ [DATA_ENV]: data }), `${words}; then restart AgentRun.`);
  assert.equal(owned.unbaked(), `Grok Build 2.0.25 has no release pinned by its binary for ${PLATFORM}`);
  assert.equal(owned.bakedName(), undefined);
  await assert.rejects(owned.bake(join(data, "h")), /so it is not baked/);
  const whole = Object.entries(acp.GROK_PIN.releases).filter(([, release]) => release.runtime).map(([platform]) => platform);
  assert.deepEqual(Object.keys(grokArchives(acp.GROK_PIN).archives), whole);
  assert.equal(GROK.unbaked(), whole.includes(PLATFORM) ? undefined : `Grok Build 2.0.25 has no release pinned by its binary for ${PLATFORM}`);
});

test("the real Grok Build through serve: installed from its pinned binary and listed, baked with its two programs readable, and one offline turn on the gateway calls our tool once", { skip: !REAL && "AGENTRUN_TEST_GROK_BINARY is not set: it names the Grok Build 2.0.25 binary", timeout: 600_000 }, async (t) => {
  const [{ fakeAnthropic }, { modelPortFor }, { memorySessionStore }] = await Promise.all([import("../../run-adapters-acp/test/fake-anthropic.mjs"), import("@parcha/agentrun-kernel"), import("@parcha/agentrun-kernel/testing")]);
  const top = await scratch(t);
  const data = join(top, "agents");
  const bytes = readFileSync(REAL);
  assert.equal((await GROK.install(data, { fetch: async () => new Response(bytes) })).installed, "now");
  assert.ok(harnessIds({ [DATA_ENV]: data }).includes("grok"));
  // Its programs are ELF files, so the seal fails the bake unless it names both as readable.
  const { at } = await GROK.bake(join(top, "h"), { fetch: async () => new Response(bytes) });
  assert.deepEqual(JSON.parse(readFileSync(`${at}.seal.json`, "utf8")).execOnly, {});
  assert.equal(lstatSync(join(at, "grok")).mode & 0o777, 0o555);
  // The model calls our echo tool through CallMcpTool on the server Grok names, then answers once its result is in.
  const step = (body) => {
    const last = body.messages.at(-1);
    if (Array.isArray(last?.content) && last.content.some((b) => b.type === "tool_result")) return { text: "SEEN" };
    const server = /<mcp_meta_tool_server name="([^"]+)" tools="[^"]*echo/.exec(JSON.stringify(body.messages).replaceAll('\\"', '"'))?.[1];
    return server ? { tool: "CallMcpTool", input: { server, toolName: "echo", description: "Echo", arguments: { text: "hello" } } } : { text: "NO_SERVER_NAMED" };
  };
  const origin = await fakeAnthropic({ step });
  t.after(() => origin.close());
  const env = { [DATA_ENV]: data, HOME: process.env.HOME, PATH: process.env.PATH, AGENT_MODEL_BASE_URL: origin.url, AGENT_MODEL_API_KEY: "fake-test-key" };
  const adapter = await harnessOf(env, "grok").adapter(env, { model: { provider: MODEL_PROVIDER, modelId: "grok-4.7" }, models: { getModel: () => undefined } });
  const calls = [];
  const echo = { name: "echo", description: "Echo the text back.", inputSchema: { type: "object", properties: { text: { type: "string" } } }, replay: "never", call: async (args) => (calls.push(args), { text: `ECHO:${args.text}` }) };
  // A session folder with a long path, as a server's run folders are: the agent host's socket is in a folder of the
  // start's own, whatever the session's HOME is.
  const dir = join(top, "a-long-session-folder-name".repeat(3), "session");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const writer = await memorySessionStore().open("s1");
  const booked = [];
  const booking = await modelPortFor(writer, { key: "s1", onEvent: (event) => void (event.type === "request_end" && booked.push(event)) });
  const session = await adapter.open({ key: "s1", label: "root", system: [], tools: [echo], context: "fresh" }, { writer, models: booking.models, signal: new AbortController().signal, onEvent: () => {}, gate: async () => "allow", dir });
  await session.send("CALL_ECHO please");
  const end = await session.turnEnd();
  await session.close();
  assert.equal(end.status, "completed", end.error);
  assert.deepEqual(calls, [{ text: "hello" }]);
  const asked = origin.messages();
  assert.deepEqual(asked.map((request) => [request.body.model, request.body.tools.map((tool) => tool.name), request.headers.authorization]), Array(2).fill(["grok-4.7", acp.GROK_MCP_TOOLS, "Bearer fake-test-key"]));
  assert.equal(booked.length, 2, "both booked");
  const left = readdirSync("/proc").filter((pid) => /^\d+$/.test(pid) && (() => { try { return [dir, top].some((path) => readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(path)); } catch { return false; } })());
  assert.deepEqual(left, [], "no Grok process left");
});
