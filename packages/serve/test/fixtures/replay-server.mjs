// One server process of the two-process replay tests (server-postgres.test.mjs): startServe on the Postgres store its
// environment names (AGENTRUN_STORE_URL, AGENTRUN_STORE_SCHEMA), on a data root of its own, no runner. Prints
// `LISTEN <port>` once it serves.
//   REPLAY_DATA       its data root
//   REPLAY_TOKEN      its API token (the server takes AGENTRUN_TOKEN out of the environment when it loads)
//   REPLAY_SECOND=1   a second server on the schema: its store opened without the schema's owner lock (a runner's open), the
//                     restricted way a test runs two servers on one schema while a deployment runs one
//   REPLAY_LEASE_MS   its pending replay rows' lease (replayLeaseMs)
//   REPLAY_HOLD       where the first keyed request stops, printing `HOLD <where> <path>`, until SIGUSR2 lets it go on (a
//                     test kills the process there instead): "keep", its work done and its answer not yet kept
//                     (beforeKeep); "kept", its answer kept in the store and not yet sent (replayKept). Later requests pass.
import { startServe } from "../../dist/server.js";
import { openStore } from "../../dist/store/index.js";
import { FAUX } from "../support.mjs";

const hold = process.env.REPLAY_HOLD;
let release = Promise.withResolvers();
process.on("SIGUSR2", () => {
  release.resolve();
  release = Promise.withResolvers();
});
let holds = 1;
const stop = (where) => async (path) => {
  if (holds-- <= 0) return;
  process.stdout.write(`HOLD ${where} ${path}\n`);
  await release.promise;
};
const server = await startServe({
  data: process.env.REPLAY_DATA, port: 0, faux: FAUX, drainTimeout: "2s", token: process.env.REPLAY_TOKEN,
  ...(process.env.REPLAY_SECOND === "1" ? { openStore: (options) => openStore({ ...options, role: "runner" }) } : {}),
  ...(process.env.REPLAY_LEASE_MS ? { replayLeaseMs: Number(process.env.REPLAY_LEASE_MS) } : {}),
  ...(hold === "keep" ? { beforeKeep: stop("keep") } : {}),
  ...(hold === "kept" ? { replayKept: stop("kept") } : {}),
});
process.stdout.write(`LISTEN ${server.port}\n`);
process.once("SIGTERM", () => void server.close().then(() => process.exit(0), () => process.exit(1)));
