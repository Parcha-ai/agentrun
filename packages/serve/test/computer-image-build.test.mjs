// A sandbox whose setting's image is a spec ({from, build, env}: the computer package's image-spec.ts), through the
// server's own composition: computerForClaim with the server's spec (computerSpecOf) on the computer package's
// ModalProvider, over Modal's SDK slice as a recorder that builds an image (an im- id) and refuses every create, so no
// sandbox is made. The build is pinned in the store (image-builds.ts): a second run's claim starts from the pin with no
// build; another account's keys build again, and the pin is theirs after.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Ajv from "ajv";
import { imageSpecLayers } from "../../computer/dist/index.js";
import { ModalProvider } from "../../computer/dist/modal.js";
import { accountOf, imageKey, pinImage, pinnedImage, startedImage } from "../dist/image-builds.js";
import { bookedIn } from "../dist/paid-calls.js";
import { putSealedKey } from "../dist/server-keys.js";
import { archilWorkspace, computerForClaim } from "../dist/workspace/index.js";
import { computerSpecOf } from "../dist/workspace/computer-deps.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { serve } from "./support.mjs";
import { readBackOf } from "./fixtures/archil-readback.mjs";
import { memoryWalks } from "./computers-held-fixture.mjs";
import { queued, storeOn } from "./store-helpers.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const SPEC = { from: "python:3.12-slim", build: ["pip install requests"], env: { APP_MODE: "eval" } };
const DIR = mkdtempSync(join(tmpdir(), "serve-image-build-"));
const DAEMON_PATH = join(DIR, "computerd-linux-amd64");
writeFileSync(DAEMON_PATH, "a stand-in for computerd\n");
test.after(() => rmSync(DIR, { recursive: true, force: true }));

/** Modal's SDK slice: each build answers the next im- id (or fails, while `failing.build`); every image a create is
 *  handed is recorded, every create refused; an id in `gone` is one Modal no longer has (fromId: NotFoundError). */
function recorder({ gone = new Set(), failing = {} } = {}) {
  const builds = [];
  const opened = [];
  let made = 0;
  const build = async (from, lines) => {
    builds.push({ from, lines });
    if (failing.build) throw Object.assign(new Error("Image build for im-x failed with the exception: pip: no such package"), { name: "RemoteError" });
    return { imageId: `im-built${++made}` };
  };
  const image = (from, lines = []) => ({ from, lines, dockerfileCommands: (more) => image(from, more), build: () => build(from, lines) });
  const fromId = async (id) => {
    opened.push(id);
    if (gone.has(id)) throw Object.assign(new Error(`Could not find image with ID ${id}`), { name: "NotFoundError" });
    return image(id);
  };
  const sdk = {
    apps: { fromName: async (name) => ({ appId: `ap-${name}` }) },
    images: { fromRegistry: (tag) => image(tag), fromId },
    sandboxes: {
      create: async () => {
        throw Object.assign(new Error("400: refused by the test's recorder"), { name: "InvalidError" });
      },
      fromId: async () => {
        throw Object.assign(new Error("Sandbox not found"), { name: "NotFoundError" });
      },
      list: () => ({ async *[Symbol.asyncIterator]() {} }),
    },
  };
  return { sdk, builds, opened, gone, failing };
}

/** A store with Modal's keys, and a claim of a Modal sandbox from SPEC over `sdk`, its first computer use made (each
 *  create refused by the recorder): what the run is answered, in words. */
async function claimer(t, sdk, Provider = ModalProvider, extra = {}) {
  const { store } = await storeOn(t);
  const sealKey = randomBytes(32);
  await putSealedKey(store, sealKey, "MODAL_TOKEN_ID", "fake-test-modal-token-id-0001");
  await putSealedKey(store, sealKey, "MODAL_TOKEN_SECRET", "fake-test-modal-token-secret-0001");
  const lines = [];
  const claim = async (runId, image = SPEC) => {
    // A held claim looks up its owner on the queued run before it can prepare an image.
    if (extra.noFolder) await queued(store, runId);
    const workspace = archilWorkspace(new FakeArchilDisk(), `agents/a/runs/${runId}/work`, { region: "aws-us-east-1", mountToken: async () => `tok-${randomBytes(16).toString("hex")}` });
    try {
      // A computer held with no agent (`extra.noFolder`) starts at the claim; an agent's sandbox at its first use.
      const answer = await computerForClaim({ runId, epoch: 1, server: "0123456789ab", startedAt: 1_764_547_200_000, computer: { kind: "sandbox", provider: "modal", ...(image === null ? {} : { image }) } }, store, {
        mode: 2, kinds: KINDS, sealKey,
        providers: { modal: async ({ app }) => new Provider({ sdk: sdk.sdk, app, daemonPath: DAEMON_PATH }) },
        spec: computerSpecOf({}), workspace, check: { readBackOf, epoch: 1 }, log: (line) => lines.push(line), ...extra,
      });
      await bookedIn({ call: "toolu_0", pause: async () => {} }, () => answer.computer.lazy.make());
    } catch (error) {
      return error.message;
    }
    assert.fail("the recorder refuses every create");
  };
  return { store, claim, lines };
}

test("a stale pin heals: a start whose pinned image the vendor no longer has drops the pin, builds the spec once more and starts from the new image; a failure with the image still there builds nothing; a rebuild that fails is said in words", async (t) => {
  const sdk = recorder();
  const { store, claim, lines } = await claimer(t, sdk);
  await claim("01a1d0b9-3e8b-7352-9497-a407e2909f11");
  assert.deepEqual([sdk.builds.length, sdk.opened], [1, ["im-built1"]]);

  // The create fails for another reason, the pinned image still there: no rebuild, the pin kept.
  const opened = sdk.opened.length;
  await claim("01a1d0b9-3e8b-7352-9497-a407e2909f12");
  assert.equal(sdk.builds.length, 1, "the image is there: nothing built");
  assert.deepEqual(sdk.opened.slice(opened).filter((id) => id !== "im-built1"), [], "only the pinned image opened");
  assert.equal((await pinnedImage(store.settings, "modal", SPEC)).id, "im-built1");

  // The vendor lost it: the pin is dropped, the spec built once more, and the create starts from the new image.
  sdk.gone.add("im-built1");
  const healed = await claim("01a1d0b9-3e8b-7352-9497-a407e2909f13");
  assert.equal(sdk.builds.length, 2, `one rebuild: ${lines.join("\n")}`);
  assert.equal(sdk.opened.at(-1), "im-built2", "the create after it starts from the rebuilt image");
  assert.equal((await pinnedImage(store.settings, "modal", SPEC)).id, "im-built2", "the new image pinned in its place");
  assert.match(healed, /Modal could not start a sandbox computer/, "the recorder still refuses the create itself");
  assert.ok(lines.some((line) => /im-built1 .*gone.*built again/.test(line)), `the heal on the runner's log: ${lines.join("\n")}`);

  // Lost again, and the rebuild fails: the run is answered in words, once, and no pin is left to a gone image.
  sdk.gone.add("im-built2");
  sdk.failing.build = true;
  await store.settings.remove("computer.last_start.modal");
  const refused = await claim("01a1d0b9-3e8b-7352-9497-a407e2909f14");
  assert.equal(sdk.builds.length, 3, "one rebuild tried, no more");
  assert.match(refused, /no longer has the image .* built for this spec, and building it again failed/, refused);
  assert.equal(await pinnedImage(store.settings, "modal", SPEC), undefined);
  // The provider list's last start (provider-last-start.ts) keeps the rebuild's failure, the provider's, in serve's words.
  const kept = await store.settings.get("computer.last_start.modal");
  assert.deepEqual({ ...kept, at: typeof kept?.at }, { at: "number", ok: false, words: "Modal answered with an error. The server log has the details.", class: "other" }, JSON.stringify(kept));
});

test("a start whose refused create left a machine it could not delete (left) never heals: no rebuild and no create from a new image beside it", async (t) => {
  class Left extends ModalProvider {
    async create(spec, context) {
      const created = await super.create(spec, context);
      return created.ok ? created : { ok: false, error: { ...created.error, left: true } };
    }
  }
  const sdk = recorder();
  const { claim, lines } = await claimer(t, sdk, Left);
  await claim("01a1d0b9-3e8b-7352-9497-a407e2909f21");
  assert.deepEqual([sdk.builds.length, sdk.opened], [1, ["im-built1"]]);
  // The vendor lost the pinned image, and the refused create says a machine of it may still run: nothing built again.
  sdk.gone.add("im-built1");
  const opened = sdk.opened.length;
  const refused = await claim("01a1d0b9-3e8b-7352-9497-a407e2909f22");
  assert.equal(sdk.builds.length, 1, `no rebuild past a machine left: ${lines.join("\n")}`);
  assert.deepEqual(sdk.opened.slice(opened).filter((id) => id !== "im-built1"), [], "no create from another image");
  assert.match(refused, /Modal could not start a sandbox computer/, refused);
});

test("a held claim with no image asked keeps the provider's prepared image for the run", async (t) => {
  class Prepared extends ModalProvider {
    async prepareImage() { return { ok: true, value: "im-prepared" }; }
  }
  const sdk = recorder();
  const held = await claimer(t, sdk, Prepared, { noFolder: true });
  const runId = "01a1d0b9-3e8b-7352-9497-a407e2909f35";
  await held.claim(runId, null);
  assert.equal(sdk.opened[0], "im-prepared", held.lines.join("\n"));
  assert.equal(await startedImage(held.store.settings, runId), "im-prepared");
});

test("a held computer's claim (noFolder) keeps the image its run started from, by run, as the held read says it: the build's, then the pin's, then a heal's rebuild; an agent's run keeps none", async (t) => {
  const sdk = recorder();
  const held = await claimer(t, sdk, ModalProvider, { noFolder: true });
  await held.claim("01a1d0b9-3e8b-7352-9497-a407e2909f31");
  assert.equal(await startedImage(held.store.settings, "01a1d0b9-3e8b-7352-9497-a407e2909f31"), "im-built1", held.lines.join("\n"));
  await held.claim("01a1d0b9-3e8b-7352-9497-a407e2909f32");
  assert.equal(await startedImage(held.store.settings, "01a1d0b9-3e8b-7352-9497-a407e2909f32"), "im-built1", "from the pin");
  sdk.gone.add("im-built1");
  await held.claim("01a1d0b9-3e8b-7352-9497-a407e2909f33");
  assert.equal(await startedImage(held.store.settings, "01a1d0b9-3e8b-7352-9497-a407e2909f33"), "im-built2", "the heal's rebuild");
  const agent = await claimer(t, recorder());
  await agent.claim("01a1d0b9-3e8b-7352-9497-a407e2909f34");
  assert.equal(await startedImage(agent.store.settings, "01a1d0b9-3e8b-7352-9497-a407e2909f34"), undefined);
});

test("a pin is no start where the provider builds no spec now (its machines dial this server): refused in its words before any create, as a build would be", async (t) => {
  const sdk = recorder();
  const { store, claim } = await claimer(t, sdk);
  await claim("01a1d0b9-3e8b-7352-9497-a407e2909f21");
  assert.equal((await pinnedImage(store.settings, "modal", SPEC)).id, "im-built1");
  const words = "Modal computers here dial this server, which takes the box image's agentrun-dial: an image built from a spec has none, so it builds on connect exec alone";
  class Dialing extends ModalProvider {
    buildRefusal() {
      return words;
    }
  }
  const dialing = await claimer(t, sdk, Dialing);
  await dialing.store.settings.putIfAbsent(imageKey("modal", SPEC),await pinnedImage(store.settings, "modal", SPEC));
  const opened = sdk.opened.length;
  const refused = await dialing.claim("01a1d0b9-3e8b-7352-9497-a407e2909f22");
  assert.ok(refused.includes(words), refused);
  assert.equal(sdk.opened.length, opened, "no create from the pin");
  assert.equal(sdk.builds.length, 1, "nothing built");
});

test("a sandbox's spec image: built by the provider at its run's first computer use, pinned by provider and spec digest with the account it was built in; the next claim starts from the pin with no build; another account builds again and the pin is its", async (t) => {
  const { store } = await storeOn(t);
  const sealKey = randomBytes(32);
  const keysOf = async (n) => {
    await putSealedKey(store, sealKey, "MODAL_TOKEN_ID", `fake-test-modal-token-id-000${n}`);
    await putSealedKey(store, sealKey, "MODAL_TOKEN_SECRET", `fake-test-modal-token-secret-000${n}`);
  };
  await keysOf(1);
  const sdk = recorder();
  const notes = [];
  const waits = [];
  const lines = [];
  const claim = async (runId) => {
    const workspace = archilWorkspace(new FakeArchilDisk(), `agents/a/runs/${runId}/work`, { region: "aws-us-east-1", mountToken: async () => `tok-${randomBytes(16).toString("hex")}` });
    const answer = await computerForClaim({ runId, epoch: 1, server: "0123456789ab", startedAt: 1_764_547_200_000, computer: { kind: "sandbox", provider: "modal", image: SPEC } }, store, {
      mode: 2, kinds: KINDS, sealKey,
      providers: { modal: async ({ app }) => new ModalProvider({ sdk: sdk.sdk, app, daemonPath: DAEMON_PATH }) },
      spec: computerSpecOf({}), workspace, check: { readBackOf, epoch: 1 }, log: (line) => lines.push(line),
      onComputerNote: (words) => notes.push(words), onImageWait: (making, tag) => waits.push([making, tag]),
    });
    await assert.rejects(bookedIn({ call: "toolu_0", pause: async () => {} }, () => answer.computer.lazy.make()), /Modal could not start a sandbox computer/);
  };

  await claim("01a1d0b9-3e8b-7352-9497-a407e2909f01");
  assert.deepEqual(sdk.builds, [{ from: "python:3.12-slim", lines: imageSpecLayers(SPEC) }], "one build: FROM the ref, its env and steps");
  assert.deepEqual(waits, [["build", "python:3.12-slim"]]);
  assert.ok(notes.some((one) => one.startsWith("Modal builds agentrun-img-")), JSON.stringify(notes));
  assert.deepEqual(sdk.opened, ["im-built1"], `the create starts from the built image by its id: ${lines.join("\n")}`);
  const pin = await pinnedImage(store.settings, "modal", SPEC);
  assert.equal(pin.id, "im-built1");
  assert.match(pin.account, /^[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(pin).includes("fake-test-modal"), "no key in the pin");

  await claim("01a1d0b9-3e8b-7352-9497-a407e2909f02");
  assert.equal(sdk.builds.length, 1, "the pin: no second build");
  // The create's open of it, then, the create refused, the check that Modal still holds it (the stale-pin heal's).
  assert.deepEqual(sdk.opened, ["im-built1", "im-built1", "im-built1"]);

  await keysOf(2);
  await claim("01a1d0b9-3e8b-7352-9497-a407e2909f03");
  assert.equal(sdk.builds.length, 2, "another account: built again");
  assert.deepEqual(sdk.opened.at(-1), "im-built2");
  assert.equal((await pinnedImage(store.settings, "modal", SPEC)).id, "im-built2");
});

test("the served document says a spec wherever an agent's computer.image is: the agent setting it is saved as, and the run's computer field that reads it back, as needs.image does", async (t) => {
  const { baseUrl } = await serve(t);
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  const found = [];
  const walk = (node) => {
    if (node === null || typeof node !== "object") return;
    if (typeof node.description === "string" && node.description.startsWith("The image the computer starts from")) found.push(node);
    for (const value of Object.values(node)) walk(value);
  };
  walk(doc);
  assert.ok(found.length >= 2, `the agent's setting and the run's computer field, wherever the document has them: ${found.length}`);
  for (const schema of found) {
    const check = new Ajv({ strict: false }).compile(schema);
    assert.ok(check(SPEC), `a spec: ${JSON.stringify(check.errors)}`);
    assert.ok(check("python:3.12-slim"), "a name");
    assert.ok(!check({ from: "python:3.12-slim", other: 1 }), "a spec takes from, build and env alone");
  }
});

test("image pins: one per provider and spec digest (env order aside); the first put for an account is kept; another account's is replaced only while it holds; the account is a hash of the provider and its keys, never a key", async () => {
  const settings = memoryWalks();
  const reordered = { env: { APP_MODE: "eval" }, build: ["pip install requests"], from: "python:3.12-slim" };
  assert.equal(imageKey("modal", SPEC), imageKey("modal", reordered));
  assert.notEqual(imageKey("modal", SPEC), imageKey("daytona", SPEC));
  const a = accountOf("modal", { MODAL_TOKEN_ID: "fake-test-key", MODAL_TOKEN_SECRET: "not-a-secret" });
  assert.equal(a, accountOf("modal", { MODAL_TOKEN_SECRET: "not-a-secret", MODAL_TOKEN_ID: "fake-test-key" }), "the keys by name");
  assert.notEqual(a, accountOf("daytona", { MODAL_TOKEN_ID: "fake-test-key", MODAL_TOKEN_SECRET: "not-a-secret" }));
  assert.notEqual(a, accountOf("modal", { MODAL_TOKEN_ID: "fake-test-key", MODAL_TOKEN_SECRET: "another" }));
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.equal(await pinnedImage(settings, "modal", SPEC), undefined);
  assert.deepEqual(await pinImage(settings, "modal", SPEC, { id: "im-1", account: a }, undefined), { id: "im-1", account: a });
  assert.deepEqual(await pinImage(settings, "modal", reordered, { id: "im-2", account: a }, undefined), { id: "im-1", account: a }, "a race's second put keeps the first");
  const first = await pinnedImage(settings, "modal", SPEC);
  assert.deepEqual(await pinImage(settings, "modal", SPEC, { id: "im-3", account: "b" }, first), { id: "im-3", account: "b" });
  // Replaced only while it holds what was read; a claim that loses the race to another account starts from its own
  // build, never from an image its keys can't read.
  assert.deepEqual(await pinImage(settings, "modal", SPEC, { id: "im-4", account: "c" }, first), { id: "im-4", account: "c" }, "its own build");
  assert.deepEqual(await pinnedImage(settings, "modal", SPEC), { id: "im-3", account: "b" }, "the pin kept is the winner's");
  assert.deepEqual(await pinImage(settings, "modal", SPEC, { id: "im-5", account: "d" }, undefined), { id: "im-5", account: "d" }, "a put that finds another account's pin: its own build too");
  assert.deepEqual(await pinImage(settings, "modal", SPEC, { id: "im-6", account: "b" }, undefined), { id: "im-3", account: "b" }, "the same account's: the pin kept");
  await settings.replaceIf(imageKey("modal", SPEC), await settings.get(imageKey("modal", SPEC)), { id: "", account: "b" });
  assert.equal(await pinnedImage(settings, "modal", SPEC), undefined, "a row with no id is no pin");
});
