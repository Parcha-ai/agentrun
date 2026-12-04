// Settings → Computers' keys, serve side (computer-keys.ts): a provider's saved keys, by the kind registry's names, as that
// provider's create() options, and the registry's testConnection over them, its coded errors in plain words. Fakes
// only: every provider here is a stand-in, and nothing leaves the process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PROVIDERS } from "@parcha/agentrun-computer";
import { COMPUTER_KEY_NAMES, KEY_TABLE, keyChoices, keyTableOf, providerOptions, testConnection } from "../dist/computer-keys.js";

const KEY = "fake-test-key-0001";
const SECRET = "fake-test-key-secret-0002";

test("computer keys: the table is the descriptors': every provider's keys with the option each fills, its label and its settings, none written in serve", () => {
  assert.deepEqual(Object.keys(KEY_TABLE.keys).sort(), PROVIDERS.map((one) => one.id).sort());
  for (const entry of PROVIDERS) {
    assert.deepEqual(KEY_TABLE.keys[entry.id], entry.keys.map(({ name, option, required, picked }) => ({ name, option, required, ...(picked ? { picked } : {}) })), entry.id);
    assert.equal(KEY_TABLE.labels[entry.id], entry.label, entry.id);
    assert.deepEqual(KEY_TABLE.settings[entry.id], (entry.settings ?? []).map(({ name, option, default: fallback, required }) => ({ name, option, ...(fallback === undefined ? {} : { default: fallback }), ...(required ? { required } : {}) })), entry.id);
  }
});

test("computer keys: a provider no serve file names is mapped from its descriptor alone: its keys to its options, its setting to its default or the server's", () => {
  const table = keyTableOf([
    { id: "acme-cloud", label: "Acme Cloud", keys: [{ name: "ACME_TOKEN", option: "token", required: true }, { name: "ACME_REGION", option: "region", required: false }], settings: [{ name: "acmePool", option: "pool", default: "shared" }] },
  ]);
  assert.deepEqual(providerOptions("acme-cloud", { ACME_TOKEN: KEY }, {}, table), { ok: true, options: { token: KEY, pool: "shared" } });
  assert.deepEqual(providerOptions("acme-cloud", { ACME_TOKEN: KEY, ACME_REGION: "eu" }, { acmePool: " gold " }, table), { ok: true, options: { token: KEY, region: "eu", pool: "gold" } });
  const missing = providerOptions("acme-cloud", {}, {}, table);
  assert.match(missing.error.message, /^Acme Cloud needs ACME_TOKEN saved/);
});

test("computer keys: a required setting the server names no value for leaves its provider not set up, in words naming it (Archil's region)", () => {
  assert.deepEqual(KEY_TABLE.settings.archil, [{ name: "archilRegion", option: "region", required: true }]);
  const unset = { ok: false, error: { code: "missing_setting", message: "Archil needs its archilRegion setting, and this server names none" } };
  assert.deepEqual(providerOptions("archil", { ARCHIL_API_KEY: KEY }), unset);
  assert.deepEqual(providerOptions("archil", { ARCHIL_API_KEY: KEY }, { archilRegion: " " }), unset, "a blank value names none");
  assert.deepEqual(providerOptions("archil", { ARCHIL_API_KEY: KEY }, { archilRegion: "aws-us-east-1" }), { ok: true, options: { apiKey: KEY, region: "aws-us-east-1" } });
  assert.match(providerOptions("archil", {}, { archilRegion: "aws-us-east-1" }).error.message, /^Archil needs ARCHIL_API_KEY saved/, "the key is asked first");
});

test("computer keys: the saved keys become each provider's create() options; a name it does not declare is never passed on", () => {
  const cases = [
    ["docker", {}, {}],
    ["daytona", { DAYTONA_API_KEY: KEY }, { apiKey: KEY }],
    ["daytona", { DAYTONA_API_KEY: KEY, DAYTONA_API_URL: "https://daytona.example/api", DAYTONA_TARGET: "eu" }, { apiKey: KEY, apiUrl: "https://daytona.example/api", target: "eu" }],
    ["modal", { MODAL_TOKEN_ID: KEY, MODAL_TOKEN_SECRET: SECRET }, { tokenId: KEY, tokenSecret: SECRET, app: "agentrun" }],
    ["e2b", { E2B_API_KEY: KEY }, { apiKey: KEY }],
    // A cloud that speaks E2B's API (Maritime's domain, SUFY's API URL) and a template of the operator's own.
    ["e2b", { E2B_API_KEY: KEY, AGENTRUN_E2B_DOMAIN: "sb.mtm.sh", AGENTRUN_E2B_API_URL: "https://us-south-1-sandbox.sufyapi.com", AGENTRUN_E2B_TEMPLATE: "osworld-ubuntu" }, { apiKey: KEY, domain: "sb.mtm.sh", apiUrl: "https://us-south-1-sandbox.sufyapi.com", template: "osworld-ubuntu" }],
    ["orgo", { ORGO_API_KEY: KEY, ORGO_WORKSPACE_ID: "ws-1" }, { apiKey: KEY, workspaceId: "ws-1" }],
    ["fly", { FLY_API_TOKEN: KEY, FLY_APP: "acme-computers" }, { apiToken: KEY, app: "acme-computers" }],
    ["phone-harness", { PHONE_HARNESS_API_KEY: KEY }, { apiKey: KEY }],
    ["browserbase", { BROWSERBASE_API_KEY: KEY, BROWSERBASE_PROJECT_ID: "proj-1" }, { apiKey: KEY, projectId: "proj-1" }],
    ["kernel", { KERNEL_API_KEY: KEY }, { apiKey: KEY }],
  ];
  for (const [id, keys, options] of cases) {
    assert.deepEqual(providerOptions(id, { ...keys, OPENAI_API_KEY: KEY, E2B_API_KEY_X: "x" }), { ok: true, options }, id);
  }
  assert.deepEqual(providerOptions("modal", { MODAL_TOKEN_ID: KEY, MODAL_TOKEN_SECRET: SECRET }, { modalApp: "acme-boxes" }), { ok: true, options: { tokenId: KEY, tokenSecret: SECRET, app: "acme-boxes" } });
  // A server's connect setting reaches E2B's, Modal's and Daytona's create() as connect; unset, the provider's exec holds.
  assert.deepEqual(providerOptions("daytona", { DAYTONA_API_KEY: KEY }, { daytonaConnect: "dial" }), { ok: true, options: { apiKey: KEY, connect: "dial" } });
  // A self-hosted target's attach relay reaches Daytona's create() as attachEgress, beside its connect.
  assert.deepEqual(providerOptions("daytona", { DAYTONA_API_KEY: KEY, DAYTONA_ATTACH_EGRESS: "192.0.2.40:18443" }, { daytonaConnect: "dial" }), { ok: true, options: { apiKey: KEY, attachEgress: "192.0.2.40:18443", connect: "dial" } });
  // A self-hosted target's public egress reaches Daytona's create() as publicEgress, on exec and dial alike.
  assert.deepEqual(providerOptions("daytona", { DAYTONA_API_KEY: KEY, DAYTONA_PUBLIC_EGRESS: "192.0.2.40:8443" }), { ok: true, options: { apiKey: KEY, publicEgress: "192.0.2.40:8443" } });
  // Create's wait for Daytona's eventually consistent label listing, in ms: no secret, so never on the launcher's list.
  assert.deepEqual(providerOptions("daytona", { DAYTONA_API_KEY: KEY, DAYTONA_LISTED_MS: "45000" }), { ok: true, options: { apiKey: KEY, listedMs: "45000" } });
  assert.deepEqual(providerOptions("e2b", { E2B_API_KEY: KEY }, { e2bConnect: "dial" }), { ok: true, options: { apiKey: KEY, connect: "dial" } });
  assert.deepEqual(providerOptions("modal", { MODAL_TOKEN_ID: KEY, MODAL_TOKEN_SECRET: SECRET }, { modalConnect: "dial" }), { ok: true, options: { tokenId: KEY, tokenSecret: SECRET, app: "agentrun", connect: "dial" } });
  assert.deepEqual(providerOptions("daytona", { DAYTONA_API_KEY: KEY, DAYTONA_TARGET: "" }), { ok: true, options: { apiKey: KEY } }, "an empty optional key is left out");
  // E2B's domain, API URL and template are no secrets: never on the launcher's list, so they stay in the environment.
  assert.ok(COMPUTER_KEY_NAMES.includes("E2B_API_KEY"));
  for (const name of ["AGENTRUN_E2B_DOMAIN", "AGENTRUN_E2B_API_URL", "AGENTRUN_E2B_TEMPLATE"]) assert.equal(COMPUTER_KEY_NAMES.includes(name), false, name);
});

test("computer keys: a required key not saved is refused in words that name what to save; an id the table does not list is no provider", () => {
  const modal = providerOptions("modal", { MODAL_TOKEN_ID: KEY });
  assert.equal(modal.ok, false);
  assert.equal(modal.error.code, "missing_key");
  assert.match(modal.error.message, /^Modal needs MODAL_TOKEN_SECRET saved: save it in Settings → Computers/);
  const bb = providerOptions("browserbase", {});
  assert.match(bb.error.message, /^Browserbase needs BROWSERBASE_API_KEY and BROWSERBASE_PROJECT_ID saved: save them in Settings → Computers/);
  // Fly's app has no default (its names are global): a token alone is refused, naming the app's key.
  assert.match(providerOptions("fly", { FLY_API_TOKEN: KEY }).error.message, /^Fly Machines needs FLY_APP saved: save it in Settings → Computers \(PUT \/v2\/computers\/fly\/keys\)/);
  assert.equal(providerOptions("daytona", { DAYTONA_API_KEY: "  " }).ok, false, "a blank key is no key");
  // The table is every descriptor's: an id it does not list is refused, naming the ones it does.
  const unknown = providerOptions("vmware", { KEY });
  assert.deepEqual([unknown.ok, unknown.error.code], [false, "unsupported"]);
  assert.match(unknown.error.message, /^vmware is not a computer provider: .*\bdocker\b/);
});

/** A fake provider module: create(options) records what it was given and answers testConnection with `answer`. */
function fakeModule(answer) {
  const made = [];
  const asked = [];
  return {
    made,
    asked,
    create: async (options) => {
      made.push(options);
      return { testConnection: async (context) => { asked.push(context); return typeof answer === "function" ? answer() : answer; } };
    },
  };
}

test("computer keys: testConnection makes the provider from its options, asks it once, and passes its words through", async () => {
  const daytona = fakeModule({ ok: true, value: { detail: "Daytona answered: 2 computers of this provider" } });
  const signal = new AbortController().signal;
  const answer = await testConnection("daytona", { keys: { DAYTONA_API_KEY: KEY }, signal }, { daytona: daytona.create });
  assert.deepEqual(answer, { ok: true, value: { detail: "Daytona answered: 2 computers of this provider" } });
  assert.deepEqual(daytona.made, [{ apiKey: KEY }]);
  assert.equal(daytona.asked.length, 1);
  assert.equal(daytona.asked[0].signal, signal, "the caller's signal goes to the provider");
});

test("computer keys: each coded error comes back in plain words naming the provider, its code kept, never with a key", async () => {
  const words = {
    unauthorized: /^E2B refused the saved key: check E2B_API_KEY in Settings → Computers\. \(the vendor said: bad key \[the key\]\)$/,
    unreachable: /^E2B could not be reached: try again in a moment\. \(/,
    timeout: /^E2B could not be reached: try again in a moment\. \(/,
    aborted: /^The test of E2B was cancelled\.$/,
    refused: /^E2B refused the request\. \(/,
    denied: /^E2B refused the request\. \(/,
    limit: /^E2B says the account is at a limit\. \(/,
    invalid: /^E2B's settings are not valid\. \(/,
    unsupported: /^E2B can't be tested here\. \(/,
    vendor: /^E2B answered with an error\. \(/,
    // A code with no words of its own (gone, not_found, exists, ...) is a failed test, in general words; so is a
    // per-vendor code the package no longer makes (e2b): it has no case of its own.
    e2b: /^The test of E2B failed\. \(/,
    gone: /^The test of E2B failed\. \(/,
    not_found: /^The test of E2B failed\. \(/,
  };
  for (const [code, pattern] of Object.entries(words)) {
    const module = fakeModule({ ok: false, error: { code, message: `bad key ${KEY}` } });
    const answer = await testConnection("e2b", { keys: { E2B_API_KEY: KEY } }, { e2b: module.create });
    assert.equal(answer.ok, false, code);
    assert.equal(answer.error.code, code, "the code is kept");
    assert.match(answer.error.message, pattern, code);
    assert.ok(!answer.error.message.includes(KEY), `${code}: no key in the words`);
  }
});

test("computer keys: a provider that cannot be made, or that throws, is a failed test in words; a detail holding a key is scrubbed", async () => {
  const throwing = { modal: async () => { throw new Error(`the Modal provider refuses ${SECRET}`); } };
  const made = await testConnection("modal", { keys: { MODAL_TOKEN_ID: KEY, MODAL_TOKEN_SECRET: SECRET } }, throwing);
  assert.deepEqual([made.ok, made.error.code], [false, "invalid"]);
  assert.match(made.error.message, /^Modal's settings are not valid\. \(the vendor said: the Modal provider refuses \[the key\]\)$/);
  // A provider whose vendor SDK is not installed (npm install --omit=optional) says the install step alone: no setting
  // is wrong, and no vendor said anything.
  const unsdked = { e2b: async () => { throw Object.assign(new Error("E2B needs the e2b package: npm install e2b@2.63.0"), { code: "sdk_missing" }); } };
  const missing = await testConnection("e2b", { keys: { E2B_API_KEY: KEY } }, unsdked);
  assert.deepEqual([missing.ok, missing.error.code, missing.error.message], [false, "sdk_missing", "E2B needs the e2b package: npm install e2b@2.63.0"]);
  const exploding = fakeModule(() => { throw new Error(`socket closed near ${KEY}`); });
  const thrown = await testConnection("orgo", { keys: { ORGO_API_KEY: KEY, ORGO_WORKSPACE_ID: "ws-1" } }, { orgo: exploding.create });
  assert.deepEqual([thrown.ok, thrown.error.code], [false, "unreachable"]);
  assert.ok(!thrown.error.message.includes(KEY));
  const leaky = fakeModule({ ok: true, value: { detail: `token ${KEY} works` } });
  const ok = await testConnection("kernel", { keys: { KERNEL_API_KEY: KEY } }, { kernel: leaky.create });
  assert.deepEqual(ok, { ok: true, value: { detail: "token [the key] works" } });
});

test("computer keys: a provider with no module on this server, or keys missing, answers before anything is made", async () => {
  const daytona = fakeModule({ ok: true, value: { detail: "unused" } });
  const missing = await testConnection("daytona", { keys: {} }, { daytona: daytona.create });
  assert.deepEqual([missing.ok, missing.error.code], [false, "missing_key"]);
  assert.deepEqual(daytona.made, [], "nothing was made without its key");
  for (const id of ["browserbase", "kernel"]) {
    const keys = id === "browserbase" ? { BROWSERBASE_API_KEY: KEY, BROWSERBASE_PROJECT_ID: "p" } : { KERNEL_API_KEY: KEY };
    const answer = await testConnection(id, { keys }, {});
    assert.deepEqual([answer.ok, answer.error.code], [false, "unsupported"]);
    assert.match(answer.error.message, /connection test isn't available on this server yet/);
  }
  const noTest = await testConnection("docker", { keys: {} }, { docker: async () => ({}) });
  assert.deepEqual([noTest.ok, noTest.error.code], [false, "unsupported"]);
});

/** A provider module whose keyChoices answers `answer`, recording what it was made with and asked. */
function choosingModule(answer) {
  const made = [];
  const asked = [];
  return {
    made,
    asked,
    create: async (options) => {
      made.push(options);
      return { keyChoices: async (option, context) => { asked.push([option, context]); return answer; } };
    },
  };
}

test("computer keys: keyChoices asks the provider made from the other saved keys for a picked key's choices, by the option it fills", async () => {
  const orgo = choosingModule({ ok: true, value: [{ value: "ws-a", label: "alpha" }, { value: "ws-b", label: `beta ${KEY}` }] });
  const signal = new AbortController().signal;
  const answer = await keyChoices("orgo", "ORGO_WORKSPACE_ID", { keys: { ORGO_API_KEY: KEY, ORGO_WORKSPACE_ID: "ws-b" }, signal }, { orgo: orgo.create });
  assert.deepEqual(answer, { ok: true, value: [{ value: "ws-a", label: "alpha" }, { value: "ws-b", label: "beta [the key]" }] });
  assert.deepEqual(orgo.made, [{ apiKey: KEY }], "the picked key's saved value is left out: the provider reads the vendor's list");
  assert.deepEqual(orgo.asked, [["workspaceId", { signal }]]);
});

test("computer keys: keyChoices refuses a key that is not picked, a required key not saved, and a provider with no keyChoices, before asking", async () => {
  const orgo = choosingModule({ ok: true, value: [] });
  const notPicked = await keyChoices("orgo", "ORGO_API_KEY", { keys: { ORGO_API_KEY: KEY } }, { orgo: orgo.create });
  assert.deepEqual(notPicked, { ok: false, error: { code: "unsupported", message: "Orgo offers no choices for ORGO_API_KEY" } });
  const missing = await keyChoices("orgo", "ORGO_WORKSPACE_ID", { keys: {} }, { orgo: orgo.create });
  assert.deepEqual([missing.ok, missing.error.code, missing.error.message], [false, "missing_key", "Orgo needs ORGO_API_KEY saved: save it in Settings → Computers (PUT /v2/computers/orgo/keys)"]);
  assert.deepEqual(orgo.made, [], "nothing was made");
  const plain = await keyChoices("orgo", "ORGO_WORKSPACE_ID", { keys: { ORGO_API_KEY: KEY } }, { orgo: async () => ({}) });
  assert.deepEqual([plain.ok, plain.error.code], [false, "unsupported"]);
});

test("computer keys: keyChoices' failures: a refused key names the key to check; any other is the provider's own words, code kept, never a key", async () => {
  const denied = await keyChoices("orgo", "ORGO_WORKSPACE_ID", { keys: { ORGO_API_KEY: KEY } }, { orgo: choosingModule({ ok: false, error: { code: "denied", message: `401 for ${KEY}` } }).create });
  assert.deepEqual(denied, { ok: false, error: { code: "denied", message: "Orgo refused the saved key: check ORGO_API_KEY in Settings → Computers. (the vendor said: 401 for [the key])" } });
  const none = await keyChoices("orgo", "ORGO_WORKSPACE_ID", { keys: { ORGO_API_KEY: KEY } }, { orgo: choosingModule({ ok: false, error: { code: "not_found", message: "this Orgo key's account has no workspace: make one at orgo.ai" } }).create });
  assert.deepEqual(none, { ok: false, error: { code: "not_found", message: "this Orgo key's account has no workspace: make one at orgo.ai" } });
});

test("a key split by a control character, a terminal sequence or a box in a vendor's words is withheld with them", async () => {
  const [head, rest] = [KEY.slice(0, 9), KEY.slice(9)];
  for (const between of ["\u0000", "\u001b[0m", "\ufffe"]) {
    const leaky = fakeModule({ ok: true, value: { detail: `token ${head}${between}${rest} works` } });
    const ok = await testConnection("kernel", { keys: { KERNEL_API_KEY: KEY } }, { kernel: leaky.create });
    assert.deepEqual(ok, { ok: true, value: { detail: "[the key]" } }, JSON.stringify(between));
  }
  // Control: words with no key in them are kept as they came.
  const plain = fakeModule({ ok: true, value: { detail: "token \u001b[0mworks" } });
  assert.deepEqual(await testConnection("kernel", { keys: { KERNEL_API_KEY: KEY } }, { kernel: plain.create }), { ok: true, value: { detail: "token \u001b[0mworks" } });
});
