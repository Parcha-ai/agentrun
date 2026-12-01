// A Mode 2 claim's Archil disk on a runner in remote mode (design D3a): the runner holds no Archil account key. The
// server makes the claim's Archil claim on the run's own disk (runner-api/archil.ts) and the runner's ArchilDisk is its
// calls through the runner API, under the claim's token: the file API and serverless exec, each naming the disk the
// server said is the claim's; the run's mount credential minted, revoked and taken on there. The Workspace over it
// (workspace/archil.ts) is a runner on the store's, so Mode 2's tools behave the same. A call that may have changed the
// disk (a write, an exec) is sent once and never again (RemoteRunnerPort.callClaim `write`).
import { randomBytes } from "node:crypto";
import { ARCHIL_CALLS, type ArchilOpened, STAGE_PIECE_BYTES } from "../runner-api/archil.js";
import { encodeWire } from "../runner-api/wire.js";
import type { Claim } from "../store/store.js";
import type { ArchilClaim } from "../workspace/archil-claim.js";
import { type ArchilDisk, ArchilDiskMissing } from "../workspace/archil-disk.js";
import type { RemoteRunnerPort } from "./runner-port.js";

/** The claim's Archil claim through `port`, or undefined when the server keeps no Archil disk (Mode 1). */
export async function remoteArchilClaim(port: Pick<RemoteRunnerPort, "callClaim">, claim: Pick<Claim, "runId" | "epoch">, log: (line: string) => void): Promise<ArchilClaim | undefined> {
  const opened = (await port.callClaim(claim, "/archil:open", {}, "archil", false)) as ArchilOpened | null;
  if (!opened) return undefined;
  /** The mount token minted for the claim, for the redaction set; dropped at the release. */
  const held = new Set<string>();
  const call = async (method: string, args: readonly unknown[]): Promise<never> => {
    try {
      return (await port.callClaim(claim, `/archil/${method}`, { disk: opened.disk, args: encodeWire(args) }, "answer", ARCHIL_CALLS.get(method)!.write)) as never;
    } catch (error) {
      throw missingOf(error, opened);
    }
  };
  /** A write: its bytes in the call, or past STAGE_PIECE_BYTES staged first in pieces and named, so the server makes it
   *  on the disk whole, in one call (a create stays a create). */
  const write = async (method: string, key: string, body: Uint8Array): Promise<never> => {
    if (body.byteLength <= STAGE_PIECE_BYTES) return call(method, [key, body]);
    const upload = randomBytes(12).toString("base64url");
    try {
      for (let at = 0; at < body.byteLength; at += STAGE_PIECE_BYTES) {
        await port.callClaim(claim, "/archil:stage", { upload, bytes: encodeWire(body.subarray(at, at + STAGE_PIECE_BYTES)) }, null, true);
      }
    } catch (error) {
      // Its pieces let go on the server, so a failed write holds none of the claim's staging room.
      await port.callClaim(claim, "/archil:unstage", { upload }, null, true).catch(() => undefined);
      throw error;
    }
    return call(method, [key, { staged: upload }]);
  };
  const disk: ArchilDisk = {
    id: opened.disk,
    getRange: (key, range) => call("getRange", [key, range]),
    putObject: (key, body) => write("putObject", key, body),
    createObject: (key, body) => write("createObject", key, body),
    appendObject: (key, body) => write("appendObject", key, body),
    deleteObject: (key) => call("deleteObject", [key]),
    deleteObjects: (keys) => call("deleteObjects", [keys]),
    listPage: (prefix, options) => call("listPage", [prefix, options]),
    grep: (request) => call("grep", [request]),
    exec: (request) => call("exec", [request]),
  };
  // A take-on reaches the server before any revoke after it: the revoke removes what it took on.
  let inherited: Promise<unknown> = Promise.resolve();
  return {
    disk,
    diskKind: opened.diskKind,
    region: opened.region,
    image: opened.image,
    secrets: held,
    token: async () => {
      const token = (await port.callClaim(claim, "/archil:mount", {}, "token", true)) as string;
      held.add(token);
      return token;
    },
    revoke: async () => {
      await inherited;
      await port.callClaim(claim, "/archil:revoke", {}, null, true);
    },
    inherit: () => {
      inherited = port.callClaim(claim, "/archil:inherit", {}, null, true).catch((error: unknown) => log(`run ${claim.runId}: the server did not take on its earlier claim's mount credential: ${error instanceof Error ? error.message : String(error)}`));
    },
    // The server's claim leaves an owed remove for its janitor at the claim's release (runner-api/archil.ts).
    leave: async () => undefined,
    release: () => held.clear(),
  };
}

/** A disk the server's Archil said is gone, as the Workspace reads it (an ArchilDiskMissing, no HTTP status); any other
 *  error as it came. */
function missingOf(error: unknown, opened: ArchilOpened): unknown {
  if (!(error instanceof Error) || error.name !== "ArchilDiskMissing") return error;
  return Object.setPrototypeOf(Object.assign(error, { disk: opened.disk, region: opened.region }), ArchilDiskMissing.prototype);
}
