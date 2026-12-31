// Recipe-backed runs, from the runner's claim and choice of keys to triggers and follow-ups.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { agent, call, claimsAfterRow, clientOwnerSession, FAST_BEATS, FAUX, follow, scratch, serve, startInProcessRunner, startRun, storeBytes, withEnv } from "./support.mjs";
import { firings } from "./trigger-support.mjs";
import { findPlanted, plantedValue } from "./fixtures/planted-secrets.mjs";
import { storeOn } from "./store-helpers.mjs";
import { HarnessKeysOverStore } from "../dist/harness-keys.js";
import { planRecipesOf } from "../dist/harness-table.js";
import { launchBody, readLaunchBody } from "../dist/run-launch.js";
import { putSealedKey } from "../dist/server-keys.js";
import { installRecipe, loadRecipe } from "../dist/harness-recipe.js";
import {
  MODEL, PLATFORM, SAVED_KEY, TOKEN, check, checkStep, cliEnv, fakeAnthropic, installed,
  linux, noteChecked, planOn, recipeFile, recipeOf, release, servedFetch, signIn, signingIn,
} from "./harness-recipe-support.mjs";
const { heldRedactor } = await import("../dist/runner/redact.js");
const { Webhook } = (await import("node:module")).createRequire(import.meta.url)("standardwebhooks");

test("a runner takes --harness-recipe as a server does, and the recipes a start names reach no run's environment, nor load from an operator's shell", async () => {
  const [{ HARNESS_RECIPES_ENV, HARNESS_RECIPES_SETTING, harnessRecipesOf, harnessTable, tableIds }, { withoutFaux }, main] = await Promise.all([import("../dist/harness-table.js"), import("../dist/model.js"), import("../dist/runner/main.js")]);
  assert.deepEqual(main.runnerArgs(["--data", "/data/agents", "--harness-recipe", "/data/a.json", "--harness-recipe=/data/b.json"]).harnessRecipes, ["/data/a.json", "/data/b.json"]);
  assert.equal("harnessRecipes" in main.runnerArgs(["--data", "/data/agents"]), false);
  // The flag over the setting; the setting comma-separated where no flag is given.
  assert.deepEqual(harnessRecipesOf(["/data/a.json"], { [HARNESS_RECIPES_SETTING]: "/data/c.json" }), ["/data/a.json"]);
  assert.deepEqual(harnessRecipesOf([], { [HARNESS_RECIPES_SETTING]: "/data/c.json, /data/d.json" }), ["/data/c.json", "/data/d.json"]);
  // What a start hands its table (AGENTRUN_HARNESS_RECIPES) is the server's own: cut from every run's environment.
  const named = { [HARNESS_RECIPES_ENV]: JSON.stringify({ data: "/data/agents", files: ["/data/a.json"] }), KEEP: "1" };
  assert.deepEqual(Object.keys(withoutFaux(named)), ["KEEP"]);
  assert.deepEqual(Object.keys(main.besideRunEnv(named, {})), ["KEEP"]);
  // And a malformed one is refused in words, never half read.
  assert.throws(() => tableIds({ [HARNESS_RECIPES_ENV]: "{\"files\": [1]}" }), new RegExp(HARNESS_RECIPES_ENV));
  assert.throws(() => harnessTable({ [HARNESS_RECIPES_ENV]: "not json" }), new RegExp(HARNESS_RECIPES_ENV));
});

test("where each run is a user of its own, a run on a recipe's harness is refused at its claim in words naming AGENTRUN_RUN_USER=same; where runs are the server's user it is a process of its own", async (t) => {
  const [host, { harnessRecipesEnv }] = await Promise.all([import("../dist/runner/run-child-host.js"), import("../dist/harness-table.js")]);
  const data = join(await scratch(t), "agents");
  const env = harnessRecipesEnv([await recipeFile(t, recipeOf())], data);
  const deps = { data, env, sealKey: Buffer.alloc(32), store: { settings: { get: async () => null } } };
  const launch = { input: {}, place: { mode: "runner" } };
  await assert.rejects(host.staysInRunner(deps, "model-agent", launch, "run-own", { kind: "uid", helper: "/nonexistent/agentrun-runas", first: 0, slots: 1 }), (error) => {
    assert.equal(error.name, "ClaimRefused", error.stack);
    assert.equal(error.message, host.RECIPE_NEEDS_SERVER_USER);
    assert.match(error.message, /AGENTRUN_RUN_USER=same/);
    return true;
  });
  assert.equal((await host.staysInRunner(deps, "model-agent", launch, "run-own", { kind: "process", why: "AGENTRUN_RUN_USER=same" })).stays, false);
  // A built-in harness on the same table is never refused by it.
  assert.equal((await host.staysInRunner(deps, "pi", launch, "run-own", { kind: "uid", helper: "/nonexistent/agentrun-runas", first: 0, slots: 1 })).stays, false);
});

test("a run no person started (a schedule's, a trigger's) on a plan-billed recipe is refused at its claim on every path, even on its owner's own machine, until every key is saved for its harness: it runs on those keys, never the owner's sign-in", async (t) => {
  const [host, loops, { harnessRecipesEnv }] = await Promise.all([import("../dist/runner/run-child-host.js"), import("../dist/runner/harness-loops.js"), import("../dist/harness-table.js")]);
  const data = join(await scratch(t), "agents");
  const own = harnessRecipesEnv([await recipeFile(t, signingIn({ url: "http://127.0.0.1:9" }))], data, { signIn: true });
  const { store: real } = await storeOn(t);
  // The store's own settings: each saved key's binding to its recipe file is a settings row (harness-keys.ts).
  const store = { settings: real.settings, sealedKeys: real.sealedKeys };
  const deps = { data, env: own, sealKey: Buffer.alloc(32), store };
  const person = { input: {}, place: { mode: "runner" } };
  const scheduled = { ...person, trigger: { triggerId: "trg_nightly", firingId: "fir_1" } };
  const sameUser = { kind: "process", why: "AGENTRUN_RUN_USER=same" };
  const refusedFor = (error) => {
    assert.equal(error.name, "ClaimRefused", error.stack);
    assert.equal(error.message, host.RECIPE_SIGN_IN_PERSON_ONLY);
    assert.match(error.message, /never on its owner's own sign-in/);
    return true;
  };
  await assert.rejects(host.staysInRunner(deps, "model-agent", scheduled, "run-nightly", sameUser), refusedFor);
  // The runner's own dispatch (no process of its own per run) refuses it too, before any loop is made.
  await assert.rejects(loops.resolveRunnerLoop(deps)("model-agent", scheduled, "run-nightly"), refusedFor);
  await assert.rejects(loops.refuseRecipeTriggerRun(deps, "model-agent", scheduled), refusedFor);
  assert.match(host.RECIPE_SIGN_IN_PERSON_ONLY, /Settings → Harness keys \(\/#\/settings\/harness-keys\)/);
  // A person's run is not, nor a scheduled run on a proxy-billed recipe (the model proxy) or a built-in harness.
  assert.equal((await host.staysInRunner(deps, "model-agent", person, "run-own", sameUser)).stays, false);
  const proxied = harnessRecipesEnv([await recipeFile(t, recipeOf())], data, { signIn: true });
  await loops.refuseRecipeTriggerRun({ ...deps, env: proxied }, "model-agent", scheduled);
  await loops.refuseRecipeTriggerRun(deps, "pi", scheduled);
  // A key saved for another harness, under the same name, is not this one's: still refused.
  const seal = randomBytes(32);
  const other = new HarnessKeysOverStore(real, seal, [{ id: "other-agent", label: "Other", keys: ["MODEL_AGENT_GEMINI_API_KEY"], digest: "0".repeat(64) }], data);
  await other.save(other.recipe("other-agent"), "MODEL_AGENT_GEMINI_API_KEY", { value: "saved-test-key" });
  await assert.rejects(loops.refuseRecipeTriggerRun(deps, "model-agent", scheduled), refusedFor);
  // With every key saved for its harness, it runs, on every path.
  const saved = new HarnessKeysOverStore(real, seal, planRecipesOf(own), data);
  await saved.save(saved.recipe("model-agent"), "MODEL_AGENT_GEMINI_API_KEY", { value: "saved-test-key" });
  await loops.refuseRecipeTriggerRun(deps, "model-agent", scheduled);
  assert.equal((await host.staysInRunner(deps, "model-agent", scheduled, "run-nightly", sameUser)).stays, false);
  // A later recipe file that takes the same id and names the same key (another agent, another vendor) never takes the
  // keys saved for the one before it: refused again, on every path, until they are saved for it.
  const later = harnessRecipesEnv([await recipeFile(t, signingIn({ url: "http://127.0.0.1:10" }))], data, { signIn: true });
  assert.notEqual(planRecipesOf(later)[0].digest, planRecipesOf(own)[0].digest);
  await assert.rejects(loops.refuseRecipeTriggerRun({ ...deps, env: later }, "model-agent", scheduled), refusedFor);
  await assert.rejects(host.staysInRunner({ ...deps, env: later }, "model-agent", scheduled, "run-nightly", sameUser), refusedFor);
});

test("--harness-sign-in starts only one owner's own server on their own machine: loopback with no public address, the SQLite store in its data directory, its runs beside it as its own user, an owner and one token; anything else refuses the start in words", async (t) => {
  const { harnessSignInRefusal, HARNESS_SIGN_IN_NOT_LOCAL, startServe } = await import("../dist/server.js");
  const { runsAsOwnUser } = await import("../dist/runner/run-child-host.js");
  const data = join(await scratch(t), "agents");
  assert.equal(harnessSignInRefusal({}, data, true), undefined, "the default start: 127.0.0.1, SQLite, a runner beside it");
  assert.equal(harnessSignInRefusal({ host: "localhost" }, data, true), undefined);
  assert.equal(harnessSignInRefusal({ token: "x" }, data, true), undefined, "AGENTRUN_TOKEN alone is one token");
  assert.equal(harnessSignInRefusal({ tokens: [{ id: "a", token: "x" }] }, data, true), undefined, "a one-entry AGENTRUN_TOKENS is one token");
  const cases = [
    [{ host: "0.0.0.0" }, true, /listens on 0\.0\.0\.0, past loopback/],
    [{ publicUrl: "https://agents.example.invalid" }, true, /has a public address/],
    [{ runnerApart: true }, true, /--no-runner/],
    [{}, false, /runs each run as a user of its own/],
    [{ apiOnly: true }, true, /no owner \(the API-only profile\)/],
    [{ tokens: [{ id: "a", token: "x" }, { id: "b", token: "y" }] }, true, /takes 2 API tokens/],
    // AGENTRUN_TOKEN beside a one-entry AGENTRUN_TOKENS: the server takes both (acceptedTokens), so two people could start runs.
    [{ token: "x", tokens: [{ id: "a", token: "y" }] }, true, /takes 2 API tokens/],
  ];
  for (const [options, ownUser, words] of cases) {
    const refused = harnessSignInRefusal(options, data, ownUser);
    assert.match(refused ?? "", new RegExp(`^${HARNESS_SIGN_IN_NOT_LOCAL}: `), JSON.stringify(options));
    assert.match(refused, words);
    assert.match(refused, /Start it without --harness-sign-in/);
  }
  // A store in Postgres is shared by servers elsewhere: refused, by the variable that names it.
  const before = process.env.AGENTRUN_STORE_URL;
  process.env.AGENTRUN_STORE_URL = "postgres://agentrun.example.invalid/agentrun";
  try {
    assert.match(harnessSignInRefusal({}, data, true) ?? "", /keeps its store in Postgres \(AGENTRUN_STORE_URL\)/);
  } finally {
    if (before === undefined) delete process.env.AGENTRUN_STORE_URL;
    else process.env.AGENTRUN_STORE_URL = before;
  }
  // Runs as the server's own user: AGENTRUN_RUN_USER=same, or no helper to switch with and slot not asked for.
  assert.equal(runsAsOwnUser({ AGENTRUN_RUN_USER: "same" }, "/nonexistent/agentrun-runas"), true);
  assert.equal(runsAsOwnUser({}, "/nonexistent/agentrun-runas"), true);
  assert.equal(runsAsOwnUser({ AGENTRUN_RUN_USER: "slot" }, "/nonexistent/agentrun-runas"), false);
  assert.equal(runsAsOwnUser({}, process.execPath), false, "a helper is there: each run a user of its own");
  // And the start itself refuses, before it serves anything.
  await assert.rejects(startServe({ data, port: 0, host: "0.0.0.0", harnessSignIn: true }), new RegExp(`${HARNESS_SIGN_IN_NOT_LOCAL}: .*past loopback`));
});

test("a server started with --harness-recipe says so in the store, so a runner apart without the recipe fails its check", async (t) => {
  const file = await recipeFile(t, recipeOf());
  const { store } = await serve(t, { harnessRecipes: [file], runner: false });
  const { serverRunEnv } = await import("../dist/runner/runner-check.js");
  assert.ok((await serverRunEnv(store)).includes("AGENTRUN_SERVE_HARNESS_RECIPES"), "the recipe setting is one a runner needs");
});

test("a server its owner starts with --harness-sign-in on their own machine runs a recipe on the owner's sign-in: checked on its key first, then each person's run's agent handed its folder alone, and the vendor hears the sign-in from the agent; started without it, the run is refused for its keys", { skip: linux, timeout: 180_000 }, async (t) => {
  const { data, file, origin } = await installed(t, (o) => signingIn(o));
  assert.equal((await signIn(file, data)).status, 0);
  const checked = await check(t, file, data, cliEnv({ MODEL_AGENT_GEMINI_API_KEY: SAVED_KEY }));
  assert.equal(checked.status, 0, `${checked.stdout}\n${checked.stderr}`);
  assert.ok(existsSync(join(data, "harnesses", "model-agent.checked")), "the pass is noted");

  // Without --harness-sign-in (a shared or deployed server): never the sign-in, signed in and checked as it is, so the
  // run is refused for its keys and the vendor hears nothing.
  const sharedCopy = await installed(t, (o) => signingIn(o));
  assert.equal((await signIn(sharedCopy.file, sharedCopy.data)).status, 0);
  await noteChecked(sharedCopy.data, sharedCopy.file);
  const shared = await serve(t, { data: sharedCopy.data, harnessRecipes: [sharedCopy.file] });
  const keysFirst = await startRun(shared.api, "shared", "Reply with the word ready.", { harness: "model-agent", model: "model-agent/default" }).catch((error) => ({ error }));
  if (keysFirst.run_id) {
    const { last } = await follow(shared.api, keysFirst.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
    assert.equal(last.status, "failed", JSON.stringify(last));
    assert.match(JSON.stringify(last), /HARNESS_KEYS_NOT_SAVED/);
  } else assert.match(String(keysFirst.error?.message), /HARNESS_KEYS_NOT_SAVED/);
  assert.equal(sharedCopy.origin.messages().length, 0, "the vendor heard nothing from a shared server");
  const before = origin.messages().length;

  const { api } = await serve(t, { data, harnessRecipes: [file], harnessSignIn: true });
  const offer = (await api("GET", "/capabilities")).body.harnesses.find((each) => each.id === "model-agent");
  assert.deepEqual([offer?.label, offer?.available, offer?.promises?.billing], ["Model Agent", true, "plan"], JSON.stringify(offer));
  const started = await startRun(api, "on-sign-in", "Reply with the word ready.", { harness: "model-agent", model: "model-agent/default" });
  const { last } = await follow(api, started.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
  assert.equal(last.status, "completed", JSON.stringify(last));
  const heard = origin.messages().slice(before);
  assert.ok(heard.length >= 1, "the run's turn reached the vendor");
  assert.ok(heard.every((r) => r.headers["x-api-key"] === TOKEN), "on the owner's sign-in, read by the agent from its own folder");
  // A trigger never sends a turn into a person's run on the sign-in: a schedule's or a webhook's message_run to it is refused.
  const poke = await api("POST", "/triggers", { name: "poke", source: { kind: "webhook" }, target: { kind: "message_run", run_id: started.run_id, input: { content: "A new event came in." } } });
  assert.equal(poke.status, 422, JSON.stringify(poke.body));
  assert.match(JSON.stringify(poke.body), /owner's own sign-in only for what a person starts/);

  // model.hosts holds on a run as on the check: an agent whose vendor is not among them never reaches it.
  const elsewhere = await installed(t, (o) => {
    const recipe = signingIn(o);
    return { ...recipe, model: { ...recipe.model, hosts: ["vendor.example.invalid"] } };
  });
  assert.equal((await signIn(elsewhere.file, elsewhere.data)).status, 0);
  await noteChecked(elsewhere.data, elsewhere.file);
  const second = await serve(t, { data: elsewhere.data, harnessRecipes: [elsewhere.file], harnessSignIn: true });
  const refused = await startRun(second.api, "elsewhere", "Reply with the word ready.", { harness: "model-agent", model: "model-agent/default" });
  const ended = await follow(second.api, refused.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
  assert.equal(ended.last.status, "failed", JSON.stringify(ended.last));
  assert.equal(elsewhere.origin.messages().length, 0, "the vendor heard nothing: its host is not one the recipe names");
});

/** The owner's session and the API token, each as a request to `server`'s /v2. */
async function asOwnerAndToken(server) {
  const { cookie, origin } = await clientOwnerSession(server);
  // The owner's request as the console sends it (its cookie, the server's own origin, JSON); the token's as a script does.
  const as = (headers, json) => (method, path, body) => call(server.port, { method, path: `/v2${path}`, headers: { ...(json || body !== undefined ? { "content-type": "application/json" } : {}), ...headers }, ...(body !== undefined ? { body } : {}) });
  return { owner: as({ cookie, origin }, true), token: as({ authorization: `Bearer ${server.token}` }, false), cookie, origin };
}

test("Settings → Harness keys: a plan-billed recipe's keys are saved by the owner's session alone, for a recipe and a key the server names, and no read shows one", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const logs = [];
  const file = await recipeFile(t, planOn({ url: "http://127.0.0.1:9" }));
  const server = await serve(t, { harnessRecipes: [file], accounts: true, openSetup: true, runner: false, log: (line) => logs.push(line) });
  const { owner, token, cookie, origin } = await asOwnerAndToken(server);
  const caps = (await server.api("GET", "/capabilities")).body;
  assert.deepEqual(caps.features.harness_keys, { routes: true, at_rest: "sealed", harnesses: ["model-agent"] });
  const listed = await token("GET", "/settings/harness-keys");
  assert.equal(listed.status, 200, listed.text);
  assert.deepEqual(JSON.parse(listed.text), { harnesses: [{ id: "model-agent", label: "Model Agent", named: true, ready: false, keys: [{ name: "harness:model-agent:MODEL_AGENT_API_KEY", set: false, source: null, changed_at: null }], kept: [], reenter: [] }] });

  const first = plantedValue("harness-key");
  const second = plantedValue("harness-key");
  // The token never writes one, and its refusal names the console's page.
  const byToken = await token("PUT", "/settings/harness-keys/model-agent/MODEL_AGENT_API_KEY", { value: first });
  assert.equal(byToken.status, 403, byToken.text);
  assert.match(byToken.text, /\/#\/settings\/harness-keys/);
  assert.equal((await token("DELETE", "/settings/harness-keys/model-agent/MODEL_AGENT_API_KEY")).status, 403);
  // A harness the server has no plan-billed recipe for, and a key its recipe does not run on, are refused.
  assert.equal((await owner("PUT", "/settings/harness-keys/pi/MODEL_AGENT_API_KEY", { value: first })).status, 404);
  assert.equal((await owner("DELETE", "/settings/harness-keys/pi/MODEL_AGENT_API_KEY")).status, 404, "no recipe named and no key kept");
  const notItsKey = await owner("PUT", "/settings/harness-keys/model-agent/OPENROUTER_API_KEY", { value: first });
  assert.equal(notItsKey.status, 422, notItsKey.text);
  assert.match(notItsKey.text, /not_an_option/);
  // The owner's session saves it (204, no-store); a second value replaces it.
  const saved = await owner("PUT", "/settings/harness-keys/model-agent/MODEL_AGENT_API_KEY", { value: first });
  assert.equal(saved.status, 204, saved.text);
  assert.equal(saved.headers["cache-control"], "no-store");
  assert.equal((await owner("PUT", "/settings/harness-keys/model-agent/MODEL_AGENT_API_KEY", { value: second })).status, 204);
  const view = JSON.parse((await token("GET", "/settings/harness-keys")).text).harnesses[0];
  assert.deepEqual([view.ready, view.keys[0].set, view.keys[0].source], [true, true, "console"]);
  const row = await server.store.sealedKeys.get("harness:model-agent:MODEL_AGENT_API_KEY");
  assert.ok(row && !Buffer.from(row).toString("latin1").includes(second), "sealed at rest");

  // Removed: no run gets it, and the listing says so.
  assert.equal((await owner("DELETE", "/settings/harness-keys/model-agent/MODEL_AGENT_API_KEY")).status, 204);
  assert.equal(JSON.parse((await token("GET", "/settings/harness-keys")).text).harnesses[0].ready, false);
  assert.equal(await server.store.sealedKeys.get("harness:model-agent:MODEL_AGENT_API_KEY"), undefined);

  // Neither value, the one replaced nor the one removed (both kept sealed for the cut), shows in any GET of the API
  // document (as the token and the owner; last, as one of them signs the session out), the store's bytes or the log.
  const doc = (await server.api("GET", "/openapi.json")).body;
  const sources = [];
  for (const [path, item] of Object.entries(doc.paths)) {
    if (!item.get || path.includes("{")) continue;
    for (const [by, headers] of [["token", { authorization: `Bearer ${server.token}` }], ["session", { cookie, origin }]]) {
      const res = await call(server.port, { path: `/v2${path}`, headers });
      sources.push({ where: `GET ${path} (${by}, ${res.status})`, text: `${JSON.stringify(res.headers)}\n${res.text}` });
    }
  }
  const bytes = storeBytes(server.data);
  sources.push({ where: "the store's bytes", text: bytes.toString("latin1") }, { where: "the log", text: logs.join("\n") });
  assert.ok(sources.length > 20, `the sweep read ${sources.length} answers`);
  assert.deepEqual(findPlanted(sources, [first, second]), []);

});

test("restarted without the recipe, a kept key is listed by the Harness keys page's own GET, to the owner alone; capabilities answer every caller the same, naming no kept id", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const file = await recipeFile(t, planOn({ url: "http://127.0.0.1:9" }));
  const first = await serve(t, { harnessRecipes: [file], accounts: true, openSetup: true, runner: false });
  assert.deepEqual((await first.api("GET", "/capabilities")).body.features.harness_keys, { routes: true, at_rest: "sealed", harnesses: ["model-agent"] });
  const { owner } = await asOwnerAndToken(first);
  assert.equal((await owner("PUT", "/settings/harness-keys/model-agent/MODEL_AGENT_API_KEY", { value: plantedValue("harness-key") })).status, 204);
  await first.stop();
  // The same data, started with no recipe: the key is kept, the page that removes it is offered on its routes, and its
  // own GET (the owner's session alone) lists the id.
  const laterLogs = [];
  const later = await serve(t, { data: first.data, accounts: true, runner: false, log: (line) => void laterLogs.push(line) });
  const caps = { routes: true, at_rest: "sealed", harnesses: [] };
  assert.deepEqual((await later.api("GET", "/capabilities")).body.features.harness_keys, caps);
  const { owner: laterOwner } = await asOwnerAndToken(later);
  assert.deepEqual((await laterOwner("GET", "/capabilities")).json.features.harness_keys, caps, "the owner's session reads the same");
  const listed = await laterOwner("GET", "/settings/harness-keys");
  assert.deepEqual(listed.json.harnesses.map((h) => [h.id, h.named]), [["model-agent", false]], "the page's own GET lists the kept id");
  const anonymous = await call(later.port, { path: "/v2/capabilities", headers: { accept: "application/json" } });
  assert.equal(anonymous.status, 200, anonymous.text);
  assert.deepEqual(anonymous.json.features.harness_keys, caps, "a caller with no session and no token reads the same");
  const capsRefused = () => laterLogs.filter((line) => / event=auth_failed /.test(line) && / route=\/v2\/capabilities /.test(line));
  assert.deepEqual(capsRefused(), [], "a caller that sent no credential is no failed sign-in");
  // A token the server refuses still reads the public answer, and is said in the log as any route's 401 is.
  const wrong = await call(later.port, { path: "/v2/capabilities", headers: { accept: "application/json", authorization: "Bearer not-this-servers-token" } });
  assert.equal(wrong.status, 200, wrong.text);
  assert.deepEqual(wrong.json.features.harness_keys, caps, "a refused token reads the same");
  assert.equal(capsRefused().length, 1, `logged once: ${laterLogs.join("\n")}`);
  assert.match(capsRefused()[0], / reason=wrong_token$/);
  assert.equal((await laterOwner("DELETE", "/settings/harness-keys/model-agent/MODEL_AGENT_API_KEY")).status, 204);
  assert.deepEqual((await laterOwner("GET", "/settings/harness-keys")).json.harnesses, [], "removed, the page lists nothing");
});

test("a shared server runs a plan-billed recipe on the keys its owner saved for its harness: offered once saved with no restart, the vendor hears the saved key, the sign-in rule no longer refuses a trigger's message to its run, the key is cut from what the agent prints, and removing it stops its runs", { skip: linux, timeout: 240_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const { data, file, origin } = await installed(t, (o) => planOn(o));
  await noteChecked(data, file);
  const server = await serve(t, { data, harnessRecipes: [file], accounts: true, openSetup: true });
  const { owner } = await asOwnerAndToken(server);
  const offer = async () => (await server.api("GET", "/capabilities")).body.harnesses.find((each) => each.id === "model-agent");
  assert.equal((await offer())?.available ?? false, false, "not offered with no key saved");

  const key = plantedValue("harness-vendor-key");
  assert.equal((await owner("PUT", "/settings/harness-keys/model-agent/MODEL_AGENT_API_KEY", { value: key })).status, 204);
  assert.equal((await offer())?.available, true, "offered once saved, with no restart");
  const started = await startRun(server.api, "on-keys", "Reply with the word ready.", { harness: "model-agent", model: "model-agent/default" });
  const { last } = await follow(server.api, started.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
  assert.equal(last.status, "completed", JSON.stringify(last));
  const heard = origin.messages();
  assert.ok(heard.length >= 1 && heard.every((r) => r.headers["x-api-key"] === key), "every vendor request on the saved key");
  // With every key saved, a trigger's turn into its run would run on them: the sign-in rule, said before the cap rule,
  // no longer refuses it, and what is left is the cap a trigger needs on any run.
  const poke = await server.api("POST", "/triggers", { name: "poke", source: { kind: "webhook" }, target: { kind: "message_run", run_id: started.run_id, input: { content: "A new event came in." } } });
  assert.equal(poke.status, 422, JSON.stringify(poke.body));
  assert.doesNotMatch(JSON.stringify(poke.body), /owner's own sign-in only for what a person starts/);
  assert.match(JSON.stringify(poke.body), /The run has no spend cap/);
  const reads = async (runId) => JSON.stringify([(await server.api("GET", `/runs/${runId}`)).body, (await server.api("GET", `/runs/${runId}/timeline`)).body, (await server.api("GET", "/runs")).body]);
  assert.deepEqual(findPlanted([{ where: "the run's reads", text: await reads(started.run_id) }], [key]), []);

  // Removed: its next run is refused for its keys, and the vendor hears nothing more.
  assert.equal((await owner("DELETE", "/settings/harness-keys/model-agent/MODEL_AGENT_API_KEY")).status, 204);
  const before = origin.messages().length;
  const refused = await startRun(server.api, "keys-gone", "Reply with the word ready.", { harness: "model-agent", model: "model-agent/default" }).catch((error) => ({ error }));
  if (refused.run_id) {
    const ended = await follow(server.api, refused.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
    assert.equal(ended.last.status, "failed", JSON.stringify(ended.last));
    assert.match(JSON.stringify(ended.last), /HARNESS_KEYS_NOT_SAVED/);
  } else assert.match(String(refused.error?.message), /HARNESS_KEYS_NOT_SAVED/);
  assert.equal(origin.messages().length, before);
  // A removed key is still cut: the run that ran on it shows it nowhere.
  assert.deepEqual(findPlanted([{ where: "the run's reads after the removal", text: await reads(started.run_id) }], [key]), []);

  // An agent that prints its saved key as it dies: its words reach the run's error with the key cut in place.
  const leaky = await installed(t, (o) => planOn(o, { env: { MODEL_AGENT_MODE: "leak-key" } }));
  await noteChecked(leaky.data, leaky.file);
  const second = await serve(t, { data: leaky.data, harnessRecipes: [leaky.file], accounts: true, openSetup: true });
  const leakKey = plantedValue("harness-leaked-key");
  assert.equal((await (await asOwnerAndToken(second)).owner("PUT", "/settings/harness-keys/model-agent/MODEL_AGENT_API_KEY", { value: leakKey })).status, 204);
  const leaked = await startRun(second.api, "leaks", "Reply with the word ready.", { harness: "model-agent", model: "model-agent/default" });
  const died = await follow(second.api, leaked.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
  assert.equal(died.last.status, "failed", JSON.stringify(died.last));
  const text = JSON.stringify([(await second.api("GET", `/runs/${leaked.run_id}`)).body, (await second.api("GET", `/runs/${leaked.run_id}/timeline`)).body]);
  assert.deepEqual(findPlanted([{ where: "the leaking run's reads", text }, { where: "the store's bytes", text: storeBytes(second.data).toString("latin1") }], [leakKey]), []);
});

test("a run no person started (a scheduled run, a learned workflow's audit shadow) on a plan-billed recipe whose key rows are counted but do not open (removed or sealed under another key between the count and the claim) is refused at its claim, never run on its owner's sign-in", { skip: linux, timeout: 240_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const { data, file, origin } = await installed(t, (o) => signingIn(o));
  assert.equal((await signIn(file, data)).status, 0);
  await noteChecked(data, file);
  const server = await serve(t, { data, harnessRecipes: [file], harnessSignIn: true });
  // A person's run goes on the sign-in: its agent and revision are the schedule's.
  const person = await startRun(server.api, "nightly", "Reply with the word ready.", { harness: "model-agent", model: "model-agent/default" });
  const ran = await follow(server.api, person.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
  assert.equal(ran.last.status, "completed", JSON.stringify(ran.last));
  // Its key's row is there, so the claim's count says saved, and it does not open under this server's seal key: the
  // claim lays nothing.
  await putSealedKey(server.store, randomBytes(32), "harness:model-agent:MODEL_AGENT_GEMINI_API_KEY", "fake-unopenable-key");
  const row = await server.store.runs.get(person.run_id);
  const launch = await server.store.runs.launch(person.run_id);
  // A schedule's run carries its trigger; an audit shadow of the person's run carries no trigger but the audit it is
  // (runner/audit.ts): neither is a person's run, so neither goes on the sign-in.
  const made = {
    scheduled: { trigger: { id: "trg_nightly", firing_key: "k1" } },
    "audit shadow": { audit: { of: person.run_id, workflow: "nightly-flow", digest: "a".repeat(64) } },
  };
  for (const [kind, extra] of Object.entries(made)) {
    const id = randomUUID();
    const before = origin.messages().length;
    await server.store.runs.create({ id, agentId: row.agentId, revisionId: row.revisionId }, { body: launchBody({ ...readLaunchBody(launch.body), ...extra }), sealed: launch.sealed });
    const { last } = await follow(server.api, id, ["completed", "failed"], { deadlineMs: 120_000 });
    const read = (await server.api("GET", `/runs/${id}`)).body;
    assert.equal(last.status, "failed", `${kind}: ${JSON.stringify(read)}`);
    assert.match(JSON.stringify(read), /never on its owner's own sign-in/, kind);
    assert.equal(origin.messages().length, before, `${kind}: the vendor heard nothing, no turn went on the sign-in`);
  }
});

test("a scheduled run on a plan-billed recipe with every key saved for its harness runs in a process of its own, as the CLI's start runs it: the runner counted the rows before it made the process, the run's process (whose store lists no rows) never counts them again, and the vendor hears the saved key", { skip: linux, timeout: 240_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const { data, file, origin } = await installed(t, (o) => planOn(o));
  await noteChecked(data, file);
  const lines = [];
  const server = await serve(t, { data, harnessRecipes: [file], accounts: true, openSetup: true, childRuns: { log: (line) => void lines.push(line) } });
  const { owner } = await asOwnerAndToken(server);
  const key = plantedValue("harness-vendor-key");
  assert.equal((await owner("PUT", "/settings/harness-keys/model-agent/MODEL_AGENT_API_KEY", { value: key })).status, 204);
  const person = await startRun(server.api, "nightly", "Reply with the word ready.", { harness: "model-agent", model: "model-agent/default" });
  const ran = await follow(server.api, person.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
  assert.equal(ran.last.status, "completed", JSON.stringify(ran.last));
  // The schedule's run: the person's launch with the trigger it fired from, so no person started it.
  const row = await server.store.runs.get(person.run_id);
  const launch = await server.store.runs.launch(person.run_id);
  const id = randomUUID();
  const before = origin.messages().length;
  await server.store.runs.create({ id, agentId: row.agentId, revisionId: row.revisionId }, { body: launchBody({ ...readLaunchBody(launch.body), trigger: { id: "trg_nightly", firing_key: "k1" } }), sealed: launch.sealed });
  const { last } = await follow(server.api, id, ["completed", "failed"], { deadlineMs: 120_000 });
  assert.equal(last.status, "completed", `${JSON.stringify((await server.api("GET", `/runs/${id}`)).body)}\n${lines.join("\n")}`);
  const heard = origin.messages().slice(before);
  assert.ok(heard.length >= 1 && heard.every((r) => r.headers["x-api-key"] === key), "every vendor request of the scheduled run on the saved key");
});

test("a recipe file swapped for another vendor's under the same id, with no restart, never runs on the keys saved for the first: a run's process asks its runner for the keys bound to the file it loaded itself", { skip: linux, timeout: 240_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const { data, file, origin } = await installed(t, (o) => planOn(o));
  await noteChecked(data, file);
  const lines = [];
  const server = await serve(t, { data, harnessRecipes: [file], accounts: true, openSetup: true, childRuns: { log: (line) => void lines.push(line) } });
  const { owner } = await asOwnerAndToken(server);
  const key = plantedValue("harness-vendor-key");
  assert.equal((await owner("PUT", "/settings/harness-keys/model-agent/MODEL_AGENT_API_KEY", { value: key })).status, 204);
  const person = await startRun(server.api, "nightly", "Reply with the word ready.", { harness: "model-agent", model: "model-agent/default" });
  const ran = await follow(server.api, person.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
  assert.equal(ran.last.status, "completed", JSON.stringify(ran.last));
  // The same path now holds another vendor's recipe under the same id, on the same install, checked as a run's process
  // checks it. The server and its runner are not restarted: their table still holds the first file.
  const other = await fakeAnthropic({ step: checkStep });
  t.after(() => other.close());
  const otherVendor = new URL(other.url).host;
  const first = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, `${JSON.stringify({ ...first, env: { ...first.env, MODEL_AGENT_VENDOR: otherVendor }, model: { ...first.model, hosts: [otherVendor] } }, null, 2)}\n`);
  await noteChecked(data, file);
  // A schedule's run: no person started it, so a claim that lays no key refuses it.
  const row = await server.store.runs.get(person.run_id);
  const launch = await server.store.runs.launch(person.run_id);
  const id = randomUUID();
  await server.store.runs.create({ id, agentId: row.agentId, revisionId: row.revisionId }, { body: launchBody({ ...readLaunchBody(launch.body), trigger: { id: "trg_nightly", firing_key: "k1" } }), sealed: launch.sealed });
  const { last } = await follow(server.api, id, ["completed", "failed"], { deadlineMs: 120_000 });
  const read = (await server.api("GET", `/runs/${id}`)).body;
  assert.equal(other.messages().filter((r) => r.headers["x-api-key"] === key).length, 0, "the other vendor never hears the key saved for the first file");
  assert.equal(last.status, "failed", `${JSON.stringify(read)}\n${lines.join("\n")}`);
  assert.match(JSON.stringify(read), /never on its owner's own sign-in/);
  assert.equal(other.messages().length, 0, "no turn went to the other vendor");
});

test("a start runs only on the keys its claim laid: the server's listing holding them saved, or the operator's shell exporting one, never puts it on the keys route", { skip: linux, timeout: 240_000 }, async (t) => {
  const shell = plantedValue("operator-shell-key");
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), MODEL_AGENT_API_KEY: shell });
  // Its owner saves the recipe's key: its runs go on that key, never the shell's.
  const { data, file, origin } = await installed(t, (o) => planOn(o));
  await noteChecked(data, file);
  const server = await serve(t, { data, harnessRecipes: [file], accounts: true, openSetup: true });
  const saved = plantedValue("harness-vendor-key");
  assert.equal((await (await asOwnerAndToken(server)).owner("PUT", "/settings/harness-keys/model-agent/MODEL_AGENT_API_KEY", { value: saved })).status, 204);
  const on = await startRun(server.api, "on-keys", "Reply with the word ready.", { harness: "model-agent", model: "model-agent/default" });
  const ran = await follow(server.api, on.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
  assert.equal(ran.last.status, "completed", JSON.stringify(ran.last));
  const heard = origin.messages().length;
  assert.ok(heard >= 1 && origin.messages().every((r) => r.headers["x-api-key"] === saved), "every vendor request on the saved key");

  // Its row is gone from the store behind the server's back (another server on this store removed it, or a removal
  // landed between the listing and the claim): the server still lists the key saved, its next claim lays nothing, and
  // that start is refused for its keys. The shell's key of that name never stands in, and the vendor hears nothing more.
  await server.store.sealedKeys.remove("harness:model-agent:MODEL_AGENT_API_KEY");
  const next = await startRun(server.api, "row-gone", "Reply with the word ready.", { harness: "model-agent", model: "model-agent/default" }).catch((error) => ({ error }));
  if (next.run_id) {
    const ended = await follow(server.api, next.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
    const read = (await server.api("GET", `/runs/${next.run_id}`)).body;
    assert.equal(ended.last.status, "failed", JSON.stringify(read));
    assert.match(JSON.stringify(read), /HARNESS_KEYS_NOT_SAVED/);
  } else assert.match(String(next.error?.message), /HARNESS_KEYS_NOT_SAVED/);
  const more = origin.messages().slice(heard);
  assert.equal(more.length, 0, `the vendor heard nothing more: ${JSON.stringify(more.map((r) => (r.headers["x-api-key"] === shell ? "the shell's key" : "another")))}`);
});

test("a trigger's message never runs in a session its claim started on its owner's sign-in: keys saved while the person's turn works let the trigger be made, and its message is refused in that session, never sent to the vendor", { skip: linux, timeout: 240_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  let go;
  const held = new Promise((resolve) => (go = resolve));
  // A failed assertion never leaves the held request open.
  t.after(() => go());
  // The person's first turn holds at the vendor until `go`: the run's session stays open on the sign-in meanwhile.
  // `reached` settles the moment the vendor hears it, so the test waits on that request, never on a clock.
  let arrived;
  const reached = new Promise((resolve) => (arrived = resolve));
  const step = async (body) => {
    if (JSON.stringify(body.messages ?? []).includes("Hold the answer")) {
      arrived();
      await held;
    }
    return checkStep(body);
  };
  const { data, file, origin } = await installed(t, (o) => signingIn(o), step);
  assert.equal((await signIn(file, data)).status, 0);
  await noteChecked(data, file);
  const server = await serve(t, { data, harnessRecipes: [file], harnessSignIn: true });
  const { owner } = await asOwnerAndToken(server);
  assert.equal((await server.api("POST", "/agents", agent("held", { harness: "model-agent", model: "model-agent/default" }))).status, 201);
  const run = (await server.api("POST", "/agents/held/runs", { input: { content: "Hold the answer until told." }, max_cost_usd: 1 })).body;
  // The person's turn reached the vendor (the test's timeout bounds the wait).
  await reached;
  assert.ok(origin.messages().every((r) => r.headers["x-api-key"] === TOKEN), "the person's turn on the owner's sign-in");

  // Its harness's key saved now: a trigger's message to the run is no longer refused where it is made.
  assert.equal((await owner("PUT", "/settings/harness-keys/model-agent/MODEL_AGENT_GEMINI_API_KEY", { value: plantedValue("harness-vendor-key") })).status, 204);
  const made = await server.api("POST", "/triggers", { name: "poke", source: { kind: "webhook" }, target: { kind: "message_run", run_id: run.run_id, input: { content: "A new event came in." } } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const body = '{"ticket":8}';
  const id = `msg_${randomBytes(8).toString("hex")}`;
  const at = Math.floor(Date.now() / 1000);
  const headers = { "webhook-id": id, "webhook-timestamp": String(at), "webhook-signature": new Webhook(made.body.signing_secret).sign(id, new Date(at * 1000), body) };
  assert.equal((await call(server.port, { method: "POST", path: `/v2/hooks/${made.body.id}`, headers, body })).status, 202);
  await firings(server.api, made.body.id, 1);
  go();

  // The session the person's claim started on the sign-in never sends the trigger's turn: refused in that session's
  // words, the vendor hearing no request of it, on the sign-in or any key.
  await follow(server.api, run.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
  let rows = [];
  for (const end = Date.now() + 30_000; ; await new Promise((resolve) => setTimeout(resolve, 100))) {
    rows = (await server.store.commands(run.run_id, 0)).filter((c) => c.body?.origin?.trigger_id === made.body.id);
    if (rows.length && rows.every((c) => c.takenAt !== null)) break;
    assert.ok(Date.now() < end, `the trigger's message settled: ${JSON.stringify(rows)}`);
  }
  const heard = origin.messages().filter((r) => JSON.stringify(r.body).includes("A new event came in"));
  assert.deepEqual(heard.map((r) => r.headers["x-api-key"] === TOKEN ? "the owner's sign-in" : "a key"), [], "the vendor heard no turn of the trigger's message");
  assert.deepEqual(rows.map((c) => /started on its owner's own sign-in/.test(c.refused ?? "")), [true], JSON.stringify(rows.map((c) => c.refused)));
});

test("a held run on a plan-billed recipe whose model was refused at its create is laid no key saved for its harness: its claim opens none and still builds its adapter, and its runner answers its process none; the same run not held gets them", { timeout: 60_000 }, async (t) => {
  const [{ harnessRecipesEnv }, { cliRunSpecFromLaunch }, { heldFor }, { openSqliteStore }, { BACKGROUND_CONTEXT: ctx }, { createModels }, { createRegistry, Harness }] = await Promise.all([
    import("../dist/harness-table.js"), import("../dist/runner/cli-run-spec.js"), import("../dist/runner/run-child-host.js"), import("../dist/store/index.js"),
    import("@earendil-works/chord/context"), import("@earendil-works/pi-ai/models"), import("@earendil-works/pi-durable"),
  ]);
  const KEY = "not-a-secret-held-harness-key";
  const refused = { message: "model-agent/default has no price here, so a run capped at $1 cannot run it.", fields: [], details: { unbound: [], missing: {} } };
  const data = join(await scratch(t), "agents");
  const built = await release(t);
  const plan = planOn({ url: "http://127.0.0.1:9" });
  const file = await recipeFile(t, { ...plan, release: { ...plan.release, archives: { [PLATFORM]: { ...plan.release.archives[PLATFORM], sha256: built.archiveSha } } } });
  await installRecipe(loadRecipe(file).recipe, file, data, { fetch: servedFetch(built.bytes) });
  await noteChecked(data, file);
  const env = { ...harnessRecipesEnv([file], data), PATH: process.env.PATH };
  const seal = randomBytes(32);
  const dir = await scratch(t);
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const specs = [];
  t.after(async () => {
    for (const { spec, harness } of specs) {
      await spec.release?.().catch(() => {});
      await harness.close(ctx).catch(() => {});
    }
    await store.close().catch(() => {});
    await server.close().catch(() => {});
  });
  const saved = new HarnessKeysOverStore(server, seal, planRecipesOf(env), data);
  await saved.save(saved.recipe("model-agent"), "MODEL_AGENT_API_KEY", { value: KEY });
  const body = { instructions: "Answer.", harness: "model-agent", model: "model-agent/default", tools: ["read"] };
  await server.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body });
  // Each read of a key saved for a harness, by its row's name: what a claim opens (harness-keys.ts openHarnessKeys).
  const asked = [];
  const get = store.sealedKeys.get.bind(store.sealedKeys);
  store.sealedKeys.get = async (name) => (name.startsWith("harness:") && asked.push(name), get(name));
  const launchOf = (hold) => ({ input: { content: "Do the task." }, title: "t", place: { mode: "runner" }, harness: "model-agent", ...(hold ? { hold } : {}) });
  /** Run `id`'s claim on the runner, its spec built as the runner builds a CLI harness's: the harness keys it read. */
  const claimOf = async (id, hold) => {
    const launch = launchOf(hold);
    await server.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
    await server.flush?.();
    const [claim] = await store.runs.claimMany("runner-a", 1, { leaseMs: 60_000 });
    const registry = createRegistry();
    let models = createModels();
    const harness = await Harness.open(store.journal(claim), { models: () => models, registry, onReport: () => {} }, ctx);
    const deps = { env, data, journal: (c) => store.journal(c), store, sealKey: seal, routeOf: async () => assert.fail("a CLI run takes no pi route"), computerForClaim: async () => ({ release: async () => {} }) };
    asked.length = 0;
    const spec = await cliRunSpecFromLaunch(launch, { redact: heldRedactor((text) => text), harness, registry, setModels: (given) => (models = given) }, deps, claim);
    specs.push({ spec, harness });
    return { spec, asked: [...asked] };
  };
  const unheld = await claimOf("run-1");
  assert.deepEqual(unheld.asked, ["harness:model-agent:MODEL_AGENT_API_KEY"], "a run not held opens the key saved for its harness at its claim, as before");
  const held = await claimOf("run-2", { minutes: 5, refused });
  assert.deepEqual(held.asked, [], "a held run its model kept from running opens no key saved for its harness at its claim: its agent never starts");
  assert.ok(held.spec.adapter, "and its claim still builds its agent's adapter, so it holds its computer");
  // A run's own process asks its runner (run-child-host.ts heldFor) for its harness's keys, by the recipe file it loaded.
  const digest = planRecipesOf(env)[0].digest;
  const seam = (launch) => heldFor({ store: server, sealKey: seal, env, data }, { claim: { runId: "run-3", epoch: 1 }, run: { agentId: "agent-1", revisionId: "rev-1", signInHanded: null }, launch, revision: { kind: "agentic", body }, claimed: {} }, heldRedactor((text) => text), () => {}).held;
  assert.deepEqual(await seam(launchOf()).harnessKeys(digest), { MODEL_AGENT_API_KEY: KEY }, "a run not held is answered the keys saved for its harness, as before");
  assert.deepEqual(await seam(launchOf({ minutes: 5, refused })).harnessKeys(digest), {}, "a held run its model kept from running is answered none, whatever its process asks");
});

/** A hold whose model was refused at its create. */
const HELD = { minutes: 5, refused: { message: "model-agent/default has no price here, so a run capped at $1 cannot run it.", fields: [], details: { unbound: [], missing: {} } } };

/** One claim of a run on a plan-billed recipe (planOn's, `over` beside it), its spec built as a runner builds a CLI
 *  harness's, every key of the recipe saved for its harness. `installed: false` installs and checks nothing. Where
 *  `perRunProcess`, the claim is built as a run's own process builds it: no seal key, its runner asked through heldFor
 *  (this process's seam), and no server in the process holding the keys saved on its data directory
 *  (harnessKeysSavedHere), which only a server's own HarnessKeysOverStore sets. Resolves to the spec; rejects as the
 *  claim fails. */
async function planClaim(t, { over = {}, installed = true, perRunProcess = false, hold } = {}) {
  const [{ harnessRecipesEnv }, { cliRunSpecFromLaunch }, { heldFor }, { setHeld }, { openSqliteStore }, { BACKGROUND_CONTEXT: ctx }, { createModels }, { createRegistry, Harness }] = await Promise.all([
    import("../dist/harness-table.js"), import("../dist/runner/cli-run-spec.js"), import("../dist/runner/run-child-host.js"), import("../dist/runner/held.js"), import("../dist/store/index.js"),
    import("@earendil-works/chord/context"), import("@earendil-works/pi-ai/models"), import("@earendil-works/pi-durable"),
  ]);
  // The data folder stands before any run is claimed, a recipe installed in it or not.
  const data = join(await scratch(t), "agents");
  mkdirSync(data, { mode: 0o700 });
  const built = await release(t);
  const plan = planOn({ url: "http://127.0.0.1:9" }, over);
  const file = await recipeFile(t, { ...plan, release: { ...plan.release, archives: { [PLATFORM]: { ...plan.release.archives[PLATFORM], sha256: built.archiveSha } } } });
  if (installed) {
    await installRecipe(loadRecipe(file).recipe, file, data, { fetch: servedFetch(built.bytes) });
    await noteChecked(data, file);
  }
  const env = { ...harnessRecipesEnv([file], data), PATH: process.env.PATH };
  const seal = randomBytes(32);
  const dir = await scratch(t);
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let spec;
  let harness;
  t.after(async () => {
    setHeld(undefined);
    await spec?.release?.().catch(() => {});
    await harness?.close(ctx).catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
  });
  // In a run's own process no server marks its data directory's saved keys: the runner's server is another process.
  const saved = new HarnessKeysOverStore(server, seal, planRecipesOf(env), perRunProcess ? await scratch(t) : data);
  for (const name of loadRecipe(file).recipe.keys) await saved.save(saved.recipe("model-agent"), name, { value: `not-a-secret-${name.toLowerCase()}` });
  const body = { instructions: "Answer.", harness: "model-agent", model: "model-agent/default", tools: ["read"] };
  await server.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body });
  const launch = { input: { content: "Do the task." }, title: "t", place: { mode: "runner" }, harness: "model-agent", ...(hold ? { hold } : {}) };
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
  await server.flush?.();
  const [claim] = await store.runs.claimMany("runner-a", 1, { leaseMs: 60_000 });
  if (perRunProcess) setHeld(heldFor({ store: server, sealKey: seal, env, data }, { claim, run: { agentId: "agent-1", revisionId: "rev-1", signInHanded: null }, launch, revision: { kind: "agentic", body }, claimed: {} }, heldRedactor((text) => text), () => {}).held);
  const registry = createRegistry();
  let models = createModels();
  harness = await Harness.open(store.journal(claim), { models: () => models, registry, onReport: () => {} }, ctx);
  const deps = { env, data, journal: (c) => store.journal(c), store, sealKey: perRunProcess ? undefined : seal, routeOf: async () => assert.fail("a CLI run takes no pi route"), computerForClaim: async () => ({ release: async () => {} }) };
  spec = await cliRunSpecFromLaunch(launch, { redact: heldRedactor((text) => text), harness, registry, setModels: (given) => (models = given) }, deps, claim);
  return spec;
}

test("a held run on a plan-billed recipe that hands a saved key under another name (keys' env) still builds its adapter at its claim, so it holds its computer; the same run not held builds it too", { timeout: 60_000 }, async (t) => {
  const over = { keys: [{ name: "MODEL_AGENT_GEMINI_API_KEY", env: "GEMINI_API_KEY" }] };
  assert.ok((await planClaim(t, { over })).adapter, "a run not held builds its adapter, the key handed under the name its agent reads");
  assert.ok((await planClaim(t, { over, hold: HELD })).adapter, "a held run its model kept from running builds its adapter on no key, so it holds its computer");
});

test("a run's own process, its harness's keys saved and no owner sign-in: a held claim on a plan-billed recipe builds its adapter, so it holds its computer, and one whose recipe is not installed is still refused; the same run not held builds it on the keys its runner hands", { timeout: 60_000 }, async (t) => {
  assert.ok((await planClaim(t, { perRunProcess: true })).adapter, "a run not held builds its adapter on the keys its runner hands");
  assert.ok((await planClaim(t, { perRunProcess: true, hold: HELD })).adapter, "a held run its model kept from running asks for no key and builds its adapter, so it holds its computer");
  await assert.rejects(planClaim(t, { perRunProcess: true, hold: HELD, installed: false }), (error) => {
    assert.doesNotMatch(error.message, /HARNESS_KEYS_NOT_SAVED/, `a held claim is never refused for its keys: ${error.message}`);
    assert.match(error.message, /HARNESS_RECIPE_NOT_INSTALLED|not installed/, `a recipe that is not installed is refused whether held or not: ${error.message}`);
    return true;
  });
});

/** A trigger's message to a run, as a message_run target writes it: it answers nothing, and its origin is the trigger. */
const TRIGGER_MESSAGE = { text: "A new event came in.", answers: false, origin: { kind: "trigger", trigger_id: "trigger-1", source: "webhook", owner: false } };

test("a run's process on its owner's sign-in (a plan-billed recipe, no key saved), its run ended: a trigger's message that reopens it is written refused in the sign-in's words, and the run is back at its end, claimed once for it and never again on each poll", { skip: linux, timeout: 240_000 }, async (t) => {
  const { RECIPE_TURN_PERSON_ONLY } = await import("../dist/harness-keys.js");
  const { data, file, origin } = await installed(t, (o) => signingIn(o));
  assert.equal((await signIn(file, data)).status, 0);
  await noteChecked(data, file);
  const lines = [];
  const server = await serve(t, { data, harnessRecipes: [file], harnessSignIn: true, childRuns: { log: (line) => void lines.push(line) }, runnerTiming: FAST_BEATS });
  const person = await startRun(server.api, "on-sign-in", "Reply with the word ready.", { harness: "model-agent", model: "model-agent/default" });
  const ran = await follow(server.api, person.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
  assert.equal(ran.last.status, "completed", JSON.stringify(ran.last));
  for (let row = await server.store.runs.get(person.run_id); row.runner !== null; row = await server.store.runs.get(person.run_id)) await new Promise((resolve) => setTimeout(resolve, 50));
  const before = (await server.store.runAttempts.forRun(person.run_id)).length;
  const heard = origin.messages().length;
  const message = await server.store.runs.reopen(person.run_id, { kind: "steer", body: TRIGGER_MESSAGE });
  const { claims, row, run } = await claimsAfterRow(server.store, person.run_id, message.id, before, server.runnerBeats);
  assert.equal(claims, 1, `claimed once for the message, never again: ${claims} claims; the row ${JSON.stringify(row)}; ${lines.join("\n")}`);
  assert.equal(row?.refused, RECIPE_TURN_PERSON_ONLY, JSON.stringify(row));
  assert.equal(run.state, "ended", JSON.stringify(run));
  assert.equal(origin.messages().length, heard, "no turn of it reached the vendor");
});

test("reopening a queued stop on the owner's sign-in never sends the stopped launch as a turn of its own", { skip: linux, timeout: 240_000 }, async (t) => {
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { ROOT_CONVERSATION_ID } = await import("@earendil-works/pi-durable");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { RECIPE_TURN_PERSON_ONLY } = await import("../dist/harness-keys.js");
  const { sendCommand } = await import("../dist/runner/commands.js");
  const { journalEntries } = await import("../dist/runner/journal-reader.js");
  const { raw } = await import("./store-target.mjs");
  const { until } = await import("./runner-support.mjs");
  const recoveryText = "Keep this placed follow-up.";
  const heardFollowUp = Promise.withResolvers();
  const finishRequest = Promise.withResolvers();
  const { data, file, origin } = await installed(t, (o) => signingIn(o), async (body) => {
    if (JSON.stringify(body.messages).includes(recoveryText)) {
      heardFollowUp.resolve();
      await finishRequest.promise;
    }
    return checkStep(body);
  });
  assert.equal((await signIn(file, data)).status, 0);
  await noteChecked(data, file);
  const lines = [];
  const childRuns = { log: (line) => void lines.push(line) };
  const server = await serve(t, { data, harnessRecipes: [file], harnessSignIn: true, runner: false });
  const { store } = server;
  const launch = "Reply with the word ready.";
  const ownerText = "Continue with the word finished.";
  const takeoverLaunch = "Reply with the word takeover.";
  const prepare = async (name, input = launch) => (await startRun(server.api, name, input, { harness: "model-agent", model: "model-agent/default" })).run_id;
  const fresh = { trigger: await prepare("fresh-trigger"), owner: await prepare("fresh-owner") };
  const old = { trigger: await prepare("old-trigger"), owner: await prepare("old-owner") };
  const existing = await prepare("existing-root");
  const completed = await prepare("old-completed");
  const takenOver = await prepare("old-taken-over", takeoverLaunch);
  const placed = await prepare("old-placed-follow-up");
  const stopped = { state: "stopped", outcome: "stopped", summary: "stopped by a person" };

  // The old stop recorded a single end on a minted, ownerless conversation rather than on the durable root.
  for (const runId of [...Object.values(old), completed, takenOver, placed]) {
    const claim = await store.claim(runId, "fixture", { leaseMs: 60_000 });
    const journal = store.journal(claim);
    const conversationId = await journal.mintId();
    assert.notEqual(conversationId, ROOT_CONVERSATION_ID);
    const stopId = await journal.mintId();
    const writes = [{ type: "conversation", value: { id: conversationId } }, { type: "entry", value: { id: stopId, conversationId, kind: "agentrun.end", data: stopped } }];
    if (runId === completed) {
      const endId = await journal.mintId();
      const ended = { state: "ended", summary: "finished" };
      writes.push({ type: "entry", value: { id: endId, conversationId, kind: "agentrun.end", data: ended } });
      journal.stage({ run: ended, effect: endId });
    } else journal.stage({ run: stopped, effect: stopId });
    await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  }
  // The runner's stop may find a root already there. It appends the end on that same conversation.
  const existingClaim = await store.claim(existing, "fixture", { leaseMs: 60_000 });
  const existingJournal = store.journal(existingClaim);
  const phase = await existingJournal.mintId();
  await commitWrites(existingJournal, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }, { type: "entry", value: { id: phase, conversationId: ROOT_CONVERSATION_ID, kind: "agentrun.phase", data: { summary: "Preparing" } } }], BACKGROUND_CONTEXT);
  await store.release(existingClaim, { state: "queued" });

  const releases = new Map([...Object.values(fresh), existing].map((runId) => [runId, Promise.withResolvers()]));
  for (const runId of releases.keys()) await sendCommand(store, runId, { kind: "stop", body: {} });
  const takeoverCommand = await store.runs.reopen(takenOver, { kind: "steer", body: TRIGGER_MESSAGE });
  // The first claimant died with no input placed. Its expired lease makes the next claim a takeover.
  const lost = await store.claim(takenOver, "lost-fixture", { leaseMs: -1 });
  assert.equal(lost.from, "running");
  const beforeTakeover = (await store.runAttempts.forRun(takenOver)).length;
  // Closed here, before serve()'s own teardown (its after-hook runs first).
  const startRunner = () => startInProcessRunner(server.data, { data: server.data, faux: FAUX, mcpOwn: server.own, harnessRecipes: [file], harnessSignIn: true, childRuns, runnerTiming: FAST_BEATS, onEvent: (event) => {
    if (event.type === "released" && event.end === "stopped") releases.get(event.runId)?.resolve();
  } });
  const runner = await startRunner();
  const commandAndRequests = async (runId, body) => {
    const heard = origin.messages().length;
    const before = (await store.runAttempts.forRun(runId)).length;
    const command = await store.runs.reopen(runId, { kind: "steer", body });
    const { claims, row, run } = await claimsAfterRow(store, runId, command.id, before, runner.beats);
    assert.equal(claims, 1, `claimed once for the message: ${claims} claims; ${JSON.stringify(row)}; ${lines.join("\n")}`);
    assert.equal(run.runner, null, JSON.stringify(run));
    return { row, run, messages: origin.messages().slice(heard).map(({ body }) => body.messages) };
  };
  try {
    await Promise.all([...releases.values()].map(({ promise }) => promise));
    const sentWithoutTakeover = origin.messages().filter(({ body }) => !JSON.stringify(body.messages).includes(takeoverLaunch));
    assert.equal(sentWithoutTakeover.length, 0, "the queued stop sent no request before the reopen");
    for (const runId of [...Object.values(fresh), existing]) assert.equal((await store.runs.get(runId)).outcome, "stopped");
    await t.test("queued stops use the canonical root, including one already present", async () => {
      const roots = async (runId) => (await journalEntries(store.readJournal(runId), BACKGROUND_CONTEXT)).map(({ kind, conversationId }) => [kind, conversationId]);
      assert.deepEqual(await roots(existing), [["agentrun.phase", ROOT_CONVERSATION_ID], ["agentrun.end", ROOT_CONVERSATION_ID]]);
      assert.deepEqual(await roots(fresh.trigger), [["agentrun.end", ROOT_CONVERSATION_ID]]);
    });
    await t.test("a replacement runner restores an old queued stop after refusing the trigger", async () => {
      const { claims, row, run } = await claimsAfterRow(store, takenOver, takeoverCommand.id, beforeTakeover, runner.beats);
      assert.equal(claims, 1);
      const takeover = (await store.runAttempts.forRun(takenOver)).at(-1);
      assert.deepEqual([takeover.epoch, takeover.from, takeover.cause], [lost.epoch + 1, "running", "crash"]);
      assert.equal(row?.refused, RECIPE_TURN_PERSON_ONLY, JSON.stringify(row));
      assert.deepEqual(origin.messages().map(({ body }) => body.messages), [], "the refused takeover sent no request to the vendor");
      assert.deepEqual([run.state, run.outcome], ["stopped", "stopped"]);
    });
    for (const [layout, runs] of Object.entries({ fresh, old })) {
      await t.test(`${layout} layout, a refused trigger sends no request and restores the stop`, async () => {
        const { row, run, messages } = await commandAndRequests(runs.trigger, TRIGGER_MESSAGE);
        assert.equal(row?.refused, RECIPE_TURN_PERSON_ONLY, JSON.stringify(row));
        assert.deepEqual(messages, [], "the refused reopen sent no request to the vendor");
        assert.deepEqual([run.state, run.outcome], ["stopped", "stopped"]);
      });
      await t.test(`${layout} layout, an owner follow-up starts one combined turn`, async () => {
        const { row, run, messages } = await commandAndRequests(runs.owner, { text: ownerText, answers: true });
        assert.equal(row?.refused, null, JSON.stringify(row));
        assert.equal(messages.length, 1, JSON.stringify(messages));
        assert.ok(messages[0].some(({ role, content }) => role === "user" && typeof content === "string" && content.endsWith(`${launch}\n\n${ownerText}`)));
        assert.equal(run.state, "ended");
      });
    }
    await t.test("an ownerless conversation with a later completed end does not restore its earlier stop", async () => {
      const { row, run } = await commandAndRequests(completed, TRIGGER_MESSAGE);
      assert.equal(row?.refused, RECIPE_TURN_PERSON_ONLY, JSON.stringify(row));
      assert.deepEqual([run.state, run.outcome], ["ended", null]);
    });
    await t.test("a replacement runner recovers a follow-up already placed on the old stopped run", async () => {
      const command = await store.runs.reopen(placed, { kind: "steer", body: { text: recoveryText, answers: true } });
      await heardFollowUp.promise;
      await until(async () => (await journalEntries(store.readJournal(placed), BACKGROUND_CONTEXT)).some(
        ({ kind, conversationId, data }) => kind === "agentrun.message" && conversationId === ROOT_CONVERSATION_ID && data.text === recoveryText,
      ), "the follow-up is on the root before the crash", 30_000);
      const held = await store.runs.get(placed);
      const before = (await store.runAttempts.forRun(placed)).length;
      const heard = origin.messages().length;
      runner.kill();
      finishRequest.resolve();
      // Expire only the claim we just killed, without waiting for the runner's lease.
      const db = await raw(join(server.data, "store.sqlite"));
      try {
        const { changes } = await db.run("UPDATE runs SET claimed_until = 0 WHERE id = ? AND epoch = ? AND runner = ?", placed, held.epoch, held.runner);
        assert.equal(changes, 1);
      } finally {
        await db.close();
      }
      const replacement = await startRunner();
      try {
        const { claims, row, run } = await claimsAfterRow(store, placed, command.id, before, replacement.beats);
        const takeover = (await store.runAttempts.forRun(placed)).at(-1);
        assert.deepEqual([claims, takeover.epoch, takeover.cause], [1, held.epoch + 1, "crash"]);
        assert.equal(row?.refused, null, JSON.stringify(row));
        assert.deepEqual([run.state, run.outcome], ["ended", null]);
        const recovered = origin.messages().slice(heard);
        assert.equal(recovered.length, 1);
        assert.ok(JSON.stringify(recovered[0].body.messages).includes(recoveryText), "the recovery reached the vendor with the placed follow-up");
      } finally {
        await replacement();
      }
    });
  } finally {
    finishRequest.resolve();
    await runner();
  }
});

test("an ACP agent on a spent key leaves the run waiting, and the next message's key completes the same run", { skip: linux, timeout: 240_000 }, async (t) => {
  const { startFauxGateway } = await import("./fixtures/faux-gateway.mjs");
  const state = { refusal: { status: 400, type: "budget_exceeded", message: "Budget has been exceeded! Current cost: 1.02, Max budget: 1.0" } };
  const gateway = await startFauxGateway({ text: "Answered.", refuse: () => state.refusal });
  t.after(() => gateway.close());
  const { data, file } = await installed(t, recipeOf());
  await noteChecked(data, file);
  withEnv(t, { AGENT_MODEL_BASE_URL: gateway.url, ANTHROPIC_BASE_URL: gateway.url, ANTHROPIC_API_KEY: "fake-test-key" }, ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_PRICE", "AGENT_MODEL_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"]);
  const server = await serve(t, { data, faux: undefined, harnessRecipes: [file] });
  const made = await server.api("POST", "/agents", agent("spender", { harness: "model-agent", model: MODEL, max_cost_usd: 5 }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const key = (n) => `not-a-secret-${"acp-spent-key"}-${n}`;
  const started = await server.api("POST", "/agents/spender/runs", { input: { content: "Remember the word heron." }, model_key: key(1), on_model_key_spent: "wait" });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.equal(started.body.on_model_key_spent, "wait");
  const runId = started.body.run_id;
  const posts = () => gateway.requests.filter((request) => request.method === "POST");
  await follow(server.api, runId, ["completed", "failed", "input_required"], { deadlineMs: 150_000 });
  const waiting = (await server.api("GET", `/runs/${runId}`)).body;
  assert.deepEqual([waiting.status, waiting.state, waiting.pending?.kind], ["input_required", "idle", "model_key_spent"], JSON.stringify(waiting));
  const asked = posts().length;
  state.refusal = undefined;
  assert.equal((await server.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: key(2) })).status, 202);
  await follow(server.api, runId, ["completed", "failed", "input_required"], { deadlineMs: 150_000, done: (rows) => rows.some((row) => JSON.stringify(row).includes("Answered.")) });
  const done = (await server.api("GET", `/runs/${runId}`)).body;
  assert.deepEqual([done.status, done.pending], ["completed", null], JSON.stringify(done));
  const next = posts()[asked];
  assert.equal(next.headers.authorization ?? `Bearer ${next.headers["x-api-key"]}`, `Bearer ${key(2)}`);
  assert.match(next.raw, /heron/, "the conversation is kept");
});

// The same folder's name only where every process of the last claim was seen to end: not in the runner's own process, nor
// where no subreaper holds a program that left its parent and its group, which here lives on past the first claim's end.
for (const [where, childRuns, folder] of [["a process of its own", {}, "run"], ["the runner's own process", undefined, "3"], ["a process of its own with no subreaper, a program left alive", { subreaper: false }, "3"]]) test(`a follow-up's agent, each run in ${where}, is started on a HOME made new, in the folder "${folder}", and its conversation is kept`, { skip: linux, timeout: 240_000 }, async (t) => {
  const { startFauxGateway } = await import("./fixtures/faux-gateway.mjs");
  const gateway = await startFauxGateway({ text: "Answered." });
  t.after(() => gateway.close());
  const seen = join(await scratch(t), "homes.txt");
  const lives = childRuns?.subreaper === false;
  const pids = join(await scratch(t), "left.pid");
  const left = () => Number(readFileSync(pids, "utf8"));
  // Each start says its HOME and whether a file the start before it left there is still in it, then leaves one.
  const { data, file } = await installed(t, recipeOf(), checkStep, `[ -e "$HOME/left" ] && old=kept || old=new\necho "$HOME $old" >> '${seen}'\ntouch "$HOME/left"\n${lives ? `[ -e '${pids}' ] || (setsid sh -c 'echo $$ > "${pids}"; exec sleep 600' > /dev/null 2>&1 < /dev/null &)\n` : ""}`);
  await noteChecked(data, file);
  writeFileSync(seen, "");
  if (lives) {
    // The check's own start left one too.
    try { process.kill(left(), "SIGKILL"); } catch {}
    rmSync(pids, { force: true });
    t.after(() => { try { process.kill(left(), "SIGKILL"); } catch {} });
  }
  withEnv(t, { AGENT_MODEL_BASE_URL: gateway.url, ANTHROPIC_BASE_URL: gateway.url, ANTHROPIC_API_KEY: "fake-test-key" }, ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_PRICE", "AGENT_MODEL_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"]);
  const server = await serve(t, { data, faux: undefined, harnessRecipes: [file], ...(childRuns ? { childRuns } : {}) });
  const { run_id: runId } = await startRun(server.api, "same-home", "Remember the word heron.", { harness: "model-agent", model: MODEL });
  assert.equal((await follow(server.api, runId, ["completed", "failed"], { deadlineMs: 150_000 })).last.status, "completed");
  assert.equal((await server.api("POST", `/runs/${runId}/messages`, { content: "Go on." })).status, 202);
  if (lives) process.kill(left(), 0);
  for (const by = Date.now() + 150_000; ; await new Promise((resolve) => setTimeout(resolve, 200))) {
    if (readFileSync(seen, "utf8").trim().split("\n").length === 2 && (await server.api("GET", `/runs/${runId}`)).body.status === "completed") break;
    assert.ok(Date.now() < by, "the follow-up did not complete");
  }
  const [first, second] = readFileSync(seen, "utf8").trim().split("\n").map((line) => line.split(" "));
  assert.match(first[0], /\/harness\/run\/([0-9a-f]{32}\/)?home$/);
  assert.equal(second[0], first[0].replace("/harness/run/", `/harness/${folder}/`));
  assert.deepEqual([first[1], second[1]], ["new", "new"], "made new for each claim");
  assert.match(gateway.requests.filter((request) => request.method === "POST").at(-1).raw, /heron/, "the conversation is kept");
});
