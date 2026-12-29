// The Cube Sandbox host: KVM microVMs on a cluster the operator runs (github.com/TencentCloud/CubeSandbox), whose API
// server speaks E2B's control-plane API and whose guests run E2B's envd. So this is E2B's host (./e2b.ts), over the same
// SDK (the `e2b` package, this package's optional dependency), pointed at the cluster's API and its sandbox domain, with
// three differences of Cube's:
//  - Cube's timer is an idle window, not an end: it fires after `timeout` seconds without inbound traffic, and the
//    bridge sits silent for minutes. So every create and connect switches it off (-1, Cube's "never"), and the janitor
//    ends each machine at its deadline label (lifetime janitor). A machine whose server is gone stays until a janitor's
//    sweep or a person deletes it: Cube has no other timer to set as a backstop.
//  - Cube keeps no label change, so the deadline can't move: no extend.
//  - Cube builds templates from an OCI image with its own tooling, and its snapshots' template aliases answer in another
//    shape: no image build, no bake. Every computer starts from the template the operator registered (CUBE_TEMPLATE_ID).
// Every Cube fact here is from its docs at github.com/TencentCloud/CubeSandbox (docs/guide: lifecycle.md,
// authentication.md, https-and-domain.md, restrict-public-access.md, e2b-compatibility.md, templates.md) and its envd's
// process service (cube-envd/proto/process.proto), read at bbf4f82. None is verified on a live cluster yet.
import { CUBE } from "./descriptors/cube.js";
import { ambientProblem, connectionOptions, type E2BConnectionOptions, E2BHost, type E2BSandboxClass } from "./e2b.js";
import type { HostDescriptor, MachineHost } from "./host.js";
import { HostedProvider, type HostedOptions, timeoutsOf } from "./hosted/provider.js";
import { httpsBase } from "./hosted/rest.js";
import { DOMAIN } from "./hosted/values.js";
import { ok, type Result } from "./result.js";
import { vendorSdk } from "./vendor-sdk.js";

/** The Cube provider's options: the cluster's key, API and domain, the template and the SDK, then the shared adapter's. */
export interface CubeProviderOptions extends HostedOptions {
	/**
	 * The key the cluster's API server takes (Authorization: Bearer, as the SDK sends it): what its CUBE_API_KEY or auth
	 * callback checks. The caller passes it; this provider never reads it from the environment or puts it in a computer.
	 */
	apiKey: string;
	/** The SDK's Sandbox class: the host's `e2b` package's. */
	Sandbox: E2BSandboxClass;
	/** The API server's URL (CUBE_API_URL): https, no login, query or fragment. */
	apiUrl: string;
	/** The domain CubeProxy serves each sandbox under, <port>-<sandbox id>.<domain> (CUBE_SANDBOX_DOMAIN). */
	domain: string;
	/** The template every computer starts from (CUBE_TEMPLATE_ID): one the operator registered from the box image. */
	template: string;
	/** The cluster's machines' arch, for the daemon this provider uploads: amd64 (default) or arm64. */
	arch?: "amd64" | "arm64";
}

/** What create() takes: the provider's options, the SDK's Sandbox class optional (default the host's e2b package's). */
export type CubeOptions = Omit<CubeProviderOptions, "Sandbox"> & { Sandbox?: E2BSandboxClass };

/** The longest the janitor lets a Cube machine live: Cube itself has no cap. */
const MAX_LIFETIME_MS = 30 * 24 * 60 * 60_000;
/** The default cap, a day: a cluster the operator pays for whether or not its machines are used. */
const DEFAULT_LIFETIME_MS = 24 * 60 * 60_000;
/** A Cube template id (tpl-<hex>) or name: letters, digits and ._:/- (no shell word, no path out). */
const TEMPLATE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
/** The SDK members the host calls; a class without them is not the SDK's Sandbox. */
const SANDBOX_MEMBERS = ["create", "connect", "getInfo", "kill", "list"];

/**
 * A CubeProvider from its options alone; it reads no environment but E2B_SANDBOX_URL's guard (ambientProblem). The key
 * is options.apiKey and nowhere else, and the SDK's Sandbox class is the host's e2b package's unless given. Throws in
 * words when an option is missing or wrong, never echoing the key.
 */
export async function create(options: CubeOptions): Promise<CubeProvider> {
	const { Sandbox: given, ...rest } = options ?? ({} as CubeOptions);
	const Sandbox = given ?? (await vendorSdk<{ Sandbox: E2BSandboxClass }>(CUBE.label, "e2b")).Sandbox;
	return new CubeProvider({ ...rest, Sandbox });
}

/** The conformance CLI's module for Cube Sandbox. */
export const conformance = () => import("./conformance/cube.js");

/**
 * Cube's machines as a MachineHost (./host.ts): E2B's host over the cluster's API, made with Cube's descriptor, the
 * janitor's lifetime, the provider's configured cap (what the janitor reads a deadline against) and the cluster's arch (E2BCompatible). Nothing else of its own.
 */
class CubeHost extends E2BHost implements MachineHost {
	readonly descriptor: HostDescriptor = CUBE;

	constructor(Sandbox: E2BSandboxClass, connection: E2BConnectionOptions, requestMs: number, arch: "amd64" | "arm64", sweepCapMs?: number) {
		super(Sandbox, connection, requestMs, "exec", fetch, undefined, { descriptor: CUBE, maxLifetimeMs: MAX_LIFETIME_MS, arch, ...(sweepCapMs === undefined ? {} : { sweepCapMs }) });
	}
}

/**
 * Computers that are Cube sandboxes, on the shared adapter, through Cube's host. A spec's image is a Cube template. A server starts every one from the template prepareImage() answers,
 * options.template, which must carry what the computer's kind needs: the box image (box/Dockerfile) registered with
 * envd injected has a desktop's apps and an X server.
 */
export class CubeProvider extends HostedProvider {
	readonly #template: string;

	/** The provider contract's prepareImage (its descriptor declares it): the operator's template. No call. */
	async prepareImage(): Promise<Result<string>> {
		return ok(this.#template);
	}

	constructor(options: CubeProviderOptions) {
		const { apiKey, Sandbox, apiUrl, domain, template, arch = "amd64", kind = "linux", maxLifetimeMs = DEFAULT_LIFETIME_MS, ...rest } = options ?? ({} as CubeProviderOptions);
		if (typeof apiKey !== "string" || apiKey === "") throw new Error("options.apiKey, the key the Cube API server takes, is required: the provider reads no environment, so the caller passes it");
		const lacks = SANDBOX_MEMBERS.filter((name) => typeof (Sandbox as unknown as Record<string, unknown>)?.[name] !== "function");
		if (lacks.length > 0) throw new Error(`options.Sandbox must be the e2b SDK's Sandbox class; it lacks ${lacks.join(", ")}`);
		const ambient = ambientProblem(CUBE.label);
		if (ambient) throw new Error(ambient);
		if (typeof apiUrl !== "string" || apiUrl === "") throw new Error("options.apiUrl, the Cube API server's URL (CUBE_API_URL), is required");
		// The key goes to the API URL: https alone, and words that give its origin alone (httpsBase).
		const api = httpsBase(apiUrl, "the Cube API URL (CUBE_API_URL)");
		if (typeof domain !== "string" || !DOMAIN.test(domain)) throw new Error(`the Cube sandbox domain (CUBE_SANDBOX_DOMAIN) must be a host name such as sandboxes.example.com, not ${JSON.stringify(domain)}`);
		const named = typeof template === "string" ? template.trim() : template;
		if (typeof named !== "string" || !TEMPLATE.test(named)) throw new Error(`the Cube template (CUBE_TEMPLATE_ID) is the id of a template registered on the cluster, such as "tpl-0123abcd", not ${JSON.stringify(template)}`);
		if (arch !== "amd64" && arch !== "arm64") throw new Error(`options.arch is amd64 or arm64, the cluster's machines', not ${JSON.stringify(arch)}`);
		super(new CubeHost(Sandbox, connectionOptions({ apiKey, domain, apiUrl: api }), timeoutsOf(rest.timeouts).requestMs, arch, maxLifetimeMs), { ...rest, kind, maxLifetimeMs });
		this.#template = named;
	}
}
