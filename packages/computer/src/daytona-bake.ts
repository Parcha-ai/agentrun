// Daytona's bake hook (MachineBake, ./host.ts) on connect exec: an image built by Daytona's own declarative build, never
// a machine's snapshot. The build is FROM the spec's snapshot's image, pinned to the digest Daytona registered it with,
// with two files COPY'd in: the daemon and baked-start (./hosted/scripts.ts bakedStart), each held to its sha256 by
// sha256sum -c in the build and made root's alone; baked-start is the image's entrypoint. Its context goes to Daytona's
// object storage with the short-lived keys push access hands out (./hosted/s3-put.ts), which sign that one put and go
// nowhere else. find, images and forget are on /snapshots; forget deletes only a name shaped as a bake's.
//
// The warm pool (warmPool above 0): Daytona keeps that many sandboxes of a snapshot started in a target, and hands one
// to a create of that snapshot and target that sends no env (measured on our account, 12-03: 4/4 served, POST 62-118 ms,
// networkBlockAll true or false alike; a create with env, or with no target, is never served). The hook keeps one on
// its own bake's snapshot alone, matched by that snapshot's exact name or id: made or resized once the bake reads
// active (build, find), deleted before the snapshot (forget). Never a pool on another snapshot, whoever made it. At 0
// (the default) the hook makes no pool call at all.
//
// Daytona's API (daytonaio/daytona@b5a5d9e7 apps/api): GET /snapshots/{idOrName}, GET /snapshots?name&page&limit
// (name is a substring filter, so the prefix is held client-side), POST /snapshots (409 for a name it holds),
// POST /snapshots/{id}/activate, DELETE /snapshots/{id}, GET /object-storage/push-access; GET /sandbox (each sandbox's
// snapshot, read only where a sweep asks for use); GET and POST /warm-pools, PATCH and DELETE /warm-pools/{id} (the
// API's api.json, read 12-03: CreateWarmPool {snapshot, pool, target}, UpdateWarmPool {pool}).
import { createHash } from "node:crypto";
import { type BakeBuild, type BakedImage, type HostCall, HostError, type ListedBake, type MachineBake, type MachineHost } from "./host.js";
import { type ImageSpec, imageSpecDockerfile } from "./image-spec.js";
import type { ProviderNote } from "./mount-archil.js";
import { orThrow } from "./hosted/process.js";
import type { Rest } from "./hosted/rest.js";
import { s3Put } from "./hosted/s3-put.js";
import { ROOT } from "./hosted/scripts.js";
import { dateOf } from "./hosted/values.js";
import { tarOf } from "./tar.js";

/** Where the build puts the two files: the daemon's path and baked-start's, in a directory root's alone. */
const DIR = "/opt/agentrun";
/** A bake's name (provider.ts #bakeName): a prefix, 8 hex of the account, host and image, 12 of the build. */
const BAKE_NAME = /^[a-z][a-z0-9-]*-[0-9a-f]{8}-[0-9a-f]{12}$/;
/** An image reference pinned to a digest: the base a build is FROM, so it is the bytes the spec's snapshot holds now. */
const PINNED = /^[^\s@]+@sha256:[0-9a-f]{64}$/;
/** How long the context's put may take, at most. */
const PUT_MS = 300_000;
/** The pause between two reads of a build's state. */
const BUILD_POLL_MS = 3_000;
/** A caller's built snapshot's entrypoint: one that never ends, as the sandbox lives as long as it runs. */
const BUILT_ENTRYPOINT = ["sleep", "infinity"];
/** The most pages of /snapshots read for a prefix. */
const MAX_PAGES = 50;

/** A snapshot as Daytona reads it, as far as the bake reads it. */
interface Snapshot {
	id?: string;
	name?: string;
	imageName?: string;
	state?: string;
	cpu?: number;
	mem?: number;
	disk?: number;
	errorReason?: string | null;
	lastUsedAt?: string | null;
	createdAt?: string | null;
}

/** A warm pool as Daytona reads it, as far as the hook reads it: snapshot is the name (or id) it was made on. */
interface WarmPool {
	id?: string;
	snapshot?: string;
	target?: string;
	pool?: number;
}

/** What push access hands out: one bucket's short-lived keys and where the bucket is. */
interface PushAccess {
	storageUrl: string;
	accessKey: string;
	secret: string;
	sessionToken?: string;
	bucket: string;
	region: string;
	organizationId: string;
}

/**
 * The five lines of a build's Dockerfile: FROM the pinned base, the two files, their sha256 held, root's alone. The RUN
 * runs as the base's USER, which the image keeps: one that is not root makes them root's through passwordless sudo, as
 * a create's install does (ROOT).
 */
export function bakeDockerfile(from: string, sha256: string, scriptSha256: string, entrypoint: string): string {
	const daemon = `${DIR}/computerd`;
	return [
		`FROM ${from}`,
		`COPY computerd ${daemon}`,
		`COPY baked-start ${entrypoint}`,
		`RUN ${ROOT}; printf '%s  %s\\n' ${sha256} ${daemon} ${scriptSha256} ${entrypoint} | sha256sum -c - && $p chown 0:0 ${DIR} ${daemon} ${entrypoint} && $p chmod 0755 ${DIR} ${daemon} ${entrypoint}`,
		`ENTRYPOINT ["sh", "${entrypoint}"]`,
		"",
	].join("\n");
}

/**
 * How many of the organization's sandboxes run from each snapshot now (GET /sandbox, every page, any label: another
 * server's sandboxes share the organization's snapshots), by the name or id each gives; a destroyed one is not counted,
 * every other state is (stopped and archived ones can start again). Throws on a listing that fails, is not a page of
 * sandboxes, runs past MAX_PAGES, or holds a sandbox (not destroyed) that names no snapshot: its use cannot be read.
 */
async function sandboxesOn(rest: Rest, signal?: AbortSignal): Promise<Map<string, number>> {
	const counts = new Map<string, number>();
	let cursor: string | undefined;
	for (let page = 1; page <= MAX_PAGES; page++) {
		const query = new URLSearchParams({ limit: "100" });
		if (cursor !== undefined) query.set("cursor", cursor);
		const value = orThrow(await rest.json("GET", `${rest.url("/sandbox")}?${query}`, { retry: true }, signal)) as { items?: unknown; nextCursor?: unknown } | unknown[] | null;
		const items = Array.isArray(value) ? value : Array.isArray(value?.items) ? value.items : undefined;
		if (items === undefined) throw new HostError("vendor", "GET /sandbox: the listing is not a page of sandboxes");
		for (const sb of items as { id?: unknown; state?: unknown; snapshot?: unknown }[]) {
			if (sb?.state === "destroyed") continue;
			if (typeof sb?.snapshot !== "string" || sb.snapshot === "") throw new HostError("vendor", `GET /sandbox: the sandbox ${typeof sb?.id === "string" ? sb.id : "(no id)"} names no snapshot`);
			counts.set(sb.snapshot, (counts.get(sb.snapshot) ?? 0) + 1);
		}
		const next = Array.isArray(value) ? undefined : value?.nextCursor;
		if (typeof next !== "string" || next === "") return counts;
		cursor = next;
	}
	throw new HostError("vendor", `the listing of the sandboxes ran past ${MAX_PAGES} pages`);
}

/**
 * The snapshot calls a bake and a caller's build share: a read by id or name (undefined where Daytona has none), a
 * delete by id, and a build waited on until active (an inactive one activated), answering its id; one that failed is
 * deleted and thrown in Daytona's words. onState: each state the build reads as it changes.
 */
function snapshotCalls(rest: Rest, pause: (ms: number) => Promise<void>) {
	const snapshotUrl = (idOrName: string, tail = "") => rest.url(`/snapshots/${encodeURIComponent(idOrName)}${tail}`);
	const read = async (idOrName: string, signal?: AbortSignal): Promise<Snapshot | undefined> => {
		const got = await rest.json("GET", snapshotUrl(idOrName), { retry: true }, signal);
		if (!got.ok && got.error.code === "not_found") return undefined;
		const found = orThrow(got) as Snapshot | null;
		return typeof found?.id === "string" ? found : undefined;
	};
	const drop = async (id: string, signal?: AbortSignal) => {
		const gone = await rest.call("DELETE", snapshotUrl(id), {}, signal);
		if (!gone.ok && gone.error.code !== "not_found") throw new HostError(gone.error.code, gone.error.message);
	};
	const untilActive = async (name: string, until: number, signal?: AbortSignal, onState?: (state: string) => void): Promise<string> => {
		let said: string | undefined;
		for (;;) {
			const found = await read(name, signal);
			if (found === undefined) throw new HostError("vendor", `the snapshot ${name} Daytona was building is gone`);
			if (found.state !== said && found.state !== undefined) onState?.((said = found.state));
			if (found.state === "active") return found.id as string;
			if (found.state === "error" || found.state === "build_failed") {
				await drop(found.id as string, signal);
				throw new HostError("vendor", `Daytona's build of ${name} ended ${found.state}${found.errorReason ? `: ${String(found.errorReason).slice(0, 300)}` : ""}; it was deleted`);
			}
			if (found.state === "inactive") orThrow(await rest.json("POST", snapshotUrl(found.id as string, "/activate"), {}, signal));
			if (Date.now() + BUILD_POLL_MS >= until) throw new HostError("timeout", `Daytona's build of ${name} was not active in time (it reads ${found.state ?? "no state"})`);
			await pause(BUILD_POLL_MS);
			if (signal?.aborted) throw new HostError("aborted", `the build of ${name} was aborted`);
		}
	};
	return { read, drop, untilActive };
}

/**
 * A caller's image built by Daytona (MachineHost.buildImage): the snapshot `name` (the spec's digest's), its Dockerfile
 * the spec's (image-spec.ts imageSpecDockerfile: FROM the ref, its env, each step) with no context, in target where
 * one is set. One active under the name already is the answer, with no build; one a build left failed is deleted and
 * built again; one building (another server's, 409 at the POST) is waited for. Answers the name, which a create takes
 * as its snapshot. Each state the build reads is said.
 */
export function daytonaImageBuild({ rest, target, pause }: { rest: Rest; target?: string; pause: (ms: number) => Promise<void> }): NonNullable<MachineHost["buildImage"]> {
	const { read, drop, untilActive } = snapshotCalls(rest, pause);
	return async (spec: ImageSpec, name: string, say: (words: string) => void, ctx: HostCall): Promise<string> => {
		const until = Date.now() + ctx.timeoutMs;
		const had = await read(name, ctx.signal);
		if (had?.state === "active") return name;
		const failed = had !== undefined && (had.state === "error" || had.state === "build_failed");
		if (failed) await drop(had.id as string, ctx.signal);
		if (had === undefined || failed) {
			// sleep infinity as its entrypoint, as a bake's base has: a registry image's own command (python's REPL) ends, and
			// the sandbox with it, before computerd is in. In the Dockerfile, as Daytona refuses an entrypoint beside a build
			// ("Cannot specify an entrypoint when using a build info entry", live 12-08); an ENTRYPOINT drops the base's CMD.
			const dockerfileContent = `${imageSpecDockerfile(spec)}ENTRYPOINT ${JSON.stringify(BUILT_ENTRYPOINT)}\n`;
			const posted = await rest.json("POST", rest.url("/snapshots"), { json: { name, buildInfo: { dockerfileContent }, ...(target === undefined ? {} : { regionId: target }) }, named: true }, ctx.signal);
			// 409: another server's build of the same spec, under the same name: waited for as this one's.
			if (!posted.ok && posted.error.code !== "exists") throw new HostError(posted.error.code, posted.error.message);
		}
		await untilActive(name, until, ctx.signal, (state) => say(`Daytona's build of ${name} reads ${state}`));
		return name;
	};
}

/** Whether Daytona still holds the snapshot `name` a caller's build made (MachineHost.hasImage): one it reads under the
 *  name, in any state but a failed one. */
export function daytonaImageHeld({ rest, pause }: { rest: Rest; pause: (ms: number) => Promise<void> }): NonNullable<MachineHost["hasImage"]> {
	const { read } = snapshotCalls(rest, pause);
	return async (name: string, ctx: HostCall): Promise<boolean> => {
		const found = await read(name, ctx.signal);
		return found !== undefined && found.state !== "error" && found.state !== "build_failed";
	};
}

/**
 * The hook. scope: a hash of the API's address, the target and the key (never the key). fetch: the raw fetch the
 * storage put goes through, with none of Daytona's headers. pause: between two reads of a build's state. warmPool: the
 * pool kept on the bake's snapshot in target, 0 for none (the provider holds a target for any other). onNote: told a
 * pool that could not be kept, which is never the bake's failure.
 */
export function daytonaBake({ rest, fetch, scope, target, pause, warmPool = 0, onNote }: { rest: Rest; fetch: typeof globalThis.fetch; scope: string; target?: string; pause: (ms: number) => Promise<void>; warmPool?: number; onNote?: ProviderNote | undefined }): MachineBake {
	const snapshotUrl = (idOrName: string, tail = "") => rest.url(`/snapshots/${encodeURIComponent(idOrName)}${tail}`);
	const poolUrl = (id?: string) => rest.url(id === undefined ? "/warm-pools" : `/warm-pools/${encodeURIComponent(id)}`);
	/** The account's warm pools on exactly this snapshot: its name or its id, whole; never one that starts or ends so. */
	const poolsOn = async ({ id, name }: { id: string; name: string }, signal?: AbortSignal): Promise<(WarmPool & { id: string })[]> => {
		const listed = orThrow(await rest.json("GET", poolUrl(), { retry: true }, signal));
		if (!Array.isArray(listed)) throw new HostError("vendor", "GET /warm-pools answered no list of pools");
		return (listed as WarmPool[]).filter((pool): pool is WarmPool & { id: string } => typeof pool?.id === "string" && pool.id !== "" && (pool.snapshot === name || pool.snapshot === id));
	};
	/**
	 * A listing with its use read (images { use: true }): each image's sandboxes (sandboxesOn) and warm pools (GET
	 * /warm-pools, every pool, by snapshot name or id), inUse where either is above 0. Where either read fails, or a pool
	 * names no snapshot, the listing is answered with no use read, so no other group's image is swept, and why is said on
	 * onNote.
	 */
	const withUse = async (listed: ListedBake[], signal?: AbortSignal): Promise<ListedBake[]> => {
		let sandboxes: Map<string, number>;
		let pools: WarmPool[];
		try {
			sandboxes = await sandboxesOn(rest, signal);
			const answered = orThrow(await rest.json("GET", poolUrl(), { retry: true }, signal));
			if (!Array.isArray(answered)) throw new HostError("vendor", "GET /warm-pools answered no list of pools");
			pools = answered as WarmPool[];
			// A pool whose snapshot cannot be read may be on any image: its use is unread.
			const unread = pools.find((pool) => typeof pool?.snapshot !== "string" || pool.snapshot === "");
			if (unread !== undefined) throw new HostError("vendor", `GET /warm-pools: the pool ${typeof unread?.id === "string" ? unread.id : "(no id)"} names no snapshot`);
		} catch (error) {
			try {
				onNote?.({ computer: "", note: `the use of the baked images was not read, so no other group's is swept: ${error instanceof Error ? error.message : String(error)}` });
			} catch {
				// An onNote that throws is no failure of the listing's.
			}
			return listed;
		}
		return listed.map((one) => {
			const onIt = (sandboxes.get(one.name) ?? 0) + (sandboxes.get(one.image) ?? 0);
			const pooled = pools.filter((pool) => pool?.snapshot === one.name || pool?.snapshot === one.image).length;
			return { ...one, inUse: onIt + pooled > 0, sandboxes: onIt, pools: pooled };
		});
	};
	/**
	 * The pool of warmPool on the active snapshot in target: made where it has none there, set where its size differs,
	 * else left. A failure is said on onNote: creates of the bake start cold, as with no pool.
	 */
	const keepPool = async (snapshot: { id: string; name: string }, signal?: AbortSignal): Promise<void> => {
		if (warmPool === 0 || target === undefined) return;
		try {
			const here = (await poolsOn(snapshot, signal)).filter((pool) => pool.target === target);
			if (here.length === 0) orThrow(await rest.json("POST", poolUrl(), { json: { snapshot: snapshot.name, pool: warmPool, target } }, signal));
			for (const pool of here) if (pool.pool !== warmPool) orThrow(await rest.json("PATCH", poolUrl(pool.id), { json: { pool: warmPool } }, signal));
		} catch (error) {
			try {
				onNote?.({ computer: snapshot.name, note: `the warm pool of ${warmPool} on ${snapshot.name} in ${target} was not kept, so its creates start cold: ${error instanceof Error ? error.message : String(error)}` });
			} catch {
				// An onNote that throws is no failure of the bake's.
			}
		}
	};
	const { read, drop, untilActive } = snapshotCalls(rest, pause);

	/** The base a build is FROM: the spec's snapshot, active, registered from an image pinned to a digest. */
	const baseOf = async (image: string, signal?: AbortSignal): Promise<Snapshot & { imageName: string }> => {
		if (image === "default") throw new HostError("unsupported", "Daytona's default snapshot has no image a build can start FROM: no image is baked");
		const base = await read(image, signal);
		if (base === undefined) throw new HostError("unsupported", `Daytona has no snapshot ${image} to build FROM`);
		if (base.state !== "active") throw new HostError("unsupported", `the snapshot ${image} reads ${base.state ?? "no state"}, not active: no image is built FROM it`);
		if (typeof base.imageName !== "string" || !PINNED.test(base.imageName)) throw new HostError("unsupported", `the snapshot ${image} is not registered from an image pinned to a digest (${JSON.stringify(base.imageName ?? "")}), so a build FROM it could hold other bytes: no image is baked`);
		return base as Snapshot & { imageName: string };
	};

	const pushAccess = async (signal?: AbortSignal): Promise<PushAccess> => {
		const given = orThrow(await rest.json("GET", rest.url("/object-storage/push-access"), { retry: true }, signal)) as Partial<PushAccess> | null;
		const fields = ["storageUrl", "accessKey", "secret", "bucket", "region", "organizationId"] as const;
		const missing = fields.filter((field) => typeof given?.[field] !== "string" || given[field] === "");
		// Its words name the fields alone, never a value.
		if (given === null || missing.length > 0) throw new HostError("vendor", `Daytona's push access answered no ${missing.join(", ")}`);
		return given as PushAccess;
	};

	return {
		scope,
		async build({ name, image, daemon, sha256, entrypoint }: BakeBuild, ctx: HostCall): Promise<BakedImage> {
			const until = Date.now() + ctx.timeoutMs;
			const base = await baseOf(image, ctx.signal);
			const script = Buffer.from(entrypoint.script, "utf8");
			const scriptSha256 = createHash("sha256").update(script).digest("hex");
			const context = tarOf([
				{ name: "computerd", type: "file", mode: 0o755, body: Buffer.from(daemon), mtime: 0 },
				{ name: "baked-start", type: "file", mode: 0o755, body: script, mtime: 0 },
			]);
			const hash = createHash("sha256").update(context).digest("hex").slice(0, 32);
			const access = await pushAccess(ctx.signal);
			await s3Put({
				endpoint: access.storageUrl,
				bucket: access.bucket,
				key: `${access.organizationId}/${hash}/context.tar`,
				region: access.region,
				accessKey: access.accessKey,
				secret: access.secret,
				...(typeof access.sessionToken === "string" && access.sessionToken !== "" ? { sessionToken: access.sessionToken } : {}),
				body: context,
				fetch,
				timeoutMs: Math.min(PUT_MS, Math.max(1, until - Date.now())),
				...(ctx.signal ? { signal: ctx.signal } : {}),
			});
			const posted = await rest.json(
				"POST",
				rest.url("/snapshots"),
				{
					json: {
						name,
						// The Dockerfile's ENTRYPOINT is the image's: Daytona refuses an entrypoint field beside buildInfo (400).
						buildInfo: { dockerfileContent: bakeDockerfile(base.imageName, sha256, scriptSha256, entrypoint.path), contextHashes: [hash] },
						...(base.cpu === undefined ? {} : { cpu: base.cpu }),
						...(base.mem === undefined ? {} : { memory: base.mem }),
						...(base.disk === undefined ? {} : { disk: base.disk }),
						...(target === undefined ? {} : { regionId: target }),
					},
					named: true,
				},
				ctx.signal,
			);
			// A name Daytona holds is this build's own (the name is the daemon's and baked-start's sha256): it is waited for.
			if (!posted.ok && posted.error.code !== "exists") throw new HostError(posted.error.code, posted.error.message);
			const id = await untilActive(name, until, ctx.signal);
			await keepPool({ id, name }, ctx.signal);
			// Its snapshot id is this build's alone: a new build under the name is another (BakedImage.build).
			return { image: name, build: id };
		},
		async find(name: string, ctx: HostCall): Promise<BakedImage | undefined> {
			const found = await read(name, ctx.signal);
			if (found === undefined) return undefined;
			if (found.state === "active") {
				await keepPool({ id: found.id as string, name }, ctx.signal);
				return { image: name, build: found.id as string };
			}
			if (found.state === "inactive") orThrow(await rest.json("POST", snapshotUrl(found.id as string, "/activate"), {}, ctx.signal));
			// One a build left failed is deleted, so the next bake of the name builds it.
			else if ((found.state === "error" || found.state === "build_failed") && BAKE_NAME.test(found.name ?? "")) await drop(found.id as string, ctx.signal);
			return undefined;
		},
		/** This provider's pool on a bake the process holds already (another provider's build or find): warmPool 0 calls nothing. */
		async warm(image: string, ctx: HostCall): Promise<void> {
			if (warmPool === 0 || target === undefined) return;
			const found = await read(image, ctx.signal);
			if (found?.state === "active" && typeof found.id === "string") await keepPool({ id: found.id, name: image }, ctx.signal);
		},
		async images(prefix: string, ctx: HostCall, ask: { use?: boolean } = {}): Promise<ListedBake[]> {
			const listed: ListedBake[] = [];
			for (let page = 1; page <= MAX_PAGES; page++) {
				const query = new URLSearchParams({ name: prefix, page: String(page), limit: "100" });
				const got = orThrow(await rest.json("GET", `${rest.url("/snapshots")}?${query}`, { retry: true }, ctx.signal)) as { items?: Snapshot[]; totalPages?: number } | null;
				for (const one of got?.items ?? []) {
					if (typeof one.id !== "string" || typeof one.name !== "string" || !one.name.startsWith(prefix)) continue;
					const usedAt = dateOf(one.lastUsedAt);
					const used = usedAt ?? dateOf(one.createdAt);
					listed.push({ image: one.id, name: one.name, ...(used === undefined ? {} : { lastUsedAt: used, lastUseOf: usedAt === undefined ? "making" : "use" }) });
				}
				if (typeof got?.totalPages !== "number" || page >= got.totalPages) return ask.use ? withUse(listed, ctx.signal) : listed;
			}
			throw new HostError("vendor", `the listing of the snapshots ${prefix}* ran past ${MAX_PAGES} pages`);
		},
		async forget(image: string, ctx: HostCall): Promise<void> {
			const found = await read(image, ctx.signal);
			if (found === undefined) return;
			// Never a snapshot this hook did not build: agentrun-box-*, a documents or GPU snapshot, a base.
			if (!BAKE_NAME.test(found.name ?? "")) throw new HostError("refused", `the snapshot ${found.name ?? image} is not a bake's, so it is not deleted`);
			// Its pools first, in every target, by id: a snapshot is never left deleted under a pool that refills from it.
			// Pools that cannot be read keep the snapshot (the throw), for the next sweep.
			if (warmPool > 0) {
				for (const pool of await poolsOn({ id: found.id as string, name: found.name as string }, ctx.signal)) {
					const gone = await rest.call("DELETE", poolUrl(pool.id), {}, ctx.signal);
					if (!gone.ok && gone.error.code !== "not_found") throw new HostError(gone.error.code, gone.error.message);
				}
			}
			await drop(found.id as string, ctx.signal);
		},
	};
}
