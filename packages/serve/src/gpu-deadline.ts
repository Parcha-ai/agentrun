import { releaseStart, signalRelease } from "./balance-release.js";
import type { Store } from "./store/store.js";
import { PROVIDERS, type ComputerProvider } from "@parcha/agentrun-computer";
import type { Candidate } from "./store/gpu-deadlines.js";
import type { GpuRoomRequest, GpuRoomReading } from "./gpu-room.js";

export interface GpuHost {
  /** One rate per class. Include concurrent time exposure in the payer’s other runs. */
  readRoom(request: GpuRoomRequest, signal: AbortSignal): Promise<GpuRoomReading>;
  /** Notify on every reconciled cut. Polling also recovers a missed notification. */
  subscribe(refresh: (runId: string) => Promise<void>, signal: AbortSignal): void;
}

type Admission = (runId: string, candidate: Candidate) => Promise<{ id: string; ms: number; signal: AbortSignal; done(): void } | undefined>;
const admissions = new Map<string, Admission>();
const deliveries = new Map<string, (runId: string) => Promise<void>>();

export async function gpuDelivered(where: string, runId: string) {
  await deliveries.get(where)?.(runId);
}

/** Guard initial launches, retries and replacements at their shared provider boundary.
 * Never let a disconnected runner treat unavailable room as a free GPU. */
export function gpuGuard(provider: ComputerProvider, store: Partial<Pick<Store, "where" | "gpuDeadlines">>,
  claim: { runId: string; epoch: number }, entry: string): ComputerProvider {
  const deadlines = store.gpuDeadlines;
  const pattern = PROVIDERS.find(p => p.id === entry)?.gpuSnapshotPattern;
  const gpuImage = pattern && new RegExp(pattern, "i");
  const create: ComputerProvider["create"] = async (spec, context) => {
    if (!spec.gpu && !(gpuImage && gpuImage.test(spec.image))) return provider.create(spec, context);
    if (deadlines && !await deadlines.protected(claim.runId)) return provider.create(spec, context);
    if (!spec.gpu) return { ok: false, error: { code: "refused", message: "Specify a GPU model and count for this GPU snapshot." } };
    const admit = deadlines && admissions.get(store.where!);
    const admission = await admit?.(claim.runId, { epoch: claim.epoch, provider: entry, requestId: context.requestId,
      type: spec.gpu.type, count: spec.gpu.count }).catch(() => undefined);
    if (!admission || admission.ms <= 0 || context.signal?.aborted || admission.signal.aborted) {
      admission?.done();
      if (admission) await deadlines!.settleCreate(claim.runId, admission.id, null);
      return { ok: false, error: { code: "refused", message: "The GPU start has no current room within its deadline. Retry after room is refreshed." } };
    }
    const bound = AbortSignal.timeout(Math.min(admission.ms, 2147483647));
    const signals = [bound, admission.signal];
    if (context.signal) signals.push(context.signal);
    const result = await provider.create(spec, { ...context, signal: AbortSignal.any(signals) }).finally(admission.done);
    // The caller still needs the provider ref to record and clean up a paid create.
    // If recording the provider ID fails, an unbound GPU gets a short recovery
    // deadline. After any prior local stop, the server releases it immediately.
    const handle = result.ok ? result.value.id : result.error.cleanupPendingId;
    if (result.ok || handle || ["refused", "denied", "invalid", "unsupported", "limit"].includes(result.error.code)) {
      await deadlines!.settleCreate(claim.runId, admission.id, handle ?? null).catch(() => {
        console.warn("Unable to record the GPU create outcome.");
      });
    }
    return result;
  };
  return new Proxy(provider, {
    get(target, key) {
      if (key === "create") return create;
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

type Clock = {
  now(): number;
  monotonic(): number;
  processId: string;
  setTimeout(fn: () => Promise<void>, ms: number): unknown;
  clearTimeout(timer: unknown): void;
};

const timers = {
  now: Date.now,
  setTimeout(fn: () => Promise<void>, ms: number) { return setTimeout(fn, ms).unref(); },
  clearTimeout(timer: unknown) { clearTimeout(timer as NodeJS.Timeout); },
};

/** A room lookup never holds a run lock or delays an existing timer. On restart
 * recover all persisted timers before the server starts taking new work. */
export async function watchGpuDeadlines(store: Store, host: GpuHost | undefined, clock?: Clock,
  failed: () => void = () => process.stderr.write("GPU deadline refresh failed. Retrying.\n")) {
  const alarms = new Map<string, { id: string; timer: unknown }>();
  const control = new AbortController();
  const { signal } = control;
  const time = clock ?? timers;
  const deadlines = store.gpuDeadlines;
  const tasks = new Set<Promise<void>>();
  const creating = new Map<string, Set<AbortController>>();
  let poll: unknown;

  function run(fn: () => Promise<void>) {
    const task = fn().catch(() => { if (!signal.aborted) failed(); }).finally(() => tasks.delete(task));
    tasks.add(task);
    return task;
  }

  function schedule(runId: string, id: string, at: number) {
    const current = alarms.get(runId);
    if (current?.id === id || signal.aborted) return;
    if (current) time.clearTimeout(current.timer);
    const fire = async () => {
      if (signal.aborted || alarms.get(runId)?.id !== id) return;
      alarms.delete(runId);
      await run(async () => { await inspect(runId, id); });
    };
    // A lagging store clock may repeatedly return the same future instant.
    // The floor prevents a tight retry loop and can delay any alarm by up to 250 ms.
    const timer = time.setTimeout(fire, Math.min(2147483647, Math.max(250, at - time.now())));
    alarms.set(runId, { id, timer });
  }

  async function inspect(runId: string, expected?: string, update?: { request: GpuRoomRequest; room: GpuRoomReading }, candidate?: Candidate) {
    const result = await deadlines.reconcile(runId, releaseStart(clock), expected, update, candidate);
    if (result.released) {
      for (const controller of creating.get(runId) ?? []) controller.abort();
      signalRelease(store, runId);
    }
    if (result.alarm) schedule(runId, result.alarm.id, result.alarm.at);
    return result;
  }

  async function evaluate(runId: string, candidate?: Candidate) {
    if (signal.aborted) return;
    const { request } = await inspect(runId, undefined, undefined, candidate);
    if (!request || !host || signal.aborted) return;
    const bound = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
    const read = (query: GpuRoomRequest) => new Promise<GpuRoomReading>((resolve, reject) => {
      bound.throwIfAborted();
      const cancel = () => reject(bound.reason);
      bound.addEventListener("abort", cancel, { once: true });
      host.readRoom(structuredClone(query), bound).then(resolve, reject)
        .finally(() => bound.removeEventListener("abort", cancel));
    });
    const room = await read(request);
    if (bound.aborted) return;
    if (!candidate) {
      await inspect(runId, undefined, { request, room });
      return;
    }
    // Release can commit between the store granting admission and its caller
    // getting the result. Every concurrent start must already be cancellable.
    const controller = new AbortController();
    const pending = creating.get(runId) ?? new Set<AbortController>();
    pending.add(controller);
    creating.set(runId, pending);
    function done() {
      pending.delete(controller);
      if (!pending.size) creating.delete(runId);
    }
    let admitted = false;
    try {
      let result = await inspect(runId, undefined, { request, room }, candidate);
      if (result.refreshAfter !== undefined && !controller.signal.aborted) {
        const query = { ...request, refresh_after_revision: result.refreshAfter };
        const fresh = await read(query);
        if (bound.aborted || controller.signal.aborted) return;
        result = await inspect(runId, undefined, { request: query, room: fresh }, candidate);
      }
      if (!result.allowed || !result.alarm) return;
      admitted = true;
      return { id: result.alarm.id, ms: result.alarm.at - time.now(), signal: AbortSignal.any([controller.signal, signal]), done };
    } finally {
      if (!admitted) done();
    }
  }

  const delivered = (runId: string) => run(async () => { await inspect(runId); });
  const refresh = async (runId: string) => { await evaluate(runId); };
  async function scan() {
    for (const runId of await deadlines.runs()) {
      if (signal.aborted) return;
      await run(async () => { await inspect(runId); });
      if (host) void run(() => refresh(runId));
    }
  }
  const tick = async () => {
    await run(scan);
    if (!signal.aborted) poll = time.setTimeout(tick, 5000);
  };
  const stop = async () => {
    if (signal.aborted) return;
    control.abort();
    if (deliveries.get(store.where) === delivered) deliveries.delete(store.where);
    if (admissions.get(store.where) === evaluate) admissions.delete(store.where);
    if (poll !== undefined) time.clearTimeout(poll);
    for (const { timer } of alarms.values()) time.clearTimeout(timer);
    alarms.clear();
    await Promise.all([...tasks]);
  };
  try {
    host?.subscribe(id => run(() => refresh(id)), signal);
    const ids = await deadlines.runs();
    for (const runId of ids) await run(async () => { await inspect(runId); });
    if (host) await Promise.all(ids.map(id => run(() => refresh(id))));
    poll = time.setTimeout(tick, 5000);
    if (host) admissions.set(store.where, evaluate);
    deliveries.set(store.where, delivered);
    return { refresh, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
