// Check 8: AgentRun's own server, with its own Docker sandbox, inside a denied fork, from what the template holds. The
// template installs the server from npm and makes one run with a network, which builds the sandbox's image; the fork
// makes the same run with none, asked for from outside through Archil's port. The model is a made-up one in a file (the
// server's --faux): it calls bash once, and what that call wrote says whose machine it ran on.
import { randomBytes } from "node:crypto";
import { type LiveCheck, seconds } from "../check.js";
import { GUEST_DIR } from "../guest.js";
import type { Box, Door, Lab } from "../lab.js";
import { ask } from "../outside.js";
import { cut, DENY, wordsOf } from "../vendor.js";

const DIR = `${GUEST_DIR}/server`;
/** Who runs the server: the user its sandbox's containers run as, who must be able to write the runs' folders. Archil's
 *  image has one of this number already, by a name of its own; another image may have none. */
const UID = 1000;
const NAME = `"$(id -nu ${UID})"`;
const ADD_USER = `getent passwd ${UID} > /dev/null || useradd -m -u ${UID} agentrun; usermod -aG docker ${NAME}; chown -R ${UID}:${UID} ${DIR}`;
const asUser = (command: string) => `runuser -u ${NAME} -- env HOME="$(getent passwd ${UID} | cut -d: -f6)" ${command}`;
const PORT = 7340;
const SIZE = { cpus: 4, memoryGb: 8 };
const FAUX = `const command = '{ cat /etc/os-release; echo "host=$(hostname)"; test -e /.dockerenv && echo in-docker; } > out.txt; cat out.txt';
export default (context, faux) => context.messages.some((m) => m.role === "toolResult")
  ? faux.message("Saved out.txt.")
  : faux.message(faux.toolCall("bash", { command }), { stopReason: "toolUse" });
`;
const AGENT = { definition: { id: "boxed", name: "Boxed", instructions: "Do each step with bash.", place: { mode: "sandbox", box: "docker" }, tools: ["bash", "write", "read"] } };

/** The server's log without its own setup code. */
const SERVER_LOG = `grep -v 'event=request\\|setup#code' ${DIR}/server.log`;

/**
 * Docker's daemon in a control group of its own. It reads what the kernel can limit from the group it runs in, and the
 * root group, where a command of Archil's starts, has no memory.swap.max: it would say that swap has no limit here, and
 * AgentRun's Docker sandbox rightly refuses such a host. First what a stopped machine leaves behind, which the daemon
 * will not start over.
 */
const DOCKERD = `rm -f /var/run/docker.pid /run/docker/containerd/containerd.pid
echo '+cpuset +cpu +io +memory +pids' > /sys/fs/cgroup/cgroup.subtree_control
mkdir -p /sys/fs/cgroup/dockerd
echo $$ > /sys/fs/cgroup/dockerd/cgroup.procs
exec dockerd > /var/log/dockerd.log 2>&1`;

/** Starts Docker's daemon and the server, and waits until the server is ready. The token is this run's own. */
async function up(box: Box, token: string): Promise<{ dockerMs: number; serverMs: number }> {
	const from = performance.now();
	await box.launch(DOCKERD);
	const docker = await box.exec("for i in $(seq 120); do docker info > /dev/null 2>&1 && exit 0; sleep 0.5; done; tail -c 600 /var/log/dockerd.log; exit 1", { timeoutMs: 120_000, anyExit: true });
	if (docker.exitCode !== 0) throw new Error(`Docker's daemon did not start: ${docker.stdout.trim()}`);
	const dockerMs = performance.now() - from;
	await box.launch(`cd ${DIR} && exec ${asUser("node_modules/.bin/agentrun-serve")} --faux ${DIR}/box.mjs --data ${DIR}/data --listen 0.0.0.0 --port ${PORT} > server.log 2>&1`, { AGENTRUN_TOKEN: token, AGENTRUN_TELEMETRY: "0" });
	const server = await box.exec(`for i in $(seq 240); do curl -fsS http://127.0.0.1:${PORT}/v2/health && exit 0; sleep 0.5; done 2> /dev/null; ${SERVER_LOG} | tail -c 600; exit 1`, { timeoutMs: 180_000, anyExit: true });
	if (server.exitCode !== 0) throw new Error(`the server did not start: ${server.stdout.trim()}`);
	return { dockerMs: Math.round(dockerMs), serverMs: Math.round(performance.now() - from - dockerMs) };
}

/** The end of the server's log and of Docker's. */
const logsOf = (box: Box): Promise<string> =>
	box.exec(`${SERVER_LOG} | tail -n 25; echo ---; tail -n 15 /var/log/dockerd.log`, { anyExit: true }).then(({ stdout }) => stdout, wordsOf);

/** One call of the server's API through Archil's port. */
async function api<T>(door: Door, token: string, path: string, body?: unknown): Promise<T> {
	const answer = await ask(door, `/v2${path}`, {
		headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
		...(body === undefined ? {} : { method: "POST", body: Buffer.from(JSON.stringify(body)) }),
	});
	const text = answer.body.toString("utf8");
	if (answer.status >= 300) throw new Error(`${path} answered ${answer.status}: ${cut(text, 300)}`);
	return (path.includes("/files/") ? text : JSON.parse(text)) as T;
}

/** A call that changes nothing, asked again while it fails on the way, each time counted: one lost connection is not the
 *  server's answer. */
async function read<T>(lab: Lab, door: Door, token: string, path: string): Promise<T> {
	for (const end = performance.now() + lab.options.timing.lookupMs; ; ) {
		try {
			return await api<T>(door, token, path);
		} catch (error) {
			if (performance.now() > end) throw error;
			// A run's own id would make every call another one in the count.
			lab.again(`the server's ${path.replace(/^\/runs\/[^/]+/, "/runs/<run>")}`, error);
			await lab.pause(lab.options.timing.pollMs * 4);
		}
	}
}

interface Run {
	status: string;
	error?: { message?: string };
}

/** Asks the agent once and gives what its bash call wrote, when it ran in a container and not on the sandbox itself. */
async function runOnce(lab: Lab, box: Box, door: Door, token: string, ms: number): Promise<{ ms: number; wrote: string }> {
	const from = performance.now();
	// The port answers first: what asks for the run is sent once, and must not be what is lost.
	await read(lab, door, token, "/health");
	const { run_id } = await api<{ run_id: string }>(door, token, "/agents/boxed/runs", { input: { content: "Save what cat /etc/os-release prints in out.txt." } });
	let run: Run;
	do {
		await lab.pause(lab.options.timing.pollMs * 4);
		run = await read<Run>(lab, door, token, `/runs/${run_id}`);
		if (performance.now() - from > ms) throw new Error(`the run is still ${run.status} after ${seconds(ms)}`);
	} while (!["completed", "failed", "cancelled"].includes(run.status));
	if (run.status !== "completed") throw new Error(`the run ${run.status}: ${run.error?.message ?? "no words"}`);
	const wrote = await read<string>(lab, door, token, `/runs/${run_id}/files/out.txt`);
	const host = (await box.exec("hostname")).stdout.trim();
	if (!wrote.includes("in-docker") || wrote.includes(`host=${host}\n`)) throw new Error(`its bash did not run in a container: ${wrote.slice(-200)}`);
	return { ms: Math.round(performance.now() - from), wrote };
}

export const agentrunInsideCheck: LiveCheck = {
	id: "agentrun-inside",
	n: 8,
	title: "AgentRun inside",
	mark: "AgentRun's server and its own Docker sandbox start inside with no outbound network, from what the template holds",
	plan: () => ({ makes: "a template with Docker, AgentRun's server and its sandbox image, and a denied fork of it", sandboxes: 2, peak: 1, size: SIZE, diskGb: 6, minutes: 12, limitMinutes: 45 }),
	async run({ lab, options, log }) {
		const token = randomBytes(24).toString("hex");
		lab.options.redactor.add(token);
		const template = await lab.create("template", SIZE);
		await template.put(`${DIR}/box.mjs`, Buffer.from(FAUX));
		await template.exec(ADD_USER);
		log(`installing @parcha/agentrun-serve@${options.server} from npm`);
		await template.exec(`cd ${DIR} && ${asUser("npm init -y")} > /dev/null && ${asUser(`npm install --no-audit --no-fund --loglevel=error @parcha/agentrun-serve@${options.server}`)}`, { timeoutMs: 900_000 });
		const version = (await template.exec(`node -p 'require("${DIR}/node_modules/@parcha/agentrun-serve/package.json").version'`, { anyExit: true })).stdout.trim();
		const prepared = await up(template, token);
		const first = await template.open(PORT);
		await read(lab, first, token, "/health");
		await api(first, token, "/agents", AGENT);
		log(`version ${version} is up; its first run builds the sandbox's image`);
		let built: Awaited<ReturnType<typeof runOnce>>;
		try {
			built = await runOnce(lab, template, first, token, 900_000);
		} catch (error) {
			return { status: "unproven", summary: `the mark was not tried: with a network, before any fork, ${wordsOf(error)}`, data: { version, template: prepared, logs: await logsOf(template) } };
		}
		const images = (await template.exec("docker image ls --format '{{.Repository}}:{{.Tag}}'")).stdout.trim().split("\n");
		await template.deny();
		// Down by hand first, so that the store and Docker's own files are whole on the disk the fork gets.
		await template.exec(`pkill -TERM -u ${UID}; docker ps -q | xargs -r docker stop -t 5 > /dev/null; sleep 3; pkill -TERM -x dockerd; for i in $(seq 40); do pgrep -x dockerd > /dev/null || break; sleep 0.5; done; sync`, { anyExit: true, timeoutMs: 120_000 });
		await template.stop();

		const fork = await lab.fork(template, "fork");
		const rule = await fork.deny();
		const outbound = (await fork.exec("curl -sS -m 8 -o /dev/null -w '%{http_code}' https://registry.npmjs.org/ 2>&1", { anyExit: true })).stdout.trim();
		const data = { version, images, template: { ...prepared, firstRunMs: built.ms }, rule, outbound };
		try {
			const started = await up(fork, token);
			const door = await fork.open(PORT);
			const ran = await runOnce(lab, fork, door, token, 600_000);
			return {
				status: outbound.endsWith("200") ? "fail" : "pass",
				summary: outbound.endsWith("200") ? "it ran, but the fork could reach the npm registry" : `version ${version}: with no network, Docker was up in ${seconds(started.dockerMs)}, the server in ${seconds(started.serverMs)}, and a run in its own Docker sandbox took ${seconds(ran.ms)}`,
				data: { ...data, fork: { ...started, runMs: ran.ms }, wrote: ran.wrote },
			};
		} catch (error) {
			return { status: "fail", summary: `with no network: ${wordsOf(error)}`, data: { ...data, logs: await logsOf(fork) } };
		}
	},
};
