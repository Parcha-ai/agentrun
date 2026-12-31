// A computer's size as its commands read it: the same variables for a held computer (POST /computers/held) and for a
// run's own, from the size its row in the store has. A figure that is not known is not said.
import type { CommandEnv } from "./runner/operator-github.js";
import type { Json } from "./validate.js";

// Nothing here reads this process's own environment: what is built or looked at is a command's or an image's, and is not
// called `env`, which run-env-names.test.mjs takes for the process's.
// No value import: a run's tools load this, and validate.js brings most of the server with it.
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A computer's size (a held one's, or a run's row's as this shape) as the env its commands get: AGENTRUN_CPUS,
 *  AGENTRUN_MEMORY_MB (its memory_gb in MiB, rounded up, as a run's create asks for it), AGENTRUN_DISK_GB,
 *  AGENTRUN_SIZE (its name) and OMP_NUM_THREADS (its whole CPUs, at least 1: GNU nproc answers by it), each where the
 *  size says it; none for none known. */
export function sizeEnv(size: Json | null): Record<string, string> {
  if (!isObject(size)) return {};
  const said: Record<string, string> = {};
  if (typeof size.cpus === "number") {
    said.AGENTRUN_CPUS = String(size.cpus);
    said.OMP_NUM_THREADS = String(Math.max(1, Math.floor(size.cpus)));
  }
  if (typeof size.memory_gb === "number") said.AGENTRUN_MEMORY_MB = String(Math.ceil(size.memory_gb * 1024));
  if (typeof size.disk_gb === "number") said.AGENTRUN_DISK_GB = String(size.disk_gb);
  if (typeof size.name === "string") said.AGENTRUN_SIZE = size.name;
  return said;
}

/** sizeEnv for a held computer whose image spec is `image`: an OMP_NUM_THREADS the spec sets stays. */
export function heldSizeEnv(size: Json | null, image: unknown): Record<string, string> {
  const said = sizeEnv(size);
  const set = isObject(image) ? image.env : undefined;
  if (isObject(set) && set.OMP_NUM_THREADS !== undefined) delete said.OMP_NUM_THREADS;
  return said;
}

/** A run's command carries its thread count under this name, for THREADS_LINE to take: its shell alone knows whether
 *  the computer's own environment (its image's) sets OMP_NUM_THREADS already. */
const THREADS_DEFAULT = "AGENTRUN_THREADS_DEFAULT";

/** Shell text run ahead of a run's command: OMP_NUM_THREADS from THREADS_DEFAULT where nothing set it. */
export const THREADS_LINE = `[ -z "\${${THREADS_DEFAULT}-}" ] || export OMP_NUM_THREADS="\${OMP_NUM_THREADS-$${THREADS_DEFAULT}}"; unset ${THREADS_DEFAULT}; `;

/** `env` for a command started with no shell to run THREADS_LINE: the thread count under its own name, where none is set. */
export function threadsWithoutShell(env: Readonly<Record<string, string>>): Record<string, string> {
  const { [THREADS_DEFAULT]: threads, ...rest } = env;
  return { ...(threads === undefined ? {} : { OMP_NUM_THREADS: threads }), ...rest };
}

/** `commandEnv` with the computer's size under it, `size` asked anew for each command: nothing it or the command sets
 *  is overwritten. A size that cannot be read is not said, and the command starts all the same. */
export function sizedCommandEnv(size: () => Promise<Json | null>, commandEnv?: CommandEnv): CommandEnv {
  return async (env) => {
    const { OMP_NUM_THREADS: threads, ...said } = sizeEnv(await size().catch(() => null));
    return { ...said, ...(threads === undefined ? {} : { [THREADS_DEFAULT]: threads }), ...(commandEnv ? await commandEnv(env) : env) };
  };
}
