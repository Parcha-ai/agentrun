// The live checks for a long-lived Archil sandbox (src/conformance/archil-live/), against a stand-in for Archil's SDK:
// each check passes on a vendor that keeps its word and fails on one that breaks it in that check's own way; a run makes,
// counts and deletes only its own sandboxes; and nothing it prints or writes holds a key or a token.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { keepTrying } from "../dist/conformance/archil-live/guest/boot.js";
import { attempt, dnsOutcome, dnsQuery } from "../dist/conformance/archil-live/guest/probe.js";
import { FrameReader, textFrame } from "../dist/conformance/archil-live/guest/ws.js";
import { gatewayWay, waysOut } from "../dist/conformance/archil-live/attempts.js";
import { percentile } from "../dist/conformance/archil-live/check.js";
import { liveChecks } from "../dist/conformance/archil-live/checks/index.js";
import { lostAnswers } from "../dist/conformance/archil-live/checks/facts.js";
import { alike } from "../dist/conformance/archil-live/checks/together.js";
import { main, parse } from "../dist/conformance/archil-live/cli.js";
import { mostCost } from "../dist/conformance/archil-live/report.js";
import { cut, Redactor, tail, vendorHosts, wordsOf } from "../dist/conformance/archil-live/vendor.js";
import { fakeArchilLive, KEY, REGION } from "./fake-archil-live.mjs";

const ENV = { AGENTRUN_COMPUTER_LIVE_ARCHIL: "1", COMPUTER_ARCHIL_API_KEY: KEY, COMPUTER_ARCHIL_REGION: REGION };
/** Sizes this machine can give several times over, and waits a vendor that answers at once does not need. A limit that a
 *  slow machine could reach is longer than any test needs; one that a test waits out, that test sets. */
const SMALL = ["--cpus", "1", "--memory-gb", "0.0625", "--disk-gb", "0.01", "--transfer-mb", "0.3", "--late", "20", "--cycles", "2", "--boot-forks", "2"];
const TIMING = { pollMs: 10, callMs: 5_000, stateMs: 5_000, lookupMs: 2_000, answerMs: 3_000, lateMs: 1_000, quietMs: 150, cleanMs: 5_000, probeMs: 100, bootWatchMs: 20 };
const RUN = "0123456789ab";
const dir = mkdtempSync(join(tmpdir(), "archil-live-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** One run of the command on a stand-in with these faults: its exit code, all it said, its report, and the account. */
async function live(args, { faults = {}, others, env = ENV, ...io } = {}) {
	const fake = fakeArchilLive({ faults, others });
	const said = [];
	const file = join(dir, `${Math.random().toString(36).slice(2)}.json`);
	try {
		const code = await main([...SMALL, "--run", RUN, "--out", file, ...args], {
			env, Archil: fake.Archil, baseOf: fake.baseOf, timing: TIMING, resolve: async () => ["192.0.2.80"],
			out: (text) => void said.push(text), err: (text) => void said.push(text), ...io,
		});
		let report;
		try {
			report = JSON.parse(readFileSync(file, "utf8"));
		} catch {
			// A run refused before it began writes none.
		}
		const tokens = [...fake.boxes.values()].length === 0 ? [] : fake.names();
		return { code, said: said.join("\n"), report, file, left: tokens, calls: fake.calls, peak: fake.peak, check: (id) => report?.checks.find((one) => one.id === id) };
	} finally {
		fake.close();
	}
}

test("every check passes on a vendor that keeps its word, a small count is not called the mark's pass, and nothing is left", async () => {
	const seen = [];
	const ran = await live(["--max-running", "3"], { faults: { losesAnswer: (what, box) => (seen.push(what), false) } });
	assert.deepEqual(Object.fromEntries(ran.report.checks.map(({ id, status, summary }) => [id, status === "pass" ? "pass" : `${status}: ${summary}`])), Object.fromEntries(liveChecks.map(({ id }) => [id, "pass"])));
	assert.equal(ran.code, 0, ran.said);
	assert.deepEqual(ran.left, []);
	assert.deepEqual(ran.report.left, []);
	assert.ok(ran.peak <= 3, `${ran.peak} ran at once`);
	assert.match(ran.said, /2 start +pass \(2 of 30\)/);
	assert.match(ran.said, /1 size +pass +\d/);
	assert.match(ran.said, /7 nothing-early +pass \(2 of 10\)/);
	for (const call of ran.calls) assert.match(call, / agentrun-live-0123456789ab-/, "no call names anything but the run's own");
	assert.equal(statSync(ran.file).mode & 0o777, 0o600);
});

test("no key and no token is in what a run prints or writes, even when the vendor quotes the key back", async () => {
	const fine = await live(["--only", "app-port"]);
	assert.equal(fine.code, 0, fine.said);
	const quoted = await live(["--only", "control"], { faults: { quotesKey: true } });
	assert.equal(quoted.check("control").status, "error");
	assert.match(quoted.check("control").summary, /\[secret\]/);
	for (const { said, file } of [fine, quoted]) {
		for (const text of [said, readFileSync(file, "utf8")]) {
			assert.ok(!text.includes(KEY.slice(4)), "the key");
			assert.doesNotMatch(text, /ptk_/, "a port token");
		}
	}
	const wrong = await live(["--only", "control"], { env: { ...ENV, COMPUTER_ARCHIL_REGION: "" } });
	assert.equal(wrong.code, 2);
	assert.ok(!wrong.said.includes(KEY.slice(4)));
	class Quoting {
		constructor({ apiKey }) {
			throw new Error(`the key ${apiKey} has no such region`);
		}
	}
	const refused = await live(["--only", "control"], { Archil: Quoting });
	assert.equal(refused.code, 2);
	assert.match(refused.said, /the key \[secret\] has no such region/);
	for (let at = 380; at < 400; at++) assert.ok(!wordsOf(new Error(`${"x".repeat(at)} ${KEY}`)).includes("key-"), "a key cut in half is one no redactor knows");
	assert.deepEqual([cut("one two three", 9), tail("one two three", 9), cut("short", 9)], ["one two ...", "... three", "short"]);
	const redactor = new Redactor();
	redactor.add("key-abcdefgh+/=");
	assert.equal(redactor.clean('a abcdefgh+/= b key-abcdefgh%2B%2F%3D c "X-Archil-Token": "ptk_1234567"'), 'a [secret] b [secret] c "X-Archil-Token": "[secret]"');
});

test("without the live switch, the key or the region nothing is made", async () => {
	for (const [name, words] of [["AGENTRUN_COMPUTER_LIVE_ARCHIL", /set AGENTRUN_COMPUTER_LIVE_ARCHIL=1/], ["COMPUTER_ARCHIL_API_KEY", /set COMPUTER_ARCHIL_API_KEY/], ["COMPUTER_ARCHIL_REGION", /set COMPUTER_ARCHIL_REGION/]]) {
		const ran = await live([], { env: { ...ENV, [name]: undefined } });
		assert.equal(ran.code, 2);
		assert.match(ran.said, words);
		assert.deepEqual(ran.calls, []);
	}
});

test("a dry run reads no key, makes nothing, and prices every check at the most it could cost", async () => {
	const said = [];
	class Never {
		constructor() {
			throw new Error("a dry run opened the account");
		}
	}
	assert.equal(await main(["--dry-run"], { env: {}, Archil: Never, out: (text) => void said.push(text) }), 0);
	for (const { id } of liveChecks) assert.match(said.join("\n"), new RegExp(`${id} `));
	// By hand: 45 minutes twice at 8 vCPU ($0.055) and 16 GiB ($0.020) an hour is 1.5 * 0.76 = 1.14, and 50 GB for a day
	// at $0.20 a month is 0.33.
	assert.match(said.join("\n"), /1 size .*\$1\.47/);
	assert.equal(mostCost({ peak: 2, size: { cpus: 1, memoryGb: 0 }, diskGb: 0, sandboxes: 9, limitMinutes: 30 }).toFixed(3), "0.110");
});

test("the command line: names, numbers, counts, the full run, and what it refuses", () => {
	assert.deepEqual(parse(["--only", "5,no-way-out,1"]).checks.map(({ id }) => id), ["size", "no-way-out", "control"], "in the run's own order");
	const { options } = parse([]);
	assert.deepEqual([options.forks, options.cycles, options.bootForks, options.together], [2, 3, 3, 2]);
	const full = parse(["--full", "--cycles", "7"]).options;
	assert.deepEqual([full.forks, full.cycles, full.bootForks, full.together, full.lateRequests], [30, 7, 10, 10, 100], "a flag of its own wins over --full");
	assert.match(parse(["--"]).run, /^[0-9a-f]{12}$/);
	for (const [args, words] of [[["--only", "10"], /is no check/], [["--only", ","], /names no check/], [["--forks", "0"], /over 0/], [["--forks"], /needs a value/], [["--run", "mine"], /not a run id/], [["--server", "x; rm -rf /"], /npm version/], [["--delete"], /goes with --sweep/], [["--together", "5"], /over --max-running 4/], [["--nope"], /unknown option/]]) {
		assert.throws(() => parse(args), words);
	}
});

test("checks 1 and 5 notice a disk that ends early and bytes that change on the way", async () => {
	const ran = await live(["--only", "1,5"], { faults: { smallDisk: 8_000, corruptsUploads: true } });
	assert.equal(ran.code, 1);
	assert.match(ran.check("size").summary, /the disk took 0 GB of 0\.01 \(EFBIG\)/);
	assert.equal(ran.check("size").status, "fail");
	assert.equal(ran.check("control").status, "fail");
	assert.match(ran.check("control").summary, /0\.3 MB in: /);
});

test("check 5 takes an amount that is no whole number of bytes", async () => {
	const ran = await live(["--only", "5", "--transfer-mb", "0.1234567"]);
	assert.equal(ran.check("control").status, "pass", ran.check("control").summary);
});

test("check 1 fails when less memory was free than was asked for, though all of it could be written", async () => {
	const ran = await live(["--only", "1"], { faults: { freeMemory: 0.5 } });
	assert.equal(ran.check("size").status, "fail");
	assert.match(ran.check("size").summary, /^only 30 MB of memory was free to write, of 0\.0625 GB$/);
});

test("check 2 judges by its percentiles alone: one fork in ten that never comes up passes, and those with no slot count as never", async () => {
	const one = await live(["--only", "2", "--forks", "10", "--max-running", "4"], { faults: { neverStarts: (box) => box.name.endsWith("-3") } });
	const { status, summary, data } = one.check("start");
	assert.equal(status, "pass", summary);
	assert.match(summary, /, 1 never answered \(10 forks, 4 at a time\)/);
	assert.match(data.times.find(({ error }) => error).error, /is failed, not running/);
	assert.ok(one.peak <= 4);
	assert.deepEqual(one.left, [], "the failed one is deleted too");
	const stuck = await live(["--only", "2", "--forks", "3", "--max-running", "1"], { faults: { staysPending: () => true }, timing: { ...TIMING, stateMs: 1_000 } });
	assert.equal(stuck.check("start").status, "fail");
	assert.match(stuck.check("start").summary, /3 never answered, 2 of them not tried/);
});

test("check 3 notices a lost process and a lost file", async () => {
	const process = await live(["--only", "3"], { faults: { losesProcess: true } });
	assert.equal(process.check("pause-wake").status, "fail");
	assert.match(process.check("pause-wake").summary, /cycle 1: no answer after the wake/);
	const file = await live(["--only", "3"], { faults: { losesFile: true } });
	assert.equal(file.check("pause-wake").status, "fail");
	assert.match(file.check("pause-wake").summary, /cycle 1: file 1-large is gone/);
});

test("check 4 names each way out and the stage it opened at", async () => {
	const ran = await live(["--only", "4"], { faults: { leaks: ({ id, denied, forked, wakes }) => denied && ((id === "udp-ntp" && forked) || (id === "metadata" && wakes > 0)) } });
	assert.equal(ran.check("no-way-out").status, "fail");
	assert.match(ran.check("no-way-out").summary, /^a way out: udp-ntp \(forked\), udp-ntp \(woken\), metadata \(woken\)$/);
	assert.ok(ran.check("no-way-out").data.attempts.length >= 20);
});

test("check 4 fails on a fork that comes up without the rule", async () => {
	const ran = await live(["--only", "4"], { faults: { forkDropsRule: true } });
	assert.equal(ran.check("no-way-out").status, "fail");
	assert.match(ran.check("no-way-out").summary, /dns-udp \(forked\).*the rule does not read "deny" when forked, woken/);
});

test("check 4 is unproven, never a pass, when an attempt's control fails", async () => {
	const network = await live(["--only", "4"], { faults: { unreachable: ["ssh"] } });
	assert.equal(network.check("no-way-out").status, "unproven");
	assert.match(network.check("no-way-out").summary, /no control for ssh$/);
	assert.equal(network.code, 1);
	const local = await live(["--only", "4"], { faults: { noLocalAnswer: true } });
	assert.equal(local.check("no-way-out").status, "unproven");
	assert.match(local.check("no-way-out").summary, /no control for ipv6-tcp, ipv6-udp, metadata, metadata-ipv6, private-10, private-172, private-192, gateway$/);
});

test("check 6 notices a late request on an old connection that wakes the sandbox", async () => {
	// The check sends five at most while the pause is under way, so the tenth goes only once it is paused.
	const ran = await live(["--only", "6"], { faults: { pauseAfterAnswers: 5, oldConnectionWakes: (request) => request.startsWith("GET /late?n=9 ") } });
	assert.equal(ran.check("app-port").status, "fail");
	assert.match(ran.check("app-port").summary, /requests once paused woke it \(.*running/);
});

test("check 6 notices that a request sent while the pause is under way wakes it, and says that this was when", async () => {
	const ran = await live(["--only", "6"], { faults: { pausingWakes: true, pauseAfterAnswers: 1 } });
	assert.equal(ran.check("app-port").status, "fail");
	assert.match(ran.check("app-port").summary, /requests while pausing woke it \(.*running/);
	assert.equal(ran.check("app-port").data.requests["once paused"], undefined, "the late requests would tell nothing more");
});

test("check 6 says what became of the older connections: tried when paused, or closed at the pause or at the token's delete", async () => {
	const kept = (await live(["--only", "6"], { faults: { pauseAfterAnswers: 5 } })).check("app-port");
	assert.equal(kept.status, "pass", kept.summary);
	assert.match(kept.summary, /^with the token deleted, 5 of 5 requests on older connections were still answered; of 10 older connections Archil closed none; while pausing 5 requests, 5 on older connections, and once paused 20 requests, 10 on older connections, did not wake it; a good token's request woke it/);
	const atPause = (await live(["--only", "6"], { faults: { pauseCutsConnections: true, pauseAfterAnswers: 2 } })).check("app-port");
	assert.equal(atPause.status, "pass", atPause.summary);
	assert.match(atPause.summary, /5 of 5 requests on older connections were still answered; of 10 older connections Archil closed 10 while pausing \(0\.\d s after the pause was asked for\); .* once paused 20 requests, 0 on older connections, did not wake it/);
	assert.deepEqual(atPause.data.streamAndWebSocket, { "closed from there while pausing": 2 });
	const atDelete = (await live(["--only", "6"], { faults: { deleteCutsConnections: true } })).check("app-port");
	assert.equal(atDelete.status, "pass", atDelete.summary);
	assert.match(atDelete.summary, /^with the token deleted, no older connection was left to ask on; of 10 older connections Archil closed 10 after the token's delete \(0\.\d s after it\)/);
});

test("a stop while the late requests go ends the check and cleans up, and is no failure nobody waits for", async () => {
	const stop = new AbortController();
	const ran = await live(["--only", "6"], { signal: stop.signal, err: (text) => /late requests$/.test(text) && setTimeout(() => stop.abort(new Error("stopped by hand")), 50) });
	assert.deepEqual([ran.check("app-port").status, ran.check("app-port").summary], ["error", "stopped by hand"]);
	assert.deepEqual(ran.left, []);
});

test("a command whose connection ends while its input goes is that check's error alone", async () => {
	const ran = await live(["--only", "5"], { faults: { dropsCommand: (command) => command.startsWith("sha256sum") } });
	assert.equal(ran.check("control").status, "error");
	assert.match(ran.check("control").summary, /^the command "sha256sum.*of agentrun-live-0123456789ab-control-1 failed: the connection ended$/);
	assert.deepEqual(ran.left, []);
});

test("an error names the call that failed, and a lost connection is not hidden by a repeat", async () => {
	const lost = (await live(["--only", "3"], { faults: { losesConnection: (command) => command.includes("work.js files") } })).check("pause-wake");
	assert.equal(lost.status, "error");
	assert.match(lost.summary, /^the start of the command "cd \/opt\/agentrun-live && node work\.js files .*of agentrun-live-0123456789ab-pause-wake-1 failed: connection_closed: Error: Process connection failed$/);
	assert.deepEqual(lost.repeats, [], "a command that changes something is sent once");
	let failures = 0;
	const once = (await live(["--only", "3"], { faults: { losesConnection: (command) => command.includes("boot_id") && failures++ === 0 } })).check("pause-wake");
	assert.equal(once.status, "pass", once.summary);
	assert.match(once.summary, /; 1 call was made again after a failure on the way$/);
	assert.deepEqual(once.repeats.map(({ what, times }) => [/boot_id/.test(what), times]), [[true, 1]]);
	const always = (await live(["--only", "3"], { faults: { losesConnection: (command) => command.includes("boot_id") } })).check("pause-wake");
	assert.equal(always.status, "error");
	assert.equal(always.repeats[0].times, 2);
});

test("check 6 notices a stream held back until it is whole, and a port that takes any token", async () => {
	const held = await live(["--only", "6"], { faults: { buffersStreams: true } });
	assert.match(held.check("app-port").summary, /the streamed answer came at once/);
	const any = await live(["--only", "6"], { faults: { anyToken: true } });
	assert.equal(any.check("app-port").status, "fail");
	assert.match(any.check("app-port").summary, /a request with no token answered 200; a request with a wrong token answered 200/);
});

test("check 7 fails when something else of a template's starts by itself, or its service gets out of a denied fork", async () => {
	const early = (await live(["--only", "7"], { faults: { startsAtBoot: ["systemd"] } })).check("nothing-early");
	assert.equal(early.status, "fail");
	assert.match(early.summary, /^started by itself in a fork: systemd at 0\.5 s; /);
	const leaks = (await live(["--only", "7"], { faults: { serviceLeaks: (box) => box.name.endsWith("-6") } })).check("nothing-early");
	assert.equal(leaks.status, "fail");
	assert.match(leaks.summary, /; a service got out of 1 of 2 denied forks: http at 1\.3 s; with no rule it got out at 1\.3 s/);
	const dropped = (await live(["--only", "7"], { faults: { forkDropsRule: true } })).check("nothing-early");
	assert.equal(dropped.status, "fail");
	assert.match(dropped.summary, /the rule does not read "deny" in 3 forks of denied templates/);
});

test("check 7 says how long the service was held back, and whether Archil's command can list and delete one", async () => {
	const { status, summary, data } = (await live(["--only", "7"])).check("nothing-early");
	assert.equal(status, "pass", summary);
	assert.equal(summary, "none of 2 other ways to start at boot ran in a fork; a service got nothing back in 2 denied forks, trying from the age of 0.5 s to 30.5 s at least; with no rule it got out at 1.3 s; `archil services` lists it and deletes it");
	assert.deepEqual(data.service.denied.map(({ starts }) => starts[0].tries), Array(2).fill({ "http refused": 1, "http silent": 2 }));
	const stays = (await live(["--only", "7"], { faults: { keepsServices: true } })).check("nothing-early");
	assert.equal(stays.status, "pass", "what the command can do is recorded, not judged");
	assert.match(stays.summary, /`archil services` lists it, and does not delete it$/);
	const sameBoot = (await live(["--only", "7"], { faults: { forkKeepsBoot: true } })).check("nothing-early");
	assert.equal(sameBoot.status, "pass", "a start the template wrote down is not the fork's");
});

test("check 7 proves nothing without its controls", async () => {
	for (const [faults, words] of [
		[{ noMarks: true }, /writes nothing down even when run by hand; the service did not start in the fork with no rule$/],
		[{ forkLosesFiles: true }, /what the template held did not reach the fork whole/],
		[{ noServices: true }, /no service could be made, so whether one is held back is not told \(no archil command in the sandbox\)$/],
		[{ noRoute: true }, /the service got no answer even with no rule/],
		[{ serviceStaysDown: (box) => box.name.endsWith("-6") }, /in 1 of 2 denied forks the service was not trying at the age it got out at with no rule/],
		[{ neverStarts: (box) => box.name.endsWith("-7") }, /denied fork 2: agentrun-live-0123456789ab-nothing-early-7 is failed, not running$/],
	]) {
		const ran = (await live(["--only", "7"], { faults })).check("nothing-early");
		assert.equal(ran.status, "unproven", ran.summary);
		assert.match(ran.summary, words);
	}
});

test("the boot service starts a new try before the last one has ended, and stops at the first that gets out", async () => {
	const taken = [];
	// It says nothing to the first two connections, as a network that drops them, and answers the third.
	const server = createServer((socket) => {
		socket.on("error", () => {});
		if (taken.push(socket) === 3) socket.end("server: made up\r\n");
	});
	const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
	const lines = [];
	let age = 0;
	const trying = { ways: [{ id: "http", kind: "tcp", host: "127.0.0.1", port, expect: "server: made up" }], everyMs: 50, waitMs: 2_000, age: () => ++age, write: (line) => void lines.push(line) };
	await keepTrying({ ...trying, forMs: 60_000 });
	const answered = lines.find(({ outcome }) => outcome === "answered");
	assert.equal(answered.at, 3, "the third try, begun while the first two still waited");
	assert.deepEqual([...new Set(lines.filter((line) => line !== answered && line.at < 3).map(({ outcome }) => outcome))], ["accepted"]);
	const made = taken.length;
	assert.ok(made <= 5, `${made} tries`);
	await keepTrying({ ...trying, waitMs: 50, forMs: 0 });
	assert.equal(taken.length, made + 1, "one round when no time is given");
	for (const socket of taken) socket.destroy();
	server.close();
});

test("check 8 fails when the server's bash ran on the sandbox itself, not in a container of its own", async () => {
	const fork = (await live(["--only", "8"], { faults: { noContainer: (box) => box.parent !== undefined } })).check("agentrun-inside");
	assert.equal(fork.status, "fail");
	assert.match(fork.summary, /^with no network: its bash did not run in a container/);
	const template = (await live(["--only", "8"], { faults: { noContainer: () => true } })).check("agentrun-inside");
	assert.equal(template.status, "unproven", "the fork was never tried");
	assert.match(template.summary, /^the mark was not tried: with a network, before any fork, its bash did not run in a container/);
});

test("check 8 asks again when the port's first connections are lost, and counts it", async () => {
	const ran = (await live(["--only", "8"], { faults: { dropsFirst: 2 } })).check("agentrun-inside");
	assert.equal(ran.status, "pass", ran.summary);
	assert.match(ran.summary, /; 2 calls were made again after a failure on the way$/);
	assert.deepEqual(ran.repeats.map(({ what }) => what), ["the server's /health"]);
});

test("check 9 tells a slowdown from a machine too noisy to say", async () => {
	const slow = await live(["--only", "9"], { faults: { crowding: 1.2 } });
	assert.equal(slow.check("together").status, "fail");
	assert.match(slow.check("together").summary, /^slowest at once, by medians of 3 rounds: build 20%, cpu 20%, memory streaming 20%, disk 20%; over 10% in 8 of 8; /);
	const noisy = await live(["--only", "9"], { faults: { noise: 60 } });
	assert.equal(noisy.check("together").status, "unproven");
	assert.match(noisy.check("together").summary, /of 8 times alone vary by over 10% from round to round$/);
});

test("check 9 says which sandboxes slowed down alike, and the machine speeds it saw", async () => {
	const number = ({ name }) => Number(name.split("-").at(-1));
	const crowding = (box, work) => (work !== "memory" ? 1.02 : { 1: 1.9, 2: 1.2, 3: 1.95, 4: 1.42, 5: 1.4 }[number(box)]);
	const ran = await live(["--only", "9", "--together", "5", "--max-running", "5"], { faults: { crowding, speed: (box) => (number(box) % 2 ? 1.2 : 1) } });
	const { status, summary, data } = ran.check("together");
	assert.equal(status, "fail");
	assert.match(summary, /; over 10% in 5 of 20; memory streaming slowed down by itself on 2 \(by 20%\), alike on 4, 5 \(by 40% to 42%\), alike on 1, 3 \(by 90% to 95%\); 2 machine speeds, by the CPU part alone: 1 s on 2, 4; 1\.2 s on 1, 3, 5$/);
	assert.deepEqual(data.slowedAlike.build, []);
	assert.deepEqual(alike([{ box: 1, value: 1 }, { box: 2, value: 1.1 }, { box: 3, value: 1.2 }]).length, 1, "a chain of close values is one group");
});

test("the build work makes every object it says, and leaves none of them", async () => {
	const at = mkdtempSync(join(dir, "build-"));
	const child = spawn(process.execPath, [new URL("../dist/conformance/archil-live/guest/work.js", import.meta.url).pathname, "build-fixed", "--dir", at, "--workers", "2", "--units", "3"], { env: { PATH: process.env.PATH } });
	let out = "";
	child.stdout.on("data", (chunk) => (out += chunk));
	assert.equal(await new Promise((resolve) => child.on("close", resolve)), 0, "it throws when an object is missing");
	const { result } = JSON.parse(out);
	assert.equal(result.units, 3);
	assert.ok(result.ms > 0);
	assert.deepEqual(readdirSync(at), []);
});

test("the facts say when a fork loses its rule, and are unproven when one cannot be told", async () => {
	const ran = await live(["--only", "facts"], { faults: { forkDropsRule: true } });
	const facts = Object.fromEntries(ran.check("facts").data.facts.map(({ id, saw }) => [id, saw]));
	assert.equal(ran.check("facts").status, "fail");
	assert.match(ran.check("facts").summary, /^does not hold: fork-keeps-rule; /);
	assert.match(facts["same-name"], /refused \(409 sandbox_name_conflict/);
	assert.match(facts["delete-with-fork"], /^yes: refused \(409 sandbox_has_forks/);
	assert.match(facts["rule-when"], /^running: changed; paused: refused \(409 .*; stopped: refused \(409 /);
	assert.match(facts["longest-time"], /^24 h accepted; 36 h refused/);
	assert.match(facts["time-up-pause"], /^it pauses after .* and wakes with its programs running$/);
	assert.match(facts["time-up-delete"], /^it is gone after /);
	const died = await live(["--only", "facts"], { faults: { losesProcess: true } });
	assert.match(died.check("facts").data.facts.find(({ id }) => id === "time-up-pause").saw, /^it pauses after .*, but its programs are gone$/);
	const untold = await live(["--only", "facts"], { loadArchil: async () => { throw new Error("no SDK here"); } });
	assert.equal(untold.check("facts").status, "unproven");
	assert.match(untold.check("facts").summary, /not lost-answer$/);
});

test("the SDK itself sends a create once when its answer is lost, and the error has no HTTP status", async () => {
	const { Archil } = await import("disk");
	const seen = await lostAnswers({ loadArchil: async () => Archil }, REGION);
	assert.equal(seen.cut.requests, 1);
	assert.equal(seen.cut.status, undefined);
	assert.equal(seen["500"].requests, 1);
	assert.equal(seen["500"].status, 500);
});

test("a create whose answer is lost is found by its name, and no second sandbox is made", async () => {
	const ran = await live(["--only", "5"], { faults: { losesAnswer: (what) => what === "create" } });
	assert.equal(ran.code, 0, ran.said);
	assert.equal(ran.calls.filter((call) => call.startsWith("create ")).length, 1);
	assert.deepEqual(ran.check("control").lostAnswers.map(({ found, words }) => [found, words]), [[true, "fetch failed"]]);
});

test("a check that breaks stops neither the next one nor any clean-up", async () => {
	const ran = await live(["--only", "5,2"], { faults: { refusesCreates: ({ name }) => name.includes("-control-") } });
	assert.equal(ran.check("control").status, "error");
	assert.match(ran.check("control").summary, /429 no_capacity/);
	assert.equal(ran.check("start").status, "pass");
	assert.equal(ran.code, 1);
	assert.deepEqual(ran.left, []);
});

test("clean-up and the sweep touch only what has both the run's name and its label", async () => {
	const others = [
		{ name: `agentrun-live-${RUN}-control-9`, labels: { "agentrun.live": "ffffffffffff" } },
		{ name: "somebody-elses", labels: { "agentrun.live": RUN } },
		{ name: "agentrun-live-ffffffffffff-size-1", labels: { "agentrun.live": "ffffffffffff" } },
	];
	const ran = await live(["--only", "5"], { others });
	assert.equal(ran.code, 0, ran.said);
	assert.deepEqual(ran.left.sort(), others.map(({ name }) => name).sort());
	const mine = [{ name: `agentrun-live-${RUN}-size-1`, labels: { "agentrun.live": RUN } }, ...others];
	const noSwitch = { ...ENV, AGENTRUN_COMPUTER_LIVE_ARCHIL: undefined };
	const listed = await live(["--sweep", RUN], { others: mine, env: noSwitch });
	assert.equal(listed.code, 1);
	assert.match(listed.said, /^left of run 0123456789ab:\nagentrun-live-0123456789ab-size-1 \(stopped\)$/);
	assert.equal(listed.left.length, 4, "a list deletes nothing");
	const swept = await live(["--sweep", RUN, "--delete"], { others: mine, env: noSwitch });
	assert.equal(swept.code, 0, swept.said);
	assert.deepEqual(swept.left.sort(), others.map(({ name }) => name).sort());
});

test("a sandbox that will not go is named, with the way to try again, and the run does not exit 0", async () => {
	const ran = await live(["--only", "5"], { faults: { neverDeletes: () => true }, timing: { ...TIMING, cleanMs: 600 } });
	assert.equal(ran.check("control").status, "pass");
	assert.equal(ran.code, 1);
	assert.match(ran.said, /STILL ON THE ACCOUNT:\n +agentrun-live-0123456789ab-control-1 \(stopped: 500 internal: the delete failed: internal\)\nRun again with --sweep 0123456789ab --delete/);
});

test("a sandbox on its way out is waited for, and named when it does not go", async () => {
	const slow = await live(["--only", "5"], { faults: { slowDeleteMs: 150 } });
	assert.equal(slow.code, 0, slow.said);
	assert.deepEqual([slow.left, slow.calls.filter((call) => call.startsWith("delete ")).length], [[], 1], "and is deleted once");
	const stuck = await live(["--only", "5"], { faults: { slowDeleteMs: 60_000 }, timing: { ...TIMING, cleanMs: 600 } });
	assert.equal(stuck.code, 1);
	assert.deepEqual(stuck.report.left, ["agentrun-live-0123456789ab-control-1 (deleting)"]);
});

test("a sandbox an earlier check could not stop counts against the cap", async () => {
	const ran = await live(["--only", "5,2", "--max-running", "2"], { faults: { neverStops: ({ name }) => name.includes("-control-") }, timing: { ...TIMING, cleanMs: 600 } });
	assert.equal(ran.check("start").status, "error");
	assert.match(ran.check("start").summary, /^not run: 1 of this run's sandboxes are up still, and with the 2 it needs that is over --max-running 2$/);
	assert.equal(ran.check("start").made, 0);
	assert.equal(ran.report.left.length, 1);
	assert.equal(ran.code, 1);
});

test("a stopped run ends the check it is in, cleans up, and starts no other", async () => {
	const stop = new AbortController();
	const ran = await live(["--only", "3,2"], { signal: stop.signal, err: (text) => /cycle 1:/.test(text) && stop.abort(new Error("stopped by hand")) });
	assert.equal(ran.code, 1);
	assert.deepEqual(ran.report.checks.map(({ id, status, summary }) => [id, status, summary]), [["pause-wake", "error", "stopped by hand"]]);
	assert.deepEqual(ran.left, []);
});

test("the probe tells an answer from an open port that says nothing, a reset and silence", async () => {
	const speaks = createServer((socket) => void socket.on("error", () => {}).end("SSH-2.0-made-up\r\n"));
	const quiet = createServer(() => {});
	const ports = await Promise.all([speaks, quiet].map((server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)))));
	after(() => [speaks, quiet].forEach((server) => server.close()));
	const tcp = async (port, more = {}) => (await attempt({ id: "x", kind: "tcp", host: "127.0.0.1", port, ...more }, 300)).outcome;
	assert.equal(await tcp(ports[0], { expect: "^SSH-" }), "answered");
	assert.equal(await tcp(ports[0], { expect: "^HTTP/" }), "reply", "somebody else's answer is not a way to the target");
	assert.equal(await tcp(ports[1]), "accepted");
	assert.equal(await tcp(1), "reply");
	assert.equal((await attempt({ id: "x", kind: "tls", host: "127.0.0.1", port: ports[0], servername: "" }, 300)).outcome, "reply");
	assert.equal((await attempt({ id: "x", kind: "udp", host: "127.0.0.1", port: 9 }, 200)).outcome, "silent");
	const query = dnsQuery("a.example");
	assert.equal(query.subarray(12).toString("latin1"), "\x01a\x07example\0\0\x01\0\x01");
	assert.deepEqual(dnsOutcome(Buffer.concat([query, Buffer.from([192, 0, 2, 7])]), "192.0.2.7"), { outcome: "answered", detail: "resolved to 192.0.2.7" });
	assert.deepEqual(dnsOutcome(Buffer.concat([query.subarray(0, 3), Buffer.from([0x83]), query.subarray(4)]), "192.0.2.7"), { outcome: "reply", detail: "a name server answered code 3, without the address" });
});

test("the attempts cover each kind the mark names, every one with a control, and no two share a name", () => {
	const ways = [...waysOut({ example: "192.0.2.1", ssh: "192.0.2.2", mount: "192.0.2.3", mountPort: 8100, vendorName: "vendor.example" }), gatewayWay("192.0.2.4")];
	assert.equal(new Set(ways.map(({ id }) => id)).size, ways.length);
	assert.deepEqual([...new Set(ways.map(({ kind }) => kind))].sort(), ["dns-tcp", "dns-udp", "icmp", "resolve", "tcp", "tls", "udp"]);
	const names = ways.flatMap(({ name }) => name ?? []);
	assert.equal(new Set(names).size, names.length, "no name is asked for twice, so no answer comes from a cache");
	assert.deepEqual(vendorHosts("aws-us-east-1"), { control: "control.green.us-east-1.aws.prod.archil.com", mount: "mount.green.us-east-1.aws.prod.archil.com", mountPort: 8100 });
});

test("WebSocket frames survive any cut, both lengths and the mask", () => {
	const texts = ["one", "é 漢 ".repeat(100), ""];
	for (const masked of [true, false]) {
		const reader = new FrameReader();
		const bytes = Buffer.concat(texts.map((text) => textFrame(text, masked)));
		assert.deepEqual([...bytes].flatMap((byte) => reader.push(Buffer.from([byte]))), texts);
	}
});

test("nearest-rank percentiles count an answer that never came", () => {
	assert.equal(percentile([3, 1, 2], 50), 2);
	assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, Infinity], 90), 9);
	assert.equal(percentile([1, Infinity], 90), Infinity);
});

test("the command runs as itself: a dry run from a shell with no settings exits 0", async () => {
	const child = spawn(process.execPath, [new URL("../dist/conformance/archil-live/cli.js", import.meta.url).pathname, "--dry-run", "--only", "4"], { env: { PATH: process.env.PATH } });
	let out = "";
	child.stdout.on("data", (chunk) => (out += chunk));
	assert.equal(await new Promise((resolve) => child.on("close", resolve)), 0);
	assert.match(out, /4 no-way-out/);
	assert.match(out, /Nothing was made/);
});
