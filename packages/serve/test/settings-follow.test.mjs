// Two servers on one store (settings-follow.ts): what one saves, replaces or revokes holds on the other within a look,
// with no restart. First over the store alone (on SQLite and on Postgres), each server's held copies as its own objects;
// then a real server, with a second handle on its store as the other one.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { call, serve, withEnv } from "./support.mjs";
import { storeOn, T0 } from "./store-helpers.mjs";
import { API_KEY_SETTING, ApiKeys } from "../dist/api-keys.js";
import { sealedSettingsOverStore } from "../dist/sealed-settings-store.js";
import { followSettings } from "../dist/settings-follow.js";
import { deleteTemplate, importTemplate, loadImported, templateNames } from "../dist/template-import.js";
import { TemplateRegistry } from "../dist/templates.js";
import { toolKeysOverStore } from "../dist/tool-keys-store.js";
import { toolSettingsOverStore } from "../dist/tool-settings-store.js";
import { inWorkspace } from "../dist/workspace-scope.js";

const SEAL = randomBytes(32);
const PASSWORD = "not-a-secret";
/** Made-up tool keys, no real ones. */
const [FIRST, SECOND, THIRD] = ["first", "second", "third"].map((nth) => `not-a-secret-${nth}`);
const quiet = () => {};
/** A template package; DOES is its description. */
const NOTES = `---
name: notes
version: 1.0.0
description: DOES
tools: []
---
Answer the question.
`;
/** Waits until `held` answers true: a few looks at most (FOLLOW_MS), 15 s on a slow machine. */
async function until(what, held) {
  const end = Date.now() + 15_000;
  while (!(await held())) {
    assert.ok(Date.now() < end, `not within 15 s: ${what}`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

test("a group's mark moves when one of its rows is added, replaced or removed, and no other group's does", async (t) => {
  const clock = { now: T0 };
  const { store } = await storeOn(t, { clock });
  const watched = { one: { keys: ["a", "b"] }, many: { prefix: "p:" } };
  let was = await store.settings.marks(watched);
  assert.deepEqual(Object.keys(was).sort(), ["imported_templates", "many", "one", "sealed_keys", "trigger_settings"]);
  const moved = async (write) => {
    clock.now += 1;
    await write();
    const now = await store.settings.marks(watched);
    const names = Object.keys(now).filter((name) => now[name] !== was[name]);
    was = now;
    return names;
  };
  assert.deepEqual(await moved(() => store.settings.put("a", 1)), ["one"]);
  assert.deepEqual(await moved(() => store.settings.put("a", 1)), ["one"], "replaced, its value the same");
  assert.deepEqual(await moved(() => store.settings.put("p:1", 1)), ["many"]);
  assert.deepEqual(await moved(() => store.settings.put("q", 1)), [], "a key no group watches");
  assert.deepEqual(await moved(() => store.settings.remove("p:1")), ["many"]);
  assert.deepEqual(await moved(() => store.sealedKeys.put("K", new Uint8Array([1]))), ["sealed_keys"]);
  assert.deepEqual(await moved(() => store.triggerSettings.put({ adapter: "x", scope: "s", field: "f", sealed: "AA==" })), ["trigger_settings"]);
  assert.deepEqual(await moved(() => store.triggerSettings.removeScope("x", "s")), ["trigger_settings"]);
  const row = { id: "upload:a", source: "upload:a", sha: "a".repeat(64), publisher: "", files: {} };
  assert.deepEqual(await moved(() => store.importedTemplates.put(row)), ["imported_templates"]);
  assert.deepEqual(await moved(() => store.importedTemplates.put(row)), ["imported_templates"], "imported again");
  assert.deepEqual(await moved(() => store.importedTemplates.remove(row.id)), ["imported_templates"]);
});

test("an API key revoked on one server opens nothing on the other, and one made there opens it", async (t) => {
  const clock = { now: T0 };
  const { store } = await storeOn(t, { clock });
  const [one, two] = [new ApiKeys(store, SEAL, { now: () => clock.now }), new ApiKeys(store, SEAL, { now: () => clock.now })];
  await Promise.all([one.load(), two.load()]);
  const made = await one.create({ name: "app" });
  const header = `Bearer ${made.api_key}`;
  assert.equal(two.used(header), undefined, "not read yet");
  await two.reload();
  assert.equal(two.used(header), made.id);
  await two.close();
  await one.revoke(made.id);
  assert.equal(one.used(header), undefined);
  await two.reload();
  assert.equal(two.used(header), undefined, "revoked for both");
  assert.deepEqual(await store.settings.all({ prefix: API_KEY_SETTING }), [], "a last use written late never brings the row back");

  const again = await one.create({ name: "other" });
  await two.revoke(again.id);
  assert.deepEqual(await store.settings.all({ prefix: API_KEY_SETTING }), [], "revoked where it was not read yet");
});

test("no request finds an API key missing while the keys are read again, and its last use stays", async (t) => {
  const clock = { now: T0 };
  const { store } = await storeOn(t, { clock });
  let asked;
  const slow = { settings: { ...store.settings, all: async (filter) => { const rows = await store.settings.all(filter); asked?.(); return rows; } } };
  const keys = new ApiKeys(slow, SEAL, { now: () => clock.now });
  await keys.load();
  const { api_key, id } = await keys.create({ name: "app" });
  const during = [];
  asked = () => during.push(keys.used(`Bearer ${api_key}`));
  clock.now += 10;
  keys.used(`Bearer ${api_key}`);
  await keys.reload();
  assert.deepEqual(during, [id]);
  assert.equal(Date.parse(keys.list().keys[0].last_used_at), T0 + 10);
  await keys.close();
});

test("tool settings, tool keys and trigger settings saved on one server are read by the other, which says what changed", async (t) => {
  const clock = { now: T0 };
  const { store } = await storeOn(t, { clock });
  const env = { AGENTRUN_SEAL_KEY: SEAL.toString("base64") };
  const settings = [toolSettingsOverStore(store, quiet), toolSettingsOverStore(store, quiet)];
  const keys = [toolKeysOverStore(store, env, quiet), toolKeysOverStore(store, env, quiet)];
  const spec = { scope: "trigger", fields: { token: {} } };
  const sealed = [sealedSettingsOverStore(store, "a", spec, SEAL, quiet), sealedSettingsOverStore(store, "a", spec, SEAL, quiet)];
  for (const held of [...settings, ...keys, ...sealed]) await held.load();

  await settings[0].put({ bash: { permission: "deny" } });
  assert.equal(await settings[1].reload(), true);
  assert.deepEqual(settings[1].get(), { bash: { permission: "deny" } });
  assert.equal(await settings[1].reload(), false, "nothing new");
  assert.equal(await settings[0].reload(), false, "its own save is no change");

  await keys[0].save("parallel", { values: { PARALLEL_API_KEY: FIRST } });
  assert.equal(await keys[0].reload(), false);
  assert.equal(await keys[1].reload(), true);
  assert.equal(keys[1].value("PARALLEL_API_KEY"), FIRST);
  await keys[0].save("firecrawl", { values: { FIRECRAWL_API_KEY: SECOND } }, { state: "accepted", at: "2026-11-08T05:00:00.000Z" });
  // The other has not read that save: its own keeps the check beside it, and its removal finds the key.
  await keys[1].save("parallel", { values: { PARALLEL_API_KEY: THIRD } }, { state: "accepted", at: "2026-11-08T05:00:00.000Z" });
  await keys[0].load();
  assert.deepEqual(keys[0].view().keys.find((key) => key.id === "firecrawl").check, { state: "accepted", at: "2026-11-08T05:00:00.000Z" });

  await sealed[0].set("t1", "token", "first-token");
  await sealed[1].reload();
  assert.equal(sealed[1].get("t1", "token"), "first-token");
  await sealed[0].set("t1", "token", "second-token");
  await sealed[1].reload();
  assert.equal(sealed[1].get("t1", "token"), "second-token");
  assert.ok(sealed[1].values().includes("first-token"), "the replaced one is still cut from what runs said");
  await sealed[0].remove("t1");
  await sealed[1].reload();
  assert.equal(sealed[1].get("t1", "token"), undefined, "a deleted trigger's secret opens nothing");
  assert.ok(sealed[1].values().includes("second-token"));
});

test("a key saved on another server and not read here yet is removed all the same", async (t) => {
  const { store } = await storeOn(t);
  const env = { AGENTRUN_SEAL_KEY: SEAL.toString("base64") };
  const [one, two] = [toolKeysOverStore(store, env, quiet), toolKeysOverStore(store, env, quiet)];
  await Promise.all([one.load(), two.load()]);
  await one.save("parallel", { values: { PARALLEL_API_KEY: FIRST } });
  await two.remove("parallel");
  assert.deepEqual(await store.sealedKeys.all(), []);
});

test("a part is read again when its mark moves, tried again when its read failed, and read at the latest at allMs", async () => {
  const marks = { a: "1", b: "1" };
  const reads = [];
  const said = [];
  let fail = false;
  const follower = followSettings({
    marks: async () => ({ ...marks }),
    parts: { a: async () => { reads.push("a"); if (fail) throw new Error("no store"); }, b: async () => void reads.push("b") },
    say: (fields) => said.push(fields.condition),
    everyMs: 3_600_000,
    allMs: 50,
  });
  const look = async () => { reads.length = 0; await follower.look(); return [...reads]; };
  try {
    assert.deepEqual(await look(), ["a", "b"], "the first look reads each: a write since the start's read is not missed");
    marks.a = "2";
    fail = true;
    assert.ok((await look()).includes("a"));
    assert.ok((await look()).includes("a"), "tried again, its mark the same");
    fail = false;
    assert.ok((await look()).includes("a"));
    assert.deepEqual(said, ["settings_not_followed", "settings_followed_again"], "each said once");
    await new Promise((done) => setTimeout(done, 60));
    assert.deepEqual(await look(), ["a", "b"], "no mark moved");
  } finally {
    await follower.stop();
  }
  assert.deepEqual(await look(), [], "nothing is read once stopped");
});

/** An upload of the package `notes`, described as `does`. */
const upload = (does) => ({ files: [{ path: "agent.md", encoding: "utf8", content: NOTES.replace("DOES", does) }] });
const importing = (deps, does) => importTemplate(deps, upload(does), AbortSignal.timeout(30_000));

test("a template imported, replaced or deleted on one server is so on the other, in its own workspace alone", async (t) => {
  const { store } = await storeOn(t);
  const server = async () => {
    const deps = { registry: new TemplateRegistry([]), store };
    return { deps, look: await loadImported(deps, (id, why) => assert.fail(`${id}: ${why}`)) };
  };
  const [one, two] = [await server(), await server()];
  const served = ({ deps }, workspace = null) => deps.registry.get("upload:notes", workspace)?.origin.sha;

  const first = await importing(one.deps, "Answers a question.");
  assert.equal(served(two), undefined, "not read yet");
  await two.look();
  assert.equal(served(two), first.pkg.origin.sha);
  assert.equal(served(two, "w1"), undefined);

  const own = await inWorkspace("w1", () => importing(one.deps, "Answers w1."));
  const second = await importing(one.deps, "Answers another.");
  await two.look();
  assert.deepEqual([served(two), served(two, "w1")], [second.pkg.origin.sha, own.pkg.origin.sha]);
  const kept = two.deps.registry.get("upload:notes", "w1");

  await deleteTemplate(one.deps, "upload:notes");
  await two.look();
  assert.equal(served(two), undefined, "deleted for both");
  assert.equal(two.deps.registry.get("upload:notes", "w1"), kept, "one that did not change is not read again");
});

test("a look does not wait for an import under way here, and a package this build does not take is said once", async (t) => {
  const { store } = await storeOn(t);
  const skipped = [];
  const deps = { registry: new TemplateRegistry([]), store };
  const look = await loadImported(deps, (id) => skipped.push(id));
  await importing({ registry: new TemplateRegistry([]), store }, "Answers a question.");
  let end;
  const held = templateNames(deps.registry).hold("upload:notes", () => new Promise((done) => (end = done)));
  await look();
  assert.equal(deps.registry.get("upload:notes", null), undefined, "left to the import that holds its name");
  end();
  await held;
  await look();
  assert.ok(deps.registry.get("upload:notes", null));

  await store.importedTemplates.put({ id: "upload:notes", source: "upload:notes", sha: "b".repeat(64), publisher: "", files: {} });
  await look();
  await look();
  assert.deepEqual(skipped, ["upload:notes"]);
  assert.equal(deps.registry.get("upload:notes", null), undefined, "as a start would have it");
});

test("a running server takes up what another on its store saves: a tool denied, a tool key, an API key revoked", async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: SEAL.toString("base64") });
  const server = await serve(t, { accounts: true, openSetup: true, runner: false });
  const origin = `http://127.0.0.1:${server.port}`;
  const set = await call(server.port, { method: "POST", path: "/v2/setup", headers: { "content-type": "application/json", origin }, body: { password: PASSWORD } });
  assert.equal(set.status, 201, set.text);
  const other = { settings: toolSettingsOverStore(server.store, quiet), keys: new ApiKeys(server.store, SEAL), toolKeys: toolKeysOverStore(server.store, { AGENTRUN_SEAL_KEY: SEAL.toString("base64") }, quiet) };
  await other.keys.load();

  const { api_key, id } = await other.keys.create({ name: "app" });
  const status = async () => (await server.api("GET", "/agents", undefined, { authorization: `Bearer ${api_key}` })).status;
  await until("the key made there opens this server", async () => (await status()) === 200);
  await other.keys.reload();
  await other.keys.revoke(id);
  await until("the key revoked there opens nothing here", async () => (await status()) === 401);

  await other.settings.put({ bash: { permission: "deny" } });
  await until("the tool denied there is denied here", async () => (await server.api("GET", "/settings/tools")).body.bash?.permission === "deny");

  await other.toolKeys.save("parallel", { values: { PARALLEL_API_KEY: FIRST } });
  const parallel = async () => (await server.api("GET", "/settings/tool-keys")).body.keys.find((key) => key.id === "parallel").fields[0];
  await until("the tool key saved there is set here", async () => (await parallel()).source === "stored");
  await other.toolKeys.remove("parallel");
  await until("the tool key removed there is gone here", async () => (await parallel()).set === false);

  const templates = { registry: new TemplateRegistry([]), store: server.store };
  await importing(templates, "Answers a question.");
  const template = async () => (await server.api("GET", `/templates/${encodeURIComponent("upload:notes")}`)).status;
  await until("the template uploaded there is here", async () => (await template()) === 200);
  await deleteTemplate(templates, "upload:notes");
  await until("the template deleted there is gone here", async () => (await template()) === 404);
});
