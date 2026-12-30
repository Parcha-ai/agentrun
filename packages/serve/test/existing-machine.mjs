// A machine somebody else made, for the tests of a run that works on one (serve/src/workspace/existing-for-claim.ts), and
// the provider that opens it. The machine is its owner's, who may pause it while nobody works on it and pays for it when
// it wakes: so every call that reaches the provider but the one that opens it is kept and fails the test, every open is
// counted, and so is what is sent over each connection.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";

export const ID = "machine-0a1b2c";
export const REPO = "/work/repo";
export const API_KEY = "not-a-secret";
export const VENDOR_WORDS = `the vendor said: E1234 at host-7.internal for ${API_KEY}`;
export const FAILED = (code, more = {}) => ({ ok: false, error: { code, message: VENDOR_WORDS, ...more } });
const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** The owner's machine, and a provider that opens it. `state`: what its vendor reads, "running" or what refuses it (a
 *  standing, or the failure to answer). `opens`: each open's number and folder; `sent`: every call its daemon took;
 *  `touched`: every other call of the provider's; `drop()`: every connection breaks, the calls on it too.
 *  `real`: its commands run for real, on this machine: its owner's folder (`repo`) is one of this machine's under its own
 *  name, and its /tmp is this machine's, so a path a command prints or takes is the one the run was told. A higher number
 *  then ends every program a lower one left, as its daemon does. */
export function machineOf({ onOpen, real = false } = {}) {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-existing-claim-")));
  dirs.push(dir);
  for (const name of ["repo", "tmp"]) mkdirSync(join(dir, name));
  const repo = real ? join(dir, "repo") : REPO;
  const daemon = fakeComputer(undefined, { folders: { [repo]: join(dir, "repo"), "/tmp": real ? "/tmp" : join(dir, "tmp") } });
  if (real) realProcesses(daemon);
  const machine = { dir, repo, state: "running", holder: 0, opens: [], sent: [], touched: [], closed: 0, lines: new Set(), hang: undefined, daemon };
  machine.drop = () => { for (const line of machine.lines) line.break(); };
  const connect = (holder) => {
    const line = { gone: false, waiting: new Set(), break: () => { line.gone = true; machine.lines.delete(line); for (const cut of line.waiting) cut({ ok: false, error: { code: "gone", message: VENDOR_WORDS } }); } };
    machine.lines.add(line);
    return {
      hello: { version: "0", os: "linux", kind: "sandbox", arch: "arm64", groups: ["files", "exec", "processes"] },
      close: async () => { machine.closed += 1; line.break(); },
      client: {
        async call(method, params, options) {
          if (line.gone) return { ok: false, error: { code: "gone", goneReason: "not_connected", message: VENDOR_WORDS } };
          if (holder < machine.holder) return FAILED("refused");
          machine.sent.push(method);
          if (machine.hang !== method) return await daemon.client.call(method, params, options);
          return await new Promise((resolve) => {
            line.waiting.add(resolve);
            options?.signal?.addEventListener("abort", () => resolve(FAILED("aborted")), { once: true });
          });
        },
        close: () => line.break(),
      },
    };
  };
  const provider = {
    async openExisting(id, { holder, folder, signal }) {
      assert.equal(id, ID);
      machine.opens.push({ holder, folder });
      await onOpen?.();
      if (signal?.aborted) return FAILED("aborted");
      if (typeof machine.state === "object") return machine.state;
      if (machine.state !== "running") return FAILED("refused", { standing: machine.state });
      if (holder < machine.holder) return FAILED("refused", { standing: "other" });
      if (real && holder > machine.holder) await machine.endAll();
      machine.holder = holder;
      return { ok: true, value: { connection: connect(holder), notes: [] } };
    },
  };
  /** Every background program on the machine that still runs, by its command. */
  machine.running = async () => (await daemon.client.call("process.list", {})).value.processes.filter((one) => one.running);
  machine.endAll = async () => {
    for (const { id } of await machine.running()) {
      await daemon.client.call("process.signal", { id, signal: "TERM" });
      await daemon.client.call("process.wait", { id, timeoutMs: 5_000 });
    }
  };
  machine.provider = new Proxy(provider, {
    get: (target, name) => (name in target || typeof name === "symbol" || name === "then" ? target[name] : (...given) => { machine.touched.push(String(name)); throw new Error(`the machine's provider was asked to ${String(name)} ${JSON.stringify(given)}`); }),
  });
  return machine;
}
