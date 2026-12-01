// The Archil and MCP proxies' tests' helpers: every byte the runner API sends a runner, recorded in-process (so a test can
// show a key never crossed), a server store set up for Archil over fakes (Archil's control plane, a fake disk per id), and
// a runner's own RemoteRunnerPort claiming runs through the API.
import { ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";

const { RemoteRunnerPort } = await import("../dist/runner/runner-port.js");
const { saveArchilSettings } = await import("../dist/archil-settings.js");

export const REGION = "aws-us-east-1";
export const SETTINGS = { region: REGION, s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
/** A launch the server's openers read (run-launch.ts readLaunchBody). */
export const LAUNCH = { body: { input: { content: "Hello." }, place: { mode: "runner" }, title: "Hello." } };

/** Everything every TLS ServerResponse of this process writes (status line and headers as given, then the body), from now
 *  until the test ends: what the runner API (the one TLS server here; a test's fakes are plain HTTP) sent its runners. */
export function sentBytes(t) {
  const chunks = [];
  const keep = (response, chunk, encoding) => {
    if (response.socket?.encrypted !== true) return;
    if (chunk === undefined || chunk === null || typeof chunk === "function") return;
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8") : Buffer.from(chunk));
  };
  const { write, end, writeHead } = ServerResponse.prototype;
  ServerResponse.prototype.writeHead = function (status, ...rest) {
    if (this.socket?.encrypted === true) chunks.push(Buffer.from(`${status} ${JSON.stringify(rest)}\n`));
    return writeHead.call(this, status, ...rest);
  };
  ServerResponse.prototype.write = function (chunk, encoding, ...rest) {
    keep(this, chunk, encoding);
    return write.call(this, chunk, encoding, ...rest);
  };
  ServerResponse.prototype.end = function (chunk, encoding, ...rest) {
    keep(this, chunk, encoding);
    return end.call(this, chunk, encoding, ...rest);
  };
  t.after(() => Object.assign(ServerResponse.prototype, { write, end, writeHead }));
  return () => Buffer.concat(chunks).toString("latin1");
}

/** A data directory removed after the test. */
export function scratchDir(t, name = "agentrun-proxy-") {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), name));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The server's store in Archil mode over fakes: its settings saved, Archil's control plane (a fetch, no port), and one
 *  fake disk per disk id the server makes, the account key each was made with recorded. `key`: the account key, in the
 *  server's environment alone. Answers the runner API's `opens` and `proxies` for it. */
export async function archilOn(t, server, { key = `not-a-secret-archil-${randomBytes(8).toString("hex")}`, janitorEveryMs = 3_600_000 } = {}) {
  await saveArchilSettings(server, SETTINGS);
  const control = archilControlFetch({ region: REGION, strict: true, disks: [] });
  const disks = new Map();
  const keysMadeWith = [];
  const makeDisk = (options) => {
    keysMadeWith.push(options.key());
    let disk = disks.get(options.disk);
    if (!disk) {
      disk = new FakeArchilDisk();
      disk.id = options.disk;
      disks.set(options.disk, disk);
    }
    return disk;
  };
  const data = scratchDir(t);
  return {
    key, control, disks, keysMadeWith, data,
    opens: { sealKey: randomBytes(32), env: { ARCHIL_API_KEY: key }, data },
    proxies: { archil: { makeDisk, control: { baseUrl: control.baseUrl, fetch: control.fetch } }, janitorEveryMs },
  };
}

/** A runner's port to the API at `url` (apiOver's), closed after the test. */
export function portOf(t, { url, pin, keys }, runner = "runner-1") {
  const port = new RemoteRunnerPort({ url: new URL(url), key: keys[0], pin, runner, retryMs: 500 });
  t.after(() => port.close());
  return port;
}

/** The runs claimedVia made, by store: each claim leaves every other one. */
const madeOn = new WeakMap();

/** Run `runId` of `agentId` (its revision `revisionId`) made with a launch, and claimed through `port`, every other run
 *  claimedVia made left: its claim. */
export async function claimedVia(server, port, runId, { agentId = "agent-1", revisionId = "rev-1" } = {}) {
  const made = madeOn.get(server) ?? new Set();
  madeOn.set(server, made);
  await server.runs.create({ id: runId, agentId, revisionId }, LAUNCH);
  made.add(runId);
  const [claim] = await port.runs.claimMany("runner", 1, { except: [...made].filter((id) => id !== runId) });
  if (claim?.runId !== runId) throw new Error(`the API claimed ${claim?.runId ?? "nothing"}, not ${runId}`);
  return claim;
}
