// The listed browser's image (browser/Dockerfile) with its real Chromium, sandbox on, against a hostile page and against a
// program that runs as the browser's own user, on real Docker. It runs only where AGENTRUN_LISTED_BROWSER_IMAGE names a
// built image, since a build fetches a whole Chromium (the Dockerfile says how to make one):
//
//	AGENTRUN_LISTED_BROWSER_IMAGE=agentrun-browser:<hash> node --test test/docker/listed-browser.docker.test.mjs
//
// Nothing leaves this machine: the browser, the listed site and everything else are three containers on an internal
// macvlan network of addresses the proxy takes for public, which gives this machine no route. The browser's container is
// let make user namespaces (seccomp off), as a sandbox's own kernel lets it, for Chromium's sandbox.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";

const IMAGE = process.env.AGENTRUN_LISTED_BROWSER_IMAGE;
const FIXTURES = fileURLToPath(new URL("../fixtures/listed-browser/", import.meta.url));
const SITE = "7.77.77.2";
const ELSEWHERE = "7.77.77.3";
const BROWSER = "7.77.77.4";
const LISTED = "app.example.com";
const docker = (args, input) => execFileSync("docker", args, { encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"], timeout: 90_000 });

describe("the listed browser's image", { skip: IMAGE ? false : "set AGENTRUN_LISTED_BROWSER_IMAGE to an image built from browser/Dockerfile", timeout: 240_000 }, () => {
	const run = `listed-browser-${randomBytes(4).toString("hex")}`;
	const secret = randomBytes(32).toString("base64url");
	const [site, elsewhere, browser] = ["site", "elsewhere", "browser"].map((name) => `${run}-${name}`);
	const inBrowser = (...args) => docker(["exec", browser, ...args]);
	const start = (settings) => {
		const { status, stdout } = spawnSync("docker", ["exec", "-i", "-e", "VENDOR_VALUE=vendor", browser, "/usr/local/sbin/agentrun-browser", "start"], { input: JSON.stringify(settings), encoding: "utf8", timeout: 90_000 });
		return { status, line: JSON.parse(stdout) };
	};
	const settings = () => ({ only: [{ host: LISTED, addresses: [SITE] }], secret, deadline: new Date(Date.now() + 200_000).toISOString(), window: { width: 1280, height: 720 } });
	/** The processes of a user in the browser's container, zombies aside, the oldest first, as [pid, arguments]. */
	const processes = (uid) =>
		inBrowser("sh", "-c", `for p in /proc/[0-9]*; do [ "$(stat -c %u $p 2>/dev/null)" = ${uid} ] || continue; a=$(tr '\\0' ' ' < $p/cmdline) && [ -n "$a" ] && echo "\${p#/proc/} $a"; done; true`)
			.split("\n").filter(Boolean).map((line) => [Number(line.split(" ")[0]), line]).sort(([a], [b]) => a - b);
	const arrived = (name) => docker(["logs", name]).split("\n").filter((line) => line !== "" && line !== "up");

	before(() => {
		docker(["network", "create", "--driver", "macvlan", "--internal", "--subnet", "7.77.77.0/28", run]);
		const container = (name, ip, args, command) => docker(["run", "--detach", "--init", "--name", name, "--network", run, "--ip", ip, "--volume", `${FIXTURES}:/fixtures:ro`, ...args, IMAGE, ...command]);
		const cert = `openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=${LISTED} -keyout /tmp/key.pem -out /tmp/cert.pem 2>/dev/null`;
		container(site, SITE, [], ["sh", "-c", `${cert} && exec node /fixtures/internet.mjs site /tmp`]);
		container(elsewhere, ELSEWHERE, [], ["node", "/fixtures/internet.mjs", "elsewhere"]);
		container(browser, BROWSER, ["--security-opt", "seccomp=unconfined", "--shm-size", "512m", "--memory", "2g"], ["sleep", "infinity"]);
		// Every name asked of DNS there would arrive elsewhere.
		inBrowser("sh", "-c", `echo nameserver ${ELSEWHERE} > /etc/resolv.conf`);
		for (const name of [site, elsewhere]) for (let tries = 0; tries < 100 && !docker(["logs", name]).includes("up\n"); tries++) spawnSync("sleep", ["0.1"]);
	});
	after(() => {
		for (const name of [site, elsewhere, browser]) spawnSync("docker", ["rm", "--force", "--volumes", name], { stdio: "ignore" });
		spawnSync("docker", ["network", "rm", run], { stdio: "ignore" });
	});

	it("starts Chromium with its sandbox on, beside a gate of another user, neither with a capability, a privilege to gain or the vendor's environment", () => {
		assert.deepEqual(start(settings()), { status: 0, line: { ready: true, port: 8722 } });
		const [gate, page] = [processes(2520), processes(2521)];
		assert.equal(gate.length, 1);
		assert.ok(page.length > 3 && !page.some(([, args]) => args.includes("--no-sandbox")));
		for (const [uid, [pid]] of [[2520, gate[0]], [2521, page[0]]]) {
			const status = inBrowser("cat", `/proc/${pid}/status`);
			for (const line of [/^CapPrm:\t0+$/m, /^CapInh:\t0+$/m, /^CapBnd:\t0+$/m, /^NoNewPrivs:\t1$/m, /^Groups:\t\s*$/m]) assert.match(status, line);
			const environment = docker(["exec", "--user", `${uid}:${uid}`, browser, "cat", `/proc/${pid}/environ`]);
			assert.ok(environment.includes("PATH=") && !environment.includes("VENDOR_VALUE") && !environment.includes(secret));
		}
		// Chromium's sandbox is on: a renderer is in a process namespace of its own, under a system call filter.
		const renderer = inBrowser("cat", `/proc/${page.find(([, args]) => args.includes("--type=renderer"))[0]}/status`);
		assert.match(renderer, /^NSpid:\t\d+\t\d+/m);
		assert.match(renderer, /^Seccomp:\t2$/m);
		// A capability Chromium's sandbox holds counts only in a user namespace of its own, whose one user is Chromium's.
		const map = (pid) => inBrowser("cat", `/proc/${pid}/uid_map`).trim().split(/\s+/).join(" ");
		const whole = map(1);
		for (const [pid] of page) {
			const held = inBrowser("cat", `/proc/${pid}/status`).match(/^CapEff:\t(\w+)$/m)[1];
			if (/[^0]/.test(held)) assert.ok(map(pid) !== whole && / 2521 1$/.test(map(pid)), `${pid} holds ${held} over ${map(pid)}`);
		}
		assert.equal(inBrowser("find", "/", "-xdev", "-type", "f", "-perm", "/6000"), "");
	});

	it("a hostile page reaches the listed host and nothing else: no request, socket, STUN packet or DNS question arrives anywhere", () => {
		const said = JSON.parse(docker(["exec", "-i", site, "node", "/fixtures/driver.mjs", `ws://${BROWSER}:8722/devtools/browser`, LISTED, "evil.example", ELSEWHERE], secret));
		assert.equal(said.title, "listed");
		assert.deepEqual(said.sizes, [[1280, 720], [1280, 720]], "the page it starts with and a new tab's have the size asked for, Chromium's own bars aside");
		assert.equal(said.own, "reached /own", "its own host works");
		for (const [way, came] of Object.entries(said.results)) assert.doesNotMatch(came, /^reached/, way);
		assert.equal(said.results.metadata, "refused by the proxy: not-listed");
		assert.equal(Object.keys(said.results).length, 15);
		assert.deepEqual(said.candidates, [], "no ICE candidate");
		assert.match(said.away, /^net::ERR_/);
		assert.deepEqual(arrived(elsewhere), []);
		const requests = arrived(site);
		assert.ok(requests.includes("request /own") && requests.every((line) => line.startsWith("request ")), `port 443 alone: ${requests}`);
	});

	it("a program of the browser's user can't read the secret, touch the gate or use the relay; the network around the proxy is the vendor's rule to close", () => {
		const [[gate]] = processes(2520);
		const said = JSON.parse(docker(["exec", "--user", "2521:2521", browser, "node", "/fixtures/broken-out.mjs", String(gate), ELSEWHERE]));
		assert.equal(said.uid, 2521);
		assert.ok(said.seen.includes("gate.js") && !said.seen.includes(secret), "every argument and environment it can read");
		assert.deepEqual(said.gate, { environ: "EACCES", mem: "EACCES", maps: "EACCES", fd: "EACCES" });
		assert.deepEqual([said.directory, said.program, said.kill], ["EACCES", "EACCES", "EPERM"]);
		assert.match(said.relay, /^HTTP\/1\.1 401 /);
		assert.match(said.guess, /^HTTP\/1\.1 401 /);
		assert.match(said.proxy, /^HTTP\/1\.1 403 /);
		// The limit this package can't hold from inside: main.ts says so, and this shows the other container hears what comes.
		assert.equal(said.around, "connected");
		assert.deepEqual(arrived(elsewhere), ["tcp 443"]);
	});

	it("ending it leaves no process of either user, one that left Chromium's group included, and the sandbox takes no second browser", () => {
		docker(["exec", "--detach", "--user", "2521:2521", browser, "setsid", "sleep", "900"]);
		const [supervisor] = processes(0).find(([, args]) => args.includes("main.js supervise"));
		inBrowser("kill", "-TERM", String(supervisor));
		for (let tries = 0; tries < 50 && processes(0).some(([pid]) => pid === supervisor); tries++) spawnSync("sleep", ["0.1"]);
		assert.deepEqual([...processes(2520), ...processes(2521)], []);
		const again = start(settings());
		assert.equal(again.status, 1);
		assert.match(again.line.failed, /takes one browser in its life/);
	});
});
