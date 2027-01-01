// The kind registry, to the agreed shape (SHAPE.md): the setting kind an agent is given (none, sandbox, desktop, phone,
// browser) as its machine kinds and capability groups, no tool names; the protocol's machine kinds with browser; the
// provider entries Settings reads (id, label, keys and their options, mounts, metered), derived from the providers'
// descriptors, with kinds derived by serves() from each provider's static capabilities; and the descriptor's own check.
// No vendor, no Docker.
import assert from "node:assert/strict";
import test from "node:test";
import { DaytonaProvider } from "../dist/daytona.js";
import { ModalProvider } from "../dist/modal.js";
import {
	CHROME_ENV,
	configurationOf,
	DESCRIPTORS,
	defineProvider,
	descriptorProblems,
	entryOf,
	GROUPS,
	imagesOf,
	KIND_SHAPES,
	kindOf,
	kindRefusals,
	mountsOf,
	PROVIDERS,
	providerIds,
	providerModule,
	SETTING_KINDS,
	serves,
	servingRefusals,
} from "../dist/index.js";
import * as computer from "../dist/index.js";
import { Agent37Provider } from "../dist/agent37.js";
import { ArchilProvider } from "../dist/archil.js";
import { ArchilBrowserProvider } from "../dist/archil-browser.js";
import { fakeArchil, KEY as ARCHIL_KEY, REGION } from "./fake-archil-sandbox.mjs";
import { MorphProvider } from "../dist/morph.js";
import { BoxdProvider } from "../dist/boxd.js";
import { GroundboxProvider } from "../dist/groundbox.js";
import { VercelProvider } from "../dist/vercel.js";
import { SpritesProvider } from "../dist/sprites.js";
import { InstaboxProvider } from "../dist/instabox.js";
import { NorthflankProvider } from "../dist/northflank.js";
import { MaritimeProvider } from "../dist/maritime.js";
import { FreestyleProvider } from "../dist/freestyle.js";
import { TensorlakeProvider } from "../dist/tensorlake.js";
import { keyPair } from "./fake-agent37.mjs";
import { BrowserbaseProvider } from "../dist/browserbase.js";
import { E2BProvider } from "../dist/e2b.js";
import { KernelProvider } from "../dist/kernel.js";
import { LocalBrowserProvider } from "../dist/local-chrome.js";
import { BROWSERBASE_KEY, BROWSERBASE_URL, fakeBrowserbase, fakeKernel, KERNEL_KEY, KERNEL_URL } from "./fake-browser.mjs";
import { create as createOrgo } from "../dist/orgo.js";
import { fakeDocker } from "./fake-docker.mjs";
import { PhoneHarnessProvider } from "../dist/phone-harness.js";
import { CloudflareProvider } from "../dist/cloudflare.js";
import { FlyProvider } from "../dist/fly.js";
import { RenderProvider } from "../dist/render.js";
import { SmolcloudProvider } from "../dist/smolcloud.js";
import { fakePhoneHarness, KEY as PHONE_KEY } from "./fake-phone-harness.mjs";

const caps = (fields) => ({ kind: "linux", groups: ["exec", "files", "processes"], ...fields });
const SETTINGS = ["none", "sandbox", "desktop", "phone", "browser", "embedded"];

test("the protocol: browser is a machine kind (os linux, daemon none), and the groups gain cdp, stream and downloads", () => {
	assert.deepEqual(KIND_SHAPES.browser, { os: ["linux"], daemon: ["none"] });
	assert.deepEqual(kindRefusals({ kind: "browser", os: "linux", daemon: "none" }), []);
	assert.equal(kindRefusals({ kind: "browser", os: "linux", daemon: "pid1" }).length, 1);
	for (const group of ["cdp", "stream", "downloads"]) assert.ok(GROUPS.includes(group), group);
});

test("SETTING_KINDS is the agreed table: machine kinds, required and optional groups, and no tool names", () => {
	assert.deepEqual(SETTING_KINDS, {
		none: { machineKinds: [], required: [], optional: [] },
		sandbox: { machineKinds: ["linux"], required: ["exec", "files", "processes"], optional: [] },
		desktop: { machineKinds: ["desktop"], required: ["screen", "input.pointer", "input.keys"], optional: ["exec", "files", "processes", "apps", "ui", "stream"] },
		phone: { machineKinds: ["android", "ios"], required: ["screen", "input.touch", "apps"], optional: ["input.keys", "apps.install", "ui", "stream"] },
		embedded: { machineKinds: ["embedded"], required: ["wasm"], optional: [] },
		browser: { machineKinds: ["browser"], required: ["cdp"], optional: ["stream", "downloads"] },
	});
	for (const kind of SETTINGS) {
		const { machineKinds, required, optional } = SETTING_KINDS[kind];
		for (const machine of machineKinds) assert.ok(Object.hasOwn(KIND_SHAPES, machine), `${kind}: ${machine} is a machine kind`);
		for (const group of [...required, ...optional]) assert.ok(GROUPS.includes(group), `${kind}: ${group} is a protocol group`);
		assert.deepEqual(required.filter((group) => optional.includes(group)), [], `${kind}: no group both required and optional`);
	}
});

test("serves() is the machine kind among the kind's and every required group declared; kindOf() is the kind served", () => {
	assert.equal(serves(caps({}), "sandbox"), true);
	assert.equal(serves(caps({ groups: ["exec", "files"] }), "sandbox"), false, "a provider that drops processes stops serving sandbox");
	assert.equal(serves(caps({ kind: "desktop", groups: ["screen", "input.pointer", "input.keys"] }), "desktop"), true, "a desktop needs no shell");
	assert.equal(serves(caps({ kind: "desktop", groups: ["exec", "files", "processes", "screen", "input.pointer", "input.keys"] }), "sandbox"), false, "only a linux machine serves sandbox");
	assert.equal(serves(caps({ kind: "desktop", groups: ["screen", "input.pointer"] }), "desktop"), false);
	assert.equal(serves(caps({ kind: "android", groups: ["screen", "input.touch", "apps"] }), "phone"), true);
	assert.equal(serves(caps({ kind: "ios", groups: ["screen", "input.touch"] }), "phone"), false);
	assert.equal(serves(caps({ kind: "browser", groups: ["cdp"] }), "browser"), true, "browser serves from its groups, cdp, like every kind");
	assert.equal(serves(caps({ kind: "browser", groups: ["stream"] }), "browser"), false);
	assert.equal(serves(caps({ kind: "browser", groups: [...GROUPS] }), "none"), false, "no machine serves none");
	assert.match(servingRefusals(caps({ groups: ["exec"] }), "sandbox").join("; "), /files, processes/);
	assert.match(servingRefusals(caps({}), "desktop").join("; "), /desktop/);
	assert.equal(kindOf(caps({})), "sandbox");
	assert.equal(kindOf(caps({ kind: "desktop", groups: ["screen", "input.pointer", "input.keys"] })), "desktop");
	assert.equal(kindOf(caps({ kind: "browser", groups: ["cdp", "downloads"] })), "browser");
	assert.equal(kindOf(caps({ groups: ["exec"] })), undefined);
});

test("PROVIDERS is one entry per descriptor, in the registry's order, with the descriptor's own ids, labels, key names, mounts and metering", () => {
	// Derived from DESCRIPTORS, so a new vendor's descriptor is its row here with no line to add.
	assert.deepEqual(PROVIDERS.map(({ id }) => id), DESCRIPTORS.map(({ id }) => id));
	assert.deepEqual(providerIds, DESCRIPTORS.map(({ id }) => id));
	assert.equal(new Set(providerIds).size, providerIds.length, "each id once");
	for (const [index, descriptor] of DESCRIPTORS.entries()) {
		const { id, label, keys, metered, mounts } = PROVIDERS[index];
		assert.deepEqual({ id, label, keys, metered, mounts }, { id: descriptor.id, label: descriptor.label, keys: descriptor.keys, metered: descriptor.metered, mounts: mountsOf(descriptor, () => false).mounts }, id);
		assert.ok(label.length > 0, `${id} has a label`);
		for (const key of keys) assert.match(key.name, /^[A-Z][A-Z0-9_]*$/, `${id}: ${key.name} is a setting's name`);
	}
	// The local providers ask for no key and are not metered; Orgo's workspace is picked from what the key can reach.
	for (const id of ["docker", "local-chrome"]) assert.deepEqual(PROVIDERS.filter((one) => one.id === id).map(({ keys, metered }) => [keys, metered]), [[[], false]], id);
	assert.deepEqual(PROVIDERS.find((one) => one.id === "orgo").keys.find((key) => key.name === "ORGO_WORKSPACE_ID"), { name: "ORGO_WORKSPACE_ID", option: "workspaceId", required: false, picked: true });
	// What is no key: Modal's app (default the server's own), Docker's image made before the first create on this host, and
	// the ledgers the server keeps: the phone harness's sessions, and agents' computers on Orgo and Archil.
	const extra = Object.fromEntries(PROVIDERS.map(({ id, settings, prepareImage, imageEnv, local, ledger, hostEnv, parked }) => [id, { settings, prepareImage, imageEnv, local, ledger, hostEnv, parked }]));
	assert.deepEqual(extra.modal.settings, [
		{ name: "modalApp", option: "app", default: "agentrun" },
		{ name: "modalConnect", option: "connect" },
	]);
	// How E2B's, Modal's and Daytona's machines are reached: the provider's exec unless a server's settings say dial.
	assert.deepEqual(extra.e2b.settings, [{ name: "e2bConnect", option: "connect" }]);
	assert.deepEqual(extra.daytona.settings, [{ name: "daytonaConnect", option: "connect" }]);
	// Daytona's image is the operator's snapshot when the server names one (an Archil mount needs box/Dockerfile's), and
	// E2B's the operator's template; no other provider declares one.
	assert.deepEqual(Object.entries(extra).filter(([, one]) => one.imageEnv !== undefined).map(([id, one]) => [id, one.imageEnv]), [["daytona", "AGENTRUN_DAYTONA_SNAPSHOT"], ["e2b", "AGENTRUN_E2B_TEMPLATE"]]);
	assert.deepEqual(extra["phone-harness"].ledger, { option: "ledger", sessionLimitEnv: "PHONE_HARNESS_SESSION_LIMIT" });
	assert.deepEqual(extra.orgo.ledger, { option: "ledger" });
	// Local Chrome reads where Chrome is from the server's own environment: the names its findChrome reads, then what
	// Chrome itself reads (PATH first), which its supervisor and Chrome hold and nothing else.
	// By the namespace, so a package without the lists fails here, in words, and not at the import.
	const { ADB_ENV_NAMES, CHROME_ENV_NAMES, DOCKER_ENV_NAMES } = computer;
	assert.ok(Array.isArray(ADB_ENV_NAMES) && Array.isArray(CHROME_ENV_NAMES) && Array.isArray(DOCKER_ENV_NAMES), "the package exports the names adb, Chrome and docker read (ADB_ENV_NAMES, CHROME_ENV_NAMES, DOCKER_ENV_NAMES)");
	assert.deepEqual(extra["local-chrome"].hostEnv, [...CHROME_ENV, ...CHROME_ENV_NAMES]);
	assert.equal(CHROME_ENV_NAMES[0], "PATH");
	// Docker's CLI is handed what it reads of the server's environment, and nothing else.
	assert.deepEqual(extra.docker.hostEnv, DOCKER_ENV_NAMES);
	// The cloud browsers read the gateway a server reaches them through.
	assert.deepEqual(extra.browserbase.hostEnv, ["BROWSERBASE_BASE_URL", "BROWSERBASE_CONNECT_BASE_URL"]);
	assert.deepEqual(extra.kernel.hostEnv, ["KERNEL_BASE_URL"]);
	// The phone harness reads the APKs every phone installs, each pinned by its sha256: the operator's setting.
	assert.deepEqual(extra["phone-harness"].hostEnv, ["PHONE_HARNESS_APKS", ...ADB_ENV_NAMES]);
	// Orgo offers its Linux desktop; its Windows and macOS desktops are parked, each with why, and offered by no
	// configuration.
	assert.deepEqual(extra.orgo.parked.map((one) => one.image), ["windows", "macos"]);
	assert.ok(extra.orgo.parked.every((one) => /parked/.test(one.why)));
	assert.deepEqual(PROVIDERS.find((one) => one.id === "orgo").capabilities.map((one) => one.image), ["linux"]);
	// Who declares each of these, pinned once per field, in the registry's order: no other provider does.
	const declaring = (field) => PROVIDERS.filter((entry) => entry[field] !== undefined).map((entry) => entry.id);
	assert.deepEqual(declaring("settings"), ["daytona", "modal", "e2b", "archil", "archil-browser"]);
	// The image made ready before the first create: Docker's built on this host; the box image registered, pulled or
	// built as a snapshot in the key's account by the hosted ones (Cloudflare's is the one its relay was deployed FROM).
	assert.deepEqual(declaring("prepareImage"), ["docker", "modal", "e2b", "agent37", "morph", "cloudflare", "fly", "render", "boxd", "smolcloud", "groundbox", "vercel", "northflank", "maritime", "freestyle", "archil"]);
	assert.ok(declaring("prepareImage").every((id) => extra[id].prepareImage === true));
	// Docker's computers run on this machine's engine; every other provider's are remote.
	assert.deepEqual(declaring("local"), ["docker"]);
	assert.equal(extra.docker.local, true);
	assert.deepEqual(declaring("ledger"), ["orgo", "phone-harness", "archil"]);
	assert.deepEqual(declaring("hostEnv"), ["docker", "phone-harness", "browserbase", "kernel", "local-chrome"]);
	assert.deepEqual(declaring("parked"), ["orgo"]);
	// The browsers that keep profiles (a server's saved sign-ins), with the settle window each declares.
	assert.deepEqual(PROVIDERS.filter((entry) => entry.profiles).map((entry) => [entry.id, entry.profiles.settleMs]), [["browserbase", 10_000], ["kernel", 0]]);
	// Only paired devices serve embedded. Every other computer kind has a built-in provider.
	assert.ok(PROVIDERS.every((entry) => !entry.kinds.includes("embedded")));
	for (const kind of SETTINGS.filter((kind) => kind !== "none" && kind !== "embedded")) {
		assert.ok(PROVIDERS.some((entry) => entry.kinds.includes(kind)), `some provider serves ${kind}`);
	}
	assert.deepEqual(PROVIDERS.find((entry) => entry.id === "docker").kinds, ["sandbox", "desktop"]);
	const mounts = Object.fromEntries(PROVIDERS.map((entry) => [entry.id, entry.mounts]));
	assert.deepEqual(mounts.docker, ["bind"]);
	for (const id of ["morph", "boxd", "groundbox", "vercel", "sprites", "instabox", "northflank", "freestyle", "tensorlake"]) assert.deepEqual(mounts[id], ["sync"], id);
	for (const id of ["orgo", "phone-harness", "browserbase", "kernel", "local-chrome", "smolcloud", "archil-browser"]) assert.deepEqual(mounts[id], [], id);
});

test("a kind a provider serves but gives no agent is not among its entry's kinds, so nothing offers it", () => {
	const browser = { id: "listed", label: "Listed", keys: [], metered: false, mounts: [], network: ["allow"], capabilities: [{ kind: "browser", groups: ["cdp"], isolation: "microvm" }], load: async () => ({}) };
	assert.deepEqual(entryOf(browser).kinds, ["browser"]);
	assert.deepEqual(entryOf({ ...browser, unserved: { browser: "no setting gives it a list" } }).kinds, []);
	// The one that ships so: its capabilities are a browser's, and nothing offers it.
	const shipped = PROVIDERS.find((one) => one.id === "archil-browser");
	assert.equal(serves(shipped.capabilities[0], "browser"), true);
	assert.deepEqual([shipped.kinds, shipped.network], [[], ["allow"]]);
	assert.match(shipped.unserved.browser, /the hosts of a list alone/);
});

test("PROVIDERS' default images: each kind is one of the entry's own, and each value is its descriptor's constant", async () => {
	const all = await import("../dist/descriptors/index.js");
	const [daytona, orgo, phone, browser] = [all, all, all, all];
	// Every entry's default images are its descriptor's, each for a kind it serves.
	for (const [index, entry] of PROVIDERS.entries()) {
		assert.deepEqual(entry.defaultImage, DESCRIPTORS[index].defaultImage, entry.id);
		for (const [kind, image] of Object.entries(entry.defaultImage ?? {})) {
			assert.ok(entry.kinds.includes(kind), `${entry.id}: a default image for ${kind}, which it serves`);
			assert.ok(typeof image === "string" && image.length > 0, `${entry.id}: its ${kind} default image is a name`);
		}
	}
	// The values serve uses when a computer setting names no image are the descriptors' exported constants, for the built-in
	// providers that export them; a new provider is checked by the loop above alone. Docker's sandbox has none: serve builds
	// its own image (DOCKER_RECIPE). Agent37, Modal, E2B, Morph and Groundbox have none: each prepares the box image.
	const expected = {
		docker: undefined,
		daytona: { sandbox: daytona.DAYTONA_DEFAULT_SNAPSHOT },
		modal: undefined,
		e2b: undefined,
		agent37: undefined,
		morph: undefined,
		orgo: { desktop: orgo.ORGO_BASE_IMAGE },
		"phone-harness": { phone: phone.PHONE_IMAGE },
		browserbase: { browser: browser.BROWSER_IMAGE },
		kernel: { browser: browser.BROWSER_IMAGE },
		"local-chrome": { browser: browser.BROWSER_IMAGE },
		// A desktop has none: it starts from the snapshot prepareImage() builds.
		boxd: { sandbox: all.BOXD_DEFAULT_IMAGE },
		groundbox: undefined,
		vercel: undefined,
		sprites: { sandbox: all.SPRITES_IMAGE },
		instabox: { sandbox: all.INSTABOX_IMAGE },
		northflank: undefined,
		// None: its computers start from the snapshot of the box image the operator built in the account.
		freestyle: undefined,
		tensorlake: { sandbox: all.TENSORLAKE_IMAGE },
	};
	for (const [id, images] of Object.entries(expected)) {
		assert.deepEqual(PROVIDERS.find((entry) => entry.id === id)?.defaultImage, images, `${id}: its default images are its modules' constants`);
	}
	// What each module's constant is: a constant that drifts shows here.
	assert.deepEqual(
		[daytona.DAYTONA_DEFAULT_SNAPSHOT, all.AGENT37_BASE_TEMPLATE, orgo.ORGO_BASE_IMAGE, phone.PHONE_IMAGE, browser.BROWSER_IMAGE],
		["default", "agent37-base", "linux", "android", "chromium"],
	);
	assert.equal(all.BOXD_DEFAULT_IMAGE, "default");
	assert.equal(all.GROUNDBOX_OWN_IMAGE, "default");
	assert.equal(all.SPRITES_IMAGE, "default");
	assert.equal(all.INSTABOX_IMAGE, "minimal");
	assert.equal(all.TENSORLAKE_IMAGE, "tensorlake/ubuntu-minimal");
	assert.equal("MODAL_DEFAULT_IMAGE" in all, false, "no Modal default image: its prepareImage() answers the box image");
	for (const name of ["E2B_BASE_TEMPLATE", "E2B_DESKTOP_TEMPLATE"]) assert.equal(name in all, false, `no ${name}: E2B's prepareImage() answers the box template`);
});

test("each entry's kinds are derived by serves() from its static capabilities, never written beside them", () => {
	for (const entry of PROVIDERS) {
		const served = SETTINGS.filter((kind) => entry.capabilities.some((one) => serves(one, kind)));
		assert.ok(served.length > 0, `${entry.id} serves some kind`);
		assert.deepEqual(entry.kinds, served.filter((kind) => entry.unserved?.[kind] === undefined), entry.id);
	}
});

test("PROVIDERS is derived from the descriptors, and a provider module declares no mounts, capabilities or network beside its descriptor", async () => {
	assert.deepEqual(PROVIDERS, DESCRIPTORS.map(entryOf), "every entry is its descriptor through entryOf, its network included");
	assert.deepEqual(PROVIDERS.map((entry) => entry.id), [...providerIds], "one entry per registry provider, in the descriptors' order");
	for (const descriptor of DESCRIPTORS) {
		const module = await providerModule(descriptor.id);
		for (const copy of ["MOUNT", "CAPABILITIES", "NETWORK"]) assert.equal(copy in module, false, `${descriptor.id}: its ${copy} is its descriptor's alone`);
		assert.equal("load" in PROVIDERS.find((entry) => entry.id === descriptor.id), false, `${descriptor.id}: an entry is data, without load()`);
	}
});

test("the phone's descriptor names adb as the program its server needs, built for x86-64 Linux, macOS and x86-64 Windows; no other names one", () => {
	// Docker's daemon is the server's own daemon check, so Docker names none here.
	assert.deepEqual(PROVIDERS.filter((entry) => entry.hostCommand).map((entry) => [entry.id, entry.hostCommand]), [
		["phone-harness", { command: "adb", from: "Android platform-tools", builds: ["linux-x64", "darwin-x64", "darwin-arm64", "win32-x64"] }],
	]);
});

test("a descriptor is checked when it is defined: its id, keys, settings and configurations, in words", () => {
	const good = { id: "acme-cloud", label: "Acme", keys: [{ name: "ACME_KEY", option: "apiKey", required: true }], metered: true, mounts: [], network: ["none"], capabilities: [{ kind: "linux", groups: ["exec"], isolation: "microvm" }], load: async () => ({}) };
	assert.equal(defineProvider(good), good);
	assert.deepEqual(descriptorProblems(good), []);
	assert.deepEqual(descriptorProblems({ ...good, unmounted: { archil: "Archil's client hangs here" } }), [], "a kind it doesn't take, with why");
	assert.deepEqual(descriptorProblems({ ...good, sized: true }), [], "a create that answers the size it runs at");
	const relay = { ...good, keys: [...good.keys, { name: "ACME_RELAY", option: "relay", required: false }], unmounted: { archil: "Archil's client hangs here" }, mountsWith: { archil: "ACME_RELAY" } };
	assert.deepEqual(descriptorProblems(relay), [], "a kind it takes once the operator sets one of its keys");
	assert.deepEqual(descriptorProblems({ ...good, unserved: { desktop: "its window manager can't start there" } }), [], "a setting kind it doesn't serve, with why");
	for (const [change, words] of [
		[{ id: "Acme Cloud" }, /id "Acme Cloud" is not lowercase letters, digits and hyphens/],
		[{ label: " " }, /label is not a name in words/],
		[{ sized: "yes" }, /sized is not true or false/],
		[{ keys: [{ name: "ACME_KEY", option: "apiKey", required: true }, { name: "ACME_KEY", option: "other", required: false }] }, /keys names ACME_KEY or fills other twice/],
		[{ keys: [{ name: "ACME_KEY", option: "", required: true }] }, /each of keys has a name and the option it fills/],
		[{ keys: [{ name: "ACME_KEY", option: "apiKey" }] }, /each key says whether it is required/],
		[{ capabilities: [] }, /capabilities is not a list of one configuration or more/],
		[{ mounts: ["nfs"] }, /mounts is not a list of mount kinds/],
		[{ mounts: ["sync"] }, /mounts is not a list of mount kinds \(bind, archil\): sync is derived, never listed/],
		[{ unmounted: { nfs: "no NFS here" } }, /unmounted maps mount kinds \(bind, archil, sync\) to why, in words/],
		[{ unmounted: { archil: " " } }, /unmounted maps mount kinds \(bind, archil, sync\) to why, in words/],
		[{ unmounted: ["archil"] }, /unmounted maps mount kinds \(bind, archil, sync\) to why, in words/],
		[{ mounts: ["archil"], unmounted: { archil: "it hangs" } }, /unmounted names a mount kind that mounts declares/],
		[{ unmounted: { archil: "it hangs" }, mountsWith: { archil: "ACME_RELAY" } }, /mountsWith maps mount kinds \(bind, archil\) to the name of one of its keys that is not required/],
		[{ unmounted: { archil: "it hangs" }, mountsWith: { archil: "ACME_KEY" } }, /mountsWith maps mount kinds .* not required/],
		[{ unmounted: { archil: "it hangs" }, mountsWith: { nfs: "ACME_KEY" } }, /mountsWith maps mount kinds/],
		[{ unmounted: { archil: "it hangs" }, mountsWith: ["archil"] }, /mountsWith maps mount kinds/],
		[{ keys: [{ name: "ACME_KEY", option: "apiKey", required: true }, { name: "ACME_RELAY", option: "relay", required: false }], mountsWith: { archil: "ACME_RELAY" } }, /each kind of mountsWith is in unmounted too/],
		[{ unserved: { desktop: " " } }, /unserved maps setting kinds \(sandbox, desktop, phone, browser, embedded\) to why, in words/],
		[{ unserved: { none: "nothing to serve" } }, /unserved maps setting kinds/],
		[{ unserved: { desktp: "a misspelt kind" } }, /unserved maps setting kinds/],
		[{ unserved: { linux: "a machine kind, not a setting kind" } }, /unserved maps setting kinds/],
		[{ unserved: ["desktop"] }, /unserved maps setting kinds/],
		[{ network: [] }, /network is not a list of the network forms/],
		[{ network: ["vpn"] }, /network is not a list of the network forms/],
		[{ load: "./acme.js" }, /load is not a function/],
		[{ ledger: {} }, /ledger names the option it fills/],
		[{ imageEnv: "acme image" }, /imageEnv is an environment variable name/],
		[{ imageEnv: "" }, /imageEnv is an environment variable name/],
		[{ hostCommand: { command: "/usr/bin/adb", from: "Android platform-tools" } }, /hostCommand's command is a program's name, with no path/],
		[{ hostCommand: { command: "adb", from: " " } }, /hostCommand says in words what installs it/],
		[{ hostCommand: { command: "adb", from: "Android platform-tools", builds: ["linux x64"] } }, /hostCommand's builds are machines as Node names them/],
		[{ capabilities: [{ kind: "desktop", groups: [], isolation: "vm", image: " windows" }] }, /a configuration's image " windows" is not a name/],
		[{ capabilities: [{ kind: "desktop", groups: [], isolation: "vm", image: "windows" }, { kind: "desktop", groups: ["exec"], isolation: "vm", image: "windows" }] }, /two desktop configurations have the image windows/],
		[{ capabilities: [{ kind: "desktop", groups: [], isolation: "vm", image: "windows", options: "os=windows" }] }, /a configuration's options are an object/],
		[{ capabilities: [{ kind: "linux", groups: ["exec"] }] }, /each configuration says its isolation: host, container, gvisor, microvm, vm, machine/],
		[{ capabilities: [{ kind: "linux", groups: ["exec"], isolation: "firecracker" }] }, /each configuration says its isolation/],
	]) {
		assert.throws(() => defineProvider({ ...good, ...change }), (error) => words.test(error.message), JSON.stringify(change));
	}
	assert.deepEqual(descriptorProblems(null), ["it is not an object"]);
});

test("a kind's images, and the configuration a setting selects: by its image; none named, the default's, else one with no image, else the first", () => {
	const linux = { kind: "desktop", groups: [], image: "linux", options: {} };
	const windows = { kind: "desktop", groups: [], image: "windows", options: { os: "windows" } };
	const plain = { kind: "desktop", groups: [] };
	assert.deepEqual(imagesOf([windows, linux], "linux"), ["linux", "windows"], "the default first");
	assert.deepEqual(imagesOf([windows, linux], undefined), ["windows", "linux"]);
	assert.deepEqual(imagesOf([plain], "e2b-desktop"), [], "no configuration names an image");
	assert.equal(configurationOf([linux, windows], "windows", "linux"), windows);
	assert.equal(configurationOf([linux, windows], "beos", "linux"), undefined);
	assert.equal(configurationOf([windows, linux], undefined, "linux"), linux, "the default's");
	assert.equal(configurationOf([windows, plain], undefined, "linux"), plain, "else one with no image");
	assert.equal(configurationOf([windows], undefined, undefined), windows, "else the first");
});

test("image dev names a configuration on Archil alone: on every other descriptor it selects none, so it is never another provider's first", () => {
	for (const { id, capabilities, defaultImage } of DESCRIPTORS) {
		const dev = configurationOf(capabilities, "dev", defaultImage?.sandbox);
		if (id === "archil") assert.deepEqual([dev?.image, dev?.options], ["dev", { box: "dev" }], id);
		else assert.equal(dev, undefined, `${id} has no dev configuration`);
	}
});

/** The E2B SDK's Sandbox slice, never called: these build a provider only to read what it declares. */
const E2B_SANDBOX = Object.fromEntries(["create", "connect", "getInfo", "setTimeout", "kill", "list"].map((name) => [name, () => assert.fail(`Sandbox.${name} was called`)]));
/** boxd's SDK slice: a client whose every machines call fails the test. */
const BOXD_SDK = class {
	machines = { ...Object.fromEntries(["create", "get", "list", "delete", "streamExec", "waitUntilReady", "setEgressAllow", "setAutoHibernateTimeout", "updateLabels"].map((name) => [name, () => assert.fail(`machines.${name} was called`)])), files: { upload: () => assert.fail("machines.files.upload was called") } };
	snapshots = Object.fromEntries(["create", "get"].map((name) => [name, () => assert.fail(`snapshots.${name} was called`)]));
};
/** ssh2's Client slice for Agent37 and Morph, never constructed here; and a fresh key, never used. */
const AGENT37_SSH2 = {
	Client: class {
		constructor() {
			assert.fail("ssh2's Client was constructed");
		}
	},
};
const FAKE_SSH_KEY = keyPair().private;

/** The Modal SDK's slice, never called: these build a provider only to read what it declares. */
const MODAL_SDK = {
	apps: { fromName: () => assert.fail("apps.fromName was called") },
	images: { fromRegistry: () => assert.fail("images.fromRegistry was called") },
	sandboxes: Object.fromEntries(["create", "fromId", "list"].map((name) => [name, () => assert.fail(`sandboxes.${name} was called`)])),
};

/** Each provider built as the registry offers it, from the unit tests' fakes. */
const BUILT = {
	docker: [() => fakeDocker().provider, () => fakeDocker({ desktop: {} }).provider],
	e2b: [() => new E2BProvider({ apiKey: "fake-test-key", Sandbox: E2B_SANDBOX, kind: "linux" }), () => new E2BProvider({ apiKey: "fake-test-key", Sandbox: E2B_SANDBOX })],
	// Each configuration built by its own create() options, as serve builds the one a setting selects.
	agent37: PROVIDERS.find((one) => one.id === "agent37").capabilities.map(({ options }) => () => new Agent37Provider({ ...options, apiKey: "fake-test-key", sshKey: FAKE_SSH_KEY, ssh2: AGENT37_SSH2, fetch: async () => new Response(null, { status: 500 }) })),
	// Each configuration built by its own create() options over a server's connect exec, as serve builds the one a setting
	// selects ({ ...the settings' options, ...the configuration's }): the sandbox on exec, the desktop on the dial its
	// configuration selects.
	// An exact type (a sized default snapshot) is no build of its own: its image selects it on the sandbox's provider.
	daytona: PROVIDERS.find((one) => one.id === "daytona").capabilities.filter((one) => one.type === undefined).map(({ options }) => () => new DaytonaProvider({ apiKey: "fake-test-key", apiUrl: "https://api.daytona.test/api", daemonPath: "/nonexistent/computerd", fetch: async () => new Response(null, { status: 500 }), connect: "exec", ...options })),
	modal: PROVIDERS.find((one) => one.id === "modal").capabilities.map(({ options }) => () => new ModalProvider({ sdk: MODAL_SDK, app: "computers", connect: "exec", ...options })),
	browserbase: [() => new BrowserbaseProvider({ apiKey: BROWSERBASE_KEY, apiUrl: BROWSERBASE_URL, fetch: fakeBrowserbase().fetch })],
	kernel: [() => new KernelProvider({ apiKey: KERNEL_KEY, apiUrl: KERNEL_URL, fetch: fakeKernel().fetch })],
	"local-chrome": [() => new LocalBrowserProvider({ executablePath: "/nonexistent/chrome" })],
	"phone-harness": [
		() => {
			const fake = fakePhoneHarness();
			return new PhoneHarnessProvider({ apiKey: PHONE_KEY, fetch: fake.fetch, adb: fake.adb });
		},
	],
	// Each configuration built by its own create() options, as serve builds the one a setting's image selects.
	morph: [() => new MorphProvider({ apiKey: "fake-test-key", ssh2: AGENT37_SSH2, fetch: async () => new Response(null, { status: 500 }) })],
	boxd: PROVIDERS.find((one) => one.id === "boxd").capabilities.map(({ options }) => () => new BoxdProvider({ ...options, apiKey: "fake-test-key", Boxd: BOXD_SDK })),
	groundbox: PROVIDERS.find((one) => one.id === "groundbox").capabilities.map(({ options }) => () => new GroundboxProvider({ ...options, apiKey: "fake-test-key", fetch: async () => new Response(null, { status: 500 }), webSocket: () => assert.fail("a command stream was opened") })),
	vercel: [() => new VercelProvider({ token: "fake-test-key", teamId: "team_test", projectId: "prj_test", fetch: async () => new Response(null, { status: 500 }) })],
	sprites: [() => new SpritesProvider({ token: "fake-test-key", fetch: async () => new Response(null, { status: 500 }), webSocket: () => assert.fail("an exec socket was opened") })],
	instabox: [() => new InstaboxProvider({ apiKey: "fake-test-key", ssh2: AGENT37_SSH2, fetch: async () => new Response(null, { status: 500 }) })],
	northflank: [() => new NorthflankProvider({ token: "fake-test-key", projectId: "my-project", fetch: async () => new Response(null, { status: 500 }), webSocket: () => assert.fail("an exec socket was opened") })],
	maritime: [() => new MaritimeProvider({ apiKey: "fake-test-key", fetch: async () => new Response(null, { status: 500 }) })],
	freestyle: [() => new FreestyleProvider({ apiKey: "fake-test-key", fetch: async () => new Response(null, { status: 500 }) })],
	tensorlake: [() => new TensorlakeProvider({ apiKey: "fake-test-key", ssh2: AGENT37_SSH2, fetch: async () => new Response(null, { status: 500 }) })],
	// The box image's sandbox, and the dev box image's (box "dev").
	archil: [() => new ArchilProvider({ apiKey: ARCHIL_KEY, region: REGION, Archil: fakeArchil().Archil }), () => new ArchilProvider({ apiKey: ARCHIL_KEY, region: REGION, Archil: fakeArchil().Archil, box: "dev" })],
	"archil-browser": [() => new ArchilBrowserProvider({ apiKey: ARCHIL_KEY, region: REGION, Archil: fakeArchil().Archil })],
	orgo: PROVIDERS.find((one) => one.id === "orgo").capabilities.map(({ options }) => () => createOrgo({ ...options, apiKey: "fake-test-key", workspaceId: "ws-test", fetch: async () => new Response(null, { status: 500 }) })),
	cloudflare: PROVIDERS.find((one) => one.id === "cloudflare").capabilities.map(({ options }) => () => new CloudflareProvider({ ...options, relayUrl: "https://agentrun-relay.example.workers.dev", relayToken: "fake-test-key-relay-not-a-secret", fetch: async () => new Response(null, { status: 500 }) })),
	fly: PROVIDERS.find((one) => one.id === "fly").capabilities.map(({ options }) => () => new FlyProvider({ ...options, apiToken: "fake-test-key", app: "agentrun-test", fetch: async () => new Response(null, { status: 500 }) })),
	render: [() => new RenderProvider({ apiKey: "fake-test-key", ownerId: "tea-abcdefghij0123456789", fetch: async () => new Response(null, { status: 500 }) })],
	smolcloud: [() => new SmolcloudProvider({ apiKey: "fake-test-key", apiUrl: "https://api.example.test", fetch: async () => new Response(null, { status: 500 }) })],
};

test("a built provider's capabilities, in each configuration, are its entry's static capabilities, and its network forms its entry's", () => {
	// The built-in providers' unit fakes, the one per-vendor table here: fakes are test code, not descriptor data. A provider
	// with none here is held to its declared kinds and groups by conformance's health.declared, which every vendor runs.
	for (const id of Object.keys(BUILT)) assert.ok(providerIds.includes(id), `${id} is a registry provider`);
	for (const [id, builds] of Object.entries(BUILT)) {
		const entry = PROVIDERS.find((one) => one.id === id);
		const built = builds.map((build) => build().capabilities());
		// Each configuration's kind, groups, isolation, GPUs and persistence are its entry's (an image and create() options
		// are the descriptor's alone): Settings offers a persistent computer only where the built provider keeps one, and the
		// router a computer isolated as asked only where the built provider isolates it so.
		const shape = ({ kind, groups, isolation, gpu, persistence }) => ({ kind, groups, isolation, ...(gpu === undefined ? {} : { gpu }), ...(persistence === undefined ? {} : { persistence }) });
		const own = entry.capabilities.filter((one) => one.type === undefined);
		assert.deepEqual(built.map(shape), own.map(shape), `${id}: each configuration's kind, groups, isolation, GPUs and persistence`);
		// An exact type is made by its kind's provider, from its pinned image: its kind, groups and isolation are that build's.
		const base = ({ kind, groups, isolation }) => ({ kind, groups, isolation });
		for (const typed of entry.capabilities.filter((one) => one.type !== undefined)) {
			const made = built.find((one) => one.kind === typed.kind);
			assert.ok(made, `${id}: ${typed.type}'s kind ${typed.kind} has a build`);
			assert.deepEqual(base(typed), base(made), `${id}: ${typed.type}'s kind, groups and isolation are its kind's build's`);
		}
		// Each configuration's network is among its entry's, and together they are all of it (Orgo: Linux none, Windows open).
		for (const { network } of built) assert.ok(network.every((form) => entry.network.includes(form)), `${id}: ${network} is among ${entry.network}`);
		assert.deepEqual([...new Set(built.flatMap(({ network }) => network))].sort(), [...entry.network].sort(), `${id}: its configurations make every form its entry declares`);
	}
});

test("mountsOf: a descriptor's mounts with the operator's keys, the kinds of mountsWith whose key is set taken and left out of unmounted; Daytona's archil with DAYTONA_ARCHIL_EGRESS alone", () => {
	const daytona = DESCRIPTORS.find((one) => one.id === "daytona");
	assert.deepEqual(daytona.mountsWith, { archil: "DAYTONA_ARCHIL_EGRESS" });
	assert.deepEqual(daytona.keys.find((key) => key.name === "DAYTONA_ARCHIL_EGRESS"), { name: "DAYTONA_ARCHIL_EGRESS", option: "archilEgress", required: false });
	assert.deepEqual(mountsOf(daytona, () => false), { mounts: ["sync"], unmounted: { archil: daytona.unmounted.archil } }, "hosted Daytona: the synced folder, and why no Archil");
	assert.match(daytona.unmounted.archil, /To mount an Archil folder, set DAYTONA_ARCHIL_EGRESS/);
	assert.deepEqual(mountsOf(daytona, (name) => name === "DAYTONA_ARCHIL_EGRESS"), { mounts: ["archil", "sync"], unmounted: {} }, "with an egress: the Archil mount too");
	assert.deepEqual(mountsOf(daytona, (name) => name === "DAYTONA_API_KEY"), mountsOf(daytona, () => false), "only the key mountsWith names turns it on");
	// No other provider has a mount its keys turn on: each one's mounts are its descriptor's, whatever is set.
	for (const one of DESCRIPTORS.filter((d) => d.id !== "daytona" && d.id !== "groundbox")) {
		assert.equal(one.mountsWith, undefined, one.id);
		assert.deepEqual(mountsOf(one, () => true).mounts, mountsOf(one, () => false).mounts, one.id);
	}
	// The registry's entry carries it, for a server to read without loading the provider.
	assert.deepEqual(PROVIDERS.find((one) => one.id === "daytona").mountsWith, { archil: "DAYTONA_ARCHIL_EGRESS" });
	assert.deepEqual(mountsOf({ mounts: ["bind"], unmounted: { archil: "why" }, mountsWith: { archil: "K" }, capabilities: [] }, () => true), { mounts: ["bind", "archil"], unmounted: {} });
});

test("Groundbox takes Archil only with GROUNDBOX_ARCHIL_MOUNT", () => {
	const groundbox = DESCRIPTORS.find((one) => one.id === "groundbox");
	assert.deepEqual(groundbox.mountsWith, { archil: "GROUNDBOX_ARCHIL_MOUNT" });
	assert.deepEqual(PROVIDERS.find((one) => one.id === "groundbox").mountsWith, groundbox.mountsWith);
	assert.deepEqual(mountsOf(groundbox, () => false), { mounts: ["sync"], unmounted: { archil: groundbox.unmounted.archil } });
	assert.deepEqual(mountsOf(groundbox, (name) => name === "GROUNDBOX_API_KEY"), mountsOf(groundbox, () => false));
	assert.deepEqual(mountsOf(groundbox, (name) => name === "GROUNDBOX_ARCHIL_MOUNT"), { mounts: ["archil", "sync"], unmounted: {} });
});

test("mountsOf with dial: machines that dial the server take no Archil mount, even with the key that turns it on, and say why in one sentence", () => {
	const daytona = DESCRIPTORS.find((one) => one.id === "daytona");
	const archil = "Daytona's machines dial this server, and a machine that dials takes no Archil mount";
	assert.deepEqual(mountsOf(daytona, (name) => name === "DAYTONA_ARCHIL_EGRESS", true), { mounts: ["sync"], unmounted: { archil } });
	assert.deepEqual(mountsOf(daytona, () => false, true), { mounts: ["sync"], unmounted: { archil } });
	assert.deepEqual(mountsOf({ label: "X", mounts: ["archil"], capabilities: [] }, () => false, true), { mounts: [], unmounted: { archil: "X's machines dial this server, and a machine that dials takes no Archil mount" } });
});
