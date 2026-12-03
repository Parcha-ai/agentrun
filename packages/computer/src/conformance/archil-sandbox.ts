// Archil's persistent sandboxes for the conformance CLI: `pnpm --filter @parcha/agentrun-computer run conformance
// --provider archil`. It makes real sandboxes, which bill while they run, so it runs only with
// AGENTRUN_COMPUTER_LIVE_ARCHIL=1 and a key for an account you can bill, under COMPUTER_ARCHIL_API_KEY (never
// ARCHIL_API_KEY), in the region COMPUTER_ARCHIL_REGION names. Every computer of a run lives at most 30 minutes, the
// janitor's deadline; Archil's own timer (maxTtlSeconds) is the backstop past it.
//
// For the mount cases, mountFor("archil") makes a fresh run folder on the Archil disk COMPUTER_ARCHIL_DISK names (in
// COMPUTER_ARCHIL_REGION, mounted by the image's root helper with the disk token COMPUTER_ARCHIL_TOKEN), and reaches it
// from outside with the host's disk SDK (COMPUTER_ARCHIL_API_KEY and COMPUTER_ARCHIL_S3_URL, ./archil.ts); with no disk
// named the cases are skipped.
//
// Its own cases (cases): a pause and resume that keep a process, a stop and start that keep a file, and the leftover
// sweep, which lists every sandbox and keeps those of the run by name prefix and labels.
import { randomBytes } from "node:crypto";
import { type ArchilOptions, type ArchilProvider, create } from "../archil.js";
import { boxImageRef } from "../box-image.js";
import { COMPUTER_LABEL } from "../drift.js";
import type { HostCall, Machine, MachineHost } from "../host.js";
import { unpackLabels } from "../hosted/values.js";
import { WORKSPACE } from "../mount.js";
import { ARCHIL_ENV, type ArchilMountOptions, archilMountFor } from "./archil.js";
import { type Env, type HostedModuleOptions, hostedModule, keyPrint, lifetimeFromEnv, requiredSecret, setOptions } from "./module-kit.js";
import type { Case, CaseContext, RunFolder } from "./types.js";

export { CONFORMANCE_MAX_LIFETIME_MS } from "./module-kit.js";

export const ARCHIL_SANDBOX_ENV = {
	live: "AGENTRUN_COMPUTER_LIVE_ARCHIL",
	/** apiKey, required: the Archil account's API key. */
	key: "COMPUTER_ARCHIL_API_KEY",
	/** region, required: the region of the key, its sandboxes and its disks, such as aws-us-east-1. */
	region: "COMPUTER_ARCHIL_REGION",
	/** daemonPath: the daemon binary; default this package's dist/computerd-linux-amd64. */
	daemon: "COMPUTER_ARCHIL_DAEMON",
	/** maxLifetimeMs: the cap, in ms; a run takes it when it is under 30 minutes, else 30 minutes. */
	maxLifetimeMs: "COMPUTER_ARCHIL_MAX_LIFETIME_MS",
} as const;

export const ENV = ARCHIL_SANDBOX_ENV;

/** What this module reads from the environment: the key and region, and each other option whose name is set. */
export type ArchilSandboxSettings = Pick<ArchilOptions, "apiKey" | "region" | "daemonPath" | "maxLifetimeMs">;

/** The provider's options this module reads from env; throws in words without the key or the region, never echoing the key. */
export function settingsFromEnv(env: Env = process.env): ArchilSandboxSettings {
	const apiKey = requiredSecret(env, ENV.key, "the Archil account's API key");
	const region = env[ENV.region];
	if (!region) throw new Error(`set ${ENV.region} to the region of the key and its disks, such as aws-us-east-1`);
	return { apiKey, region, ...setOptions(env, { daemonPath: ENV.daemon }), ...lifetimeFromEnv(env, ENV.maxLifetimeMs, "1800000") };
}

export const conformanceNotes: string[] = [
	"archil: every computer is an Archil persistent sandbox (a microVM, amd64) from the box image; the daemon is a child of a process on Archil's process API, its argv in env, no PTY; network none is init's, with Archil's egress deny under it; lifetime is the janitor's, capped at 30 minutes for the run, Archil's maxTtlSeconds the backstop. The run's folder is the shared Archil mount, by the image's root helper with the run's minted token. Its own cases pause and resume, stop and start, and sweep leftovers.",
];

export interface ArchilSandboxModuleOptions extends HostedModuleOptions, Pick<ArchilOptions, "Archil" | "daemonPath" | "timeouts" | "onNote">, ArchilMountOptions {}

const archilSandbox = hostedModule<ArchilSandboxModuleOptions, ArchilSandboxSettings, ArchilProvider>({
	live: { name: ENV.live, what: "the Archil conformance module makes real sandboxes, which bill while they run", whose: "a key for an account you can bill" },
	settingsFromEnv,
	create,
	host: ["Archil"],
	run: ["timeouts", "onNote"],
	runDefined: ["daemonPath"],
	scope: ({ apiKey, region }) => `the Archil account of the key ${keyPrint(apiKey as string)} in ${region}`,
});

export const { createProvider, createDriftedProvider, createHost, sweepScope } = archilSandbox;

/** The image every computer of the run starts from: the box image, public, as a server's prepareImage answers it. */
export async function conformanceImage(): Promise<string> {
	return boxImageRef();
}

/** A fresh run folder for an Archil mount (./archil.ts archilMountFor), behind this module's live switch. */
const archilMount = archilMountFor(archilSandbox.live);
/** The names only a mount sets: this module's own key and region (the other two of ARCHIL_ENV) are always set. */
const MOUNT_ONLY = [ARCHIL_ENV.archilDisk, ARCHIL_ENV.archilToken, ARCHIL_ENV.archilS3Url];
/** The mount cases' run folder (./archil.ts archilMountFor), skipped when none of the names only a mount sets is set; one
 *  of them set without the rest is still the mistake archilSettings says. */
export const mountFor: typeof archilMount = async (kind, options = {}) => {
	const env = options.env ?? process.env;
	return MOUNT_ONLY.some((name) => env[name]) ? archilMount(kind, options) : undefined;
};

/** The host's calls beside MachineHost's that these cases make: an Archil host's stop. */
type ParkingHost = MachineHost & { stop?(id: string, ctx: HostCall): Promise<void> };

/**
 * The machines of the account with the computers' label and these labels: those a sweep of them would delete. The host
 * keeps the computers' name prefix (ArchilHost.list), and stores the labels packed (facts.labels.packed): each machine's
 * are unpacked (hosted/values.ts unpackLabels) before they are matched, as the adapter's own listing reads them.
 */
export async function leftovers(host: MachineHost, labels: Record<string, string>, ctx: HostCall): Promise<Machine[]> {
	const asked = Object.entries({ ...labels, [COMPUTER_LABEL]: "1" });
	const listed = await host.list({}, ctx);
	return listed.filter((machine) => {
		const read = unpackLabels(machine.labels) ?? machine.labels;
		return asked.every(([name, value]) => read[name] === value);
	});
}

/** Deletes every leftover of these labels, each by stop then delete (ArchilHost.delete); answers their ids. */
export async function sweepLeftovers(host: MachineHost, labels: Record<string, string>, ctx: HostCall): Promise<string[]> {
	const found = await leftovers(host, labels, ctx);
	for (const machine of found) await host.delete(machine.id, ctx);
	return found.map(({ id }) => id);
}

/** The run's host, with the parking calls a case needs; skips the case when the provider has none. */
function hostOf(t: CaseContext, calls: readonly ("pause" | "resume" | "start" | "stop")[]): ParkingHost {
	const host = (t.provider as { host?: ParkingHost }).host;
	const lacks = calls.filter((name) => typeof host?.[name] !== "function");
	if (host === undefined || lacks.length > 0) t.skip(`the provider's host has no ${lacks.join(", ") || "MachineHost"}`);
	return host as ParkingHost;
}

const ctxOf = (t: CaseContext): HostCall => ({ timeoutMs: t.patience, signal: t.signal });

/** The machine's state as the host reads it, once it reads as want. */
const stateBecomes = (t: CaseContext, host: MachineHost, want: Machine["state"], what: string) =>
	t.until(async () => (await host.get(t.ref.id, ctxOf(t)))?.state === want, `${what}: the sandbox reads ${want}`);

/** Everything a host process printed on stdout, and its exit code. */
async function hostRun(host: MachineHost, id: string, argv: string[], ctx: HostCall): Promise<{ out: string; code: number }> {
	const exec = host.exec;
	if (exec === undefined) throw new Error("the host has no exec");
	const proc = await exec.call(host, id, argv, ctx);
	await proc.end();
	const chunks: Buffer[] = [];
	const drain = async (stream: AsyncIterable<Uint8Array>, keep: boolean) => {
		for await (const chunk of stream) if (keep) chunks.push(Buffer.from(chunk));
	};
	const [, , code] = await Promise.all([drain(proc.stdout, true), drain(proc.stderr, false), proc.wait()]);
	return { out: Buffer.concat(chunks).toString("utf8"), code };
}

/** The connection to a parked sandbox: none should open. One that does is closed, and answered as opened. */
async function connects(t: CaseContext): Promise<boolean> {
	const opened = await t.provider.connect(t.ref);
	if (opened.ok) await opened.value.close().catch(() => {});
	return opened.ok;
}

/** The label the leftover case gives its computer alone, so its sweep finds that one and no other of the run's. */
const LEFTOVER_LABEL = "agentrun.leftover";

export const cases: Case[] = [
	{
		id: "archil.pause-resume",
		level: "full",
		group: "provider",
		needs: ["exec", "processes"],
		computer: "fresh",
		run: async (t) => {
			const host = hostOf(t, ["pause", "resume"]);
			const started = await t.call("process.start", { argv: ["sleep", "600"] });
			await host.pause?.(t.ref.id, ctxOf(t));
			await stateBecomes(t, host, "stopped", "after pause");
			t.assert(!(await connects(t)), "a paused sandbox takes no connection");
			await host.resume?.(t.ref.id, ctxOf(t));
			await stateBecomes(t, host, "running", "after resume");
			const again = await t.connect();
			const waited = await t.call("process.wait", { id: started.id, timeoutMs: 0 }, again.client);
			t.equal(waited.running, true, "the process started before the pause still runs after the resume");
			const ran = await t.exec(["true"], {}, again.client);
			t.equal(ran.exitCode, 0, "exec works after the resume");
		},
	},
	{
		id: "archil.stop-start",
		level: "full",
		group: "provider",
		needs: ["exec", "files"],
		computer: "fresh",
		run: async (t) => {
			const host = hostOf(t, ["stop", "start"]);
			// On the sandbox's own disk, in the computer's home: never /tmp, which a boot may clear.
			const path = `${WORKSPACE}/kept-${randomBytes(6).toString("hex")}.txt`;
			await t.call("files.write", { path, data: Buffer.from("kept").toString("base64") });
			await host.stop?.(t.ref.id, ctxOf(t));
			await stateBecomes(t, host, "stopped", "after stop");
			await host.start?.(t.ref.id, ctxOf(t));
			await stateBecomes(t, host, "running", "after start");
			const read = await hostRun(host, t.ref.id, ["cat", path], ctxOf(t));
			t.equal(read.out, "kept", "a file written before the stop is there after the start");
			t.equal(read.code, 0, "cat of the kept file");
			t.observe((await connects(t)) ? "after the start a connection opened: computerd was running again" : "after the start nothing answers the bridge: computerd ended with the stop, and only the adapter starts it");
		},
	},
	{
		id: "archil.leftovers",
		level: "full",
		group: "provider",
		needs: [],
		computer: "none",
		run: async (t) => {
			const host = hostOf(t, []);
			const tag = randomBytes(6).toString("hex");
			const labels = { ...t.runLabels, [LEFTOVER_LABEL]: tag };
			const ref = await t.create({ labels: { [LEFTOVER_LABEL]: tag } });
			const found = await t.until(async () => {
				const listed = await leftovers(host, labels, ctxOf(t));
				return listed.length > 0 && listed.map(({ id }) => id);
			}, "the case's computer is listed by the run's labels and its own");
			t.deepEqual(found, [ref.id], "the listing of its labels holds the case's computer alone");
			const swept = await sweepLeftovers(host, labels, ctxOf(t));
			t.deepEqual(swept, [ref.id], "the sweep deleted the case's computer");
			await t.until(async () => (await leftovers(host, labels, ctxOf(t))).length === 0, "nothing of its labels is left after the sweep");
		},
	},
];
