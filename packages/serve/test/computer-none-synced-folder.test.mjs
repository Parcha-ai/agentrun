// A Mode 2 run's folder under its computer network, through the server's own composition: computerForClaim with the
// server's spec (computerSpecOf) and the run's Archil folder (archilWorkspace), on the computer package's providers over
// recorders that keep what the vendor is asked and refuse the create, so no computer is made.
// - Modal under none: its Archil mount would need the sandbox's own network, which Modal can't hold to Archil alone
//   (archilNetwork), so the run's folder is synced in place of Archil, no mount token is asked for, and the sandbox is
//   made with its network blocked. Under open: Archil, as before.
// - Daytona with its Archil relay under none: Archil, the sandbox held to the relay's /32 alone.
// - Under registries the folder is picked as under none: Modal and hosted Daytona hold it synced, and their own network
//   holds the sandbox to the package registries (outboundDomainAllowlist, domainAllowList); Daytona with its relay mounts
//   Archil, whose relay is an address no host list holds, so the sandbox is under none, held to the relay alone.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordedMount } from "../../computer/dist/index.js";
import { DaytonaProvider } from "../../computer/dist/daytona.js";
import { unpackLabels } from "../../computer/dist/hosted/values.js";
import { ModalProvider } from "../../computer/dist/modal.js";
import { REGISTRY_HOSTS } from "../dist/box-settings.js";
import { bookedIn } from "../dist/paid-calls.js";
import { putSealedKey } from "../dist/server-keys.js";
import { archilWorkspace, computerForClaim } from "../dist/workspace/index.js";
import { computerSpecOf } from "../dist/workspace/computer-deps.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { readBackOf } from "./fixtures/archil-readback.mjs";
import { storeOn } from "./store-helpers.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const RUN = "01a1d0b9-3e8b-7352-9497-a407e2909f60";
const AGENT = "a-none-synced";
const TOKEN = `tok-${randomBytes(16).toString("hex")}`;
/** An Archil egress relay's address: a documentation address (RFC 5737), the mount lane and the data lane. */
const EGRESS = "192.0.2.40:18100:42050";
const SNAPSHOT = "agentrun-archil-0123456789ab";

const DIR = mkdtempSync(join(tmpdir(), "serve-none-synced-"));
const DAEMON_PATH = join(DIR, "computerd-linux-amd64");
writeFileSync(DAEMON_PATH, "a stand-in for computerd\n");
test.after(() => rmSync(DIR, { recursive: true, force: true }));

/** Modal's SDK slice as a recorder: the app, an image, an empty listing, and a create it keeps the params of and refuses. */
function modalRecorder() {
  const created = [];
  const image = { dockerfileCommands: () => image };
  const sdk = {
    apps: { fromName: async (name) => ({ appId: `ap-${name}` }) },
    images: { fromRegistry: () => image, fromId: async () => image },
    sandboxes: {
      create: async (_app, _image, params) => {
        created.push(params);
        throw Object.assign(new Error("400: refused by the test's recorder"), { name: "InvalidError" });
      },
      fromId: async () => {
        throw Object.assign(new Error("Sandbox not found"), { name: "NotFoundError" });
      },
      list: () => ({ async *[Symbol.asyncIterator]() {} }),
    },
  };
  return { sdk, created };
}

/** Daytona's API as a recorder: no sandbox listed, and a create it keeps the body of and refuses (400). */
function daytonaRecorder() {
  const posted = [];
  const fetch = async (url, init = {}) => {
    const { pathname } = new URL(url);
    if (init.method === "GET" && pathname === "/api/sandbox") return Response.json({ items: [] });
    if (init.method === "POST" && pathname === "/api/sandbox") {
      posted.push(JSON.parse(init.body));
      return Response.json({ statusCode: 400, message: "refused by the test's recorder" }, { status: 400 });
    }
    return Response.json({ statusCode: 401, message: "Invalid credentials" }, { status: 401 });
  };
  return { fetch, posted };
}

/** The run's Archil folder, counting the mount tokens it is asked for. */
function folder() {
  const asked = [];
  const workspace = archilWorkspace(new FakeArchilDisk(), `agents/${AGENT}/runs/${RUN}/work`, { region: "aws-us-east-1", mountToken: async () => (asked.push(1), TOKEN) });
  return { workspace, asked };
}

test("a Modal sandbox under none holds the run's folder synced, with its network blocked and no mount token asked for; under registries synced too, Modal holding it to the registries; under open it mounts Archil", async (t) => {
  const { store } = await storeOn(t);
  const sealKey = randomBytes(32);
  await putSealedKey(store, sealKey, "MODAL_TOKEN_ID", "fake-test-modal-token-id-0001");
  await putSealedKey(store, sealKey, "MODAL_TOKEN_SECRET", "fake-test-modal-token-secret-0001");
  for (const [network, kind] of [["none", "sync"], ["registries", "sync"], ["open", "archil"]]) {
    const sdk = modalRecorder();
    const { workspace, asked } = folder();
    const lines = [];
    // The claim makes no sandbox: it starts at the run's first tool call that uses it, made here as that call makes it.
    const answer = await computerForClaim({ runId: RUN, epoch: 1, network, computer: { kind: "sandbox", provider: "modal" } }, store, {
      mode: 2, kinds: KINDS, sealKey,
      providers: { modal: async ({ app }) => new ModalProvider({ sdk: sdk.sdk, app, daemonPath: DAEMON_PATH }) },
      spec: computerSpecOf({}),
      workspace, check: { readBackOf, epoch: 1 }, log: (line) => lines.push(line),
    });
    assert.equal(sdk.created.length, 0, `${network}: the claim asked Modal for no sandbox`);
    await assert.rejects(
      bookedIn({ call: "toolu_0", pause: async () => {} }, () => answer.computer.lazy.make()),
      (error) => error.message === "Modal could not start a sandbox computer: Modal answered with an error. The server log has the details.",
      network,
    );
    assert.equal(sdk.created.length, 1, `${network}: the provider asked Modal for one sandbox`);
    const [params] = sdk.created;
    assert.equal(recordedMount(unpackLabels(params.tags))?.kind, kind, `${network}: the run's folder is ${kind}`);
    if (network === "none") {
      assert.equal(params.blockNetwork, true, "Modal's own network flag stays closed: nothing in the sandbox reaches out for the folder");
      assert.equal(params.outboundCidrAllowlist, undefined);
      assert.equal(params.outboundDomainAllowlist, undefined);
      assert.equal(asked.length, 0, "no Archil mount token is asked for a synced folder");
    } else if (network === "registries") {
      assert.deepEqual([params.blockNetwork, params.outboundDomainAllowlist, params.outboundCidrAllowlist], [undefined, REGISTRY_HOSTS, undefined], "Modal's own network holds the sandbox to the registries");
      assert.equal(asked.length, 0, "no Archil mount token is asked for a synced folder");
    } else {
      assert.notEqual(params.blockNetwork, true, "open: the sandbox's network, for init's proxy and the mount");
      assert.equal(asked.length, 1, "the mount's token");
    }
    assert.ok(lines.every((line) => !line.includes(TOKEN)), "no mount token on the log");
  }
});

test("a Daytona sandbox with its Archil relay under none mounts Archil, held to the relay's /32 alone", async (t) => {
  const { store } = await storeOn(t);
  const keys = { DAYTONA_API_KEY: "fake-test-key", DAYTONA_ARCHIL_EGRESS: EGRESS, AGENTRUN_DAYTONA_SNAPSHOT: SNAPSHOT };
  const api = daytonaRecorder();
  const { workspace, asked } = folder();
  // The claim makes no sandbox: it starts at the run's first tool call that uses it, made here as that call makes it.
  const answer = await computerForClaim({ runId: RUN, epoch: 1, network: "none", computer: { kind: "sandbox", provider: "daytona" } }, store, {
    mode: 2, kinds: KINDS, sealKey: undefined, keyOf: async (name) => keys[name],
    providers: { daytona: async (options) => new DaytonaProvider({ ...options, apiUrl: "https://api.daytona.test/api", daemonPath: DAEMON_PATH, fetch: api.fetch, connect: "exec" }) },
    spec: computerSpecOf({ AGENTRUN_DAYTONA_SNAPSHOT: SNAPSHOT }),
    workspace, check: { readBackOf, epoch: 1 }, log: () => {},
  });
  assert.equal(api.posted.length, 0, "the claim asked Daytona for no sandbox");
  await assert.rejects(
    bookedIn({ call: "toolu_0", pause: async () => {} }, () => answer.computer.lazy.make()),
    /Daytona could not start a sandbox computer/,
  );
  assert.equal(api.posted.length, 1, "the provider asked Daytona for one sandbox");
  const [body] = api.posted;
  assert.equal(body.networkAllowList, "192.0.2.40/32", "the sandbox reaches the relay alone");
  assert.equal("networkBlockAll" in body, false, "one network field, as Daytona takes");
  assert.equal(recordedMount(body.labels)?.kind, "archil", "the run's folder is an Archil mount");
  assert.equal(asked.length, 1, "the mount's token");
  assert.ok(!JSON.stringify(body).includes(TOKEN), "no token in what Daytona is sent");
});

test("a Daytona sandbox under registries: hosted (no relay) holds its folder synced and Daytona holds it to the registries; with its Archil relay it mounts Archil and is under none, held to the relay alone", async (t) => {
  const { store } = await storeOn(t);
  for (const [relay, folderKind] of [[false, "sync"], [true, "archil"]]) {
    const keys = { DAYTONA_API_KEY: "fake-test-key", AGENTRUN_DAYTONA_SNAPSHOT: SNAPSHOT, ...(relay ? { DAYTONA_ARCHIL_EGRESS: EGRESS } : {}) };
    const api = daytonaRecorder();
    const { workspace, asked } = folder();
    // The claim makes no sandbox: it starts at the run's first tool call that uses it, made here as that call makes it.
    const answer = await computerForClaim({ runId: RUN, epoch: 1, network: "registries", computer: { kind: "sandbox", provider: "daytona" } }, store, {
      mode: 2, kinds: KINDS, sealKey: undefined, keyOf: async (name) => keys[name],
      providers: { daytona: async (options) => new DaytonaProvider({ ...options, apiUrl: "https://api.daytona.test/api", daemonPath: DAEMON_PATH, fetch: api.fetch, connect: "exec" }) },
      spec: computerSpecOf({ AGENTRUN_DAYTONA_SNAPSHOT: SNAPSHOT }),
      workspace, check: { readBackOf, epoch: 1 }, log: () => {},
    });
    assert.equal(api.posted.length, 0, `relay ${relay}: the claim asked Daytona for no sandbox`);
    await assert.rejects(
      bookedIn({ call: "toolu_0", pause: async () => {} }, () => answer.computer.lazy.make()),
      /Daytona could not start a sandbox computer/,
    );
    assert.equal(api.posted.length, 1, "the provider asked Daytona for one sandbox");
    const [body] = api.posted;
    assert.equal(recordedMount(body.labels)?.kind, folderKind, `relay ${relay}: the run's folder`);
    if (relay) {
      assert.equal(body.networkAllowList, "192.0.2.40/32", "under none: the relay alone");
      assert.equal("domainAllowList" in body, false);
      assert.equal(asked.length, 1, "the mount's token");
    } else {
      assert.equal(body.domainAllowList, REGISTRY_HOSTS.join(","), "Daytona holds the sandbox to the registries");
      assert.equal("networkBlockAll" in body, false, "one network field, as Daytona takes");
      assert.equal(asked.length, 0, "no mount token for a synced folder");
    }
  }
});
