// The live checks for a long-lived Archil sandbox (src/conformance/archil-live/), against a stand-in for Archil's SDK:
// each check passes on a vendor that keeps its word and fails on one that breaks it in that check's own way; a run makes,
// counts and deletes only its own sandboxes; and nothing it prints or writes holds a key or a token.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { attempt, dnsOutcome, dnsQuery } from "../dist/conformance/archil-live/guest/probe.js";
import { FrameReader, textFrame } from "../dist/conformance/archil-live/guest/ws.js";
import { gatewayWay, waysOut } from "../dist/conformance/archil-live/attempts.js";
import { percentile } from "../dist/conformance/archil-live/check.js";
import { liveChecks } from "../dist/conformance/archil-live/checks/index.js";
import { lostAnswers } from "../dist/conformance/archil-live/checks/facts.js";
import { main, parse } from "../dist/conformance/archil-live/cli.js";
import { mostCost } from "../dist/conformance/archil-live/report.js";
import { cut, Redactor, tail, vendorHosts, wordsOf } from "../dist/conformance/archil-live/vendor.js";
import { fakeArchilLive, KEY, REGION } from "./fake-archil-live.mjs";

const ENV = { AGENTRUN_COMPUTER_LIVE_ARCHIL: "1", COMPUTER_ARCHIL_API_KEY: KEY, COMPUTER_ARCHIL_REGION: REGION };
/** Sizes this machine can give several times over, and waits a vendor that answers at once does not need. */
const SMALL = ["--cpus", "1", "--memory-gb", "0.0625", "--disk-gb", "0.01", "--transfer-mb", "0.3", "--late", "20", "--cycles", "2"];
const TIMING = { pollMs: 10, callMs: 5_000, stateMs: 5_000, lookupMs: 200, answerMs: 3_000, lateMs: 300, quietMs: 150, cleanMs: 600, probeMs: 100, bootWatchMs: 20 };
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
	assert.deepEqual([options.forks, options.cycles, options.together], [2, 3, 2]);
	const full = parse(["--full", "--cycles", "7"]).options;
	assert.deepEqual([full.forks, full.cycles, full.together, full.lateRequests], [30, 7, 10, 100], "a flag of its own wins over --full");
	assert.match(parse(["--"]).run, /^[0-9a-f]{12}$/);
	for (const [args, words] of [[["--only", "10"], /is no check/], [["--forks", "0"], /over 0/], [["--forks"], /needs a value/], [["--run", "mine"], /not a run id/], [["--server", "x; rm -rf /"], /npm version/], [["--delete"], /goes with --sweep/], [["--together", "5"], /over --max-running 4/], [["--nope"], /unknown option/]]) {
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
	const stuck = await live(["--only", "2", "--forks", "3", "--max-running", "1"], { faults: { staysPending: () => true }, timing: { ...TIMING, stateMs: 200 } });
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
	const ran = await live(["--only", "6"], { faults: { oldConnectionWakes: true } });
	assert.equal(ran.check("app-port").status, "fail");
	assert.match(ran.check("app-port").summary, /late requests woke it \(.*running/);
});

test("check 6 says how many late requests an older connection carried, and that none could when the pause closed them", async () => {
	const kept = (await live(["--only", "6"])).check("app-port");
	assert.equal(kept.status, "pass", kept.summary);
	assert.match(kept.summary, /^20 late requests, 10 of them on the 10 older connections still open at the pause, did not wake it; /);
	const cut = (await live(["--only", "6"], { faults: { pauseCutsConnections: true } })).check("app-port");
	assert.equal(cut.status, "pass", cut.summary);
	assert.match(cut.summary, /^20 late requests, 0 of them on the 10 older connections/);
});

test("a stop while the late requests go ends the check and cleans up, and is no failure nobody waits for", async () => {
	const stop = new AbortController();
	const ran = await live(["--only", "6"], { signal: stop.signal, err: (text) => /late requests$/.test(text) && setTimeout(() => stop.abort(new Error("stopped by hand")), 50) });
	assert.deepEqual([ran.check("app-port").status, ran.check("app-port").summary], ["error", "stopped by hand"]);
	assert.deepEqual(ran.left, []);
});

test("a command whose connection ends while its input goes is that check's error alone", async () => {
	const ran = await live(["--only", "5"], { faults: { dropsCommand: (command) => command.startsWith("sha256sum") } });
	assert.deepEqual([ran.check("control").status, ran.check("control").summary], ["error", "the connection ended"]);
	assert.deepEqual(ran.left, []);
});

test("check 6 notices a stream held back until it is whole, and a port that takes any token", async () => {
	const held = await live(["--only", "6"], { faults: { buffersStreams: true } });
	assert.match(held.check("app-port").summary, /the streamed answer came at once/);
	const any = await live(["--only", "6"], { faults: { anyToken: true } });
	assert.equal(any.check("app-port").status, "fail");
	assert.match(any.check("app-port").summary, /a request with no token answered 200; a request with a wrong token answered 200/);
});

test("check 7 names what started before the rule was read back, and proves nothing when the program itself does not work", async () => {
	const early = await live(["--only", "7"], { faults: { startsAtBoot: ["systemd"], forkDropsRule: true } });
	assert.equal(early.check("nothing-early").status, "fail");
	assert.match(early.check("nothing-early").summary, /started before the rule was read back .*systemd at 0\.5 s, and it reached the internet/);
	assert.equal(early.check("nothing-early").data.deniedBeforeAnyUpdate, false);
	const sameBoot = await live(["--only", "7"], { faults: { forkKeepsBoot: true } });
	assert.equal(sameBoot.check("nothing-early").status, "pass", "a mark the template made is not the fork's");
	for (const [fault, words] of [["noMarks", /no mark even when run by hand/], ["forkLosesFiles", /what the template held did not reach the fork whole/], ["noServices", /a service, could not be planted \(no archil command in the sandbox\)/]]) {
		const ran = await live(["--only", "7"], { faults: { [fault]: true } });
		assert.equal(ran.check("nothing-early").status, "unproven", fault);
		assert.match(ran.check("nothing-early").summary, words);
	}
});

test("check 8 fails when the server's bash ran on the sandbox itself, not in a container of its own", async () => {
	const fork = (await live(["--only", "8"], { faults: { noContainer: (box) => box.parent !== undefined } })).check("agentrun-inside");
	assert.equal(fork.status, "fail");
	assert.match(fork.summary, /^with no network: its bash did not run in a container/);
	const template = (await live(["--only", "8"], { faults: { noContainer: () => true } })).check("agentrun-inside");
	assert.equal(template.status, "unproven", "the fork was never tried");
	assert.match(template.summary, /^the mark was not tried: with a network, before any fork, its bash did not run in a container/);
});

test("check 8 asks again when the port's first connections are lost", async () => {
	const ran = await live(["--only", "8"], { faults: { dropsFirst: 2 } });
	assert.equal(ran.check("agentrun-inside").status, "pass", ran.check("agentrun-inside").summary);
});

test("check 9 tells a slowdown from a machine too noisy to say", async () => {
	const slow = await live(["--only", "9"], { faults: { crowding: 1.2 } });
	assert.equal(slow.check("together").status, "fail");
	assert.match(slow.check("together").summary, /cpu 20%, memory 20%, disk 20%; over 10% in 6 of 6/);
	const noisy = await live(["--only", "9"], { faults: { noise: 60 } });
	assert.equal(noisy.check("together").status, "unproven");
});

test("the facts say when a fork loses its rule, and are unproven when one cannot be told", async () => {
	const ran = await live(["--only", "facts"], { faults: { forkDropsRule: true } });
	const facts = Object.fromEntries(ran.check("facts").data.facts.map(({ id, saw }) => [id, saw]));
	assert.equal(ran.check("facts").status, "fail");
	assert.match(ran.check("facts").summary, /^does not hold: fork-keeps-rule; /);
	assert.match(facts["same-name"], /refused \(409 sandbox_name_conflict/);
	assert.match(facts["delete-with-fork"], /^yes: refused \(409 sandbox_has_forks/);
	assert.match(facts["rule-when"], /^running: accepted; paused: refused \(409 .*; stopped: refused \(409 /);
	assert.match(facts["longest-time"], /^24 h accepted; 36 h refused/);
	assert.match(facts["time-up-pause"], /^it pauses after .* and wakes with its programs running$/);
	assert.match(facts["time-up-delete"], /^it is gone after /);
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
	const ran = await live(["--only", "5"], { faults: { neverDeletes: () => true } });
	assert.equal(ran.check("control").status, "pass");
	assert.equal(ran.code, 1);
	assert.match(ran.said, /STILL ON THE ACCOUNT:\n +agentrun-live-0123456789ab-control-1 \(stopped: 500 internal: internal\)\nRun again with --sweep 0123456789ab --delete/);
});

test("a sandbox an earlier check could not stop counts against the cap", async () => {
	const ran = await live(["--only", "5,2", "--max-running", "2"], { faults: { neverStops: ({ name }) => name.includes("-control-") } });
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
