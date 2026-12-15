import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { HostError } from "./host.js";
import type { HostCall, HostDescriptor, HostFacts, Machine, MachineHost, MachineRequest } from "./host.js";
import { KUBERNETES } from "./descriptors/kubernetes.js";
import { COMPUTER_LABEL } from "./drift.js";
import { NAME_LABEL } from "./hosted/provider.js";
import { execPod } from "./kubernetes-exec.js";
import { bounded, pause, until } from "./hosted/process.js";

export type KubernetesOptions = { pool: string; env: Record<string, string | undefined> };
const OWNER = "agentrun.ai/owner";
const DURATION = "agentrun.ai/requested-lifetime-ms";
const LABELS = "agentrun.ai/labels";
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const CLAIM = "sandboxclaims.extensions.agents.x-k8s.io";
type ObjectRecord = {
	metadata: {
		name: string;
		uid: string;
		resourceVersion: string;
		creationTimestamp: string;
		deletionTimestamp?: string;
		labels: Record<string, string>;
		annotations?: Record<string, string>;
		ownerReferences?: { uid: string; controller: boolean }[];
	};
	spec: {
		warmPoolRef?: { name: string };
		lifecycle?: { shutdownTime: string };
		runtimeClassName?: string;
		nodeSelector?: Record<string, string>;
		hostNetwork?: boolean;
		hostPID?: boolean;
		hostIPC?: boolean;
		volumes?: unknown[];
		initContainers?: unknown[];
		ephemeralContainers?: unknown[];
		automountServiceAccountToken?: boolean;
		securityContext?: { runAsUser: number; runAsGroup?: number };
		containers?: { image: string; resources?: {limits?: Record<string,string>}; securityContext?: { allowPrivilegeEscalation: boolean; privileged?: boolean; runAsUser?: number; runAsGroup?: number } }[];
	};
	status?: { sandbox?: { name: string }; conditions?: { type: string; status: string }[]; containerStatuses?: { imageID: string }[] };
};
const ready = (o: ObjectRecord) => !o.metadata.deletionTimestamp && o.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True");
const controlled = (o: ObjectRecord, parent: ObjectRecord) => o.metadata.ownerReferences?.some((r) => r.controller && r.uid === parent.metadata.uid);
const identity = (o: ObjectRecord) => o.metadata.name + "." + o.metadata.uid;
const shape = { cpus: 2, memoryMb: 4096, diskGb: 10 };

export class KubernetesHost implements MachineHost {
	readonly descriptor: HostDescriptor = KUBERNETES;
	readonly facts: HostFacts = {
		daemon: "child",
		isolation: "gvisor",
		lifetime: "vendor",
		maxLifetimeMs: 86400000,
		arch: "amd64",
		vendorAgentPorts: [],
		uniqueNames: true,
	};
	readonly #args: string[];
	readonly #scope: Record<string, string>;
	readonly #namespace: string;
	readonly #pool: string;
	readonly #image: string;
	readonly #selector: readonly [string, string];

	constructor({ pool, env = {} }: KubernetesOptions) {
		const {
			AGENTRUN_KUBERNETES_SERVER: server,
			AGENTRUN_KUBERNETES_NAMESPACE: namespace,
			AGENTRUN_KUBERNETES_OWNER: owner,
			AGENTRUN_KUBERNETES_IMAGE: image,
			AGENTRUN_KUBERNETES_NETWORK_SELECTOR: selector,
			AGENTRUN_KUBERNETES_LABELS: labels,
		} = env;
		if (
			!server ||
			!/^https:\/\/[a-z0-9.-]+(:\d+)?$/.test(server) ||
			!namespace ||
			!owner ||
			!pool ||
			pool !== env.AGENTRUN_KUBERNETES_ALLOWED_POOL ||
			![owner, namespace, pool].every((x) => NAME.test(x))
		)
			throw new Error("Set a trusted HTTPS API, namespace, owner and warm pool");
		if (!image || !/@sha256:[0-9a-f]{64}$/.test(image)) throw new Error("Pin the pool image by SHA-256");
		this.#image = image;
		const [label, value, ...extra] = (selector ?? "").split("=");
		if (!label || !/^[a-z0-9.-]+\/[a-z0-9-]+$/.test(label) || !value || !NAME.test(value) || extra.length)
			throw new Error("Set a trusted network readiness selector (domain/key=value)");
		this.#selector = [label, value];
		this.#scope = JSON.parse(labels || "{}");
		if (
			!this.#scope ||
			Array.isArray(this.#scope) ||
			typeof this.#scope !== "object" ||
			Object.entries(this.#scope).some(([k, v]) => !/^[a-z0-9.-]+\/[a-z0-9-]+$/.test(k) || typeof v !== "string" || !NAME.test(v))
		)
			throw new Error("Invalid operator labels");
		this.#scope[OWNER] = owner;
		this.#namespace = namespace;
		this.#pool = pool;
		// The authenticating proxy strips the placeholder. An empty user makes kubectl prompt on stdin.
		this.#args = ["--kubeconfig=/dev/null", "--token=unused", "--server=" + server, "--namespace=" + namespace];
	}

	async #call(args: string[], ctx: HostCall, input?: unknown): Promise<string> {
		const signal = bounded(ctx.timeoutMs, ctx.signal);
		signal.throwIfAborted();
		return new Promise((resolve, reject) => {
			const cmd = spawn("kubectl", [...this.#args, ...args], { signal, stdio: ["pipe", "pipe", "pipe"] });
			let out = "";
			let reason = "";
			cmd.stderr.setEncoding("utf8").on("data", (text: string) => {
				reason = text.match(/Forbidden|Unauthorized|AlreadyExists|Conflict|NotFound|Too Many Requests|timeout|connection reset|EOF|ServiceUnavailable/i)?.[0] ?? reason;
			});
			cmd.stdout.setEncoding("utf8").on("data", (chunk: string) => {
				out += chunk;
				if (out.length > 8388608) cmd.kill();
			});
			cmd.once("error", reject);
			cmd.once("close", (code) => (code === 0 ? resolve(out) : reject(new Error("Kubernetes " + args[0] + " failed " + (reason || code)))));
			cmd.stdin.on("error", () => {});
			cmd.stdin.end(input === undefined ? "" : JSON.stringify(input));
		});
	}

	async #read(resource: string, name: string, ctx: HostCall): Promise<ObjectRecord | undefined> {
		if (!NAME.test(name)) throw new Error("Invalid object name");
		const signal = bounded(ctx.timeoutMs, ctx.signal);
		for (let attempt = 0; ; attempt++) {
			try {
				const text = await this.#call(["get", resource, name, "--ignore-not-found", "-o", "json"], { ...ctx, signal });
				return text ? JSON.parse(text) : undefined;
			} catch (error) {
				if (attempt >= 2 || signal.aborted || !(error instanceof Error) ||
					!/timeout|connection reset|EOF|ServiceUnavailable|Too Many Requests/i.test(error.message)) throw error;
				await pause(250 * (attempt + 1), signal);
			}
		}
	}

	#owns(o: ObjectRecord): boolean {
		return o.spec.warmPoolRef?.name === this.#pool && Object.entries(this.#scope).every(([k, v]) => o.metadata.labels?.[k] === v);
	}

	#machine(o: ObjectRecord): Machine {
		const labels = JSON.parse(o.metadata.annotations?.[LABELS] ?? "{}");
		// Earlier claims kept the generated name in the field the shared sweep uses as its marker.
		const legacy = labels[COMPUTER_LABEL];
		if (typeof legacy === "string" && /^computer-[0-9a-f]{12}$/.test(legacy)) {
			labels[NAME_LABEL] = legacy;
			labels[COMPUTER_LABEL] = "1";
		}
		const endsAt = new Date(o.spec.lifecycle?.shutdownTime ?? "");
		if (!Number.isFinite(endsAt.getTime())) throw new Error("Missing claim deadline");
		return {
			id: identity(o),
			labels,
			endsAt,
			createdAt: new Date(o.metadata.creationTimestamp),
			resources: shape,
			state: o.metadata.deletionTimestamp ? "gone" : ready(o) ? "running" : "starting",
		};
	}

	async #owned(id: string, ctx: HostCall) {
		const claim = await this.#read(CLAIM, id.split(".")[0] ?? "", ctx);
		if (!claim || identity(claim) !== id || !this.#owns(claim)) return undefined;
		return claim;
	}

	async create(req: MachineRequest, ctx: HostCall) {
		if (req.image !== "default" || req.egress || req.command || req.gpu || req.volumes || req.user) throw new Error("Unsupported pool request");
		const hash = createHash("sha256")
			.update(JSON.stringify([this.#scope[OWNER], req.name]))
			.digest("hex");
		const name = "computer-" + hash.slice(0, 40);
		const spec = { warmPoolRef: { name: this.#pool }, lifecycle: { shutdownPolicy: "Delete", shutdownTime: req.backstopAt } };
		const body = {
			apiVersion: "extensions.agents.x-k8s.io/v1beta1",
			kind: "SandboxClaim",
			metadata: { name, labels: this.#scope, annotations: { [LABELS]: JSON.stringify(req.labels), [DURATION]: String(req.lifetimeMs) } },
			spec,
		};
		const signal = bounded(ctx.timeoutMs, ctx.signal);
		const call = { ...ctx, signal };
		let issued: string | undefined;
		let recovered: string | undefined;
		try {
			issued = (await this.#call(["create", "-f", "-", "-o", "jsonpath={.metadata.uid}"], call, body)).trim();
		} catch (error) {
			// An interrupted POST can have succeeded. Never create a replacement.
			recovered = (await this.#read(CLAIM, name, call))?.metadata.uid;
			if (!recovered) throw error;
		}
		const expected = issued || recovered;
		if (!expected) throw new Error("Missing claim UID");
		return until("waiting for owned computer", { end: Date.now() + ctx.timeoutMs, pollMs: 500, signal }, async () => {
			const claim = await this.#read(CLAIM, name, call);
			if (!claim || !this.#owns(claim) || claim.metadata.deletionTimestamp) throw new Error("Claim unavailable or owned elsewhere");
			if (claim.metadata.uid !== expected) throw new HostError("gone", "Claim was replaced during acquisition");
			const machine = this.#machine(claim);
			if (!isDeepStrictEqual(machine.labels, req.labels) || claim.metadata.annotations?.[DURATION] !== String(req.lifetimeMs))
				throw new HostError("exists", `${req.name} already exists with a different create request`);
			if (!ready(claim)) return undefined;
			await this.pod(machine.id, call);
			return { id: machine.id, machine, fresh: claim.metadata.uid === issued };
		});
	}

	async get(id: string, ctx: HostCall) {
		const claim = await this.#owned(id, ctx);
		return claim && this.#machine(claim);
	}

	async list(labels: Record<string, string>, ctx: HostCall) {
		const selector = Object.entries(this.#scope)
			.map(([k, v]) => k + "=" + v)
			.join(",");
		const { items }: { items: ObjectRecord[] } = JSON.parse(await this.#call(["get", CLAIM, "-l", selector, "-o", "json"], ctx));
		return items
			.filter((o) => this.#owns(o) && !o.metadata.deletionTimestamp)
			.map((o) => this.#machine(o))
			.filter((m) => Object.entries(labels).every(([k, v]) => m.labels[k] === v));
	}

	async pod(id: string, ctx: HostCall) {
		const claim = await this.#owned(id, ctx);
		if (!claim || claim.metadata.deletionTimestamp || this.#machine(claim).endsAt!.getTime() <= Date.now())
			throw new HostError("gone", "The computer claim is absent, deleting or expired");
		if (!ready(claim) || !claim.status?.sandbox?.name) throw new Error("The computer claim is not ready");
		const box = await this.#read("sandboxes.agents.x-k8s.io", claim.status.sandbox.name, ctx);
		if (!box || !ready(box) || !controlled(box, claim)) throw new Error("Unowned sandbox");
		const pod = await this.#read("pod", box.metadata.annotations?.["agents.x-k8s.io/pod-name"] || box.metadata.name, ctx);
		if (!pod || !ready(pod) || !controlled(pod, box)) throw new Error("Unowned pod");
		const { spec } = pod;
		const container = spec.containers?.[0];
		const limits = container?.resources?.limits;
		const [label, value] = this.#selector;
		if (
			spec.runtimeClassName !== "gvisor" ||
			spec.nodeSelector?.[label] !== value ||
			spec.hostNetwork || spec.hostPID || spec.hostIPC ||
			spec.volumes?.length || spec.initContainers?.length || spec.ephemeralContainers?.length ||
			spec.securityContext?.runAsUser !== 1000 ||
			spec.securityContext.runAsGroup !== 1000 ||
			spec.automountServiceAccountToken !== false ||
			spec.containers?.length !== 1 ||
			spec.containers[0]?.securityContext?.allowPrivilegeEscalation !== false ||
			container?.securityContext?.privileged ||
			(container?.securityContext?.runAsUser ?? spec.securityContext?.runAsUser) !== 1000 ||
			(container?.securityContext?.runAsGroup ?? spec.securityContext.runAsGroup) !== 1000 ||
			limits?.cpu !== "2" || limits.memory !== "4Gi" || limits["ephemeral-storage"] !== "10Gi" ||
			container?.image !== this.#image ||
			pod.status?.containerStatuses?.[0]?.imageID !== this.#image ||
			pod.metadata.annotations?.["agentrun.ai/network"] !== "none"
		)
			throw new Error("Computer pool isolation or image drift");
		return pod.metadata.name;
	}

	async exec(id: string, argv: readonly string[], ctx: HostCall) {
		return execPod(this.#args, await this.pod(id, ctx), argv, ctx);
	}

	async delete(id: string, ctx: HostCall, expectedName?: string) {
		const claim = await this.#owned(id, ctx);
		if (!claim) return;
		if (expectedName !== undefined && this.#machine(claim).labels[NAME_LABEL] !== expectedName)
			throw new HostError("not_found", "Computer name and claim identity do not match");
		const { uid, name } = claim.metadata;
		const path = "/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/" + this.#namespace + "/sandboxclaims/" + name;
		await this.#call(["delete", "--raw", path, "-f", "-"], ctx, {
			apiVersion: "v1",
			kind: "DeleteOptions",
			preconditions: { uid },
			propagationPolicy: "Foreground",
		});
		await until("claim deletion", { end: Date.now() + ctx.timeoutMs, pollMs: 500, signal: ctx.signal }, async () =>
			(await this.#owned(id, ctx)) ? undefined : true,
		);
	}

	async extend(id: string, endsAt: Date, ctx: HostCall) {
		const claim = await this.#owned(id, ctx);
		if (!claim || !ready(claim)) throw new Error("Inactive claim");
		const current = this.#machine(claim).endsAt!;
		if (current.getTime() <= Date.now()) throw new Error("Computer expired");
		if (current > endsAt) throw new HostError("refused", "A concurrent extension has already advanced this deadline");
		const patch = {
			metadata: { uid: claim.metadata.uid, resourceVersion: claim.metadata.resourceVersion },
			spec: { lifecycle: { shutdownTime: endsAt.toISOString() } },
		};
		await this.#call(["patch", CLAIM, claim.metadata.name, "--type=merge", "-p", JSON.stringify(patch)], ctx);
	}
}
