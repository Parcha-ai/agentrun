// The claim's resolver (serve/src/workspace/resolve-computer.ts resolveComputer): an agent's computer setting
// {kind, provider} in a mode, read against the computer module's kind registry, gives how to start the computer, whether
// it holds the run's folder (a bind, an Archil mount or a synced folder) and which ports it fills, or a refusal in words
// that name the setting. Mode 1 refuses a sandbox that is not Docker, Mode 2 refuses Docker's and takes a synced folder
// where a provider takes no Archil mount (Daytona's); a desktop, a phone and a browser are allowed in both, holding the
// folder only where the provider takes the mode's. A provider whose keys are not saved is refused. The kind registry here is
// a stand-in in the agreed shape (workspace-kinds-fixture.mjs); every computer is a loopback fake. Where the run's shell
// is, read off the setting (runShellOf), is what the claim's runHands gives over the computer started, for every kind.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { mountsOf, readBackOf } from "@parcha/agentrun-computer";
import { computerToolsFor } from "@parcha/agentrun-kernel/kernel";
import { localWorkspace, resolveComputer, runShellOf, runTools } from "../dist/workspace/index.js";
import { withPaired } from "../dist/workspace/attached-computers.js";
import { runHands } from "../dist/workspace/run-tools.js";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { GPU_ARCHIL_KINDS, KINDS, PROVIDERS } from "./workspace-kinds-fixture.mjs";

/** A kind's computer tools, as the kernel registry lists them for its provider's groups (the desktop's and the phone's
 *  are the same tools). */
const kindTools = (kind) => computerToolsFor(KIND_REGISTRY.PROVIDERS.flatMap((one) => one.capabilities).find((one) => one.kind === (kind === "phone" ? "android" : kind)).groups);

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function scratch() {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-resolve-")));
  dirs.push(dir);
  const root = join(dir, "work");
  mkdirSync(root);
  return root;
}

const SAVED = { daytona: { DAYTONA_API_KEY: "dk" }, modal: { MODAL_TOKEN_ID: "mi", MODAL_TOKEN_SECRET: "ms", UNRELATED: "x" }, e2b: { E2B_API_KEY: "ek" }, orgo: { ORGO_API_KEY: "ok", ORGO_WORKSPACE_ID: "ws-1" }, "phone-harness": { PHONE_HARNESS_API_KEY: "pk" }, browserbase: { BROWSERBASE_API_KEY: "bk", BROWSERBASE_PROJECT_ID: "bp" } };
/** The claim's side: the saved keys by provider, and a launch that makes a loopback fake of the kind asked. */
function claim(root, saved = SAVED) {
  const launched = [];
  return {
    launched,
    keysOf: async (id) => saved[id] ?? {},
    launch: async (entry, spec) => {
      launched.push([entry.id, spec]);
      if (spec.kind === "browser") return { id: "browserbase", groups: ["cdp"], browser: { provider: "browserbase", maxLifetimeS: 600, open: async () => "b1", find: async () => [], cdp: async () => ({ url: "wss://connect.browserbase.test/b1?signingKey=SECRET" }), close: async () => {} }, release: async () => void launched.push(["released", "b1"]) };
      const computer = fakeComputer(root);
      const kind = spec.kind === "phone" ? "android" : spec.kind === "desktop" ? "desktop" : "linux";
      const groups = entry.capabilities.find((one) => one.kind === kind).groups;
      const hello = { protocol: "0.2", version: "0", os: kind === "android" ? "android" : "linux", kind, arch: "amd64", groups };
      return { id: computer.id, client: computer.client, readBack: () => computer.readBack(), groups, hello, release: async () => void launched.push(["released", computer.id]) };
    },
  };
}
/** Resolved against the registry, whose remote sandboxes mount from Archil (each descriptor's own mounts). */
const resolve = (setting, mode, root = scratch(), saved, kinds = KINDS) => resolveComputer(setting, mode, kinds, claim(root, saved));
const KIND_REGISTRY = KINDS;
/** A setting resolved as the run's folder kind it holds, or its refusal. */
const folderOf = (resolved) => ("refused" in resolved ? resolved : { folder: resolved.folder });
/** Mode 2's Daytona sandbox, with GPUs or without: it takes no Archil mount, so it holds a synced folder. */
const SYNCED = { folder: "sync" };
/** A setting resolved as its kind, provider, whether it holds the run's folder, and its ports, or its refusal. */
const shape =(resolved) =>("refused" in resolved ? resolved : { kind: resolved.kind, provider: resolved.provider, mounts: resolved.folder !== undefined, ports: resolved.ports });

test("no setting is the server's default: in Mode 1 Docker's sandbox where Docker answers here, else no computer; in Mode 2 no computer", async () => {
  const answering = (ids) => ({ ...claim(scratch()), answers: async (id) => ids.includes(id) });
  const defaulted = await resolveComputer(undefined, 1, KINDS, answering(["docker"]));
  assert.deepEqual(shape(defaulted), { kind: "sandbox", provider: "docker", mounts: true, ports: ["files", "exec", "processes"] });
  assert.deepEqual(shape(await resolveComputer(undefined, 1, KINDS, answering([]))), { kind: "none", provider: null, mounts: false, ports: [] });
  assert.deepEqual(shape(await resolveComputer(undefined, 2, KINDS, answering(["docker"]))), { kind: "none", provider: null, mounts: false, ports: [] });
});

test("kind none is no computer: nothing to start, nothing mounted", async () => {
  const none = await resolve({ kind: "none" }, 1);
  assert.deepEqual(shape(none), { kind: "none", provider: null, mounts: false, ports: [] });
  const started = await none.start({ workspace: localWorkspace(scratch()), check: { readBackOf } });
  assert.equal(started.computer, undefined);
  await started.release();
});

test("Mode 1: a sandbox only on Docker, mounted; a desktop, a phone and a browser on any provider, mounted only where the provider binds", async () => {
  assert.deepEqual(shape(await resolve({ kind: "sandbox", provider: "docker" }, 1)), { kind: "sandbox", provider: "docker", mounts: true, ports: ["files", "exec", "processes"] });
  assert.deepEqual(shape(await resolve({ kind: "sandbox", provider: "daytona" }, 1)), {
    refused: "Mode 1 runs a sandbox only on Docker: a Daytona sandbox can't reach the run's folder on this machine. Pick Docker for this agent's computer in Settings → Computers, or another kind of computer.",
  });
  assert.deepEqual(shape(await resolve({ kind: "desktop", provider: "docker" }, 1)), { kind: "desktop", provider: "docker", mounts: true, ports: ["files", "exec", "processes", "screen", "input"] });
  assert.deepEqual(shape(await resolve({ kind: "desktop", provider: "e2b" }, 1)), { kind: "desktop", provider: "e2b", mounts: false, ports: ["screen", "input"] });
  assert.deepEqual(shape(await resolve({ kind: "phone", provider: "phone-harness" }, 1)), { kind: "phone", provider: "phone-harness", mounts: false, ports: ["phone"] });
  assert.deepEqual(shape(await resolve({ kind: "browser", provider: "browserbase" }, 1)), { kind: "browser", provider: "browserbase", mounts: false, ports: ["browser"] });
});

test("Mode 2: Docker's sandbox is refused; a remote sandbox mounts from Archil, or holds a synced folder where it takes no Archil mount; a desktop holds it only where its provider takes it and has files and exec", async () => {
  assert.deepEqual(shape(await resolve({ kind: "sandbox", provider: "docker" }, 2)), {
    refused: "Mode 2 keeps workspaces on Archil; a local Docker computer can't mount them. Pick a remote sandbox for this agent's computer in Settings → Computers, or no computer.",
  });
  assert.deepEqual(shape(await resolve({ kind: "sandbox", provider: "modal" }, 2)), { kind: "sandbox", provider: "modal", mounts: true, ports: ["files", "exec", "processes"] });
  assert.deepEqual(folderOf(await resolve({ kind: "sandbox", provider: "modal" }, 2)), { folder: "archil" });
  assert.deepEqual(folderOf(await resolve({ kind: "sandbox", provider: "daytona" }, 2)), SYNCED, "Daytona takes no Archil mount");
  assert.equal((await resolve({ kind: "desktop", provider: "docker" }, 2)).folder, undefined, "Docker binds a folder of this machine, and Mode 2's is on Archil");
  assert.equal((await resolve({ kind: "desktop", provider: "e2b" }, 2)).folder, "archil");
  assert.deepEqual(shape(await resolve({ kind: "desktop", provider: "orgo" }, 2)), { kind: "desktop", provider: "orgo", mounts: false, ports: ["screen", "input"] });
});

test("the module's own table takes archil mounts on Modal and E2B, not Daytona: Mode 2 mounts a Modal or E2B sandbox and an E2B desktop, and syncs a Daytona sandbox", async () => {
  for (const provider of ["modal", "e2b"]) assert.deepEqual(shape(await resolve({ kind: "sandbox", provider }, 2, scratch(), SAVED, KINDS)), { kind: "sandbox", provider, mounts: true, ports: ["files", "exec", "processes"] });
  assert.deepEqual(folderOf(await resolve({ kind: "sandbox", provider: "daytona" }, 2, scratch(), SAVED, KINDS)), SYNCED);
  assert.equal((await resolve({ kind: "desktop", provider: "e2b" }, 2, scratch(), SAVED, KINDS)).folder, "archil");
});

test("a setting the registry does not give is refused in words that name the setting, the registry's own reasons in them", async () => {
  assert.deepEqual(await resolve({ kind: "laptop", provider: "docker" }, 1), { refused: "This agent's computer: \"laptop\" is not a setting kind: none, sandbox, desktop, phone, browser, embedded. Set it in Settings → Computers." });
  assert.deepEqual(await resolve({ kind: "desktop" }, 1), { refused: "A desktop computer needs a provider: pick one of Docker, Daytona, Modal, E2B, Agent37, Cloudflare, Fly Machines, Orgo, boxd, Groundbox for this agent's computer in Settings → Computers." });
  assert.deepEqual(await resolve({ kind: "desktop", provider: "morph" }, 2), {
    refused: "Morph gives no desktop computer: kind desktop is a desktop machine, not a linux one; kind desktop needs groups screen, input.pointer, input.keys, which the provider does not declare. Pick one of Docker, Daytona, Modal, E2B, Agent37, Cloudflare, Fly Machines, Orgo, boxd, Groundbox for this agent's computer in Settings → Computers.",
  });
  // A kind the provider's descriptor refuses with its own reason (unserved) is refused in that reason, never the generic one.
  const why = "its window manager can't start there";
  const unserved = { ...KINDS, PROVIDERS: KINDS.PROVIDERS.map((one) => (one.id === "morph" ? { ...one, unserved: { desktop: why } } : one)) };
  for (const mode of [1, 2]) {
    assert.deepEqual(await resolve({ kind: "desktop", provider: "morph" }, mode, scratch(), undefined, unserved), {
      refused: `Morph gives no desktop computer: ${why}. Pick one of Docker, Daytona, Modal, E2B, Agent37, Cloudflare, Fly Machines, Orgo, boxd, Groundbox for this agent's computer in Settings → Computers.`,
    });
  }
  // The browser that reaches the hosts of a list alone, as the registry ships it: a setting can give it no list, so its key
  // saved, its region named and its capabilities serving the kind change nothing.
  for (const mode of [1, 2]) {
    const { refused } = await resolve({ kind: "browser", provider: "archil-browser" }, mode, scratch(), { "archil-browser": { ARCHIL_API_KEY: "ak" } }, KIND_REGISTRY);
    assert.match(refused, /^Archil browser gives no browser computer: it reaches the hosts of a list alone, and no setting gives it one\. Pick one of /);
    assert.doesNotMatch(refused, /Pick one of .*Archil browser/, "nor is it named as one to pick");
  }
  assert.deepEqual(await resolve({ kind: "phone", provider: "nokia" }, 2), { refused: "\"nokia\" is no computer provider this server knows: pick one of Phone harness for this agent's computer in Settings → Computers." });
});

test("a provider whose required keys are not saved is refused at the claim, naming the keys and Settings → Computers; an optional key may be absent", async () => {
  assert.deepEqual(await resolve({ kind: "sandbox", provider: "modal" }, 2, scratch(), {}), { refused: "Modal needs its keys MODAL_TOKEN_ID, MODAL_TOKEN_SECRET saved: add them in Settings → Computers." });
  assert.deepEqual(await resolve({ kind: "desktop", provider: "e2b" }, 2, scratch(), {}), { refused: "E2B needs its key E2B_API_KEY saved: add it in Settings → Computers." });
  assert.deepEqual(await resolve({ kind: "browser", provider: "browserbase" }, 2, scratch(), { browserbase: { BROWSERBASE_API_KEY: "bk", BROWSERBASE_PROJECT_ID: "" } }), { refused: "Browserbase needs its key BROWSERBASE_PROJECT_ID saved: add it in Settings → Computers." });
  assert.deepEqual(await resolve({ kind: "browser", provider: "browserbase" }, 2, scratch(), {}), { refused: "Browserbase needs its keys BROWSERBASE_API_KEY, BROWSERBASE_PROJECT_ID saved: add them in Settings → Computers." });
  assert.equal("refused" in (await resolve({ kind: "desktop", provider: "orgo" }, 2, scratch(), { orgo: { ORGO_API_KEY: "ok" } })), false, "ORGO_WORKSPACE_ID is optional");
});

test("a provider whose required setting the server names no value for is refused at the claim, naming the setting; named, it is taken", async () => {
  const regioned = { ...KINDS, PROVIDERS: KINDS.PROVIDERS.map((one) => (one.id === "orgo" ? { ...one, settings: [{ name: "orgoRegion", option: "region", required: true }] } : one)) };
  const saved = { orgo: { ORGO_API_KEY: "ok" } };
  const setting = { kind: "desktop", provider: "orgo" };
  const refused = { refused: "Orgo needs its orgoRegion setting, and this server names none: pick another provider for this agent's computer in Settings → Computers." };
  assert.deepEqual(await resolveComputer(setting, 2, regioned, claim(scratch(), saved)), refused);
  assert.deepEqual(await resolveComputer(setting, 2, regioned, { ...claim(scratch(), saved), settings: { orgoRegion: "  " } }), refused, "a blank value names none");
  const named = await resolveComputer(setting, 2, regioned, { ...claim(scratch(), saved), settings: { orgoRegion: "eu-1" } });
  assert.equal("refused" in named, false, JSON.stringify(named));
});

test("start: a mounted desktop launches with the run's folder as its mount and only its declared keys, and runTools gives the shell, the background tools and the desktop's", async () => {
  const root = scratch();
  const side = claim(root);
  const resolved = await resolveComputer({ kind: "desktop", provider: "docker" }, 1, KIND_REGISTRY, side);
  const started = await resolved.start({ workspace: localWorkspace(root), check: { readBackOf } });
  const desktopOf = (id) => KIND_REGISTRY.PROVIDERS.find((one) => one.id === id).capabilities.find((one) => one.kind === "desktop");
  assert.deepEqual(side.launched, [["docker", { kind: "desktop", keys: {}, configuration: desktopOf("docker"), mount: { kind: "bind", path: root } }]]);
  const run = await runTools(localWorkspace(root), started.computer, { mode: 1, context: ctx });
  assert.deepEqual(run.registry.list().map((def) => def.name), ["read", "write", "edit", "bash", "bash_background", "bash_output", "bash_input", "bash_signal", "bash_list", ...kindTools("desktop")]);
  await started.release();
  assert.deepEqual(side.launched.at(-1), ["released", "fake-1"]);
  // A remote sandbox gets its declared keys and nothing else saved beside them.
  const modal = claim(root);
  await (await resolveComputer({ kind: "sandbox", provider: "modal" }, 2, KIND_REGISTRY, modal)).start({ workspace: localWorkspace(root), check: { readBackOf } });
  assert.deepEqual(modal.launched[0][1].keys, { MODAL_TOKEN_ID: "mi", MODAL_TOKEN_SECRET: "ms" });
});

test("start: a desktop whose agent has exec off still holds the run's folder where its provider mounts it, launched with it as its mount, and runTools mounts it while the agent gets no shell, no background tools and no exec on its card; a provider that mounts none holds none", async () => {
  const root = scratch();
  const side = claim(root);
  const resolved = await resolveComputer({ kind: "desktop", provider: "docker", exec: false }, 1, KIND_REGISTRY, side);
  assert.deepEqual(shape(resolved), { kind: "desktop", provider: "docker", mounts: true, ports: ["files", "exec", "processes", "screen", "input"] });
  const started = await resolved.start({ workspace: localWorkspace(root), check: { readBackOf } });
  assert.equal(side.launched[0][1].mount?.kind, "bind", "launched with the run's folder as its mount");
  assert.ok(started.computer.check, "the run's desktop carries the mount check");
  const run = await runTools(localWorkspace(root), started.computer, { mode: 1, context: ctx });
  assert.equal(run.apart, undefined, "the run's folder is mounted in the desktop");
  assert.equal(run.shell, "none");
  assert.deepEqual(run.registry.list().map((def) => def.name), ["read", "write", "edit", ...run.kindTools], "the file tools and the desktop's, no bash family");
  assert.ok(!run.hands.computer.groups.includes("exec") && !run.hands.computer.groups.includes("processes"), "the agent's card has no exec or processes");
  await run.end();
  await started.release();
  for (const [setting, mode] of [[{ kind: "desktop", provider: "e2b" }, 2], [{ kind: "desktop", provider: "orgo" }, 2]]) {
    assert.deepEqual(folderOf(await resolve({ ...setting, exec: false }, mode)), folderOf(await resolve(setting, mode)), `${setting.provider}: exec off holds the folder its provider does`);
  }
});

test("a computer kept between runs never holds a run's folder, exec off or on: where a desktop's provider both keeps one and mounts the folder, persistent is refused, so a later run never finds an earlier run's folder in it", async () => {
  // Docker's desktop as if it kept a computer for its agent: it mounts each run's folder too.
  const KEEPING = { ...KINDS, PROVIDERS: KINDS.PROVIDERS.map((one) => (one.id === "docker" ? { ...one, capabilities: one.capabilities.map((c) => (c.kind === "desktop" ? { ...c, persistence: { keepsState: true, resume: true } } : c)) } : one)) };
  for (const exec of [undefined, false]) {
    const setting = { kind: "desktop", provider: "docker", persistent: true, ...(exec === false ? { exec } : {}) };
    assert.deepEqual(await resolve(setting, 1, scratch(), SAVED, KEEPING), { refused: "A Docker desktop mounts each run's folder, so it can't be kept between runs: turn persistent off for this agent's computer in Settings → Computers." }, `exec ${exec === false ? "off" : "on"}`);
  }
  assert.equal("refused" in (await resolve({ kind: "desktop", provider: "docker", exec: false }, 1, scratch(), SAVED, KEEPING)), false, "not persistent: it runs, mounted");
});

test("the run's folder comes from the provider and the kind registry alone: a setting that claims exec, a folder, a mount or a check holds what its provider gives, launched with the run's own folder or none", async () => {
  const elsewhere = scratch();
  const CLAIMS = { exec: true, folder: "bind", mount: { kind: "bind", path: elsewhere }, check: { readBackOf }, groups: ["files", "exec", "processes"] };
  // Orgo mounts none: a setting that claims one still holds none, starts with no mount and no check, and runs apart.
  for (const mode of [1, 2]) {
    const root = scratch();
    const side = claim(root);
    const resolved = await resolveComputer({ kind: "desktop", provider: "orgo", ...CLAIMS }, mode, KIND_REGISTRY, side);
    assert.deepEqual(shape(resolved), shape(await resolve({ kind: "desktop", provider: "orgo" }, mode)), `Mode ${mode}: as Orgo's desktop with no claims`);
    assert.equal(resolved.folder, undefined, `Mode ${mode}: Orgo holds no folder`);
    const started = await resolved.start({ workspace: localWorkspace(root), check: { readBackOf } });
    assert.equal("mount" in side.launched[0][1], false, `Mode ${mode}: launched with no mount`);
    assert.equal(started.computer.check, undefined, `Mode ${mode}: no mount check`);
    const run = await runTools(localWorkspace(root), started.computer, { mode, context: ctx });
    assert.equal(run.apart?.kind, "desktop", `Mode ${mode}: the desktop's /workspace is its own disk`);
    await run.end();
    await started.release();
  }
  // Docker binds the run's folder: a setting that names another folder or another kind is launched with the run's own.
  const root = scratch();
  const side = claim(root);
  const docker = await resolveComputer({ kind: "desktop", provider: "docker", ...CLAIMS, exec: false, folder: "archil" }, 1, KIND_REGISTRY, side);
  assert.equal(docker.folder, "bind");
  await (await docker.start({ workspace: localWorkspace(root), check: { readBackOf } })).release();
  assert.deepEqual(side.launched[0][1].mount, { kind: "bind", path: root }, "the run's own folder, never the setting's");
  // Mode 2: each remote desktop holds the folder kind its provider takes, whatever the setting names.
  for (const provider of ["daytona", "e2b", "modal"]) {
    assert.deepEqual(folderOf(await resolve({ kind: "desktop", provider, ...CLAIMS, exec: false }, 2)), folderOf(await resolve({ kind: "desktop", provider }, 2)), provider);
  }
});

test("a sandbox's named volumes go to the launch where its configuration mounts them; a provider that mounts none is refused in words", async () => {
  const side = claim(scratch(), SAVED);
  const got = await resolveComputer({ kind: "sandbox", provider: "modal", volumes: { "/data": "cache-1" } }, 2, KINDS, side);
  assert.equal(got.refused, undefined, JSON.stringify(got));
  await (await got.start({ workspace: localWorkspace(scratch()), check: { readBackOf } })).release();
  assert.deepEqual(side.launched[0][1].volumes, { "/data": "cache-1" });
  assert.match((await resolve({ kind: "sandbox", provider: "e2b", volumes: { "/data": "cache-1" } }, 2, scratch(), SAVED)).refused, /^An E2B sandbox mounts no named volumes: /);
});

test("a sandbox's GPUs: held to its provider's declared GPUs with the mode's folder as their mount, in checkGpu's words, and handed to the launch", async () => {
  const pick = "Change the GPUs or the provider for this agent's computer in Settings → Computers.";
  assert.deepEqual(await resolve({ kind: "sandbox", provider: "modal", gpu: { type: "V100", count: 1 } }, 2, scratch(), SAVED, GPU_ARCHIL_KINDS), {
    refused: `A Modal sandbox can't have this agent's GPUs: gpu.type "V100" is not one this provider offers: T4, L4, A10, L40S, A100, A100-40GB, A100-80GB, RTX-PRO-6000, H100, H200, B200, B300. ${pick}`,
  });
  // No GPU computer mounts Mode 2's Archil folder yet (no FUSE): Modal's and Daytona's hold a synced folder instead.
  assert.deepEqual(folderOf(await resolve({ kind: "sandbox", provider: "modal", gpu: { type: "T4", count: 1 } }, 2, scratch(), SAVED, KINDS)), SYNCED);
  assert.deepEqual(folderOf(await resolve({ kind: "sandbox", provider: "daytona", gpu: { type: "H100", count: 1 } }, 2, scratch(), SAVED, KINDS)), SYNCED);
  assert.deepEqual(folderOf(await resolve({ kind: "sandbox", provider: "modal", gpu: { type: "H100", count: 8 } }, 2, scratch(), SAVED, KINDS)), SYNCED, "Modal gives up to eight");
  // Daytona gives one H100 a computer: another type, or more than one, is refused.
  assert.match((await resolve({ kind: "sandbox", provider: "daytona", gpu: { type: "T4", count: 1 } }, 2, scratch(), SAVED, KINDS)).refused, /^A Daytona sandbox can't have this agent's GPUs: gpu\.type "T4" is not one this provider offers/);
  assert.match((await resolve({ kind: "sandbox", provider: "daytona", gpu: { type: "H100", count: 2 } }, 2, scratch(), SAVED, KINDS)).refused, /^A Daytona sandbox can't have this agent's GPUs: /);
  // A GPU computer that takes none of the provider's folders is refused in words that say why and what to use instead,
  // the provider's own reason from its descriptor.
  const NO_GPU_FOLDER = { ...KINDS, PROVIDERS: KINDS.PROVIDERS.map((one) => (one.id === "modal" ? { ...one, capabilities: one.capabilities.map((c) => (c.gpu ? { ...c, gpu: { ...c.gpu, mounts: [] } } : c)) } : one)) };
  assert.deepEqual(await resolve({ kind: "sandbox", provider: "modal", gpu: { type: "T4", count: 1 } }, 2, scratch(), SAVED, NO_GPU_FOLDER), {
    refused: "A Modal GPU computer can't mount this run's folder yet: Archil's FUSE mount isn't proven on Modal's gVisor runtime (#2279). Use a GPU computer from the library, or this sandbox without a GPU.",
  });
  assert.match((await resolve({ kind: "sandbox", provider: "docker", gpu: { type: "T4", count: 1 } }, 1, scratch(), SAVED, KINDS)).refused, /^A Docker sandbox can't have this agent's GPUs: this provider offers no GPU/);
  const root = scratch();
  const side = claim(root);
  // A GPU computer that takes the Archil mount is handed its GPU.
  const resolved = await resolveComputer({ kind: "sandbox", provider: "modal", gpu: { type: "H100", count: 1 } }, 2, GPU_ARCHIL_KINDS, side);
  assert.deepEqual(shape(resolved), { kind: "sandbox", provider: "modal", mounts: true, ports: ["files", "exec", "processes"] });
  await resolved.start({ workspace: localWorkspace(root), check: { readBackOf } });
  assert.deepEqual(side.launched[0][1].gpu, { type: "H100", count: 1 });
  const plain = claim(root);
  await (await resolveComputer({ kind: "sandbox", provider: "modal" }, 2, KINDS, plain)).start({ workspace: localWorkspace(root), check: { readBackOf } });
  assert.equal("gpu" in plain.launched[0][1], false, "no GPUs asked, none handed");
});

test("a sandbox's size (cpus, memory_mb): held to its provider's sizes in their words, and handed to the launch as its fit; none asked, none handed", async () => {
  const pick = "Change the size or the provider for this agent's computer in Settings → Computers.";
  assert.deepEqual(await resolve({ kind: "sandbox", provider: "e2b", cpus: 1 }, 2, scratch(), SAVED, KINDS), {
    refused: `An E2B sandbox can't have this agent's size: E2B gives each computer the size it makes: an E2B sandbox has the size its template was built with, and its create takes no other. ${pick}`,
  });
  assert.match((await resolve({ kind: "sandbox", provider: "docker", cpus: 2 }, 1, scratch(), SAVED, KINDS)).refused, /^A Docker sandbox can't have this agent's size: Docker gives each computer the size it makes: .*AGENTRUN_BOX_CPUS/);
  assert.deepEqual(await resolve({ kind: "sandbox", provider: "daytona", cpus: 2 }, 2, scratch(), SAVED, KINDS), {
    refused: 'A Daytona sandbox of this agent\'s size is its daytona-medium type, which starts from its own image: set image "daytona-medium", or change the size, for this agent\'s computer in Settings → Computers.',
  });
  const root = scratch();
  const side = claim(root);
  await (await resolveComputer({ kind: "sandbox", provider: "modal", cpus: 8, memory_mb: 16384 }, 2, KINDS, side)).start({ workspace: localWorkspace(root), check: { readBackOf } });
  assert.deepEqual(side.launched[0][1].size, { cpus: 8, memoryMb: 16384 }, "a range gives the size asked");
  const fixed = claim(root);
  await (await resolveComputer({ kind: "sandbox", provider: "modal", cpus: 0.1 }, 2, KINDS, fixed)).start({ workspace: localWorkspace(root), check: { readBackOf } });
  assert.deepEqual(fixed.launched[0][1].size, { cpus: 0.25 }, "raised to the least the range gives");
  const plain = claim(root);
  await (await resolveComputer({ kind: "sandbox", provider: "modal" }, 2, KINDS, plain)).start({ workspace: localWorkspace(root), check: { readBackOf } });
  assert.equal("size" in plain.launched[0][1], false, "no size asked, none handed");
});

test("an agent's size is fitted to the configuration its image and GPUs select, as the router fits it: a bigger exact type, or a GPU's own size, holds a smaller ask", async () => {
  const held = (setting) => resolveComputer(setting, 2, KINDS, claim(scratch()), { noFolder: true });
  const large = await held({ kind: "sandbox", provider: "daytona", image: "daytona-large", cpus: 2 });
  assert.equal(large.refused, undefined, JSON.stringify(large.refused));
  const h100 = await held({ kind: "sandbox", provider: "daytona", gpu: { type: "H100", count: 1 }, cpus: 8 });
  assert.equal(h100.refused, undefined, JSON.stringify(h100.refused));
  assert.match((await held({ kind: "sandbox", provider: "daytona", gpu: { type: "H100", count: 1 }, cpus: 32 })).refused ?? "", /^A Daytona sandbox can't have this agent's size: Daytona gives no computer of 32 CPUs or more: its sizes are 1xH100 \(16 CPUs, 100 GB, 400 GB disk\)/);
  assert.match((await held({ kind: "sandbox", provider: "daytona", image: "daytona-small", cpus: 2 })).refused ?? "", /^A Daytona sandbox can't have this agent's size: Daytona's sandbox image "daytona-small" is its "daytona-small" type, which is not the size asked/);
});

test("noFolder (a computer held with no agent): no run's folder in either mode on any provider, Docker included; a vendor's sandbox resolves in Mode 1, Docker's in Mode 2; its GPUs are checked for themselves alone; its start mints no mount and launches with none", async () => {
  const held = (setting, mode, kinds = KINDS, saved = SAVED) => resolveComputer(setting, mode, kinds, claim(scratch(), saved), { noFolder: true });
  const SANDBOX = { mounts: false, ports: ["files", "exec", "processes"] };
  for (const provider of ["e2b", "modal", "daytona"]) {
    assert.deepEqual(shape(await held({ kind: "sandbox", provider }, 1)), { kind: "sandbox", provider, ...SANDBOX }, `${provider} in Mode 1`);
    assert.match((await resolve({ kind: "sandbox", provider }, 1)).refused, /^Mode 1 runs a sandbox only on Docker: /, `${provider}: an agent's run keeps the folder rule`);
  }
  for (const provider of ["modal", "daytona"]) assert.deepEqual(shape(await held({ kind: "sandbox", provider }, 2)), { kind: "sandbox", provider, ...SANDBOX }, `${provider} in Mode 2: no Archil mount, no synced folder`);
  assert.deepEqual(shape(await held({ kind: "sandbox", provider: "docker" }, 2)), { kind: "sandbox", provider: "docker", ...SANDBOX }, "Docker in Mode 2");
  assert.deepEqual(shape(await held({ kind: "sandbox", provider: "docker" }, 1)), { kind: "sandbox", provider: "docker", ...SANDBOX }, "Docker in Mode 1 binds nothing");
  assert.deepEqual(shape(await held({ kind: "desktop", provider: "docker" }, 1)), { kind: "desktop", provider: "docker", mounts: false, ports: ["screen", "input"] }, "a desktop holds none either");
  // Its keys are still the provider's own to have.
  assert.deepEqual(await held({ kind: "sandbox", provider: "modal" }, 1, KINDS, {}), { refused: "Modal needs its keys MODAL_TOKEN_ID, MODAL_TOKEN_SECRET saved: add them in Settings → Computers." });

  // GPUs: the GPU itself, in checkGpu's words; never the folder's mount (a GPU computer that takes no folder is fine).
  const pick = "Change the GPUs or the provider for this agent's computer in Settings → Computers.";
  assert.deepEqual(shape(await held({ kind: "sandbox", provider: "modal", gpu: { type: "H100", count: 1 } }, 1)), { kind: "sandbox", provider: "modal", ...SANDBOX }, "a Modal H100 in Mode 1");
  assert.deepEqual(shape(await held({ kind: "sandbox", provider: "daytona", gpu: { type: "H100", count: 1 } }, 1)), { kind: "sandbox", provider: "daytona", ...SANDBOX });
  assert.deepEqual(await held({ kind: "sandbox", provider: "modal", gpu: { type: "V100", count: 1 } }, 1), {
    refused: `A Modal sandbox can't have this agent's GPUs: gpu.type "V100" is not one this provider offers: T4, L4, A10, L40S, A100, A100-40GB, A100-80GB, RTX-PRO-6000, H100, H200, B200, B300. ${pick}`,
  });
  assert.match((await held({ kind: "sandbox", provider: "daytona", gpu: { type: "H100", count: 2 } }, 1)).refused, /^A Daytona sandbox can't have this agent's GPUs: /);
  assert.match((await held({ kind: "sandbox", provider: "docker", gpu: { type: "T4", count: 1 } }, 2)).refused, /^A Docker sandbox can't have this agent's GPUs: this provider offers no GPU/);
  const NO_GPU_FOLDER = { ...KINDS, PROVIDERS: KINDS.PROVIDERS.map((one) => (one.id === "modal" ? { ...one, capabilities: one.capabilities.map((c) => (c.gpu ? { ...c, gpu: { ...c.gpu, mounts: [] } } : c)) } : one)) };
  assert.match((await resolve({ kind: "sandbox", provider: "modal", gpu: { type: "T4", count: 1 } }, 2, scratch(), SAVED, NO_GPU_FOLDER)).refused, /^A Modal GPU computer can't mount this run's folder/, "an agent's run is told its GPU computer can't take the folder");
  assert.deepEqual(shape(await held({ kind: "sandbox", provider: "modal", gpu: { type: "T4", count: 1 } }, 2, NO_GPU_FOLDER)), { kind: "sandbox", provider: "modal", ...SANDBOX }, "a held one takes none");

  // The start: no mount spec minted, none launched with, its GPUs handed on; Docker's too. Asked to start later (lazy),
  // it is made now all the same: no folder waits for its first call. The run's tools over it attach nothing, give no
  // shell, and write nothing in the run's folder.
  for (const [setting, mode] of [[{ kind: "sandbox", provider: "modal", gpu: { type: "H100", count: 1 } }, 1], [{ kind: "sandbox", provider: "docker" }, 2], [{ kind: "sandbox", provider: "docker" }, 1]]) {
    const root = scratch();
    const minted = [];
    const local = localWorkspace(root);
    const refusing = new Proxy(local, { get: (target, key) => {
      if (key === "mountSpec") minted.push("mountSpec");
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const side = claim(scratch());
    const resolved = await resolveComputer(setting, mode, KINDS, side, { noFolder: true });
    const started = await resolved.start({ workspace: refusing, check: { readBackOf }, lazy: true });
    assert.deepEqual(minted, [], `${setting.provider} in Mode ${mode}: no mount minted at the start`);
    assert.equal("mount" in side.launched[0][1], false, `${setting.provider} in Mode ${mode}: launched with no mount`);
    assert.equal("lazy" in side.launched[0][1], false, "made now");
    assert.equal(started.computer.kind, "sandbox");
    assert.equal(started.computer.check, undefined, "no mount check");
    if (setting.gpu) assert.deepEqual(side.launched[0][1].gpu, setting.gpu);
    const run = await runTools(local, started.computer, { mode: 1, context: ctx, agentless: true });
    assert.equal(run.shell, "none", "no shell");
    assert.deepEqual(run.registry.list().map((def) => def.name), ["read", "write", "edit"], "no bash family");
    await run.end();
    assert.deepEqual(readdirSync(root), [], "nothing written in the run's folder");
    await started.release();
  }
  // A desktop and a phone held with no agent: no mount, and the run's tools write nothing in the run's folder either (no
  // scratch folder), in either mode; Docker's desktop, which mounts the folder for an agent, too.
  for (const [setting, mode] of [[{ kind: "desktop", provider: "docker" }, 1], [{ kind: "desktop", provider: "e2b" }, 2], [{ kind: "phone", provider: "phone-harness" }, 1], [{ kind: "phone", provider: "phone-harness" }, 2]]) {
    const root = scratch();
    const local = localWorkspace(root);
    const side = claim(scratch());
    const resolved = await resolveComputer(setting, mode, KINDS, side, { noFolder: true });
    assert.equal(resolved.folder, undefined, `${setting.kind} on ${setting.provider} in Mode ${mode}: no folder`);
    const started = await resolved.start({ workspace: local, check: { readBackOf } });
    assert.equal("mount" in side.launched[0][1], false, `${setting.kind} on ${setting.provider} in Mode ${mode}: launched with no mount`);
    const run = await runTools(local, started.computer, { mode, context: ctx, agentless: true });
    assert.equal(run.shell, "none", `${setting.kind} on ${setting.provider} in Mode ${mode}: no shell`);
    await run.end();
    assert.deepEqual(readdirSync(root), [], `${setting.kind} on ${setting.provider} in Mode ${mode}: nothing written in the run's folder`);
    await started.release();
  }
});

test("start: an unmounted desktop, a phone and a browser launch with no mount; their runs keep the runner's folder, with no shell in Mode 1 and Archil's exec in Mode 2", async () => {
  const root = scratch();
  for (const [setting, mode, tools] of [
    [{ kind: "desktop", provider: "e2b" }, 1, kindTools("desktop")],
    [{ kind: "phone", provider: "phone-harness" }, 2, ["grep", "bash", ...kindTools("phone")]],
  ]) {
    const side = claim(root);
    const started = await (await resolveComputer(setting, mode, KIND_REGISTRY, side)).start({ workspace: localWorkspace(root), check: { readBackOf } });
    assert.equal(side.launched[0][1].mount, undefined, setting.kind);
    const run = await runTools(localWorkspace(root), started.computer, { mode, context: ctx });
    assert.deepEqual(run.registry.list().map((def) => def.name), ["read", "write", "edit", ...tools], setting.kind);
  }
  const side = claim(root);
  const browser = await (await resolveComputer({ kind: "browser", provider: "browserbase" }, 1, KIND_REGISTRY, side)).start({ workspace: localWorkspace(root), check: { readBackOf } });
  assert.equal(browser.computer.kind, "browser");
  assert.equal(browser.computer.browser.provider, "browserbase", "the run's browser tool opens its sessions through the claim's provider");
  assert.deepEqual(await browser.computer.browser.cdp("b1"), { url: "wss://connect.browserbase.test/b1?signingKey=SECRET" });
  const browserbase = KIND_REGISTRY.PROVIDERS.find((one) => one.id === "browserbase").capabilities[0];
  assert.deepEqual(side.launched[0], ["browserbase", { kind: "browser", keys: { BROWSERBASE_API_KEY: "bk", BROWSERBASE_PROJECT_ID: "bp" }, configuration: browserbase }]);
});

test("start: a computer that cannot be had fails as computer_unavailable, in serve's words, the provider's on one runner log line", async () => {
  const side = { keysOf: async () => SAVED.e2b, launch: async () => { throw new Error("E2B answered 503: no capacity"); } };
  const resolved = await resolveComputer({ kind: "desktop", provider: "e2b" }, 2, KIND_REGISTRY, side);
  const lines = [];
  const tell = { runId: "run-1", log: (line) => lines.push(line) };
  await assert.rejects(resolved.start({ workspace: localWorkspace(scratch()), check: { readBackOf }, held: {}, tell }), (error) => error.code === "computer_unavailable" && error.message === "computer_unavailable: E2B could not start a desktop computer: E2B couldn't be reached. Try again, or pick another place in Settings.");
  assert.deepEqual(lines, ["run run-1 claim: down: E2B answered 503: no capacity"]);
});

test("start: a desktop launched with no hello is refused and released: its ports are filled from what it said at connect", async () => {
  const root = scratch();
  const computer = fakeComputer(root);
  const released = [];
  const side = { keysOf: async () => SAVED.e2b, launch: async () => ({ id: computer.id, client: computer.client, readBack: () => computer.readBack(), groups: ["screen"], release: async () => void released.push(computer.id) }) };
  const resolved = await resolveComputer({ kind: "desktop", provider: "e2b" }, 2, KIND_REGISTRY, side);
  await assert.rejects(resolved.start({ workspace: localWorkspace(root), check: { readBackOf } }), (error) => error.code === "computer_unavailable" && error.message === "E2B could not start a desktop computer: it gave no hello");
  assert.deepEqual(released, [computer.id]);
});

test("start: a Docker launch that fails where no daemon answers is refused in the one wording (as Settings → Computers and the run's start say); with a daemon, in serve's sentence for the launch's failure", async () => {
  const NO_DOCKER = "No Docker on this server: Render and most hosted services run none. A vendor sandbox (Modal, E2B, Agent37 or Archil) needs Archil turned on in Settings → Workspace.";
  const failing = (daemon) => ({ keysOf: async () => ({}), answers: async () => false, daemon, launch: async () => { throw new Error("cannot ask Docker its architecture (docker version): Cannot connect to the Docker daemon"); } });
  const start = async (side) => (await resolveComputer({ kind: "sandbox", provider: "docker" }, 1, KINDS, side)).start({ workspace: localWorkspace(scratch()), check: { readBackOf } });
  await assert.rejects(start(failing(async () => ({ up: false, absent: true, reason: "exit 1" }))), (error) => error.code === "computer_unavailable" && error.message === NO_DOCKER);
  // "Cannot connect to the Docker daemon", by the one text table: down.
  // A provider not reached begins with its code, as a run's end it serves as computer_unavailable, reason unreached.
  const DOWN = "computer_unavailable: Docker could not start a sandbox computer: Docker couldn't be reached. Try again, or pick another place in Settings.";
  await assert.rejects(start(failing(async () => ({ up: true }))), (error) => error.code === "computer_unavailable" && error.message === DOWN);
  await assert.rejects(start(failing(undefined)), (error) => error.message === DOWN, "no daemon check: serve's sentence for the launch's failure");
});

test("runShellOf, read off the setting, is the shell runHands gives the run over the computer started, for every kind in both modes; a refused setting has none", async () => {
  // [setting, mode, where its shell is]: a computer that mounts the folder has it; with none, Mode 2 has Archil's exec
  // ("local", bash only) and Mode 1 none at all, the folder being one of this server's own.
  const board = { kind: "embedded", provider: "cmp-abcdefghijklmnop" };
  const hello = { protocol: "0.3", version: "0.3.0", os: "esp-idf", kind: board.kind, arch: "xtensa", groups: ["wasm"] };
  const registry = withPaired(KIND_REGISTRY, [{ id: board.provider, name: "Board", hello }]);
  const table = [
    [{ kind: "none" }, 1, "none"],
    [{ kind: "none" }, 2, "local"],
    [{ kind: "sandbox", provider: "docker" }, 1, "computer"],
    [{ kind: "sandbox", provider: "modal" }, 2, "computer"],
    [{ kind: "desktop", provider: "docker" }, 1, "computer"],
    [{ kind: "desktop", provider: "e2b" }, 1, "none"],
    [{ kind: "desktop", provider: "e2b" }, 2, "computer"],
    [{ kind: "desktop", provider: "orgo" }, 2, "local"],
    [{ kind: "phone", provider: "phone-harness" }, 1, "none"],
    [{ kind: "phone", provider: "phone-harness" }, 2, "local"],
    [{ kind: "browser", provider: "browserbase" }, 1, "none"],
    [{ kind: "browser", provider: "browserbase" }, 2, "local"],
    [board, 1, "none"],
    [board, 2, "local"],
    // exec false: the agent gets no shell and starts no program, whether or not its desktop mounts the folder.
    [{ kind: "desktop", provider: "docker", exec: false }, 1, "none"],
    [{ kind: "desktop", provider: "e2b", exec: false }, 2, "none"],
    [{ kind: "desktop", provider: "orgo", exec: false }, 2, "none"],
    [{ kind: "phone", provider: "phone-harness", exec: false }, 2, "none"],
  ];
  for (const [setting, mode, shell] of table) {
    const label = `${setting.kind} ${setting.provider ?? ""} in Mode ${mode}`;
    assert.equal(runShellOf(setting, mode, registry), shell, `runShellOf: ${label}`);
    const root = scratch();
    const side = claim(root);
    if (setting.kind === "embedded") side.launch = async () => ({
      id: board.provider, hello, groups: hello.groups, client: { call: assert.fail }, release: async () => {},
    });
    const resolved = await resolveComputer(setting, mode, registry, side);
    if (setting.kind === "embedded") assert.deepEqual(shape(resolved), { ...board, mounts: false, ports: [] });
    const started = await resolved.start({ workspace: localWorkspace(root), check: { readBackOf } });
    const run = await runHands(localWorkspace(root), started.computer, { mode, context: ctx });
    if (setting.kind === "embedded") assert.deepEqual(run.kinds, ["embedded"]);
    assert.equal(run.shell, shell, `runHands: ${label}`);
    assert.equal(run.executors.bash === undefined, shell === "none", `a bash executor only with a shell: ${label}`);
    await started.release();
  }
  assert.deepEqual(new Set(table.map(([setting]) => setting.kind)), new Set(Object.keys(KIND_REGISTRY.SETTING_KINDS)), "every setting kind is in the table");
  assert.equal((await resolve({ kind: "desktop", provider: "docker", exec: false }, 1)).folder, "bind", "a desktop whose agent has no exec still holds the run's folder its provider mounts");
  for (const [setting, mode] of [[{ kind: "sandbox", provider: "daytona" }, 1], [{ kind: "sandbox", provider: "docker" }, 2], [{ kind: "laptop", provider: "docker" }, 1], [{ kind: "desktop" }, 2], [{ kind: "phone", provider: "nokia" }, 2]]) {
    assert.ok("refused" in (await resolve(setting, mode)), `${setting.kind} in Mode ${mode} is refused`);
    assert.equal(runShellOf(setting, mode, KIND_REGISTRY), "none", `a refused setting runs nothing: ${setting.kind} ${setting.provider ?? ""} in Mode ${mode}`);
  }
});

/** A provider no serve file names, with two desktop images: Linux (the default, computerd's groups) and Windows, built by
 *  create()'s os option. */
const LINUX_GROUPS = PROVIDERS.find((one) => one.id === "e2b").capabilities.find((one) => one.kind === "desktop").groups;
const ACME = { id: "acme-desk", label: "Acme Desk", kinds: ["desktop"], keys: [], mounts: [], metered: true, defaultImage: { desktop: "linux" }, capabilities: [
  { kind: "desktop", groups: LINUX_GROUPS, image: "linux", options: {} },
  { kind: "desktop", groups: ["exec", "files", "screen", "input.pointer", "input.keys"], image: "windows", options: { os: "windows" } },
] };
const IMAGED = { ...KINDS, PROVIDERS: [...KINDS.PROVIDERS, ACME] };

test("a setting's image selects the provider's configuration of that image, whose options go to the launch; none named, the kind's default", async () => {
  const root = scratch();
  for (const [image, expected] of [["windows", ACME.capabilities[1]], [undefined, ACME.capabilities[0]], ["linux", ACME.capabilities[0]]]) {
    const side = claim(root);
    const resolved = await resolveComputer({ kind: "desktop", provider: "acme-desk", ...(image ? { image } : {}) }, 1, IMAGED, side);
    assert.equal(resolved.kind, "desktop", JSON.stringify(resolved));
    await resolved.start({ workspace: localWorkspace(root), check: { readBackOf } });
    assert.deepEqual(side.launched[0], ["acme-desk", { kind: "desktop", keys: {}, configuration: expected }], String(image));
  }
  // A provider whose configurations name no image launches the one that serves the kind.
  const e2b = claim(root);
  await (await resolveComputer({ kind: "desktop", provider: "e2b" }, 1, IMAGED, e2b)).start({ workspace: localWorkspace(root), check: { readBackOf } });
  assert.deepEqual(e2b.launched[0][1].configuration, PROVIDERS.find((one) => one.id === "e2b").capabilities.find((one) => one.kind === "desktop"));
});

test("Orgo's own descriptor: linux, named or not, launches the Linux desktop; windows and macos are refused as parked, and another image as none of Orgo's, each naming linux", async () => {
  const root = scratch();
  for (const image of ["linux", undefined]) {
    const side = claim(root);
    const resolved = await resolveComputer({ kind: "desktop", provider: "orgo", ...(image ? { image } : {}) }, 1, KINDS, side);
    await resolved.start({ workspace: localWorkspace(root), check: { readBackOf } });
    const { configuration } = side.launched[0][1];
    assert.deepEqual([configuration.image, configuration.options.os], ["linux", undefined], String(image));
  }
  const side = claim(root);
  for (const image of ["windows", "macos"]) {
    assert.match((await resolveComputer({ kind: "desktop", provider: "orgo", image }, 1, KINDS, side)).refused, new RegExp(`^Orgo's [A-Za-z]+ desktops are parked for now: .*, so this agent's "${image}" desktop is parked\\. It offers the desktop image linux: pick one`));
  }
  assert.match((await resolveComputer({ kind: "desktop", provider: "orgo", image: "beos" }, 1, KINDS, side)).refused, /^Orgo has no desktop image "beos"\. It offers the desktop image linux: pick one/);
  assert.deepEqual(side.launched, [], "nothing was launched");
});

test("an image the provider does not offer for the kind is refused before anything starts, in words naming the ones it offers", async () => {
  const side = claim(scratch());
  assert.deepEqual(await resolveComputer({ kind: "desktop", provider: "acme-desk", image: "beos" }, 1, IMAGED, side), { refused: 'Acme Desk has no desktop image "beos". It offers the desktop images linux, windows: pick one for this agent\'s computer in Settings → Computers.' });
  assert.deepEqual(await resolveComputer({ kind: "desktop", provider: "e2b", image: "windows" }, 1, IMAGED, side), { refused: 'E2B has no desktop image "windows". It offers no desktop image to choose: remove the image for this agent\'s computer in Settings → Computers.' });
  assert.deepEqual(side.launched, [], "nothing was launched");
  assert.equal(runShellOf({ kind: "desktop", provider: "acme-desk", image: "beos" }, 2, IMAGED), "none", "a refused setting runs nothing");
});

test("registryHere reads only mount and image keys and resolves Daytona and Groundbox Archil mounts independently", async () => {
  const { PROVIDERS: REAL, SETTING_KINDS, servingRefusals } = await import("@parcha/agentrun-computer");
  const { registryHere, runShellOf: shellOf } = await import("../dist/workspace/index.js");
  const real = { SETTING_KINDS, PROVIDERS: REAL, servingRefusals };
  const read = [];
  const here = async (values) => registryHere(real, async (name) => (read.push(name), values[name]));
  const daytona = (registry) => registry.PROVIDERS.find((one) => one.id === "daytona");
  const hosted = await here({});
  assert.deepEqual([daytona(hosted).mounts, daytona(hosted).imageNamed], [["sync"], undefined]);
  assert.deepEqual([...new Set(read)].sort(), ["AGENTRUN_DAYTONA_SNAPSHOT", "AGENTRUN_E2B_TEMPLATE", "DAYTONA_ARCHIL_EGRESS", "GROUNDBOX_ARCHIL_MOUNT"], "only the names an entry's mountsWith or imageEnv names are read");
  assert.deepEqual(daytona(await here({ DAYTONA_ARCHIL_EGRESS: "  " })).mounts, ["sync"], "a value of whitespace alone is none");
  const relayed = await here({ DAYTONA_ARCHIL_EGRESS: "192.0.2.40:18100:42050", AGENTRUN_DAYTONA_SNAPSHOT: "agentrun-archil-0123456789ab" });
  assert.deepEqual([daytona(relayed).mounts, daytona(relayed).unmounted, daytona(relayed).imageNamed], [["sync", "archil"], {}, true]);
  const groundbox = (registry) => registry.PROVIDERS.find((one) => one.id === "groundbox");
  assert.deepEqual(groundbox(hosted), groundbox(real));
  assert.deepEqual(groundbox(relayed), groundbox(real));
  const enabled = await here({ GROUNDBOX_ARCHIL_MOUNT: "1" });
  assert.deepEqual(groundbox(enabled), { ...groundbox(real), mounts: ["sync", "archil"], unmounted: {} });
  assert.deepEqual(daytona(enabled), daytona(hosted));
  // Dial providers say why they take no Archil mount.
  for (const entry of REAL.filter((one) => one.id !== "daytona" && one.id !== "groundbox")) {
    const kept = relayed.PROVIDERS.find((one) => one.id === entry.id);
    if (kept !== entry) assert.deepEqual(kept, { ...entry, unmounted: mountsOf(entry, () => false, true).unmounted }, entry.id);
  }
  assert.deepEqual(relayed.PROVIDERS.filter((one, at) => one !== REAL[at]).map((one) => one.id).sort(), ["cloudflare", "daytona", "fly", "freestyle", "groundbox", "maritime", "render"]);
  // A Mode 2 Daytona sandbox has its computer's shell either way: with the egress and its image named, its folder an
  // Archil mount; without, a synced folder.
  const { resolveComputer: resolveHere } = await import("../dist/workspace/index.js");
  const side = { keysOf: async () => ({ DAYTONA_API_KEY: "fake-test-key" }), launch: async () => assert.fail("nothing starts") };
  const groundboxSide = { ...side, keysOf: async () => ({ GROUNDBOX_API_KEY: "fake-test-key" }) };
  for (const [registry, folder] of [[enabled, "archil"], [hosted, "sync"]]) {
    assert.equal((await resolveHere({ kind: "sandbox", provider: "groundbox" }, 2, registry, groundboxSide)).folder, folder);
  }
  for (const [registry, folder] of [[relayed, "archil"], [hosted, "sync"]]) {
    assert.equal(shellOf({ kind: "sandbox", provider: "daytona" }, 2, registry), "computer");
    assert.equal((await resolveHere({ kind: "sandbox", provider: "daytona" }, 2, registry, side)).folder, folder);
  }
});

test("a Daytona GPU setting that names the operator's box snapshot is refused in the router's words; one that names no image, or Daytona's GPU snapshot, is taken", async () => {
  const { PROVIDERS: REAL, SETTING_KINDS, servingRefusals } = await import("@parcha/agentrun-computer");
  const { registryHere, resolveComputer: resolveHere } = await import("../dist/workspace/index.js");
  const registry = await registryHere({ SETTING_KINDS, PROVIDERS: REAL, servingRefusals }, async (name) => ({ AGENTRUN_DAYTONA_SNAPSHOT: "my-snapshot" })[name]);
  const side = { keysOf: async () => ({ DAYTONA_API_KEY: "fake-test-key" }), launch: async () => assert.fail("nothing starts") };
  const h100 = { type: "H100", count: 1 };
  const named = await resolveHere({ kind: "sandbox", provider: "daytona", image: "my-snapshot", gpu: h100 }, 2, registry, side);
  assert.equal(named.refused, `A Daytona sandbox can't have this agent's GPUs: a GPU computer here starts from daytona-gpu or default alone, not "my-snapshot". Change the image or the provider for this agent's computer in Settings → Computers.`);
  for (const setting of [{ kind: "sandbox", provider: "daytona", gpu: h100 }, { kind: "sandbox", provider: "daytona", image: "daytona-gpu", gpu: h100 }]) {
    assert.equal((await resolveHere(setting, 2, registry, side)).refused, undefined, JSON.stringify(setting));
  }
});

test("registryHere: with AGENTRUN_E2B_TEMPLATE set, an E2B computer.image that names that template is taken, as one that names none; another name is the caller's own template, whose sandbox syncs the run's folder (no Archil client in it); unset, the name is the caller's own too", async () => {
  const { PROVIDERS: REAL, SETTING_KINDS, servingRefusals } = await import("@parcha/agentrun-computer");
  const { registryHere, resolveComputer: resolveHere, runShellOf: shellOf } = await import("../dist/workspace/index.js");
  const real = { SETTING_KINDS, PROVIDERS: REAL, servingRefusals };
  const side = { keysOf: async () => ({ E2B_API_KEY: "fake-test-key" }), launch: async () => assert.fail("nothing starts") };
  const named = await registryHere(real, async (name) => ({ AGENTRUN_E2B_TEMPLATE: " osworld-ubuntu " })[name]);
  const e2b = named.PROVIDERS.find((one) => one.id === "e2b");
  assert.deepEqual([e2b.imageNamed, e2b.namedImage], [true, "osworld-ubuntu"], "the value, trimmed");
  for (const [kind, mode, folder] of [["sandbox", 2, "archil"], ["desktop", 2, "archil"], ["desktop", 1, undefined]]) {
    const resolved = await resolveHere({ kind, provider: "e2b", image: "osworld-ubuntu" }, mode, named, side);
    assert.equal(resolved.refused, undefined, `${kind}, Mode ${mode}: ${resolved.refused}`);
    assert.equal(resolved.folder, folder, `${kind}, Mode ${mode}`);
    assert.deepEqual(resolved.folder, (await resolveHere({ kind, provider: "e2b" }, mode, named, side)).folder, "as the setting that names none");
  }
  assert.equal(shellOf({ kind: "sandbox", provider: "e2b", image: "osworld-ubuntu" }, 2, named), "computer");
  const own = await resolveHere({ kind: "sandbox", provider: "e2b", image: "windows" }, 2, named, side);
  assert.deepEqual([own.refused, own.folder], [undefined, "sync"], "another name: the caller's own template, its folder synced");
  const unset = await registryHere(real, async () => undefined);
  assert.equal(unset.PROVIDERS.find((one) => one.id === "e2b"), REAL.find((one) => one.id === "e2b"), "E2B as it is");
  const ownUnset = await resolveHere({ kind: "sandbox", provider: "e2b", image: "osworld-ubuntu" }, 2, unset, side);
  assert.deepEqual([ownUnset.refused, ownUnset.folder], [undefined, "sync"], "unset: the caller's own template");
  assert.equal(shellOf({ kind: "sandbox", provider: "e2b", image: "osworld-ubuntu" }, 2, unset), "computer");
  // A desktop names E2B's own images alone: another is refused, naming the one it offers.
  assert.match((await resolveHere({ kind: "desktop", provider: "e2b", image: "windows" }, 2, named, side)).refused, /E2B has no desktop image "windows"\. It offers the desktop image osworld-ubuntu/);
});

test("on a server whose Modal machines dial it, an agent's Modal sandbox from the caller's own image (a name, an im- id, a spec) is refused before anything starts, naming modalConnect and exec; its own image still resolves; on exec the same names resolve", async () => {
  const { PROVIDERS: REAL, SETTING_KINDS, servingRefusals } = await import("@parcha/agentrun-computer");
  const { registryHere, resolveComputer: resolveHere } = await import("../dist/workspace/index.js");
  const real = { SETTING_KINDS, PROVIDERS: REAL, servingRefusals };
  const side = { keysOf: async () => ({ MODAL_TOKEN_ID: "fake-test-key", MODAL_TOKEN_SECRET: "not-a-secret" }), launch: async () => assert.fail("nothing starts") };
  const dialed = await registryHere(real, async () => undefined, (id) => (id === "modal" ? { connect: "dial" } : {}));
  for (const image of ["python:3.12-slim", "im-AbCdEf0123456789", { from: "python:3.12-slim", build: ["pip install requests"] }]) {
    const refused = (await resolveHere({ kind: "sandbox", provider: "modal", image }, 2, dialed, side)).refused;
    assert.match(refused ?? "", /Modal's machines here dial this server.*agentrun-dial.*modalConnect.*exec/, JSON.stringify(image));
    assert.equal((await resolveHere({ kind: "sandbox", provider: "modal", image }, 2, real, side)).refused, undefined, `exec: ${JSON.stringify(image)}`);
  }
  assert.equal((await resolveHere({ kind: "sandbox", provider: "modal" }, 2, dialed, side)).refused, undefined, "its own image on dial");
});

test("a sandbox started from the caller's own image, by name or built from a spec, holds the run's folder synced in Mode 2, never Archil's mount (its client is in the provider's own image alone); the provider's own image keeps Archil's", async () => {
  const { PROVIDERS: REAL, SETTING_KINDS, servingRefusals } = await import("@parcha/agentrun-computer");
  const { resolveComputer: resolveHere } = await import("../dist/workspace/index.js");
  const { runFolderOf } = await import("../dist/workspace/resolve-computer.js");
  const real = { SETTING_KINDS, PROVIDERS: REAL, servingRefusals };
  const side = { keysOf: async () => ({ MODAL_TOKEN_ID: "fake-test-key", MODAL_TOKEN_SECRET: "not-a-secret", E2B_API_KEY: "fake-test-key" }), launch: async () => assert.fail("nothing starts") };
  const spec = { from: "python:3.12-slim", build: ["pip install requests"] };
  for (const provider of ["modal", "e2b"]) {
    assert.equal(runFolderOf({ kind: "sandbox", provider }, 2, real), "archil", `${provider}'s own image`);
    for (const image of [spec, "my-own-image"]) {
      assert.equal(runFolderOf({ kind: "sandbox", provider, image }, 2, real), "sync", `${provider}, ${JSON.stringify(image)}`);
      assert.equal((await resolveHere({ kind: "sandbox", provider, image }, 2, real, side)).folder, "sync", `${provider}'s start, as the run reads it`);
    }
  }
});

test("registryHere: a connect setting no provider knows leaves that provider on exec, for it to refuse when made, and every other provider as it is", async () => {
  const { PROVIDERS: REAL, SETTING_KINDS, servingRefusals } = await import("@parcha/agentrun-computer");
  const { registryHere } = await import("../dist/workspace/index.js");
  const either = REAL.find((one) => one.connect === "either" && one.mountsWith === undefined && one.imageEnv === undefined);
  assert.ok(either, "a provider whose machines dial or are exec'd, by its connect");
  const registry = await registryHere({ SETTING_KINDS, PROVIDERS: REAL, servingRefusals }, async () => undefined, (id) => (id === either.id ? { connect: "dail" } : {}));
  assert.equal(registry.PROVIDERS.find((one) => one.id === either.id), either);
  assert.equal(registry.PROVIDERS.length, REAL.length);
});

test("Archil's image \"dev\" launches its dev configuration (the dev box image, which holds Archil's client, so the run's folder stays Archil's mount); another name is refused before anything starts, naming dev", async () => {
  const { PROVIDERS: REAL, SETTING_KINDS, servingRefusals } = await import("@parcha/agentrun-computer");
  const { runFolderOf } = await import("../dist/workspace/resolve-computer.js");
  const real = { SETTING_KINDS, PROVIDERS: REAL, servingRefusals };
  const root = scratch();
  const archilClaim = () => ({ ...claim(root, { archil: { ARCHIL_API_KEY: "fake-test-key" } }), settings: { archilRegion: "aws-us-east-1" } });
  const side = archilClaim();
  const resolved = await resolveComputer({ kind: "sandbox", provider: "archil", image: "dev" }, 2, real, side);
  assert.equal(resolved.refused, undefined, JSON.stringify(resolved));
  assert.deepEqual([resolved.kind, resolved.provider, resolved.folder], ["sandbox", "archil", "archil"]);
  assert.equal(runFolderOf({ kind: "sandbox", provider: "archil", image: "dev" }, 2, real), "archil", "the dev image is Archil's own, not the caller's");
  const plain = await resolveComputer({ kind: "sandbox", provider: "archil" }, 2, real, side);
  assert.equal(plain.refused, undefined, JSON.stringify(plain));
  const launches = [];
  const launching = { ...side, launch: async (entry, spec) => { launches.push(spec); throw new Error("stop at the launch"); } };
  for (const image of ["dev", undefined]) {
    await (await resolveComputer({ kind: "sandbox", provider: "archil", ...(image ? { image } : {}) }, 2, real, launching)).start({ workspace: localWorkspace(root), check: { readBackOf } }).catch(() => undefined);
  }
  assert.equal(launches.length, 2, "both reached the launch");
  assert.deepEqual([launches[0].configuration.image, launches[0].configuration.options, launches[0].image], ["dev", { box: "dev" }, undefined], "dev: the dev configuration, no caller's image");
  assert.deepEqual([launches[1].configuration.image, launches[1].configuration.options], [undefined, undefined], "none: the box image's configuration");
  const refusing = archilClaim();
  assert.deepEqual(await resolveComputer({ kind: "sandbox", provider: "archil", image: "devel" }, 2, real, refusing), { refused: 'Archil has no sandbox image "devel". It offers the sandbox image dev: pick one for this agent\'s computer in Settings → Computers.' });
  assert.deepEqual(refusing.launched, [], "nothing was launched");
});
