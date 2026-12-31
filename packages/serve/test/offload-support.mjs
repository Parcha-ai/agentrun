// What the second computer's tests share: a vendor's account kept across claims and servers, a run's ledger with a cap,
// and a claim over a real store. No key, no network, no computer.
import { randomBytes } from "node:crypto";
import { claimComputer, computerSpecOf } from "../dist/workspace/index.js";
import { KINDS } from "./workspace-kinds-fixture.mjs";

export const GIB = 0.000002;
export const VCPU = 0.00001;
export const PRICES = {
  AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_MODAL: String(VCPU), AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_MODAL: String(GIB),
  AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: String(VCPU), AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: String(GIB),
};
/** What `s` seconds of `cpus` processors and `gib` GiB cost. */
export const usd = (cpus, gib, s) => (cpus * VCPU + gib * GIB) * s;
export const ROLE = "agentrun.run.role";
const ok = (value) => ({ ok: true, value });

/** A vendor's account: its machines by id with their labels, and every call it had. `on`: a call's answer in its place
 *  (`on.create(make, spec, context)`: `make()` starts the machine; `on.release(ref)`, `on.list()`). */
export function vendor(on = {}, client = { call: async () => ok({}), close() {} }) {
  const machines = new Map();
  const calls = [];
  let count = 0;
  const provider = {
    id: "modal", version: "0",
    capabilities: () => ({ lifetime: "vendor", maxLifetimeMs: 86_400_000, network: ["none", "open", "allow"] }),
    check: () => [],
    prepareImage: async () => ok("agentrun/computer:prepared"),
    async list(labels) {
      calls.push(["list", labels]);
      if (on.list) return on.list();
      const held = [...machines.values()].filter((one) => Object.entries(labels).every(([name, value]) => one.labels[name] === value));
      return ok(held.map((one) => ({ ref: { id: one.id, name: one.id }, labels: { ...one.labels }, deadline: undefined, state: "running", network: "none" })));
    },
    async create(spec, context) {
      calls.push(["create", spec, context]);
      const make = (resources) => {
        const id = `sb-${(count += 1)}`;
        machines.set(id, { id, labels: { ...spec.labels } });
        return ok({ id, name: id, ...(resources ? { resources } : {}) });
      };
      return on.create ? on.create(make, spec, context) : make();
    },
    async connect(ref) {
      calls.push(["connect", ref.id]);
      return ok({ client, hello: { os: "linux", arch: "amd64", kind: "linux", groups: ["exec", "files"] }, close: async () => client.close?.() });
    },
    async release(ref, how) {
      calls.push(["release", ref.id, how]);
      if (on.release) return on.release(ref, machines);
      return machines.delete(ref.id) ? ok(undefined) : { ok: false, error: { code: "not_found", message: "no such machine" } };
    },
  };
  provider.releaseById = async (id, labels) => {
    calls.push(["releaseById", id, labels]);
    if (on.releaseById) return on.releaseById(id, machines);
    const one = machines.get(id);
    if (one && Object.entries(labels).some(([name, value]) => one.labels[name] !== value)) return { ok: false, error: { code: "refused", message: "not the computer expected" } };
    return one ? provider.release({ id, name: id }, "delete") : ok(undefined);
  };
  return { provider, machines, calls, names: () => calls.map(([name]) => name), specs: () => calls.filter(([name]) => name === "create").map(([, spec]) => spec) };
}

/** A run's ledger under a cap of `cap` dollars: every hold and booking counted, a refusal in the cap's own code. */
export function ledgerOf(cap = 1000) {
  const holds = new Map();
  const booked = [];
  const paused = [];
  const state = { cap };
  const held = () => [...holds.values()].reduce((sum, one) => sum + one, 0);
  const spent = () => booked.reduce((sum, one) => sum + one.usd, 0);
  const steps = new Map();
  const ledger = {
    paid: {
      admit: async (request) => {
        if (request.owed !== true && spent() + held() + request.holdUsd > state.cap + 1e-9) throw Object.assign(new Error("the run's cap has no room for this"), { code: "spend_cap_reached", forGood: false, figures: { spentUsd: spent(), needsUsd: request.holdUsd, leastCapUsd: spent() + held() + request.holdUsd } });
        steps.set(request.id, request);
        holds.set(request.id, request.holdUsd);
      },
      settle: async (id, amount) => {
        holds.delete(id);
        const step = steps.get(id);
        if (step && step.hold !== true) booked.push({ usd: amount, tag: step.tag, ref: step.ref, by: step.chargedBy ?? step.charged_by });
      },
      spentUsd: spent, heldUsd: held,
    },
    pause: async (refusal) => void paused.push(refusal),
    judges: () => true, judged: async () => {},
  };
  return { ledger, holds, held, spent, booked, paused, state };
}

/** Timers stepped by hand, as the meter takes them. */
export function stretches() {
  const ticks = new Set();
  return { every: (tick) => (ticks.add(tick), () => ticks.delete(tick)), tick: () => { for (const one of [...ticks]) one(); } };
}

/** A run of the store, its agent of workspace ws-1, its launch saved. */
export async function started(store, runId = "run-1") {
  if (!(await store.agents.get("agent-1"))) await store.agents.create({ id: "agent-1", name: "Agent", workspace: "ws-1" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "x" }, title: "t", place: { mode: "runner" } } });
}

/** `store` with the run's row as `state` says, over the store's own: whose claim it is, moved by a test. */
export function heldBy(store, state) {
  const over = (row) => row && { ...row, ...(state[row.id] ?? {}) };
  return new Proxy(store, {
    get(target, key) {
      if (key === "commands") return target.commands.bind(target);
      if (key !== "runs") return Reflect.get(target, key, target);
      return new Proxy(target.runs, {
        get(runs, name) {
          const value = Reflect.get(runs, name, runs);
          if (name === "get") return async (id) => over(await runs.get(id));
          if (name === "heldAt") return async (id) => state[id]?.runner ? state[id].epoch : undefined;
          return typeof value === "function" ? value.bind(runs) : value;
        },
      });
    },
  });
}

/** What the server gives every claim, over `account` (the vendor of second computers) and `more` (the run's own). */
export const computersOf = (account, more = {}) => ({ kinds: KINDS, keyOf: async () => "a-key", providers: { ...more, modal: async () => account.provider } });

/** A claim's computers: its own (`computer`, none by default) and its second one's (`offload`). */
export async function claimOf(store, account, { runId = "run-1", epoch = 1, computer = { kind: "none" }, boxAllow = "none", ledger, clock, lines = [], providers = {}, env = PRICES, more = {}, launch = {} } = {}) {
  return claimComputer({ runId, epoch, agentId: "agent-1", computer, boxAllow, ...launch }, store, {
    mode: 1, noExec: undefined, sealKey: randomBytes(32), spec: computerSpecOf({}), workspace: { mountSpec: () => undefined, place: { kind: "local" } }, check: { readBackOf: async () => undefined, epoch },
    ...computersOf(account, providers), ...(ledger ? { compute: { ledger, env } } : {}), ...(clock ? { now: () => clock.at } : {}), log: (line) => lines.push(line), ...more,
  });
}

/** Once `check` holds, polled. */
export async function until(check, what) {
  for (let look = 0; look < 200; look++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`never: ${what}`);
}
