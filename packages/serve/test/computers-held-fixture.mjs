// What the held computers' tests share (computers-held.test.mjs, over HTTP and over a fake of the routes it calls;
// mcp-computers.test.mjs, over the MCP tools): --faux's desktops ranked by a table of the test's own (the
// mcpRouteTable seam, dated from now so no pass ages out), and the runner's claim-time computer (computerForClaim): a
// fake computer over a scratch folder, or a capacity refusal for the provider the test names, so nothing is rented.
import { scratch, serve } from "./support.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";

const { capacityEnd } = await import("../dist/computer-capacity.js");

export const DAY_MS = 86_400_000;
export const DESKTOP_HELLO = { protocol: "0.2", version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["files", "exec", "process", "screen"] };
export const SANDBOX_HELLO = { protocol: "0.2", version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["files", "exec", "process"] };

/** The test's table: the faux desktops measured from "us", faux-dial the faster, each passed conformance a day ago. */
export function tableNow() {
  const at = new Date(Date.now() - DAY_MS).toISOString();
  return [
    { provider: "faux-dial", kind: "desktop", measuredFrom: "us", measuredAt: at, bootMs: 400, rttMs: 20, conformancePassedAt: at },
    { provider: "faux-desktop", kind: "desktop", measuredFrom: "us", measuredAt: at, bootMs: 900, rttMs: 30, usdPerHour: 0.1, conformancePassedAt: at },
  ];
}

/** The runner's claim-time computer: a capacity refusal for each provider in `full` (nothing made), else a fake desktop
 *  over a scratch folder, counted, its release seen. `opened` counts the computers made, by provider. */
export function claimSeam(root, { full = [] } = {}) {
  const seam = { opened: {}, released: [], boxes: [] };
  seam.computerForClaim = async (launch, store) => {
    const revision = await store.agents.revision(launch.revisionId);
    const setting = launch.computer ?? revision?.body?.computer;
    if (full.includes(setting.provider)) throw new Error(capacityEnd(setting.provider === "faux-dial" ? "Faux dial" : "Faux desktop", setting.kind));
    const box = fakeComputer(root, { exec: ({ argv }) => ({ exitCode: 0, stdout: Buffer.from(`ran ${argv.join(" ")}\n`), stderr: new Uint8Array(0), timedOut: false, truncated: false }) });
    seam.boxes.push(box);
    seam.opened[setting.provider] = (seam.opened[setting.provider] ?? 0) + 1;
    return { computer: { kind: setting.kind, computer: box, hello: DESKTOP_HELLO }, release: async () => void seam.released.push(launch.runId) };
  };
  return seam;
}

/** A --faux server ranking by `table`, its claims through `seam` (a fresh claimSeam by default). */
export async function heldServer(t, { seam, table = tableNow() } = {}) {
  const claims = seam ?? claimSeam(await scratch(t));
  const server = await serve(t, { mcpRouteTable: table, computerForClaim: claims.computerForClaim });
  return { server, seam: claims };
}

/** Waits until `seam` saw run `runId`'s computer let go (the claim's release). */
export async function letGoSeen(seam, runId) {
  for (let at = Date.now(); !seam.released.includes(runId) && Date.now() - at < 30_000;) await new Promise((resolve) => setTimeout(resolve, 50));
  return seam.released.includes(runId);
}
