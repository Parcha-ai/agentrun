// An image a caller asks a computer to start from, built at the vendor: FROM a registry image, a list of shell steps run
// in it as the build's root, and env baked into it. One spec is built once per provider account: its digest (the from,
// the steps and the env, canonical) names it, so the same spec asks the vendor for the same image (Modal dedups a build
// by its definition; Daytona's snapshot and E2B's template are named by it), and serve pins the id the vendor gave
// (computer-for-claim.ts builtImage). env is in the image for anyone who reads it: never a secret.
import { createHash } from "node:crypto";

/** A spec as a caller gives it (needs.image, a setting's image). */
export interface ImageSpec {
	readonly from: string;
	readonly build?: readonly string[];
	readonly env?: Readonly<Record<string, string>>;
}

/** An image a caller names: a provider's own image by name or id, or a registry ref, as it is; or a spec to build. */
export type CallerImage = string | ImageSpec;

/** The fields a spec takes. */
export const IMAGE_SPEC_FIELDS = ["from", "build", "env"] as const;
/** The most build steps a spec takes, and characters in one. */
export const MAX_BUILD_STEPS = 64;
export const MAX_STEP_CHARS = 8192;
/** The most env entries a spec takes, and characters in one value. */
export const MAX_ENV = 64;
export const MAX_ENV_CHARS = 4096;
/** The most characters of a registry ref. */
export const MAX_FROM_CHARS = 512;
/** The prefix of a built image's name at the vendor (builtImageName). */
export const BUILT_IMAGE_PREFIX = "agentrun-img-";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether `image` is a spec (an object), not a name. */
export const isImageSpec = (image: unknown): image is ImageSpec => isObject(image);

/** What is wrong with `value` as a spec, each at its field under `at` ("needs.image"): none for a good one. */
export function imageSpecIssues(value: unknown, at: string): { field: string; message: string }[] {
	if (!isObject(value)) return [{ field: at, message: `${at} is a spec: {from, build?, env?}` }];
	const issues: { field: string; message: string }[] = [];
	for (const key of Object.keys(value)) if (!(IMAGE_SPEC_FIELDS as readonly string[]).includes(key)) issues.push({ field: `${at}.${key}`, message: `${at} keeps only ${IMAGE_SPEC_FIELDS.join(", ")}, not ${key}` });
	const { from, build, env } = value;
	if (typeof from !== "string" || from === "" || from.length > MAX_FROM_CHARS || /\s/.test(from) || from.startsWith("-")) {
		issues.push({ field: `${at}.from`, message: `${at}.from is the registry image the build starts FROM (python:3.12-slim, public.ecr.aws/org/image:tag): 1 to ${MAX_FROM_CHARS} characters, no spaces, not starting with -` });
	}
	if (build !== undefined) {
		if (!Array.isArray(build) || build.length > MAX_BUILD_STEPS) issues.push({ field: `${at}.build`, message: `${at}.build is a list of up to ${MAX_BUILD_STEPS} shell steps, each run in the image as the build's root, in order` });
		else build.forEach((step, i) => {
			if (typeof step !== "string" || step.trim() === "" || step.length > MAX_STEP_CHARS || /[\r\n]/.test(step)) issues.push({ field: `${at}.build[${i}]`, message: `${at}.build[${i}] is one shell line of 1 to ${MAX_STEP_CHARS} characters: join a script's lines with && or ;` });
		});
	}
	if (env !== undefined) {
		if (!isObject(env) || Object.keys(env).length > MAX_ENV) issues.push({ field: `${at}.env`, message: `${at}.env is up to ${MAX_ENV} variables, each a name and a string, set in the image (and in its build steps): never a secret, as the image holds it` });
		else for (const [name, one] of Object.entries(env)) {
			if (!ENV_NAME.test(name)) issues.push({ field: `${at}.env.${name}`, message: `${at}.env's ${JSON.stringify(name)} is no variable name: letters, digits and _, not starting with a digit` });
			else if (typeof one !== "string" || one.length > MAX_ENV_CHARS || /[\r\n\0]/.test(one)) issues.push({ field: `${at}.env.${name}`, message: `${at}.env.${name} is one line of up to ${MAX_ENV_CHARS} characters` });
		}
	}
	return issues;
}

/** A spec as it is kept (a setting, a run): its three fields alone, copied. */
export const keptImageSpec = (spec: ImageSpec): ImageSpec => ({ from: spec.from, ...(spec.build === undefined ? {} : { build: [...spec.build] }), ...(spec.env === undefined ? {} : { env: { ...spec.env } }) });

/** The spec as it is built and digested: its steps as given, its env by name. */
export function canonicalSpec(spec: ImageSpec): { from: string; build: string[]; env: [string, string][] } {
	return { from: spec.from, build: [...(spec.build ?? [])], env: Object.entries(spec.env ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) };
}

/** The spec's digest: sha256 of its canonical JSON, 64 hex. The same spec, however its env is ordered, has the same one. */
export const imageSpecDigest = (spec: ImageSpec): string => createHash("sha256").update(JSON.stringify(canonicalSpec(spec))).digest("hex");

/** The name a vendor keeps the spec's image under (a Daytona snapshot, an E2B template): the prefix and 16 hex of its digest. */
export const builtImageName = (spec: ImageSpec): string => `${BUILT_IMAGE_PREFIX}${imageSpecDigest(spec).slice(0, 16)}`;

/** A caller image as one string: a name as it is, a spec by its built name. What routes, labels and sizes compare. */
export const callerImageKey = (image: CallerImage): string => (typeof image === "string" ? image : builtImageName(image));

/** An env value in a Dockerfile's ENV, double-quoted, its backslashes and quotes escaped: a $ stays, as a variable. */
const quoted = (value: string): string => `"${value.replace(/[\\"]/g, "\\$&")}"`;

/**
 * The spec's Dockerfile lines after FROM: its env as one ENV (so the steps see it too), then each step as RUN. One ENV
 * is Docker's rule for every value at once: `$NAME` and `${NAME}` expand from the base image's env (PATH=/x:$PATH puts
 * /x first), never from another entry of the spec; a backslash and a quote are taken as they are. There is no escaped $
 * (Modal's builder refuses one, live 12-08). USER root before them all: a base image that declares another user still
 * runs each step as root (the env file under /etc, a package install), as E2B's runCmd runs them with user root; the
 * computer's programs run as computerd's account whatever the image's user. The built image's user stays root: no
 * vendor's builder reads the base image's own USER back to restore it (Modal's dockerfileCommands, Daytona's buildInfo
 * and E2B's Template take lines and steps, and answer no base config), and a Dockerfile can't name it unread. None for a
 * bare ref.
 */
export const imageSpecLayers = (spec: ImageSpec): string[] => {
	const { env, build } = canonicalSpec(spec);
	const declared = imageEnvStep(spec);
	const layers = [...(env.length === 0 ? [] : [`ENV ${env.map(([name, value]) => `${name}=${quoted(value)}`).join(" ")}`]), ...(declared === undefined ? [] : [`RUN ${declared}`]), ...build.map((step) => `RUN ${step}`)];
	return layers.length === 0 ? [] : ["USER root", ...layers];
};

/** Where a built image declares its env for computerd, which gives every program it (daemon execrun imageEnvPath). */
export const IMAGE_ENV_FILE = "/etc/agentrun/image.env";

/**
 * The build step that writes the spec's env, as the image resolved it ($PATH expanded), to IMAGE_ENV_FILE: one
 * NAME=value a line. computerd hands its programs none of its own env but PATH, so a variable the image sets reaches
 * them through this. The names alone are in the script (imageSpecIssues holds each to a shell name); each value is read
 * from the step's env, quoted, so nothing in it is run. None for a spec with no env.
 */
export function imageEnvStep(spec: ImageSpec): string | undefined {
	const { env } = canonicalSpec(spec);
	if (env.length === 0) return undefined;
	return `mkdir -p ${IMAGE_ENV_FILE.replace(/\/[^/]+$/, "")} && printf '%s\\n' ${env.map(([name]) => `"${name}=$${name}"`).join(" ")} > ${IMAGE_ENV_FILE}`;
}

/** The spec as a whole Dockerfile: FROM, then its layers. */
export const imageSpecDockerfile = (spec: ImageSpec): string => [`FROM ${spec.from}`, ...imageSpecLayers(spec), ""].join("\n");
