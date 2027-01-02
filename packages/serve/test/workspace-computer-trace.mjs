// Observe the claim at its provider, workspace, viewer and interval boundaries.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBackOf } from "@parcha/agentrun-computer";
import { computerForClaim, localWorkspace } from "../dist/workspace/index.js";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";
import { memoryIntervals } from "./memory-intervals.mjs";

const ok = (value) => ({ ok: true, value });
const start = 1_764_547_200_000;
const sandbox = { kind: "sandbox", provider: "modal" };

function settings() {
  const rows = new Map();
  const same = (key, was) => rows.has(key) && JSON.stringify(rows.get(key)) === JSON.stringify(was);
  return {
    get: async (key) => structuredClone(rows.get(key)),
    put: async (key, value) => void rows.set(key, structuredClone(value)),
    remove: async (key) => void rows.delete(key),
    putIfAbsent: async (key, value) => {
      if (!rows.has(key)) rows.set(key, structuredClone(value));
      return structuredClone(rows.get(key));
    },
    async replaceIf(key, was, value) {
      if (!same(key, was)) return false;
      await this.put(key, value);
      return true;
    },
    removeIf: async (key, was) => same(key, was) && rows.delete(key),
    all: async ({ prefix }) => [...rows].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })),
    agentComputerRecordText: async (id) => JSON.stringify(rows.get(`agent_computer:${id}`)),
    async moveAgentComputerRecord(id, hold, change) {
      if (JSON.stringify(rows.get(`agent_computer_hold:${id}`)) !== hold) return false;
      const key = `agent_computer:${id}`;
      if (change.kind !== "publish" && JSON.stringify(rows.get(key)) !== change.expected) return false;
      if (change.kind === "remove") return rows.delete(key);
      await this.put(key, change.value);
      return true;
    },
  };
}

export function traceClaim(t, computer = sandbox) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: start });
  const root = mkdtempSync(join(tmpdir(), "claim-trace-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const local = localWorkspace(root);
  const machine = fakeComputer(root);
  const events = [];
  const mark = (...args) => void events.push(args);
  const store = {
    settings: settings(),
    agents: {
      get: async () => ({ id: "a", archivedAt: null, currentRevision: "r" }),
      revision: async () => ({ id: "r", body: { computer } }),
    },
    sealedKeys: { clock: async () => Date.now() },
    computerIntervals: memoryIntervals(),
  };
  const groups = ["exec", "files", "processes", "screen", "input.pointer", "input.keys"];
  const hello = { version: "0", kind: "linux", os: "linux", arch: "amd64", groups };
  const hooks = {};
  let made = 0;
  const provider = {
    id: computer.provider, version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ok("prepared"),
    list: async () => (mark("list"), ok([])),
    async create(spec, { requestId, choice }) {
      mark("create", requestId);
      const refusal = await hooks.create?.(spec, choice);
      if (refusal) return refusal;
      const id = `c${++made}`;
      return ok({ id, name: id });
    },
    async attach({ id }) {
      mark("attach", id);
      const result = await hooks.attach?.(id);
      if (result) return result;
      return ok({ id, name: id, spec: { image: "prepared", network: "none", mount: (await machine.readBack()).value } });
    },
    async connect({ id }) {
      mark("connect", id);
      const client = {
        call: (method, params) => hooks.call?.(id, method) ?? machine.client.call(method, params),
        close() {},
      };
      return ok({ hello, client, close: async () => { hooks.close?.(); mark("close", id); } });
    },
    watch: async () => ok({ close: async () => {} }),
    async release({ id }, how) {
      mark(how, id);
      await hooks.release?.(id);
      return ok();
    },
  };
  const claim = (epoch = 3, extra = {}) => computerForClaim({
    runId: "run", server: "0123456789ab", startedAt: start, epoch, computer,
    holder: { runner: "runner", incarnation: "inc" },
    ...(computer.persistent ? { agentId: "a" } : {}),
  }, store, {
    mode: computer.kind === "sandbox" ? 2 : 1, kinds: KINDS,
    keyOf: async () => "fixture", providers: { [computer.provider]: () => provider },
    spec: () => ({ image: "prepared", lifetimeMs: 60_000, network: "open" }),
    workspace: local, check: { readBackOf, epoch }, now: () => Date.now(),
    inheritMount: () => mark("inherit"), revokeMount: async () => mark("revoke"),
    onStarting: (info) => mark("starting", info), onConnected: (info) => mark("ready", info),
    onMade: (kind) => mark("made", kind), onComputerNote: (words) => mark("note", words),
    log() {}, ...extra,
  });
  // Times are offsets from the fixed start. With no ledger the intervals must book zero milliseconds.
  async function intervals() {
    return (await store.computerIntervals.forRun("run")).map((row) =>
      [row.provider, row.providerId, row.startedAt - start, row.kept, row.endedAt === null ? null : row.endedAt - start, row.bookedMs]);
  }
  return { claim, events, mark, hooks, intervals, store };
}
