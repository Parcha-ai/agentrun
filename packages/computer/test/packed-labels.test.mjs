// The packed-label codec (src/hosted/values.ts) after it gained a second form: a map packs plain ("p") wherever that fits its
// host's room, exactly as before, and only a map past room plain packs against a fixed preset dictionary ("d"). These rows
// pin both halves: stored maps written by the packer before the dictionary (frozen below, made by it) still read back exactly
// and are packed the same today, so a sweep still knows every sandbox already running; and a hosted Modal computer's labels
// (UUID run and agent ids, the default allow list, an Archil mount) fit Modal's 10 tags and 512 bytes.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { inflateRawSync } from "node:zlib";
import { packLabels, unpackLabels } from "../dist/hosted/values.js";

/** Modal's room for a sandbox's tags (modal.ts): 10 tags, 512 bytes of names and values. */
const MODAL = { count: 10, bytes: 512, packed: {} };
/** A hosted server's default box allow list (packages/serve box-settings.ts DEFAULT_BOX_ALLOW). */
const DEFAULT_ALLOW = ["pypi.org", "files.pythonhosted.org", "registry.npmjs.org", "registry.yarnpkg.com", "github.com", "codeload.github.com", "api.github.com", "cache.agilebits.com", "*.1password.com", "*.1password.eu", "*.1password.ca"];
const bytesOf = (labels) => Object.entries(labels).reduce((sum, [key, value]) => sum + Buffer.byteLength(key) + Buffer.byteLength(value), 0);
const wrapsOf = (labels) => [...new Set(Object.entries(labels).filter(([key]) => key !== "agentrun").map(([, value]) => value[0]))];

/** A hosted Modal computer's labels, as a server makes them for a run of an agent with an Archil disk (server id, start). */
function hostedLabels(runId, agentId, name = "computer-ca60bef5b787") {
	return {
		"agentrun.run": runId,
		"agentrun.epoch": "1",
		"agentrun.run.server": "467664d1adce",
		"agentrun.run.start": "1797552000000",
		"agentrun.computer": "1",
		"agentrun.computer.name": name,
		"agentrun.computer.deadline": "2026-12-20T05:32:49.822Z",
		"agentrun.computer.image": "ghcr.io/parcha-ai/agentrun-box:864aa1f79834",
		"agentrun.computer.network": `allow:${DEFAULT_ALLOW.join(",")}`,
		"agentrun.mount": JSON.stringify({ kind: "archil", disk: "dsk-00000000000fa4e0", region: "aws-us-east-1", agent: `${agentId}-b390622957afcbe5` }),
	};
}

// Written by the packer before the dictionary (values.ts at 6276deabcf): a small map that fits Modal in one part, and the
// full hosted map in Kubernetes-sized parts of 63. Never regenerate these: they are what running sandboxes hold.
const OLD_SMALL = {"agentrun.run": "90a4f993-94c8-4560-85ae-b1321fd26bf8", "agentrun.epoch": "1", "agentrun.computer": "1", "agentrun.computer.name": "computer-ca60bef5b787"};
const OLD_SMALL_STORED = {"agentrun": "computer-ca60bef5b787", "agentrun-0": "pdcs7DsMgEEXRvbzaY4H5GNjNQIakMbaQqSzvPVWUNCnvke4Ffko7-2hzHw0JUbGtMRqKtgSyzisKjoWyNouuj8XnGjB9Lzn28kKC_sWyb8c4pf_zufEmSPg0FfYqS3V5DSvuNwp"};
const OLD_FULL = {
	"agentrun.run": "90a4f993-94c8-4560-85ae-b1321fd26bf8",
	"agentrun.epoch": "1",
	"agentrun.run.server": "467664d1adce",
	"agentrun.run.start": "1797552000000",
	"agentrun.computer": "1",
	"agentrun.computer.name": "computer-ca60bef5b787",
	"agentrun.computer.deadline": "2026-12-20T05:32:49.822Z",
	"agentrun.computer.image": "ghcr.io/parcha-ai/agentrun-box:864aa1f79834",
	"agentrun.computer.network": "allow:pypi.org,files.pythonhosted.org,registry.npmjs.org,registry.yarnpkg.com,github.com,codeload.github.com,api.github.com",
	"agentrun.mount": "{\"kind\":\"archil\",\"disk\":\"dsk-00000000000fa4e0\",\"region\":\"aws-us-east-1\",\"agent\":\"4b341909-fca8-4a97-b5bf-746cbcbf68d3-b390622957afcbe5\"}"
};
/** The full hosted map as this change packs it for Modal, against the dictionary: the dictionary's bytes are part of what a
 *  running sandbox holds, so this must read back on every later version. Never regenerate it either. */
const DICT_FULL_MODAL = {"agentrun":"computer-ca60bef5b787","agentrun-0":"dpdLJTsNADAbgF6rTWTxbn4MTN3uWJFA6oyRIRLw8aiREqSgg8Mn-Zfni7_XaTBCEJQQNAaMHNFaAN5SBpVayJGW5-K9cyZuw0DprMUlKMd9CJl1wxiix1b8oRLKCczHsvPuZhbIgFShxJ8xBqwOGzit1_y2WfohTN9Z9O7-NgMb9-y5wfTl4i0SyuOA1_spVW9vY1anflfGY566ty1BPQ52XnLb4DGBeprU7taeH-XO00nRqj_35-K4fl-GZtzbWlI-VUneRURsvxr-SFB9VCLO4QTTTvIC8goqsUQYRoETygBQcsOECDm3kyMX6pIF1EFapYByVyNlsSN8Ad"};
const OLD_FULL_K8S = {
	"agentrun": "computer-ca60bef5b787",
	"agentrun-0": "pbZHdbq0gEIXfheuNRUQUnqNXjTfDn1IVDGD32Wn67id60tST7klImDXrmxnCJp",
	"agentrun-1": "p4LRhpL2UKU9IIkEAeaEaLBguses5QT3LVis6obWzlCuXI9uP5Tdop6QRPVVPEp",
	"agentrun-2": "p626cMmJBHjHefM1GC0_WUqkMpBd6JrW0rOuJp0XLe9nH3qZ3oVYLVIou8ca-Bp",
	"agentrun-3": "pEWdeqru-eAsaCWXw4IEooxzXFlLySVjZUMlH1lL495fwK4wGNk06Vjy8bJD0Bp",
	"agentrun-4": "pBv_y7cUq_pE9ZwC160TfsOcL23KPaUYSwbLEu9wem69iGm_OLzZX26NMMUwxFp",
	"agentrun-5": "p2tOOdnR55IeVdjW9_y_9IAUtnk8mt9GX6ZdnVcdjV0imOqiweYv6XWzNe7h-Ip",
	"agentrun-6": "pPPAc0-mAHJAR1v88uAbgMyPs-nZvKMyU84YJacjmOdGP5x94z3jC3kguuzeI4p",
	"agentrun-7": "p5a0w1rBZEYKehxwxEh1WrHO4Y10orx3vTYNUIwikVbQdOK9sO6At9_QUp"
};

test("a map stored before the dictionary (plain, \"p\") reads back exactly, and one that fits plain is still packed plain", () => {
	assert.deepEqual(unpackLabels(OLD_SMALL_STORED), OLD_SMALL, "one part");
	assert.deepEqual(unpackLabels(OLD_FULL_K8S), OLD_FULL, "eight parts of 63");
	// Packed today, a map that fits plain is still plain, in the same parts (deflate's own bytes are zlib's to choose, so
	// what is pinned is the form: the wrapper, the keys, and the map read back).
	for (const [map, room, stored] of [[OLD_SMALL, MODAL, OLD_SMALL_STORED], [OLD_FULL, { packed: { valueBytes: 63 } }, OLD_FULL_K8S]]) {
		const today = packLabels(map, map["agentrun.computer.name"], room).labels;
		assert.deepEqual(wrapsOf(today), ["p"]);
		assert.deepEqual(Object.keys(today), Object.keys(stored));
		assert.deepEqual(unpackLabels(today), map);
	}
});

test("a map past its room plain packs against the dictionary (\"d\") and reads back exactly: in one part for Modal, and in parts under a count", () => {
	const name = OLD_FULL["agentrun.computer.name"];
	const modal = packLabels(OLD_FULL, name, MODAL);
	assert.equal(modal.problem, undefined);
	assert.deepEqual(wrapsOf(modal.labels), ["d"]);
	assert.ok(Object.keys(modal.labels).length <= 10 && bytesOf(modal.labels) <= 512, `${bytesOf(modal.labels)} bytes`);
	assert.deepEqual(unpackLabels(modal.labels), OLD_FULL);
	assert.deepEqual(unpackLabels(DICT_FULL_MODAL), OLD_FULL, "a dictionary map as this change first stored it reads back");
	// Plain, the same map is 9 labels of 63; under a count of 7 only the dictionary fits it.
	const counted = packLabels(OLD_FULL, name, { count: 7, packed: { valueBytes: 63 } });
	assert.equal(counted.problem, undefined);
	assert.deepEqual(wrapsOf(counted.labels), ["d"]);
	assert.ok(Object.keys(counted.labels).length <= 7 && Object.values(counted.labels).every((value) => value.length <= 63));
	assert.deepEqual(unpackLabels(counted.labels), OLD_FULL);
	// The same map in any order of its parts (a string list) reads back too.
	assert.deepEqual(unpackLabels(Object.fromEntries(Object.entries(counted.labels).reverse())), OLD_FULL);
});

test("hosted labels with random UUID run and agent ids and the default allow list fit Modal's 10 tags and 512 bytes, every time, and read back exactly", () => {
	for (let i = 0; i < 200; i++) {
		const labels = hostedLabels(randomUUID(), randomUUID());
		const packed = packLabels(labels, labels["agentrun.computer.name"], MODAL);
		assert.equal(packed.problem, undefined, JSON.stringify(labels));
		assert.ok(Object.keys(packed.labels).length <= 10 && bytesOf(packed.labels) <= 512, `${bytesOf(packed.labels)} bytes: ${JSON.stringify(labels)}`);
		// Plain is tried first, so "d" says plain did not fit: the dictionary is what makes the room.
		assert.deepEqual(wrapsOf(packed.labels), ["d"]);
		assert.deepEqual(unpackLabels(packed.labels), labels);
	}
});

test("a map past its room every way is still refused in words, naming what it packs into and what the host keeps", () => {
	// Random bytes don't deflate, with or without a dictionary.
	const labels = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`note.${i}`, randomBytes(48).toString("base64url")]));
	const refused = packLabels(labels, "computer-0123456789ab", MODAL);
	assert.equal(refused.labels, undefined);
	assert.match(refused.problem, /^its labels pack into \d+ labels of \d+ bytes in all, past the 10 labels and 512 bytes it keeps$/);
	const counted = packLabels(OLD_FULL, OLD_FULL["agentrun.computer.name"], { count: 3, packed: { valueBytes: 63 } });
	assert.match(counted.problem, /^its labels pack into \d labels of \d+ bytes in all, past the 3 labels it keeps$/);
});

test("a stored map with mixed, unknown or broken wrappers is no packed map (undefined), never a wrong one", () => {
	const name = OLD_FULL["agentrun.computer.name"];
	const dict = packLabels(OLD_FULL, name, { count: 7, packed: { valueBytes: 63 } }).labels;
	const rewrap = (stored, at, wrap) => ({ ...stored, [`agentrun-${at}`]: `${wrap}${stored[`agentrun-${at}`].slice(1, -1)}${wrap}` });
	// Part 1 rewrapped: the payload is intact, so only the wrapper check refuses it.
	assert.equal(unpackLabels(rewrap(OLD_FULL_K8S, 1, "d")), undefined, "p then d");
	assert.equal(unpackLabels(rewrap(dict, 1, "p")), undefined, "d then p");
	assert.equal(unpackLabels(rewrap(OLD_FULL_K8S, 1, "x")), undefined, "an unknown letter in a later part");
	// Every part in one unknown letter, around a payload that inflates plain.
	const allX = Object.fromEntries(Object.entries(OLD_FULL_K8S).map(([key, value]) => [key, key === "agentrun" ? value : `x${value.slice(1, -1)}x`]));
	assert.equal(unpackLabels(allX), undefined, "an unknown letter throughout");
	// A dictionary payload in plain wrappers does not inflate without the dictionary.
	const dictAsPlain = Object.fromEntries(Object.entries(dict).map(([key, value]) => [key, key === "agentrun" ? value : `p${value.slice(1, -1)}p`]));
	assert.equal(unpackLabels(dictAsPlain), undefined, "a d payload read as p");
	// Open and close disagree, a part too short to hold its wrapper, and a payload cut short.
	assert.equal(unpackLabels({ ...OLD_FULL_K8S, "agentrun-2": `${OLD_FULL_K8S["agentrun-2"].slice(0, -1)}d` }), undefined, "p...d");
	assert.equal(unpackLabels({ ...OLD_FULL_K8S, "agentrun-2": `d${OLD_FULL_K8S["agentrun-2"].slice(1)}` }), undefined, "d...p");
	assert.equal(unpackLabels({ ...OLD_FULL_K8S, "agentrun-2": "p" }), undefined, "a lone wrapper letter");
	assert.equal(unpackLabels({ agentrun: name, "agentrun-0": "pp" }), undefined, "an empty payload");
	const cut = { ...dict };
	delete cut[`agentrun-${Object.keys(dict).length - 2}`];
	assert.equal(unpackLabels(cut), undefined, "a dictionary map missing its last part");
});

// The "d" dictionary's bytes, as the built packer holds them: sha256 of all 564. A "d" map reads back only with these.
const DICTIONARY_SHA256 = "7c61dacf2a6e0f8f1113aad1014dab459ef5251353a01d55ee2c68b7bbe71b92";

test("the dictionary a \"d\" map is packed against is frozen: its bytes are the ones machines were written with, and they read a \"d\" pack back", () => {
	// Read from the built module, which is what ships: the array DICTIONARY is joined from.
	const js = readFileSync(new URL("../dist/hosted/values.js", import.meta.url), "utf8");
	const at = js.indexOf("const DICTIONARY = Buffer.from([");
	assert.notEqual(at, -1, "values.js declares DICTIONARY as Buffer.from([...].join(\"\"))");
	const open = js.indexOf("[", at);
	const close = js.indexOf('].join("")', open);
	const dictionary = Buffer.from(new Function(`return ${js.slice(open, close + 1)};`)().join(""));
	assert.equal(
		createHash("sha256").update(dictionary).digest("hex"),
		DICTIONARY_SHA256,
		"the dictionary is frozen once shipped: a change needs a new codec letter, never new bytes under \"d\"",
	);
	// These are the bytes the codec uses: a "d" pack inflates against them to the map it was made of.
	const labels = { "agentrun.run": randomUUID(), "agentrun.computer": "1", "agentrun.computer.name": "computer-0123456789ab", "agentrun.computer.network": `allow:${DEFAULT_ALLOW.join(",")}`, note: randomBytes(160).toString("base64url") };
	const plain = Object.entries(packLabels(labels, "computer-0123456789ab", { count: 10 }).labels).reduce((sum, [key, value]) => sum + key.length + value.length, 0);
	const packed = packLabels(labels, "computer-0123456789ab", { count: 10, bytes: plain - 1 }).labels;
	assert.equal(packed["agentrun-0"][0], "d");
	const payload = Object.keys(packed).filter((key) => key !== "agentrun").sort((a, b) => Number(a.slice(9)) - Number(b.slice(9))).map((key) => packed[key].slice(1, -1)).join("");
	assert.deepEqual(JSON.parse(inflateRawSync(Buffer.from(payload, "base64url"), { dictionary }).toString()), labels);
});

// The default list's own dictionary ("l"), for a map past Modal's room in "d" too: a long image name of the caller's, by
// digest, beside the default list and an Archil mount, and a volume's hash.
const OWN_IMAGES = ["123456789012.dkr.ecr.us-east-1.amazonaws.com/platform/agent-sandbox", "us-docker.pkg.dev/acme-prod-418822/ml-images/training-runner"];
/** A map as this change first stored it in "l". Never regenerate it: it is what a running sandbox holds. */
const LIST_MAP = {
	...hostedLabels("90a4f993-94c8-4560-85ae-b1321fd26bf8", "4b341909-fca8-4a97-b5bf-746cbcbf68d3"),
	"agentrun.computer.image": `${OWN_IMAGES[0]}@sha256:6105d6cc76af400325e94d588ce511be5bfdbb73b437dc51eca43917d7a43e3d`,
	"agentrun.computer.volumes": "0f1e2d3c4b5a6978",
};
const LIST_MAP_STORED = {"agentrun":"computer-ca60bef5b787","agentrun-0":"l1dRNToNBCIDhE80nMMAMXXkIV-5gfmKi_Ulbo_H0JnVhotYaXckB2PC8fDJj4DzNcjJuNbEopCo-UmAmnJ00Zv3KFZ6FxVpUuaP3Ns4hw2JFhOA0f6LQXCHGlCi1XGZBmpASwQ3IKtOKbalEt99iQcosWqoB0tLv98to--XxkIYfjgkXX_vLduNPp36vdg9-nNv9-uq0Lx1802P7fH24cxJdKYJ0ba2oTwbIJMO4S61tCGIMidkjSg7OpTfB0ZyzYenFOY_cf-R29z-f2YWmYOKgnhuHuFqpv20M3mc6DzjT3NtxP5THkRkNLM3mNbFbSSExU2Ft0WJq7TlFNlAik-KzxZBTda8l"};

test("hosted labels with a long image name of the caller's own, by digest, fit Modal's room beside the default list, with and without a volume, and read back exactly", () => {
	const seen = new Set();
	for (const image of OWN_IMAGES)
		for (const volume of [false, true])
			for (let i = 0; i < 200; i++) {
				const labels = { ...hostedLabels(randomUUID(), randomUUID()), "agentrun.computer.image": `${image}@sha256:${randomBytes(32).toString("hex")}`, ...(volume ? { "agentrun.computer.volumes": randomBytes(8).toString("hex") } : {}) };
				const packed = packLabels(labels, labels["agentrun.computer.name"], MODAL);
				assert.equal(packed.problem, undefined, JSON.stringify(labels));
				assert.ok(bytesOf(packed.labels) <= 512, `${bytesOf(packed.labels)} bytes`);
				assert.deepEqual(unpackLabels(packed.labels), labels);
				for (const wrap of wrapsOf(packed.labels)) seen.add(wrap);
			}
	assert.ok(seen.has("l"), "some of them need the list's dictionary");
});

test("a map stored in \"l\" reads back on every later version: the list's dictionary is frozen", () => {
	assert.deepEqual(unpackLabels(LIST_MAP_STORED), LIST_MAP);
	assert.deepEqual(unpackLabels(packLabels(LIST_MAP, LIST_MAP["agentrun.computer.name"], MODAL).labels), LIST_MAP);
});
