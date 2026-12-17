// A caller's image (image-spec.ts): a spec's shape, digest and Dockerfile; which providers take a caller's image or
// build one from a spec (descriptor images, kinds.ts imageChoice, route.ts), and each builder against a fake of its
// vendor: Modal's image builder (images.fromRegistry, dockerfileCommands, build), Daytona's snapshot (POST /snapshots
// with the spec's Dockerfile, polled to active) and E2B's Template. No vendor, no network: each fake records what the
// provider hands it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DaytonaProvider } from "../dist/daytona.js";
import { E2BProvider } from "../dist/e2b.js";
import { builtImageName, callerImageKey, defineProvider, descriptorProblems, dialImages, entryOf, imageChoice, imageEnvStep, imageSpecDigest, imageSpecDockerfile, imageSpecIssues, imageSpecLayers, isImageSpec, keptImageSpec, PROVIDERS } from "../dist/index.js";
import { ModalProvider } from "../dist/modal.js";
import { routeComputer } from "../dist/route.js";

const dir = mkdtempSync(join(tmpdir(), "computer-image-build-"));
const DAEMON_PATH = join(dir, "computerd");
writeFileSync(DAEMON_PATH, Buffer.from("a stand-in for computerd, linux/amd64\n"));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, retryMs: 1 };

const SPEC = { from: "python:3.12-slim", build: ["pip install requests"], env: { APP_MODE: "eval", A_FIRST: "1" } };
const SANDBOX = { kind: "linux", groups: ["exec", "files", "processes"], isolation: "microvm" };
const DESKTOP = { kind: "desktop", groups: ["screen", "input.pointer", "input.keys"], isolation: "vm" };
const everyone = (providers) => ({ providers, ready: () => undefined });
const ids = (picks) => picks.map((pick) => pick.provider);
const reasons = (skipped) => Object.fromEntries(skipped.map((skip) => [skip.provider, skip.reason]));
const value = (result) => {
	assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
	return result.value;
};

test("a spec's digest is its from, its steps in order and its env by name: the same however its env is ordered, another for any other change; its built name is the prefix and 16 hex of it", () => {
	const reordered = { env: { A_FIRST: "1", APP_MODE: "eval" }, build: ["pip install requests"], from: "python:3.12-slim" };
	assert.match(imageSpecDigest(SPEC), /^[0-9a-f]{64}$/);
	assert.equal(imageSpecDigest(reordered), imageSpecDigest(SPEC));
	for (const other of [{ ...SPEC, from: "python:3.13-slim" }, { ...SPEC, build: ["pip install requests", "true"] }, { ...SPEC, build: ["true", "pip install requests"] }, { ...SPEC, env: { ...SPEC.env, A_FIRST: "2" } }, { from: SPEC.from }]) {
		assert.notEqual(imageSpecDigest(other), imageSpecDigest(SPEC), JSON.stringify(other));
	}
	assert.equal(builtImageName(SPEC), `agentrun-img-${imageSpecDigest(SPEC).slice(0, 16)}`);
	assert.equal(callerImageKey(SPEC), builtImageName(SPEC));
	assert.equal(callerImageKey("python:3.12-slim"), "python:3.12-slim");
	assert.deepEqual([isImageSpec(SPEC), isImageSpec("python:3.12-slim"), isImageSpec(null), isImageSpec(["a"])], [true, false, false, false]);
	// Kept: its three fields alone, copied, so a later change to the caller's object is not the setting's.
	const given = { ...SPEC, build: [...SPEC.build], extra: "dropped" };
	const kept = keptImageSpec(given);
	given.build.push("rm -rf /");
	assert.deepEqual(kept, { from: SPEC.from, build: ["pip install requests"], env: SPEC.env });
});

test("a spec's Dockerfile: FROM its ref, its env as one ENV of double-quoted values before the steps (backslash and quote escaped, $NAME left to expand from the base image as Docker's ENV does), then each step as RUN", () => {
	const spec = { from: "public.ecr.aws/org/app:vllm-0.32.0", build: ["pip install requests", "echo \"$APP_MODE\" > /etc/mode"], env: { Z: 'a "quoted" \\ line', PATH: "/x:$PATH", B: "${HOME}/b" } };
	// One ENV: every value reads the base image's env (Modal live 12-08: PATH="/x:$PATH" gave /x:/usr/local/bin:...:/usr/bin:...).
	// Then the env as the image resolved it, declared for computerd (which hands its programs none of its own env but
	// PATH): live 12-08, APP_MODE set by ENV read empty in an exec until this file.
	const declared = `mkdir -p /etc/agentrun && printf '%s\\n' "B=$B" "PATH=$PATH" "Z=$Z" > /etc/agentrun/image.env`;
	assert.equal(imageEnvStep(spec), declared);
	assert.equal(imageEnvStep({ from: "python:3.12-slim" }), undefined);
	// USER root first: a base image that declares another user still runs every step as root (the env file under /etc,
	// a package install), as E2B's runCmd does with user root.
	assert.deepEqual(imageSpecLayers(spec), ["USER root", 'ENV B="${HOME}/b" PATH="/x:$PATH" Z="a \\"quoted\\" \\\\ line"', `RUN ${declared}`, "RUN pip install requests", 'RUN echo "$APP_MODE" > /etc/mode']);
	assert.deepEqual(imageSpecLayers({ from: "python:3.12-slim", env: { A: "1" } })[0], "USER root", "an env alone writes the env file as root too");
	assert.equal(imageSpecDockerfile(spec), `FROM public.ecr.aws/org/app:vllm-0.32.0\n${imageSpecLayers(spec).join("\n")}\n`);
	assert.deepEqual(imageSpecLayers({ from: "python:3.12-slim" }), []);
});

test("a spec's issues, each at its field: from one ref (no spaces, no leading -), steps one line each, env names a shell's and values one line, no other field; none for a good one", () => {
	assert.deepEqual(imageSpecIssues(SPEC, "needs.image"), []);
	assert.deepEqual(imageSpecIssues({ from: "python:3.12-slim" }, "needs.image"), []);
	const fields = (value) => imageSpecIssues(value, "needs.image").map((one) => one.field);
	assert.deepEqual(fields("python"), ["needs.image"]);
	assert.deepEqual(fields({}), ["needs.image.from"]);
	assert.deepEqual(fields({ from: "python 3" }), ["needs.image.from"]);
	assert.deepEqual(fields({ from: "--privileged" }), ["needs.image.from"]);
	assert.deepEqual(fields({ from: "x".repeat(513) }), ["needs.image.from"]);
	assert.deepEqual(fields({ from: "a", build: "pip install x" }), ["needs.image.build"]);
	assert.deepEqual(fields({ from: "a", build: Array(65).fill("true") }), ["needs.image.build"]);
	assert.deepEqual(fields({ from: "a", build: ["ok", "two\nlines", "", 3] }), ["needs.image.build[1]", "needs.image.build[2]", "needs.image.build[3]"]);
	assert.deepEqual(fields({ from: "a", env: { "1BAD": "x", "OK": "y", "LINE": "a\nb", "NUM": 3, "PATH": "/opt/venv/bin:$PATH" } }), ["needs.image.env.1BAD", "needs.image.env.LINE", "needs.image.env.NUM"], "a $ is a variable, never refused");
	assert.deepEqual(fields({ from: "a", env: ["X=1"] }), ["needs.image.env"]);
	assert.deepEqual(fields({ from: "a", tag: "v1" }), ["needs.image.tag"]);
	assert.match(imageSpecIssues({ from: "a", build: ["a\nb"] }, "image")[0].message, /join a script's lines with && or ;/);
});

test("a descriptor's images is { names, builds } on a provider with a sandbox; the launch providers that build a spec are Modal, Daytona and E2B", () => {
	const base = { id: "x", label: "X", keys: [], metered: true, mounts: [], network: ["none"], capabilities: [SANDBOX], load: async () => ({}) };
	assert.deepEqual(descriptorProblems({ ...base, images: { names: "a registry ref", builds: true } }), []);
	for (const images of [{ names: "", builds: true }, { names: "a ref" }, { builds: false }, "yes"]) {
		assert.ok(descriptorProblems({ ...base, images }).includes("images is { names, builds }: what an image's name is here, in words, and whether it builds a spec"), JSON.stringify(images));
	}
	assert.ok(descriptorProblems({ ...base, capabilities: [DESKTOP], images: { names: "a ref", builds: true } }).includes("images is a sandbox's: no configuration is of kind linux"));
	assert.deepEqual(PROVIDERS.filter((one) => one.images?.builds === true).map((one) => one.id).sort(), ["daytona", "e2b", "modal"]);
});

test("imageChoice: a configuration's name selects it; another name is the caller's own on a provider that takes them; a spec where it builds them, else why not in words; never a desktop's", () => {
	const takes = entryOf(defineProvider({ id: "takes", label: "Takes", keys: [], metered: true, mounts: [], network: ["none"], capabilities: [SANDBOX, { ...SANDBOX, type: "big", image: "snap-big" }], images: { names: "a ref", builds: false }, load: async () => ({}) }));
	const builds = entryOf(defineProvider({ id: "builds", label: "Builds", keys: [], metered: true, mounts: [], network: ["none"], capabilities: [SANDBOX, DESKTOP], images: { names: "a ref", builds: true }, load: async () => ({}) }));
	const own = entryOf(defineProvider({ id: "own", label: "Own", keys: [], metered: true, mounts: [], network: ["none"], capabilities: [SANDBOX], load: async () => ({}) }));
	const serving = (entry) => entry.capabilities.filter((one) => one.kind === "linux");
	assert.deepEqual(imageChoice(takes, serving(takes), "snap-big", "sandbox"), { configuration: serving(takes)[1] });
	assert.deepEqual(imageChoice(takes, serving(takes), undefined, "sandbox"), { configuration: serving(takes)[0] });
	assert.deepEqual(imageChoice(takes, serving(takes), "python:3.12-slim", "sandbox"), { configuration: serving(takes)[0], caller: "python:3.12-slim" });
	assert.equal(imageChoice(own, serving(own), "python:3.12-slim", "sandbox"), undefined, "a provider that takes no caller's image: the caller's words name the ones there are");
	assert.deepEqual(imageChoice(takes, serving(takes), SPEC, "sandbox"), { reason: "Takes builds no image from a spec: it starts from a ref" });
	assert.deepEqual(imageChoice(own, serving(own), SPEC, "sandbox"), { reason: "Own builds no image from a spec: its sandbox starts from its own images alone" });
	assert.deepEqual(imageChoice(builds, serving(builds), SPEC, "sandbox"), { configuration: serving(builds)[0], caller: SPEC });
	assert.deepEqual(imageChoice(builds, [DESKTOP], SPEC, "desktop"), { reason: "only a sandbox starts from an image built from a spec, not a desktop" });
	assert.equal(imageChoice(builds, [DESKTOP], "python:3.12-slim", "desktop"), undefined, "a desktop starts from its provider's images alone");
});

test("dialImages: on a server whose machines dial it, a provider's caller images are refused in words naming its connect setting and exec, a configuration's own image still selected; a descriptor may not say refused itself", () => {
	const modal = PROVIDERS.find((one) => one.id === "modal");
	const dialed = { ...entryOf(modal), ...dialImages(modal) };
	const serving = dialed.capabilities.filter((one) => one.kind === "linux");
	for (const image of ["python:3.12-slim", "im-AbCdEf0123456789", SPEC]) {
		const chosen = imageChoice(dialed, serving, image, "sandbox");
		assert.match(chosen?.reason ?? "", /^Modal's machines here dial this server, which starts them with the box image's agentrun-dial: .* set modalConnect to exec to start one$/, JSON.stringify(image));
		assert.ok("configuration" in imageChoice(entryOf(modal), serving, image, "sandbox"), "on exec it is taken");
	}
	assert.ok("configuration" in imageChoice(dialed, serving, undefined, "sandbox"), "its own image");
	assert.deepEqual(dialImages(PROVIDERS.find((one) => one.images === undefined)), {}, "a provider that takes none: nothing");
	assert.ok(descriptorProblems({ ...modal, images: { ...modal.images, refused: "no" } }).some((one) => /images\.refused is a server's/.test(one)));
});

test("over the real providers: a spec routes to the three that build one, each other skipped saying why; a spec with an exact type, a GPU snapshot or a kept computer is refused in words", () => {
	const spec = routeComputer({ kind: "sandbox", image: SPEC, prefer: "fast" }, everyone(PROVIDERS), [], { maxAgeDays: 7 });
	assert.deepEqual(ids(spec.picks), ["daytona", "e2b", "modal"]);
	const { lambda, ...why } = reasons(spec.skipped);
	assert.equal(lambda, "Lambda Cloud needs a GPU type and count");
	for (const [id, reason] of Object.entries(why)) assert.match(reason, /builds no image from a spec|gives no sandbox|sandbox/, `${id}: ${reason}`);
	const desktop = routeComputer({ kind: "desktop", image: SPEC, prefer: "fast" }, everyone(PROVIDERS), [], { maxAgeDays: 7 });
	assert.deepEqual(desktop.picks, []);
	assert.equal(reasons(desktop.skipped).modal, "only a sandbox starts from an image built from a spec, not a desktop");
	// Daytona's GPU computers start from its GPU snapshot alone: a built snapshot gives none, Modal's GPUs take any image.
	const h100 = routeComputer({ kind: "sandbox", image: SPEC, gpu: { type: "H100", count: 1 }, prefer: "fast" }, everyone(PROVIDERS), [], { maxAgeDays: 7 });
	assert.deepEqual(ids(h100.picks), ["modal"]);
	assert.equal(reasons(h100.skipped).daytona, `Daytona: a GPU computer here starts from daytona-gpu or default alone, not ${JSON.stringify(builtImageName(SPEC))}`);
	const typed = routeComputer({ kind: "sandbox", image: SPEC, type: "daytona-medium", prefer: "fast" }, everyone(PROVIDERS.filter((one) => one.id === "daytona")), [], { maxAgeDays: 7 });
	assert.deepEqual(typed.picks, []);
	assert.match(reasons(typed.skipped).daytona, /its "daytona-medium" type, which starts from its own image, not one built from a spec/);
	const kept = routeComputer({ kind: "sandbox", image: "python:3.12-slim", persistent: true, prefer: "fast" }, everyone(PROVIDERS.filter((one) => one.id === "modal")), [], { maxAgeDays: 7 });
	assert.deepEqual(kept.picks, []);
	assert.match(reasons(kept.skipped).modal, /kept for an agent between runs starts from its own images|keeps no computer/);
});

/** Modal's SDK slice for a build: fromRegistry's image records its layers, and its build answers imageId. */
function modalSdk(imageId = "im-built0123456789") {
	const calls = [];
	const built = (from, lines) => ({ build: async (app) => (calls.push(["build", from, lines, app]), { imageId }) });
	const sdk = {
		apps: { fromName: async (name) => (calls.push(["apps.fromName", name]), { appId: `ap-${name}` }) },
		images: {
			fromRegistry: (tag) => (calls.push(["images.fromRegistry", tag]), { ...built(tag, []), dockerfileCommands: (lines) => (calls.push(["dockerfileCommands", lines]), built(tag, lines)) }),
			fromId: async (id) => ({ id }),
		},
		sandboxes: { create: async () => assert.fail("no create"), fromId: async () => assert.fail("no read"), list: () => ({ async *[Symbol.asyncIterator]() {} }) },
	};
	return { calls, sdk };
}

test("Modal builds a spec with its image builder: FROM the ref by fromRegistry, the env and steps as one dockerfileCommands, built in the app; its im- id answered, the build said; one answered with no im- id is a vendor failure", async () => {
	const { calls, sdk } = modalSdk();
	const provider = new ModalProvider({ sdk, app: "computers", daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const said = [];
	assert.equal(value(await provider.buildImage(SPEC, { onProgress: (words) => said.push(words) })), "im-built0123456789");
	assert.deepEqual(calls.find(([name]) => name === "images.fromRegistry"), ["images.fromRegistry", "python:3.12-slim"]);
	assert.deepEqual(calls.find(([name]) => name === "dockerfileCommands"), ["dockerfileCommands", imageSpecLayers(SPEC)]);
	assert.deepEqual(calls.find(([name]) => name === "build").slice(0, 2), ["build", "python:3.12-slim"]);
	assert.deepEqual(said, [`Modal builds ${builtImageName(SPEC)} FROM python:3.12-slim with 3 steps`]);
	// A bare ref: no layers, the registry image built as it is.
	const bare = modalSdk();
	value(await new ModalProvider({ sdk: bare.sdk, app: "computers", daemonPath: DAEMON_PATH, timeouts: TIMEOUTS }).buildImage({ from: "python:3.12-slim" }));
	assert.ok(!bare.calls.some(([name]) => name === "dockerfileCommands"));
	const odd = modalSdk("not-an-image");
	const failed = await new ModalProvider({ sdk: odd.sdk, app: "computers", daemonPath: DAEMON_PATH, timeouts: TIMEOUTS }).buildImage(SPEC);
	assert.equal(failed.ok, false);
	assert.match(failed.error.message, /answered no image id/);
});

test("buildImage refuses before any vendor call: an invalid spec, and computers that dial this server (a built image has no agentrun-dial)", async () => {
	const { calls, sdk } = modalSdk();
	const provider = new ModalProvider({ sdk, app: "computers", daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const invalid = await provider.buildImage({ from: "python 3" });
	assert.deepEqual([invalid.ok, invalid.error?.code], [false, "invalid"]);
	assert.match(invalid.error.message, /image\.from is the registry image/);
	assert.deepEqual(calls, []);
	const dialing = new DaytonaProvider({ apiKey: "fake-test-key", apiUrl: "https://api.daytona.test/api", daemonPath: DAEMON_PATH, fetch: async () => assert.fail("no request"), timeouts: TIMEOUTS, connect: "dial", dial: { url: "http://127.0.0.1:8080", tokens: { issue: () => assert.fail("no token") }, hub: {} } });
	const refused = await dialing.buildImage(SPEC);
	assert.deepEqual([refused.ok, refused.error?.code], [false, "unsupported"]);
	assert.match(refused.error.message, /builds no image from a spec|dial this server/);
	// The same words with no call at all, for a caller that holds a pin of an earlier build (buildRefusal).
	assert.equal(dialing.buildRefusal(), refused.error.message);
	assert.equal(provider.buildRefusal(), undefined, "Modal on exec builds");
});

/** Daytona's API as a recorder: routes "<METHOD> <path>" to a reply or a function of the request; anything else 404. */
function daytonaApi(routes) {
	const requests = [];
	const fetch = async (url, init = {}) => {
		const at = new URL(url);
		const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
		requests.push({ method: init.method, path: at.pathname, body });
		const route = routes[`${init.method} ${at.pathname}`];
		const reply = typeof route === "function" ? route({ body }) : (route ?? { status: 404, body: { statusCode: 404, message: "Not found" } });
		const status = reply.status ?? 200;
		return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status, headers: { "content-type": "application/json" } });
	};
	const provider = new DaytonaProvider({ apiKey: "fake-test-key", apiUrl: "https://api.daytona.test/api", daemonPath: DAEMON_PATH, fetch, timeouts: TIMEOUTS, pause: async () => {} });
	return { requests, provider, order: () => requests.map(({ method, path }) => `${method} ${path}`) };
}

test("Daytona builds a spec as a snapshot named by its digest: POST /snapshots with its Dockerfile and no context, read until active (each state said); one active already is the answer with no POST; one failed is deleted and built again; one another server builds (409) is waited for", async () => {
	const name = builtImageName(SPEC);
	const path = `/api/snapshots/${name}`;
	const snapshot = (state) => ({ body: { id: "snap-1", name, state } });

	const states = ["pending", "building", "active"];
	const fresh = daytonaApi({ [`GET ${path}`]: () => (fresh.posted ? snapshot(states.shift()) : { status: 404, body: { message: "not found" } }), "POST /api/snapshots": ({ body }) => ((fresh.posted = body), snapshot("pending")) });
	const said = [];
	assert.equal(value(await fresh.provider.buildImage(SPEC, { onProgress: (words) => said.push(words) })), name, "a create takes it by name");
	// An entrypoint that never ends, in the Dockerfile (Daytona refuses one beside a build): python's own command would end the sandbox.
	assert.deepEqual(fresh.posted, { name, buildInfo: { dockerfileContent: `${imageSpecDockerfile(SPEC)}ENTRYPOINT ["sleep","infinity"]\n` } });
	assert.deepEqual(said, ["pending", "building", "active"].map((state) => `Daytona's build of ${name} reads ${state}`));

	const hit = daytonaApi({ [`GET ${path}`]: snapshot("active") });
	assert.equal(value(await hit.provider.buildImage(SPEC)), name);
	assert.deepEqual(hit.order(), [`GET ${path}`], "built once: no POST");

	let reads = 0;
	const failed = daytonaApi({ [`GET ${path}`]: () => snapshot(++reads === 1 ? "build_failed" : "active"), "DELETE /api/snapshots/snap-1": { status: 200 }, "POST /api/snapshots": snapshot("pending") });
	assert.equal(value(await failed.provider.buildImage(SPEC)), name);
	assert.deepEqual(failed.order().slice(0, 3), [`GET ${path}`, "DELETE /api/snapshots/snap-1", "POST /api/snapshots"]);

	let racing = 0;
	const raced = daytonaApi({ [`GET ${path}`]: () => (++racing === 1 ? { status: 404, body: { message: "not found" } } : snapshot("active")), "POST /api/snapshots": { status: 409, body: { statusCode: 409, message: `Snapshot with name ${name} already exists` } } });
	assert.equal(value(await raced.provider.buildImage(SPEC)), name);
	assert.deepEqual(raced.order(), [`GET ${path}`, "POST /api/snapshots", `GET ${path}`]);

	const broken = daytonaApi({ [`GET ${path}`]: () => (broken.posted ? { body: { id: "snap-1", name, state: "error", errorReason: "pip: no such package" } } : { status: 404, body: {} }), "POST /api/snapshots": () => ((broken.posted = true), snapshot("pending")), "DELETE /api/snapshots/snap-1": { status: 200 } });
	const ended = await broken.provider.buildImage(SPEC);
	assert.equal(ended.ok, false);
	assert.match(ended.error.message, /ended error: pip: no such package; it was deleted/);
});

/** E2B's SDK slice: Sandbox refuses all; Template() records its builder's calls, exists answers `held`, build records. */
function e2bSdk(held = false) {
	const calls = [];
	const refuse = async () => assert.fail("no sandbox call");
	const Sandbox = { create: refuse, connect: refuse, getInfo: refuse, setTimeout: refuse, kill: refuse, list: () => ({ hasNext: false }) };
	const builder = (steps) => ({
		steps,
		fromImage: (image) => builder([...steps, ["fromImage", image]]),
		setEnvs: (envs) => builder([...steps, ["setEnvs", envs]]),
		runCmd: (commands, options) => builder([...steps, ["runCmd", commands, options]]),
	});
	const Template = () => builder([]);
	Template.exists = async (name, options) => (calls.push(["exists", name, options.apiKey === "fake-test-key"]), held);
	Template.build = async (template, name, options) => {
		calls.push(["build", template.steps, name, { cpuCount: options.cpuCount, memoryMB: options.memoryMB, key: options.apiKey === "fake-test-key" }]);
		options.onBuildLogs?.({ message: "a log line said within 10 s of the last: not said" });
		return { templateId: "tpl-1" };
	};
	return { calls, Sandbox, Template };
}

test("E2B builds a spec as a template named by its digest: FROM the ref, its env set, its steps run as root, at the box template's size; one E2B holds under the name already is the answer with no build; no Template, no build", async () => {
	const name = builtImageName(SPEC);
	const fresh = e2bSdk();
	const provider = new E2BProvider({ apiKey: "fake-test-key", Sandbox: fresh.Sandbox, Template: fresh.Template, daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, kind: "linux" });
	const said = [];
	assert.equal(value(await provider.buildImage(SPEC, { onProgress: (words) => said.push(words) })), name);
	assert.deepEqual(fresh.calls, [
		["exists", name, true],
		["build", [["fromImage", "python:3.12-slim"], ["setEnvs", { A_FIRST: "1", APP_MODE: "eval" }], ["runCmd", imageEnvStep(SPEC), { user: "root" }], ["runCmd", ["pip install requests"], { user: "root" }]], name, { cpuCount: 2, memoryMB: 4096, key: true }],
	]);
	assert.deepEqual(said, [`E2B builds ${name} FROM python:3.12-slim with 1 step`]);
	const held = e2bSdk(true);
	assert.equal(value(await new E2BProvider({ apiKey: "fake-test-key", Sandbox: held.Sandbox, Template: held.Template, daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, kind: "linux" }).buildImage(SPEC)), name);
	assert.deepEqual(held.calls.map(([call]) => call), ["exists"], "built once: no build");
	// setEnvs sets a value as given: a $ that a Dockerfile's ENV would expand is refused in words, before any E2B call.
	const dollar = e2bSdk();
	const unexpanded = await new E2BProvider({ apiKey: "fake-test-key", Sandbox: dollar.Sandbox, Template: dollar.Template, daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, kind: "linux" }).buildImage({ ...SPEC, env: { PATH: "/x:$PATH" } });
	assert.deepEqual([unexpanded.ok, unexpanded.error?.code], [false, "unsupported"]);
	assert.match(unexpanded.error.message, /E2B sets an image's env as given, so PATH would hold a literal \$/);
	assert.deepEqual(dollar.calls, []);
	const none = e2bSdk();
	const refused = await new E2BProvider({ apiKey: "fake-test-key", Sandbox: none.Sandbox, daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, kind: "linux" }).buildImage(SPEC);
	assert.deepEqual([refused.ok, refused.error?.code], [false, "unsupported"]);
});

test("hasImage says whether the vendor still holds an image it built: Modal's fromId (NotFoundError: no, another failure is the read's), Daytona's snapshot by name (404 or failed: no), E2B's Template.exists", async () => {
	const modalOf = (fromId) => new ModalProvider({ sdk: { ...modalSdk().sdk, images: { fromRegistry: () => assert.fail("no build"), fromId } }, app: "computers", daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	assert.equal(value(await modalOf(async (id) => ({ id })).hasImage("im-held")), true);
	const lost = Object.assign(new Error("Could not find image with ID im-lost"), { name: "NotFoundError" });
	assert.equal(value(await modalOf(async () => Promise.reject(lost)).hasImage("im-lost")), false);
	const down = await modalOf(async () => Promise.reject(Object.assign(new Error("permission denied"), { name: "PermissionDeniedError" }))).hasImage("im-x");
	assert.equal(down.ok, false, "a read that fails says nothing of the image");

	const name = builtImageName(SPEC);
	const path = `/api/snapshots/${name}`;
	const daytonaHas = async (reply) => value(await daytonaApi({ [`GET ${path}`]: reply }).provider.hasImage(name));
	assert.equal(await daytonaHas({ body: { id: "snap-1", name, state: "active" } }), true);
	assert.equal(await daytonaHas({ status: 404, body: { statusCode: 404, message: `Snapshot ${name} not found` } }), false);
	assert.equal(await daytonaHas({ body: { id: "snap-1", name, state: "build_failed" } }), false);

	for (const held of [true, false]) {
		const sdk = e2bSdk(held);
		const e2b = new E2BProvider({ apiKey: "fake-test-key", Sandbox: sdk.Sandbox, Template: sdk.Template, daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, kind: "linux" });
		assert.equal(value(await e2b.hasImage(name)), held);
		assert.deepEqual(sdk.calls, [["exists", name, true]]);
	}
	const plain = await new E2BProvider({ apiKey: "fake-test-key", Sandbox: e2bSdk().Sandbox, daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, kind: "linux" }).hasImage(name);
	assert.deepEqual([plain.ok, plain.error?.code], [false, "unsupported"], "no Template: it can't say");
});
