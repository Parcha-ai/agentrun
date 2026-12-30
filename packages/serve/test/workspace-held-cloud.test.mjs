// Real workspace-scoped API and real descriptors. The only machine is a fake behind the claim boundary.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { PROVIDERS } from "@parcha/agentrun-computer";
import { claimSeam } from "./computers-held-fixture.mjs";
import { scratch, serve, withEnv } from "./support.mjs";

const { archilProviderSettings, archilSettingsFromEnv } = await import("../dist/archil-settings.js");

const cloud = {
  fly: ["sandbox", "desktop"], e2b: ["sandbox", "desktop"],
  morph: ["sandbox"], boxd: ["sandbox", "desktop"], vercel: ["sandbox"], freestyle: ["sandbox"],
  smolcloud: ["sandbox"], sprites: ["sandbox"], instabox: ["sandbox"], maritime: ["sandbox"],
  northflank: ["sandbox"], cloudflare: ["sandbox", "desktop"], archil: ["sandbox"], "phone-harness": ["phone"],
};
const pairs = Object.entries(cloud).flatMap(([provider, kinds]) => kinds.map((kind) => ({ provider, kind })));
const approved = ["sandbox", "desktop", "phone"].map((kind) =>
  kind + ":" + pairs.filter((pair) => pair.kind === kind).map((pair) => pair.provider).join(",")).join(";");
const standalone = { AGENTRUN_COMPUTER_ARCHIL_REGION: "aws-us-east-1" };
// Two providers may take one key (Archil's sandbox and its browser do), so a key is set where any of `cloud` needs it.
const needed = new Set(PROVIDERS.filter(({ id }) => Object.hasOwn(cloud, id)).flatMap(({ keys }) => keys.filter(({ required }) => required).map(({ name }) => name)));
const env = Object.fromEntries(PROVIDERS.flatMap(({ keys }) => keys.map(({ name }) => [name, needed.has(name) ? "fake-operator-value" : undefined])));

async function scoped(t, vars) {
  // The phone is driven by this machine's adb, so a server with none offers no phone.
  const bin = await scratch(t);
  await writeFile(join(bin, "adb"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  withEnv(t, { PATH: [bin, process.env.PATH].join(delimiter), ...Object.fromEntries(Object.entries(env).filter(([, value]) => value)), AGENTRUN_WORKSPACE_HELD_PROVIDERS: approved, ...vars }, [...Object.keys(env), "AGENTRUN_ARCHIL_REGION"]);
  const seam = claimSeam(await scratch(t));
  const token = randomBytes(24).toString("hex");
  const server = await serve(t, { apiOnly: true, faux: undefined, harnesses: false, tokens: [{ id: "scoped", token }], workspaceTokens: ["scoped"], mcpRouteTable: [], computerForClaim: seam.computerForClaim });
  const request = (tenant) => async (method, path, body) => {
    const headers = { authorization: `Bearer ${token}`, "agentrun-workspace": `org:${tenant}`, "content-type": "application/json" };
    const res = await fetch(`${server.url}/v2/computers/${path}`, { method, headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  return { a: request("one"), b: request("two"), seam };
}

test("no workspace provider is implied by operator credentials or the cloud registry", async (t) => {
  const { a, seam } = await scoped(t, { AGENTRUN_WORKSPACE_HELD_PROVIDERS: "" });
  const listing = await a("GET", "providers");
  assert.equal(listing.status, 200);
  assert.deepEqual(listing.body.kinds.flatMap((one) => one.picks), []);
  assert.equal((await a("POST", "held", { kind: "sandbox", provider: "fly", wait: false })).status, 422);
  assert.deepEqual(seam.opened, {});
});

test("the workspace provider list is parsed once, by kind, and refuses unknown, local or mismatched entries", async () => {
  const { workspaceHeldProviders } = await import("../dist/workspace-held-providers.js");
  for (const bad of ["sandbox:fly,fly", "sandbox:fly;sandbox:e2b", "sandbox:docker", "bogus:fly", "sandbox:unregistered",
    "desktop:morph", "sandbox:fly;", "sandbox:fly,", "sandbox:fly:more", "sandbox:fly; desktop:fly", "phone:fly", "sandbox:phone-harness", "browser:browserbase"]) {
    assert.throws(() => workspaceHeldProviders(bad), /AGENTRUN_WORKSPACE_HELD_PROVIDERS/, bad);
  }
  const allowed = workspaceHeldProviders("sandbox:fly,e2b;desktop:e2b");
  assert.equal(allowed("sandbox", "fly"), true);
  assert.equal(allowed("desktop", "fly"), false);
  assert.equal(allowed("desktop", "e2b"), true);
  assert.equal(allowed("phone", "phone-harness"), false);
  assert.equal(workspaceHeldProviders("sandbox:fly;phone:phone-harness")("phone", "phone-harness"), true);
  assert.equal(workspaceHeldProviders(undefined)("sandbox", "fly"), false);
});

test("a workspace discovers only operator-configured cloud computers and cannot name a local computer", async (t) => {
  const { a, seam } = await scoped(t, standalone);
  const listing = await a("GET", "providers");
  assert.equal(listing.status, 200);
  assert.doesNotMatch(JSON.stringify(listing), /Settings|API_KEY|fake-operator-value/);
  for (const { provider, kind } of pairs) {
    const row = listing.body.kinds.find((one) => one.kind === kind);
    const pick = row.picks.find((one) => one.provider === provider);
    assert.ok(pick, JSON.stringify(row.skipped.find((one) => one.provider === provider)));
    if (provider === "fly") assert.equal(pick.sizes.types.length, 5);
  }
  for (const provider of ["docker", "modal", "cmp-123"]) {
    const refused = await a("POST", "held", { kind: "sandbox", provider, wait: false });
    assert.equal(refused.status, 422, JSON.stringify(refused));
    assert.doesNotMatch(JSON.stringify(refused), /Settings|API_KEY/);
  }
  assert.deepEqual(seam.opened, {});
});

test("a phone key alone offers a workspace no phone: the operator's list must name one", async (t) => {
  const { a, seam } = await scoped(t, { AGENTRUN_WORKSPACE_HELD_PROVIDERS: "sandbox:fly;desktop:fly" });
  assert.deepEqual((await a("GET", "providers?kind=phone")).body.picks, []);
  const named = await a("POST", "held", { kind: "phone", provider: "phone-harness", wait: false });
  assert.equal(named.status, 422, JSON.stringify(named));
  const auto = await a("POST", "held", { kind: "phone", wait: false });
  assert.equal(auto.body.code ?? auto.body.error?.code, "computer_unavailable", JSON.stringify(auto));
  assert.deepEqual(seam.opened, {});
});

test("the computer region serves stand-alone Archil sandboxes without enabling disk mode", () => {
  assert.deepEqual(archilProviderSettings(undefined, standalone), { archilRegion: "aws-us-east-1" });
  assert.equal(archilSettingsFromEnv(standalone), undefined);
  assert.deepEqual(archilProviderSettings(undefined, {}), {});
  assert.deepEqual(archilProviderSettings(undefined, { AGENTRUN_COMPUTER_ARCHIL_REGION: "unknown" }), {});
  assert.deepEqual(archilProviderSettings({ region: "aws-us-west-2" }, standalone), { archilRegion: "aws-us-west-2" });
});

test("each operator-backed provider and kind scopes reads, calls, release, ports and volumes by workspace", { timeout: 240_000 }, async (t) => {
  const { a, b, seam } = await scoped(t, standalone);
  for (const { provider, kind } of pairs) await t.test(`${provider} ${kind}`, async () => {
    const start = await a("POST", "held", { provider, kind });
    assert.equal(start.status, 201, JSON.stringify(start));
    const path = "held/" + start.body.id;
    assert.equal((await a("GET", path)).status, 200);
    const calls = seam.boxes.at(-1).calls;
    const before = calls.length;
    for (const [method, route, body] of [
      ["GET", path], ["DELETE", path], ["POST", path + "/call", { method: "ping" }],
      ["POST", path + "/ports", { port: 8080 }], ["DELETE", "volumes/example"],
    ]) {
      const other = await b(method, route, body);
      assert.equal(other.status, 404, JSON.stringify(other));
    }
    assert.deepEqual((await b("GET", "held")).body.computers, []);
    assert.deepEqual((await b("GET", "volumes")).body.volumes, []);
    assert.equal(calls.length, before);
    assert.equal((await a("POST", path + "/call", { method: "ping" })).status, 200);
    assert.equal((await a("DELETE", path)).body.released, true);
    assert.ok(seam.released.includes(start.body.id));
  });
});

test("the vendor receives the held run's owner tag, never its workspace name", async (t) => {
  const { traceClaim } = await import("./workspace-computer-trace.mjs");
  const { ownerTag } = await import("../dist/volume-owner.js");
  const { claim, hooks, store } = traceClaim(t);
  const labels = [];
  hooks.create = (spec) => { labels.push(spec.labels); };
  for (const [epoch, owner] of [[3, "org:one"], [4, "org:two"]]) {
    store.runs = { workspace: async () => owner };
    const made = await claim(epoch, { startNow: true, noFolder: true });
    await made.release();
    assert.equal(labels.at(-1)["agentrun.workspace"], ownerTag(owner));
    assert.equal(labels.at(-1)["agentrun.run"], "run");
    assert.doesNotMatch(JSON.stringify(labels.at(-1)), /org:/);
  }
  store.runs = { workspace: async () => undefined };
  await assert.rejects(claim(5, { startNow: true, noFolder: true }), /owner/);
  assert.equal(labels.length, 2);
});
// Played once more on this commit.
