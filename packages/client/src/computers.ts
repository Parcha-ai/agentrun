// computers.start waits by reading, never on one request. The server's own wait (POST /computers/held with wait: true,
// its default) answers once a provider brought the computer up: each provider it tries has 90 s, and it tries up to
// three, so that one request can outlast the client's timeoutMs (60 s by default) and fetch's own wait for an answer.
// Here the start is sent with wait: false (202 at once, the walk's id), then GET /computers/held/{id} is read every
// pollMs, each read a request of its own that moves the start on, until the computer is up (200) or the start is
// refused (its refusal thrown). The MCP endpoint's computers_start waits the same way.
import { ComputerEnded } from "./errors.js";
import { pause } from "./http.js";
import type { GetHeldComputerResponse, Resources, StartHeldComputerBody, StartHeldComputerParams, StartHeldComputerResponse } from "./operations.generated.js";
import type { RequestOptions } from "./types.js";

/** How often computers.start reads its start while the computer comes up. */
const POLL_MS = 1_000;

/** computers.start's options: each request's (signal, timeoutMs), and how often the start is read (pollMs). */
export interface StartOptions extends RequestOptions {
  /** How often the start is read while it comes up, in milliseconds (default 1,000). */
  pollMs?: number;
}

/** A held computer up, as GET /computers/held/{id} reads it once its start is done: `id` the computer's (the run of the
 *  provider it came up on), `tried` what each provider before it came to. */
export type HeldComputer = Extract<GetHeldComputerResponse, { run_status: unknown }>;

export type Computers = Omit<Resources["computers"], "start"> & {
  /** Get a computer: a sandbox, desktop or phone from the best provider here, held for you (POST /computers/held).
   *  With `wait: false`, the route's answer: 202 at once with the start's id, read with computers.get. */
  start(body: StartHeldComputerBody & { wait: false }, params?: StartHeldComputerParams, options?: RequestOptions): Promise<StartHeldComputerResponse>;
  /** Otherwise the computer once it is up: the start sent with wait: false, then read (GET /computers/held/{id}) every
   *  `pollMs` until it is up, or thrown as the server's refusal (computer_unavailable when no provider brought one up),
   *  or as ComputerEnded when the computer it reads had already ended (its `ended_by` said).
   *  No request waits on the start, so none outlives `timeoutMs`; `signal` stops the reading, the start left as it is. */
  start(body: StartHeldComputerBody, params?: StartHeldComputerParams, options?: StartOptions): Promise<HeldComputer>;
};

/** The computers group over the generated one, its start waiting by reading. */
export function computersOf(generated: Resources["computers"]): Computers {
  async function start(body: StartHeldComputerBody & { wait: false }, params?: StartHeldComputerParams, options?: RequestOptions): Promise<StartHeldComputerResponse>;
  async function start(body: StartHeldComputerBody, params?: StartHeldComputerParams, options?: StartOptions): Promise<HeldComputer>;
  async function start(body: StartHeldComputerBody, params?: StartHeldComputerParams, options?: StartOptions): Promise<StartHeldComputerResponse | HeldComputer> {
    const { pollMs = POLL_MS, ...request } = options ?? {};
    if (body.wait === false) return generated.start(body, params, request);
    const started = await generated.start({ ...body, wait: false }, params, request);
    // A retry under its key whose computer is up answers 201: its start's id is its first attempt's, which `tried`
    // names first.
    const id = "state" in started ? started.id : (started.tried[0]?.run_id ?? started.id);
    for (;;) {
      const read = await generated.get(id, request);
      // A computer that ended before this read (its cap between reads, a retry onto one let go) is no computer up.
      if ("run_status" in read && read.state === "ended") throw new ComputerEnded(read.id, read.ended_by ?? null);
      if ("run_status" in read) return read;
      await pause(pollMs, request.signal);
    }
  }
  return { ...generated, start };
}
