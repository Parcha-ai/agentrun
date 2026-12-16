import { readFileSync } from "node:fs";
import { CreateRequests } from "./create-requests.js";
import { COMPUTER_LABEL, DAEMON_IN_COMPUTER, WORK, helloDrift } from "./drift.js";
import { HostError, type Machine } from "./host.js";
import { NAME_LABEL } from "./hosted/provider.js";
import { hostCall, openBridge, runToExit } from "./hosted/process.js";
import { KubernetesHost, type KubernetesOptions } from "./kubernetes-host.js";
import { epochOf } from "./labels.js";
import { checkMount, readBackOf } from "./mount.js";
import {
	checkGpu,
	checkTenure,
	checkVolumes,
	runLifetimeMs,
	type ComputerProvider,
	type ComputerRef,
	type ComputerCapabilities,
	type ComputerInfo,
	type ComputerSpec,
	type CreateContext,
	type CallContext,
	type ReleaseHow,
	type NetworkSpec,
	type Refusal,
} from "./provider.js";
import { failAs, failFor, ok } from "./result.js";

const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const SYNC = "agentrun.kubernetes.sync";
const MAX = 86400000;
const fail = failFor("kubernetes");
const daemon = ["env", "AGENTRUN_COMPUTERD_SOCKET=/run/agentrun/computerd.sock", DAEMON_IN_COMPUTER];
const init = `set -eu
test "$(id -u):$(id -g)" = 1000:1000
cd /work
if mkdir /run/agentrun/started 2>/dev/null; then
  nohup env AGENTRUN_COMPUTERD_SOCKET=/run/agentrun/computerd.sock /opt/agentrun/computerd init --deadline "$1" --max-deadline "$2" </dev/null >/dev/null 2>&1 &
fi
for i in $(seq 1 100); do test ! -S /run/agentrun/computerd.sock || exit 0; sleep .1; done
exit 1`;

function info(machine: Machine): ComputerInfo {
	const { id, labels, endsAt: deadline, createdAt } = machine;
	const epoch = epochOf(labels);
	const name = labels[NAME_LABEL];
	if (!name) throw new Error("Missing computer name");
	return {
		ref: { id, name },
		labels,
		deadline,
		...(createdAt && { createdAt }),
		network: "none",
		state: machine.state === "running" ? "running" : "stopped",
		...(labels[SYNC] && { mount: readBackOf({ kind: "sync" }, epoch.ok ? epoch.value : undefined) }),
	};
}

class KubernetesProvider implements ComputerProvider {
	readonly id = "kubernetes";
	readonly version: string;
	readonly #requests = new CreateRequests();
	readonly host: KubernetesHost;
	constructor(options: KubernetesOptions, version = VERSION) {
		this.version = version;
		this.host = new KubernetesHost(options);
	}
	capabilities(): ComputerCapabilities {
		return {
			kind: "linux",
			os: "linux",
			isolation: "gvisor",
			network: ["none"],
			daemon: "child",
			vendorAgentPorts: [...this.host.facts.vendorAgentPorts],
			groups: ["exec", "files", "processes"],
			lifetime: "vendor",
			maxLifetimeMs: MAX,
			release: ["delete"],
			mount: ["sync"],
			listing: "bulk",
		};
	}
	check(spec: ComputerSpec): Refusal[] {
		const caps = this.capabilities();
		const errors = [
			...checkTenure(spec, caps, this.id),
			...checkGpu(spec.gpu, caps),
			...checkMount(spec.mount, caps.mount),
			...checkVolumes(spec.volumes, caps, WORK),
		];
		for (const [key, value] of Object.entries({
			image: "default",
			network: "none",
			user: "1000:1000",
			workdir: WORK,
			cpus: 2,
			memoryMb: 4096,
			pids: undefined,
			browser: undefined,
		})) {
			const asked = spec[key as keyof ComputerSpec];
			if (key === "user" && asked === "1000") continue;
			if ((asked !== undefined || key === "network" || key === "image") && asked !== value)
				errors.push({ field: key, message: "The computer pool requires " + key + " " + (value ?? "unset") });
		}
		if (spec.mount?.kind === "sync" && !epochOf(spec.labels).ok) errors.push({ field: "labels", message: "A synced folder requires a run epoch" });
		if (spec.labels && (SYNC in spec.labels || Object.keys(spec.labels).some((k) => k === COMPUTER_LABEL || k.startsWith(COMPUTER_LABEL + ".")) || Object.values(spec.labels).some((v) => typeof v !== "string")))
			errors.push({ field: "labels", message: "Invalid or reserved computer labels" });
		return errors;
	}
	create(spec: ComputerSpec, context: CreateContext) {
		const refused = this.check(spec)
			.map((r) => r.message)
			.join(", ");
		return this.#requests.create(spec, context, {
			userOf: () => "1000:1000",
			refuse: fail,
			...(refused && { refused }),
			make: async (name) => {
				const lifetimeMs = runLifetimeMs(spec);
				const labels = { ...spec.labels, [COMPUTER_LABEL]: "1", [NAME_LABEL]: name, ...(spec.mount && { [SYNC]: "1" }) };
				const made = await hostCall(
					this.host,
					"create",
					(ctx) =>
						this.host.create({ name, labels, lifetimeMs, image: spec.image, egress: false, backstopAt: new Date(Date.now() + lifetimeMs).toISOString() }, ctx),
					120000,
					context.signal,
				);
				if (!made.ok) return made;
				const { id, machine } = made.value;
				const started = await runToExit(
					this.host,
					id,
					["sh", "-c", init, "init", machine.endsAt!.toISOString(), new Date(machine.createdAt!.getTime() + MAX).toISOString()],
					{ what: "start daemon", ms: 20000, ...(context.signal && { signal: context.signal }) },
				);
				if (!started.ok) return started;
				if (started.value.exitCode !== 0) return fail("no_daemon", "The non-root computer daemon did not start");
				const connection = await this.connect({ id, name });
				if (!connection.ok) {
					// A retry may have found a still-running computer from another server version.
					// Only the caller that received this UID from create can discard a rejected daemon.
					if (made.value.fresh && connection.error.code === "refused") {
						const removed = await this.release({ id, name }, "delete");
						if (!removed.ok) return failAs(removed.error, `Rejected daemon cleanup failed for ${name}. ${removed.error.message}`);
					}
					return connection;
				}
				await connection.value.close();
				return ok({ id, name, ...(machine.resources && { resources: machine.resources }) });
			},
		});
	}
	list(labels: Record<string, string>, context: CallContext = {}) {
		return hostCall(this.host, "list", async (ctx) => (await this.host.list(labels, ctx)).map(info), 20000, context.signal);
	}
	async attach(ref: { id: string } | { labels: Record<string, string> }, context: CallContext = {}) {
		const found = await hostCall(
			this.host,
			"attach",
			async (ctx) => {
				const matches = "id" in ref ? [await this.host.get(ref.id, ctx)] : await this.host.list(ref.labels, ctx);
				if (matches.length > 1) throw new HostError("invalid", "More than one computer matches these labels");
				const machine = matches[0];
				if (!machine || machine.state !== "running") return undefined;
				await this.host.pod(machine.id, ctx);
				return info(machine);
			},
			20000,
			context.signal,
		);
		if (!found.ok) return found;
		if (!found.value) return fail("not_found", "Expected one running computer");
		const { ref: computer, deadline, mount } = found.value;
		return ok({
			...computer,
			spec: {
				image: "default",
				network: "none" as const,
				user: "1000:1000",
				workdir: WORK,
				cpus: 2,
				memoryMb: 4096,
				...(deadline && { deadline }),
				...(mount && { mount }),
			},
		});
	}
	async network(ref: ComputerRef, policy?: NetworkSpec, context?: CallContext) {
		if (policy !== undefined && policy !== "none") return fail("refused", "The pool has fixed network policy");
		const attached = await this.attach(ref, context);
		if (attached.ok && attached.value.name !== ref.name) return fail("not_found", "Computer name and claim identity do not match");
		return attached.ok ? ok("none" as const) : attached;
	}
	async connect({ id, name }: ComputerRef) {
		const found = await hostCall(this.host, "read computer", (ctx) => this.host.get(id, ctx), 10000);
		if (!found.ok) return found;
		if (!found.value || found.value.labels[NAME_LABEL] !== name) return fail("gone", "Computer unavailable");
		const opened = await openBridge(this.host, id, { argv: [...daemon, "stdio"], name, version: this.version, requestMs: 20000, helloMs: 10000 });
		if (!opened.ok) return opened;
		const drift = helloDrift(opened.value.hello, { kind: "linux", version: this.version, groups: this.capabilities().groups, arch: "amd64" });
		if (!drift.length) return opened;
		await opened.value.close();
		return fail("refused", drift.join(", "));
	}
	async release({ id, name }: ComputerRef, how: ReleaseHow, context: CallContext = {}) {
		if (how !== "delete") return fail("unsupported", "This pool only supports deletion");
		const released = await hostCall(this.host, "delete", (ctx) => this.host.delete(id, ctx, name), 60000, context.signal);
		if (released.ok) this.#requests.end(name);
		return released;
	}
	async extend(ref: ComputerRef, ttlMs: number, context: CallContext = {}) {
		if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX) return fail("invalid", "Invalid lifetime");
		const found = await hostCall(this.host, "read deadline", (ctx) => this.host.get(ref.id, ctx), 10000, context.signal);
		if (!found.ok) return found;
		const machine = found.value;
		if (!machine?.createdAt || !machine.endsAt || machine.endsAt.getTime() <= Date.now()) return fail("gone", "Computer expired");
		if (machine.labels[NAME_LABEL] !== ref.name) return fail("not_found", "Computer name and claim identity do not match");
		const deadline = new Date(Date.now() + ttlMs);
		if (deadline < machine.endsAt) return fail("refused", "An extension cannot shorten the current deadline");
		if (deadline.getTime() > machine.createdAt.getTime() + MAX) return fail("limit", "Lifetime exceeds pool limit");
		// The cluster owns the hard stop. Its clock can round a deadline to whole seconds.
		// Never let init run longer than the end the same claim actually retained.
		const patched = await hostCall(this.host, "extend claim", (ctx) => this.host.extend(ref.id, deadline, ctx), 10000, context.signal);
		if (!patched.ok) return failAs(patched.error, `Claim extension unconfirmed. Daemon unchanged. ${patched.error.message}`);
		const after = await hostCall(this.host, "read extended claim", (ctx) => this.host.get(ref.id, ctx), 10000, context.signal);
		if (!after.ok) return failAs(after.error, `Claim patched. Daemon unchanged. ${after.error.message}`);
		const end = after.value?.endsAt;
		if (!end || after.value?.labels[NAME_LABEL] !== ref.name) return fail("gone", "Computer disappeared after the claim patch");
		if (end < machine.endsAt || end > deadline || deadline.getTime() - end.getTime() >= 1000)
			return fail("refused", "The claim did not retain the requested deadline. Daemon unchanged.");
		const connection = await this.connect(ref);
		const prefix = `Claim deadline is ${end.toISOString()}. Daemon extension unconfirmed.`;
		if (!connection.ok) return failAs(connection.error, `${prefix} ${connection.error.message}`);
		try {
			const moved = await connection.value.client.call("deadline.extend", { at: end.toISOString() }, context);
			if (!moved.ok) return failAs(moved.error, `${prefix} ${moved.error.message}`);
			if (Date.parse(moved.value.at) !== end.getTime()) return fail("refused", prefix);
			return ok({ deadline: end });
		} finally {
			await connection.value.close();
		}
	}
}
export const create = (options: KubernetesOptions): ComputerProvider => new KubernetesProvider(options);
// The conformance client expects a different version. It uses the same immutable pool and handshake.
export const createVersionDrift = (options: KubernetesOptions): ComputerProvider => new KubernetesProvider(options, `${VERSION}-drift`);
export const conformance = () => import("./conformance/kubernetes.js");
