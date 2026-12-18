// Lambda Cloud API v1, OpenAPI 1.10.0. See the Lambda section of the README for sources.
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { createConnection, isIP, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { ProviderSecrets } from "./descriptor.js";
import { LAMBDA, LAMBDA_SHAPES } from "./descriptors/lambda.js";
import { COMPUTER_LABEL, DEADLINE_LABEL } from "./drift.js";
import { HostError, type HostCall, type HostFacts, type Machine, type MachineHost, type MachineRequest } from "./host.js";
import { bounded, codeOfError, orThrow, race, readAvailability, runToExit, words } from "./hosted/process.js";
import { HostedProvider, NAME_LABEL, type HostedOptions } from "./hosted/provider.js";
import { httpsBase } from "./hosted/rest.js";
import { HOST_KEY_PIN, pemOf, SshExec, SshTunnelError, type Ssh2Module } from "./hosted/ssh-exec.js";
import { ed25519PublicOf, newEd25519 } from "./hosted/ssh-key.js";
import { epochOf, EPOCH_LABEL, RUN_LABEL, RUN_SERVER_LABEL, RUN_START_LABEL, runHashOf } from "./labels.js";
import type { AvailabilityContext, AvailabilityRow, CallContext, ComputerSpec, GpuSpec, PortOpen, Refusal } from "./provider.js";
import { packLabels, unpackLabels } from "./hosted/values.js";
import { failFor, ok } from "./result.js";
import { vendorSdk } from "./vendor-sdk.js";

export interface LambdaOptions extends HostedOptions {
	apiKey: string;
	apiUrl?: string;
	/** The drain expired. Stop waiting for deletion, but still send the terminate request. */
	stopConfirming?: AbortSignal;
	/** The runner has finished with its claims, including their last folder sync. */
	shutdown?: AbortSignal;
	secrets?: ProviderSecrets;
	ssh2?: Ssh2Module;
	fetch?: typeof fetch;
	connect?: (host: string, port: number) => Socket;
	now?: () => number;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

type Type = { name: string; price_cents_per_hour: number; specs: { vcpus: number; memory_gib: number; gpus: number } };
type Catalog = Record<string, { instance_type: Type; regions_with_capacity_available: { name: string }[] }>;
type Relay = { close(): void; opened: PortOpen };
type Tag = { key: string; value: string };
type Instance = { id: string; name: string; status: string; ip?: string; tags?: Tag[]; instance_type: Type; created_at?: string };
type Options = LambdaOptions & { ssh2: Ssh2Module; secrets: ProviderSecrets };

const arch = (type: string) => type === "GH200" ? "arm64" : "amd64";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const lost = "instance-operations/launch/insufficient-capacity";
const launchPath = "/instance-operations/launch";
const keySlot = "lambda-login";

function model(name: string) {
	const raw = /^gpu_\d+x_(.+)$/.exec(name)?.[1];
	if (!raw) return undefined;
	if (/^h100_sxm\d*$/.test(raw)) return "H100-SXM";
	if (raw === "h100_pcie") return "H100-PCIe";
	if (raw === "a100_80gb") return "A100-80GB";
	if (/^a100(_sxm\d*|_pcie)?$/.test(raw)) return "A100";
	return raw.replace(/_sxm\d*$/, "").replace("rtx_6000", "rtx6000").toUpperCase();
}

// Discovery shows every GPU row. A launch, including a generic GPU alias
// or a retry after a capacity race, must still match a declared shape.
function startable(kind: string | undefined, count: number) {
	return LAMBDA.gpuShapes.some((s) => s.type === kind && s.count === count);
}

function freshChoice(req: MachineRequest, now: number) {
	const hint = req.choice;
	if (!hint || hint.expires <= now) return;
	const { row } = hint;
	const kind = model(row.type);
	const region = row.regions_with_capacity?.[0];
	if (row.startable === false || !region || !kind || !req.gpu || !startable(kind, req.gpu.count) || row.gpu?.type !== kind || row.gpu.count !== req.gpu.count ||
		!(kind === req.gpu.type || (req.gpu.type === "H100" && kind.startsWith("H100-"))) ||
		(row.cpus ?? 0) < (req.cpus ?? 0) || (row.memory_gb ?? 0) * 1024 < (req.memoryMb ?? 0) || row.usd_per_hour === undefined) return;
	return { type: row.type, region, arch: arch(kind), usdPerHour: row.usd_per_hour };
}

/** Inspect one catalog response. A lost race excludes the entire region on the one fresh read. */
export function capacity(types: Catalog, gpu: GpuSpec, exclude?: string, need?: Pick<MachineRequest, "cpus" | "memoryMb">) {
	const available: string[] = [];
	const choices = [];
	for (const { instance_type: type, regions_with_capacity_available: regions } of Object.values(types)) {
		const kind = model(type.name);
		if (!kind || !startable(kind, type.specs.gpus) || !Number.isSafeInteger(type.price_cents_per_hour) || type.price_cents_per_hour < 0) continue;
		for (const { name: region } of regions) {
			if (!region || region === exclude) continue;
			const { gpus, vcpus, memory_gib } = type.specs;
			available.push(`${gpus}x ${kind} in ${region}`);
			if (gpu.count !== gpus || (kind !== gpu.type && !(gpu.type === "H100" && kind.startsWith("H100-")))) continue;
			if (vcpus < (need?.cpus ?? 0) || memory_gib * 1024 < (need?.memoryMb ?? 0)) continue;
			choices.push({ type: type.name, region, arch: arch(kind), usdPerHour: type.price_cents_per_hour / 100 });
		}
	}
	const choice = choices.sort((a, b) => a.usdPerHour - b.usdPerHour)[0];
	if (!choice) throw new HostError("refused", `No Lambda capacity for ${gpu.count}x ${gpu.type} in any matching region. Capacity: ${available.join(", ") || "none"}.`);
	return choice;
}

const AGENT = "agentrun.agent";
const accountKey = (id: string) => "lambda-account-" + hash(id);
const leaseKey = (id: string) => "lambda-" + id;
const pinGone = "this Lambda computer's SSH pin is gone from this server; release it";

// The server and start are part of a scoped run hash. Keep them with the other run
// labels on the instance, including the computer name the shared janitor needs.
function tagsFor(req: MachineRequest, deadline: string, lease: string): Tag[] {
	const labels = req.labels;
	const packed = packLabels(labels, req.name, { packed: { valueBytes: 128 } });
	if ("problem" in packed) throw new HostError("refused", packed.problem);
	const values = {
		...packed.labels,
		"agentrun-run": labels[RUN_LABEL] ?? req.name,
		"agentrun-epoch": labels[EPOCH_LABEL] ?? "0",
		"agentrun-deadline": deadline,
		"agentrun-agent": labels[AGENT] ?? labels["agentrun.owner"] ?? "run",
		"agentrun-lease": lease,
	};
	return Object.entries(values).map(([key, value]) => ({ key, value }));
}

function ownership(name: string, tags?: Tag[]) {
	if (!Array.isArray(tags)) return;
	const values: Record<string, string> = Object.create(null);
	for (const tag of tags) {
		if (!tag || typeof tag.key !== "string" || !/^agentrun(?:-|$)/.test(tag.key)) continue;
		if (values[tag.key] !== undefined || typeof tag.value !== "string" || !tag.value.trim() || tag.value.length > 128 || /[\x00-\x1f\x7f]/.test(tag.value)) return;
		values[tag.key] = tag.value;
	}
	const run = values["agentrun-run"];
	const epoch = values["agentrun-epoch"];
	const deadline = values["agentrun-deadline"];
	const agent = values["agentrun-agent"];
	const lease = values["agentrun-lease"];
	if (!run || !epoch || !agent || !lease || !/^[a-f0-9]{64}$/.test(lease) || !deadline) return;
	const endsAt = new Date(deadline);
	if (!Number.isFinite(endsAt.getTime()) || endsAt.toISOString() !== deadline) return;
	const saved = unpackLabels(values);
	if (!saved && (values.agentrun || values["agentrun-0"])) return;
	const server = saved?.[RUN_SERVER_LABEL];
	const start = saved?.[RUN_START_LABEL];
	if (server !== undefined && !server.trim()) return;
	if (start !== undefined && (!server || !/^(0|[1-9][0-9]*)$/.test(start) || !Number.isSafeInteger(Number(start)))) return;
	if (name !== "agentrun-" + runHashOf(run, server, start)) return;
	const computer = saved?.[NAME_LABEL] ?? values.agentrun ?? "computer-" + lease.slice(0, 12);
	if (!/^computer-[0-9a-f]{12}$/.test(computer) || (values.agentrun && values.agentrun !== computer)) return;
	const core = { [COMPUTER_LABEL]: "1", [NAME_LABEL]: computer, [RUN_LABEL]: run, [EPOCH_LABEL]: epoch, [DEADLINE_LABEL]: deadline, [AGENT]: agent };
	if (!epochOf(core).ok || Object.entries(core).some(([key, value]) => saved?.[key] !== undefined && saved[key] !== value)) return;
	return { lease, endsAt, labels: { ...saved, ...core } };
}

function cloudConfig(key: string, deadline: string) {
	const privateKey = pemOf(key)!.trim().split("\n").map((line) => "    " + line).join("\n");
	return `#cloud-config
ssh_deletekeys: true
ssh_genkeytypes: []
ssh_keys:
  ed25519_private: |
${privateKey}
  ed25519_public: ${ed25519PublicOf(key)!.line}
runcmd:
  - [systemctl, restart, ssh]
  - [systemd-run, "--on-calendar=@${Math.floor(Date.parse(deadline) / 1000)}", shutdown, -h, now]
`;
}

// Keep the rate limit across provider objects using the same account credential. Reserve the
// next slot synchronously before yielding. Neither credentials nor request bodies are retained.
type Slots = { next: number; launch: number; registrations: WeakMap<ProviderSecrets, Promise<string>> };
const clocks = new WeakMap<() => number, Map<string, Slots>>();
function slotsFor(now: () => number, account: string) {
	const slots = clocks.get(now) ?? new Map<string, Slots>();
	clocks.set(now, slots);
	if (!slots.has(account)) slots.set(account, { next: 0, launch: 0, registrations: new WeakMap() });
	return slots.get(account)!;
}

class LambdaHost implements MachineHost {
	readonly descriptor = LAMBDA;
	readonly facts: HostFacts = { daemon: "child", isolation: "vm", lifetime: "janitor", maxLifetimeMs: 86_400_000, arch: "amd64", vendorAgentPorts: [22], loopbackPortRelay: true };
	readonly #ssh: SshExec;
	readonly #url: string;
	readonly #account: string;
	readonly #slots: Slots;
	readonly #now: () => number;
	readonly #sleep: NonNullable<LambdaOptions["sleep"]>;
	readonly #instances = new Map<string, { lease: string; ip: string; hostKey?: string; gpu: GpuSpec | undefined }>();
	readonly #ports = new Map<string, Map<number, Relay>>();
	readonly #sessions = new Set<string>();
	readonly #shutdown = () => {
		for (const id of this.#sessions) this.#forget(id);
	};
	#key?: string;
	readonly #options: Options;

	constructor(options: Options) {
		this.#options = options;
		this.#url = httpsBase(options.apiUrl ?? "https://cloud.lambda.ai/api/v1", "Lambda Cloud API");
		this.#now = options.now ?? Date.now;
		this.#sleep = options.sleep ?? ((ms, signal) => sleep(ms, undefined, { signal }));
		this.#account = hash(JSON.stringify([this.#url, options.apiKey]));
		this.#slots = slotsFor(this.#now, this.#account);
		this.#ssh = new SshExec({
			ssh2: options.ssh2, pinned: true, sudo: true,
			loginOf: (id) => ({ username: "ubuntu", privateKey: this.#key!, hostKey: this.#instances.get(id)?.hostKey! }),
			tunnelOf: (id) => {
				const host = this.#instances.get(id)!.ip;
				const duplex = options.connect?.(host, 22) ?? createConnection({ host, port: 22 });
				const opened = once(duplex, "connect").then(() => {}, () => { throw new SshTunnelError("Lambda SSH connection failed"); });
				return { host, duplex, opened };
			},
		});
	}

	async #api<T>(path: string, ctx: HostCall, body?: object): Promise<{ data: T; page_token?: string }> {
		const launch = path === launchPath;
		const signal = bounded(ctx.timeoutMs, ctx.signal);
		const end = this.#now() + ctx.timeoutMs;
		for (;;) {
			const start = Math.max(this.#slots.next, launch ? this.#slots.launch : 0);
			const now = this.#now();
			if (ctx.signal?.aborted) throw new HostError("aborted", "Lambda request cancelled");
			if (Math.max(now, start) >= end || signal.aborted) throw new HostError("timeout", "Lambda request deadline passed");
			if (start <= now) {
				this.#slots.next = now + 1000;
				if (launch) this.#slots.launch = now + 12000;
				break;
			}
			await this.#sleep(start - now, signal);
		}
		const response = await (this.#options.fetch ?? fetch)(this.#url + path, {
			method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${this.#options.apiKey}`, "Content-Type": "application/json" },
			...(body ? { body: JSON.stringify(body) } : {}), signal, redirect: "error",
		});
		const result = await response.json().catch(() => undefined);
		if (!response.ok || result?.data === undefined) {
			if (launch && response.status === 400 && result?.error?.code === lost) throw new HostError("refused", lost);
			throw new HostError(response.status === 404 ? "not_found" : response.status === 401 || response.status === 403 ? "denied" : "vendor",
				`Lambda ${path.split("?")[0]} answered ${response.status}`, response.status, response.status === 429);
		}
		return result;
	}

	async #register(ctx: HostCall) {
		const store = this.#options.secrets;
		const key = await store.get(keySlot) ?? await store.putIfAbsent(keySlot, newEd25519());
		const pub = key && ed25519PublicOf(key);
		if (!pub || !key) throw new HostError("vendor", "Cannot keep the Lambda SSH key");
		this.#key = pemOf(key)!;
		const name = "agentrun-" + pub.hash.slice(0, 32);
		const { data } = await this.#api<{ name: string; public_key: string }[]>("/ssh-keys", ctx);
		const prior = data.find((k) => k.name === name);
		if (prior) {
			if (prior.public_key.split(" ")[1] !== pub.line.split(" ")[1]) throw new HostError("denied", "Lambda login key does not match");
		} else await this.#api("/ssh-keys", ctx, { name, public_key: pub.line });
		return name;
	}

	check(spec: Partial<ComputerSpec>): Refusal[] {
		const out: Refusal[] = [];
		if (spec.image && spec.image !== "lambda-stack") out.push({ field: "image", message: "Lambda uses lambda-stack" });
		const shape = LAMBDA_SHAPES.find((s) => s.type === spec.gpu?.type && s.count === spec.gpu.count);
		if (!shape || (spec.cpus ?? 0) > shape.cpus || (spec.memoryMb ?? 0) > shape.memoryGb * 1024)
			out.push({ field: "gpu", message: "Lambda needs an offered GPU type and count with enough CPU and memory" });
		return out;
	}

	async available(ctx: AvailabilityContext): Promise<AvailabilityRow[]> {
		const { data } = await readAvailability(ctx, (signal, timeoutMs) => this.#api<Catalog>("/instance-types", { signal, timeoutMs }));
		if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid instance catalog");
		const rows: AvailabilityRow[] = [];
		for (const { instance_type: type, regions_with_capacity_available: regions } of Object.values(data)) {
			const { gpus, vcpus, memory_gib } = type.specs;
			if (gpus === 0) continue;
			const kind = model(type.name);
			if (!Number.isSafeInteger(gpus) || gpus < 1 || !Number.isSafeInteger(type.price_cents_per_hour) || type.price_cents_per_hour < 0 ||
				!(vcpus > 0 && memory_gib > 0) || !regions.every((r) => typeof r.name === "string" && r.name)) throw new Error("Invalid instance catalog");
			rows.push({
				type: type.name, gpu: { type: kind ?? type.name, count: gpus }, ...(kind?.startsWith("H100-") ? { aliases: ["H100"] } : {}),
				...(startable(kind, gpus) ? {} : { startable: false }),
				cpus: vcpus, memory_gb: memory_gib, arch: arch(kind ?? type.name), regions_with_capacity: regions.map((r) => r.name),
				usd_per_hour: type.price_cents_per_hour / 100, billing: LAMBDA.billing,
			});
		}
		return rows;
	}

	async create(req: MachineRequest, ctx: HostCall) {
		const refusal = this.check(req)[0];
		if (refusal) throw new HostError("refused", refusal.message);
		const deadline = req.labels[DEADLINE_LABEL] ?? req.backstopAt;
		const end = Math.min(Date.parse(deadline), this.#now() + Math.min(ctx.timeoutMs, LAMBDA.startMs, req.lifetimeMs));
		const left = () => {
			if (ctx.signal?.aborted) throw new HostError("aborted", "Lambda start cancelled");
			const timeoutMs = end - this.#now();
			if (!(timeoutMs > 0)) throw new HostError("timeout", "Lambda start deadline passed");
			return { ...ctx, timeoutMs };
		};
		const gpu = req.gpu!;
		const read = async () => (await this.#api<Catalog>("/instance-types", left())).data;
		let choice = freshChoice(req, this.#now()) ?? capacity(await read(), gpu, undefined, req);
		const { registrations } = this.#slots;
		const { secrets } = this.#options;
		let registration = registrations.get(secrets);
		if (!registration) {
			registration = this.#register(left()).catch((error: unknown) => { registrations.delete(secrets); throw error; });
			registrations.set(secrets, registration);
		}
		const login = await registration;
		const host = newEd25519();
		const labels = req.labels;
		const name = "agentrun-" + runHashOf(labels[RUN_LABEL] ?? req.name, labels[RUN_SERVER_LABEL], labels[RUN_START_LABEL]);
		const pin = ed25519PublicOf(host)!.fingerprint;
		const lease = hash(pin);
		const tags = tagsFor(req, deadline, lease);
		if (!ownership(name, tags)) throw new HostError("refused", "Lambda cannot represent these run labels as ownership tags");
		if (await this.#options.secrets.putIfAbsent(leaseKey(lease), pin) !== pin)
			throw new HostError("vendor", "Cannot keep the Lambda host key pin");
		const launch = () => this.#api<{ instance_ids: string[] }>(launchPath, left(), {
			region_name: choice.region, instance_type_name: choice.type, ssh_key_names: [login],
			name, tags, user_data: cloudConfig(host, deadline),
		});
		const answer = await launch().catch(async (error: unknown) => {
			if (!(error instanceof HostError) || error.message !== lost) throw error;
			const types = await read();
			const previous = choice.region;
			choice = capacity(types, gpu, previous, req);
			try { return await launch(); }
			catch (again) {
				if (!(again instanceof HostError) || again.message !== lost) throw again;
				const others = Object.values(types).flatMap(({ instance_type: t, regions_with_capacity_available: regions }) =>
					regions.filter((r) => startable(model(t.name), t.specs.gpus) && ((r.name !== previous && r.name !== choice.region) || model(t.name) !== model(choice.type)))
						.map((r) => `${t.specs.gpus}x ${model(t.name)} in ${r.name}`));
				throw new HostError("refused", `Lambda capacity changed for ${gpu.count}x ${gpu.type}. Other capacity: ${others.join(", ") || "none"}.`);
			}
		});
		const id = answer.data.instance_ids[0];
		if (!id) throw new HostError("vendor", "Lambda launch returned no instance id");
		const phases = { booting: "Lambda is still booting", active: "Setting up the active Lambda instance", waiting: "Waiting for Lambda to become active" };
		let phase: keyof typeof phases | undefined;
		try {
			// An absent id is meaningful only with the launch credential. Keep its
			// fingerprint in the sealed store before a claim can start billing.
			const { timeoutMs, signal, afterLaunchSignal } = left();
			const saved = orThrow(await race(this, secrets.putIfAbsent(accountKey(id), this.#account),
				"Saving the Lambda launch fingerprint", timeoutMs, afterLaunchSignal ?? signal));
			if (saved !== this.#account)
				throw new HostError("refused", "Lambda returned an instance id recorded under a different account");
			for (;;) {
				const read = await this.#read(id, left());
				const machine = read?.machine;
				// Publish only known phases, once per transition. The held start can time out
				// and let go before this call finishes terminating the instance.
				const next = read?.status === "booting" ? "booting" : machine?.state === "running" ? "active" : "waiting";
				if (phase !== next) {
					phase = next;
					try { ctx.onProgress?.(phases[phase]); } catch { /* Reporting cannot change the launch. */ }
				}
				const remaining = left();
				if (machine?.state === "running") return { id, machine };
				if (machine?.state === "stopped") throw new HostError("vendor", "Lambda instance stopped during boot");
				await this.#sleep(Math.min(5000, remaining.timeoutMs), ctx.signal);
			}
		} catch (error) {
			// The caller's deadline has passed. Give the ownership check and termination their own bound.
			const expired = this.#now() >= end || (error instanceof HostError && error.code === "timeout");
			await this.delete(id, { timeoutMs: 30000 });
			if (expired && !ctx.signal?.aborted && phase === "booting")
				throw new HostError("timeout", "Lambda was still booting at the start deadline");
			throw error;
		}
	}

	#owned(row: Instance): Machine | undefined {
		const owner = ownership(row.name, row.tags);
		if (!owner || row.status === "terminated") {
			this.#forget(row.id);
			return;
		}
		const { lease, endsAt, labels } = owner;
		const running = row.status === "active" && row.ip && isIP(row.ip);
		const specs = row.instance_type?.specs;
		const type = model(row.instance_type?.name ?? "");
		const gpu = type && specs ? { type, count: specs.gpus } : undefined;
		const previous = this.#instances.get(row.id);
		// Preserve the verified pin (including a session loading it during this
		// read) only for the same lease. An open relay must never change owners.
		if (!running || (previous && previous.lease !== lease)) this.#forget(row.id);
		if (running) {
			if (previous?.lease === lease) {
				previous.ip = row.ip!;
				previous.gpu = gpu;
			} else this.#instances.set(row.id, { ip: row.ip!, lease, gpu });
		}
		// The shared list excludes machines still starting. An expired boot is a
		// stopped attempt that the janitor must be able to terminate.
		const stopped = endsAt.getTime() <= this.#now() || ["terminating", "unhealthy"].includes(row.status);
		return {
			id: row.id, labels, state: running ? "running" : stopped ? "stopped" : "starting",
			endsAt, ...(row.created_at ? { createdAt: new Date(row.created_at) } : {}),
			...(specs ? { resources: { cpus: specs.vcpus, memoryMb: specs.memory_gib * 1024, ...(gpu ? { gpu } : {}) } } : {}),
		};
	}

	async get(id: string, ctx: HostCall) {
		return (await this.#read(id, ctx))?.machine;
	}

	async #read(id: string, ctx: HostCall) {
		if (!/^[a-zA-Z0-9_-]+$/.test(id)) return;
		try {
			const { data } = await this.#api<Instance>("/instances/" + id, ctx);
			if (data.id !== id) return;
			const machine = this.#owned(data);
			if (machine) return { machine, status: data.status };
			if (data.status === "terminated") return { gone: true };
		} catch (error) {
			if (!(error instanceof HostError && error.code === "not_found")) throw error;
			this.#forget(id);
			return { gone: true };
		}
	}

	// get also hides foreign or unrecognizable rows. Only the id's own 404 or terminated status is proof.
	async confirmGone(id: string, ctx: HostCall) {
		// A rotated credential or a missing record proves nothing, even on a 404.
		if (await this.#options.secrets.get(accountKey(id)) !== this.#account)
			throw new HostError("refused", "Cannot confirm termination without the Lambda launch credential and its stored fingerprint");
		return (await this.#read(id, ctx))?.gone === true;
	}

	async list(labels: Record<string, string>, ctx: HostCall) {
		const result: Machine[] = [];
		const seen = new Set<string>();
		let token = "";
		do {
			if (seen.has(token)) throw new HostError("vendor", "Lambda repeated an instance page");
			seen.add(token);
			const page = await this.#api<Instance[]>("/instances?page_size=100" + (token ? "&page_token=" + encodeURIComponent(token) : ""), ctx);
			for (const row of page.data) {
				const machine = this.#owned(row);
				if (machine && Object.entries(labels).every(([key, value]) => machine.labels[key] === value)) result.push(machine);
			}
			token = page.page_token ?? "";
		} while (token);
		return result;
	}

	#forget(id: string) {
		this.#instances.delete(id);
		if (this.#sessions.delete(id) && !this.#sessions.size) this.#options.shutdown?.removeEventListener("abort", this.#shutdown);
		for (const relay of this.#ports.get(id)?.values() ?? []) relay.close();
		this.#ports.delete(id);
		this.#ssh.closeAll(id);
	}

	async delete(id: string, ctx: HostCall) {
		this.#forget(id);
		try {
			if (await this.get(id, ctx)) await this.#api("/instance-operations/terminate", ctx, { instance_ids: [id] });
		} finally {
			this.#forget(id);
		}
	}

	async session(id: string, ctx: HostCall) {
		if (!this.#instances.has(id)) await this.get(id, ctx);
		const instance = this.#instances.get(id);
		if (!instance) throw new HostError("not_found", "No active Lambda computer with that id");
		const pin = await this.#options.secrets.get(leaseKey(instance.lease));
		if (!pin || !HOST_KEY_PIN.test(pin) || hash(pin) !== instance.lease) throw new HostError("denied", pinGone);
		instance.hostKey = pin;
		if (!this.#key) {
			const saved = await this.#options.secrets.get(keySlot);
			if (!saved || !pemOf(saved)) throw new HostError("denied", "Lambda SSH login unavailable");
			this.#key = pemOf(saved)!;
		}
		if (this.#instances.get(id) !== instance) throw new HostError("gone", "The Lambda computer changed during login");
		const { shutdown } = this.#options;
		if (shutdown?.aborted) throw new HostError("gone", "This Lambda host has shut down");
		if (!this.#sessions.size) shutdown?.addEventListener("abort", this.#shutdown, { once: true });
		this.#sessions.add(id);
		return instance.gpu;
	}

	async exec(id: string, argv: readonly string[], ctx: HostCall) {
		await this.session(id, ctx);
		return this.#ssh.exec(id, argv, ctx);
	}

	// SSH preserves binary stdin and EOF. Send the daemon's gzip as-is, without
	// the extra third of a transfer needed by the default text-only upload.
	async upload(id: string, path: string, bytes: Uint8Array, ctx: HostCall) {
		const ran = orThrow(await runToExit(this, id, ["sh", "-c", 'umask 077 && cat > "$1"', "sh", path], {
			ms: ctx.timeoutMs, ...(ctx.signal ? { signal: ctx.signal } : {}), stdin: [bytes], what: "the Lambda daemon upload",
		}));
		if (ran.exitCode !== 0) throw new HostError("vendor", `The Lambda daemon upload exited with ${ran.exitCode}: ${ran.stderr.trim().slice(0, 300)}`);
	}

	async port(id: string, port: number, ctx: HostCall): Promise<PortOpen> {
		await this.session(id, ctx);
		const ports = this.#ports.get(id) ?? new Map<number, Relay>();
		this.#ports.set(id, ports);
		const existing = ports.get(port);
		if (existing) return existing.opened;
		const auth = { type: "provider_token" as const, header: "x-agentrun-port", value: randomBytes(32).toString("hex") };
		const server = createServer((req, res) => {
			if (req.headers[auth.header] !== auth.value) return res.writeHead(403).end();
			delete req.headers[auth.header];
			const fail = () => res.headersSent ? res.destroy() : res.writeHead(502).end(`Cannot reach port ${port}`);
			this.#ssh.forward(id, port, { timeoutMs: ctx.timeoutMs }).then((channel) => {
				if (res.destroyed) return channel.destroy();
				const upstream = request({ method: req.method, path: req.url, headers: { ...req.headers, connection: "close" },
					createConnection: () => channel }, (answer) => {
					res.writeHead(answer.statusCode ?? 502, answer.headers);
					answer.on("error", fail).pipe(res);
				});
				upstream.on("error", fail);
				res.on("close", () => upstream.destroy());
				req.pipe(upstream);
			}).catch(fail);
		});
		// closeAllConnections excludes upgraded sockets, even a refused handshake
		// whose peer keeps its end open. Own them until the TCP socket closes.
		const upgrades = new Set<import("node:stream").Duplex>();
		const close = () => {
			server.close();
			server.closeAllConnections();
			for (const socket of upgrades) socket.destroy();
		};
		// Upgrades bypass the HTTP request handler. Authenticate before opening
		// a channel, then leave the handshake and frames to the guest server.
		server.on("upgrade", (req, socket, head) => {
			upgrades.add(socket);
			socket.once("close", () => upgrades.delete(socket));
			socket.on("error", () => socket.destroy());
			const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
			if (req.headers[auth.header] !== auth.value) return refuse("403 Forbidden");
			if (req.method !== "GET" || req.headers.upgrade?.toLowerCase() !== "websocket") return refuse("400 Bad Request");
			const stop = new AbortController();
			socket.once("close", () => stop.abort());
			this.#ssh.forward(id, port, { timeoutMs: ctx.timeoutMs, signal: stop.signal }).then((channel) => {
				if (socket.destroyed) return channel.destroy();
				socket.once("close", () => channel.destroy());
				channel.on("error", () => socket.destroy());
				channel.once("close", () => socket.destroy());
				const lines = [`GET ${req.url} HTTP/${req.httpVersion}`];
				for (let i = 0; i < req.rawHeaders.length; i += 2) {
					const name = req.rawHeaders[i]!;
					if (name.toLowerCase() !== auth.header) lines.push(`${name}: ${req.rawHeaders[i + 1]}`);
				}
				channel.write(lines.join("\r\n") + "\r\n\r\n", "latin1");
				if (head.length) channel.write(head);
				socket.pipe(channel).pipe(socket);
			}, () => { if (!socket.destroyed) refuse("502 Bad Gateway"); });
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const at = server.address();
		if (!at || typeof at === "string" || !this.#instances.has(id) || this.#ports.get(id) !== ports || ports.has(port)) {
			close();
			const winner = ports.get(port);
			if (winner) return winner.opened;
			throw new HostError("gone", "Lambda port closed");
		}
		const opened = { url: `http://${at.address}:${at.port}`, auth };
		ports.set(port, { close, opened });
		return opened;
	}

	gpu(id: string) { return this.#instances.get(id)?.gpu; }
}

// Two immutable daemon choices share one machine host. A concurrent GH200 launch must
// never change the daemon selected by an x86 launch, even while waiting for SSH.
export class LambdaProvider extends HostedProvider {
	readonly #arm: HostedProvider;
	readonly #stopConfirming: AbortSignal | undefined;
	constructor(private readonly machines: LambdaHost, options: HostedOptions & Pick<LambdaOptions, "stopConfirming">) {
		super(machines, options);
		this.#stopConfirming = options.stopConfirming;
		const arm: MachineHost = {
			descriptor: LAMBDA, facts: { ...machines.facts, arch: "arm64" },
			create: machines.create.bind(machines), get: machines.get.bind(machines), list: machines.list.bind(machines),
			delete: machines.delete.bind(machines), exec: machines.exec.bind(machines), upload: machines.upload.bind(machines), port: machines.port.bind(machines),
			check: machines.check.bind(machines),
		};
		this.#arm = new HostedProvider(arm, options);
	}

	available(ctx: AvailabilityContext) { return this.machines.available(ctx); }

	hostFor(gpu?: GpuSpec) { return gpu && arch(gpu.type) === "arm64" ? this.#arm.host : this.host; }

	override create(...args: Parameters<HostedProvider["create"]>) {
		return this.hostFor(args[0].gpu) === this.host ? super.create(...args) : this.#arm.create(...args);
	}

	override async connect(...args: Parameters<HostedProvider["connect"]>) {
		try {
			const gpu = await this.machines.session(args[0].id, { timeoutMs: 30000 });
			return this.hostFor(gpu) === this.host ? super.connect(...args) : this.#arm.connect(...args);
		} catch (error) {
			return failFor(this.id)(codeOfError(this.host, error), words(error));
		}
	}

	override async attach(...args: Parameters<HostedProvider["attach"]>) {
		const [ref, context] = args;
		const ctx = { timeoutMs: 30000, ...context };
		try {
			const id = "id" in ref ? ref.id : (await this.machines.list(ref.labels, ctx))[0]?.id;
			const gpu = id ? await this.machines.session(id, ctx) : undefined;
			return this.hostFor(gpu) === this.host ? super.attach(...args) : this.#arm.attach(...args);
		} catch (error) {
			return failFor(this.id)(codeOfError(this.host, error), words(error));
		}
	}

	async confirmGone(id: string, context?: CallContext) {
		try {
			return ok(await this.machines.confirmGone(id, { timeoutMs: 30_000, ...context }));
		} catch (error) {
			return failFor(this.id)(codeOfError(this.host, error), words(error));
		}
	}

	override release(...args: Parameters<HostedProvider["release"]>) {
		// Hosted delete always checks ownership and sends the terminate request.
		// Only the subsequent wait for two absent reads is cancellable here.
		if (this.#stopConfirming && args[1] === "delete") {
			const signal = args[2]?.signal;
			args[2] = { ...args[2], signal: signal ? AbortSignal.any([signal, this.#stopConfirming]) : this.#stopConfirming };
		}
		return this.hostFor(this.machines.gpu(args[0].id)) === this.host ? super.release(...args) : this.#arm.release(...args);
	}
}

const inMemory = new Map<string, ProviderSecrets>();
function memoryStore(account: string): ProviderSecrets {
	const current = inMemory.get(account);
	if (current) return current;
	const held = new Map<string, string>();
	const secrets = {
		get: async (name: string) => held.get(name),
		putIfAbsent: async (name: string, value: string) => {
			if (!held.has(name)) held.set(name, value);
			return held.get(name);
		},
	};
	inMemory.set(account, secrets);
	return secrets;
}

export async function create(options: LambdaOptions): Promise<LambdaProvider> {
	if (!options?.apiKey?.trim()) throw new Error("Lambda Cloud needs LAMBDA_API_KEY");
	const ssh2 = options.ssh2 ?? await vendorSdk<Ssh2Module>(LAMBDA.label, "ssh2");
	const secrets = options.secrets ?? memoryStore(hash((options.apiUrl ?? "") + options.apiKey));
	const host = new LambdaHost({ ...options, ssh2, secrets });
	return new LambdaProvider(host, { ...options, timeouts: { createMs: LAMBDA.startMs, ...options.timeouts } });
}
export const conformance = () => import("./conformance/lambda.js");
