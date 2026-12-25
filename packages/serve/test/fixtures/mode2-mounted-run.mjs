// A Mode 2 run whose computer mounts the run's folder from its Archil disk, built through either spec builder over the
// Archil fake (fixtures/archil-fake.mjs): the computer is an E2B sandbox claimed by the runner's own computerForClaim on
// a fake provider and made at the run's first tool call that uses it (firstToolCall), whose create takes the disk's write delegation for the run's folder (the FUSE mount's) and whose
// release lets it go. Shared by the tests of what the claim and the release write to the folder while the mount holds
// it (runner-mode2-skills-mount, runner-mode2-teardown-mount).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";

const { openSqliteStore } = await import("../../dist/store/sqlite/store.js");
const { heldRedactor, keepText } = await import("../../dist/runner/redact.js");
const { runKey } = await import("../../dist/workspace/paths.js");
const { saveArchilSettings, storeAgentDisk } = await import("../../dist/archil-settings.js");
const { ARCHIL_API_KEY_ROW } = await import("../../dist/workspace/index.js");
const { sealColumn, sealedAt, sealRunLaunch } = await import("../../dist/store/seal.js");
const { OPENCODE_STANDIN_ENV } = await import("../../dist/adapters.js");
const { computerForClaim, serverIdOf } = await import("../../dist/workspace/index.js");
const { putSealedKey } = await import("../../dist/server-keys.js");
const { bookedIn } = await import("../../dist/paid-calls.js");
const { FakeArchilDisk } = await import("./archil-fake.mjs");
const { Uploads, UPLOADS_DIR } = await import("../../dist/uploads.js");
const { readBackOf } = await import("./archil-readback.mjs");
const { fakeComputer } = await import("../workspace-fake-computer.mjs");
const { realProcesses } = await import("../workspace-fake-processes.mjs");
const { KINDS } = await import("../workspace-kinds-fixture.mjs");
const { regionS3Url } = await import("../../dist/archil-settings.js");
const { archilControlFetch } = await import("../archil-control-fake.mjs");

process.env.AGENTRUN_OPENCODE_STANDIN = "1";
const STAND_IN = new URL("./fake-opencode-serve.mjs", import.meta.url).pathname;
const SEAL_KEY = Buffer.alloc(32, 7);
export const RUN = "run-1";
export const AGENT = "agent-1";
const ARCHIL_SETTINGS = { diskId: "dsk-0000000000000001", region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
export const KEY = runKey(AGENT, RUN);
export const SKILL = "---\nname: cite\ndescription: Cite every claim.\n---\nCite every claim.\n";
export const SKILL_KEY = `${KEY}/.agents/skills/cite/SKILL.md`;
const stubRoute = async () => ({ model: "faux-1", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" } });

/** The run's computer, an E2B sandbox, started by the runner's own computerForClaim (the run's folder mounted from its
 *  Archil disk, its Workspace then attached to the computer) on a fake provider: its create is the mount, which takes the
 *  disk's write delegation for the run's folder until the computer is released. The computer is fakeComputer over a
 *  local folder (`scratch`), so the attached Workspace's own writes (its .agentrun/tmp) go through the computer, as they
 *  do in a real one. `mounts` records where in the disk's calls each mount came (`at`) and where its release let the
 *  delegation go (`releasedAt`). `computer` is that fake, made by the caller, its every call recorded. */
function sandboxOverArchil(disk, scratch, mounts, computer, providerAttach, synced) {
  // What the provider reads back as mounted at /workspace: the Archil mount it was made with, under the claim's epoch.
  let mounted;
  let epoch;
  // A synced folder's computers, each its own, so each reads back under the epoch it was made at.
  const boxes = new Map();
  const provider = {
    id: "fake", version: "0", capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }), check: () => [],
    // E2B's descriptor says it prepares its image: the stand-in answers its template at once, as E2B's does.
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:test" }),
    list: async () => ({ ok: true, value: [] }),
    create: async (spec) => {
      assert.equal(spec.mount?.kind, synced ? "sync" : "archil", synced ? "the run's folder is synced into it" : "the run's folder is mounted from its Archil disk");
      mounted = readBackOf(spec.mount, epoch);
      // A synced folder takes no write delegation: the disk goes on taking writes.
      const letGo = synced ? () => {} : disk.delegate(KEY);
      mounts.push({ at: disk.calls.length, letGo });
      if (synced) boxes.set(`c${mounts.length}`, fakeComputer(scratch, { deep: true, readBack: { kind: "sync", epoch } }));
      return { ok: true, value: { id: `c${mounts.length}`, name: `c${mounts.length}` } };
    },
    connect: async (ref) => ({ ok: true, value: { client: (boxes.get(ref?.id) ?? computer).client, hello: { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] }, close: async () => {} } }),
    attach: async ({ id }, context) => {
      const found = { ok: true, value: { id, name: id, spec: { image: "i", user: "1000:1000", network: "none", mount: mounted } } };
      return providerAttach ? providerAttach({ id }, context, found) : found;
    },
    release: async ({ id }) => {
      const mount = mounts[Number(id.slice(1)) - 1];
      if (mount) mount.releasedAt ??= disk.calls.length;
      mount?.letGo();
      return { ok: true, value: undefined };
    },
  };
  // The claim's own read-back check, under its epoch, as the runner's composer gives it; whose run it is (this server's
  // id and the run's start) read from the store, as claimComputer reads it.
  return async (launch, store, given) => {
    epoch = launch.epoch;
    const whose = { server: await serverIdOf(store), startedAt: (await store.runs.get(launch.runId)).startedAt };
    return computerForClaim({ ...launch, ...whose }, store, {
      ...given, kinds: KINDS, providers: { e2b: () => provider, daytona: () => provider },
      spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }),
      check: { readBackOf, epoch: launch.epoch },
    });
  };
}

/** A Mode 2 run of a revision with one skill, over the Archil fake `disk`, in a fresh store (`learns`: a learning run, its seed
 *  the agent's first save in the store). `claimNext(build)` claims it (a claim taken over a lapsed one when there was
 *  one) and builds its spec, its runner's fence on the claim (`stillHolds`) saying held unless the call gives its own;
 *  `t.after` lets every spec go. `mcp`: the run's MCP, its revision granted `grants` and
 *  pinned `pin`, its own tool settings `toolSettings`, `before(server)` registering the server, `deps` added to the claim's. `computer: false`: a revision with
 *  no computer, so nothing mounts the run's folder. `region`: the server's Archil region (aws-us-east-1 by default).
 *  `body`: more of the revision's body (its `checkout`); `launch`: more of the run's launch (its input, inputOrigin or
 *  repo); `handed`: the launch secrets sealed for the claim. `deps`: more of the claim's deps (githubWeb).
 *  `processes`: the computer's process calls run for real in its folder (realProcesses), as a sandbox's own exec runs them.
 *  `revision`: more of the revision's row (its monidPin); `env`:
 *  more of the runner's environment (a monid key). `providerAttach(ref, context, found)`: what the provider's read of a
 *  machine answers in place of `found` (a read that never answers). `synced`: the computer takes no mount (Daytona's), so
 *  the run's folder is synced into it and `mounts` records each computer made and its release. `uploads`: the run's
 *  uploaded files, each name's text. */
export async function mode2Run(t, { harness, disk, learns = false, mcp, computer = true, region = ARCHIL_SETTINGS.region, body = {}, launch: given = {}, handed, deps: more = {}, processes = false, revision = {}, env: moreEnv = {}, providerAttach, synced = false, uploads }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-mode2-skills-"));
  // The store's clock, `skewMs` ahead of the wall clock: a test moves it past a claim's lease.
  const time = { skewMs: 0 };
  const now = () => Date.now() + time.skewMs;
  const server = await openSqliteStore({ dataDir: dir, role: "server", now });
  const store = await openSqliteStore({ dataDir: dir, role: "runner", now });
  const control = archilControlFetch({ region });
  const opened = [];
  t.after(async () => {
    for (const { spec, harnessRun } of opened.reverse()) {
      await spec?.release?.().catch(() => {});
      await harnessRun.close(ctx).catch(() => {});
    }
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create(
    { id: AGENT, name: "Agent" },
    { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: ["read", "write", ...(mcp?.grants ?? [])], skills: { "cite/SKILL.md": "0".repeat(64) }, ...(computer ? { computer: { kind: "sandbox", provider: synced ? "daytona" : "e2b" } } : {}), ...(harness ? { harness } : {}), ...(learns ? { learning: true } : {}), ...(mcp?.toolSettings ? { toolSettings: mcp.toolSettings } : {}), ...body }, skills: { "cite/SKILL.md": SKILL }, ...(mcp?.pin ? { mcpPin: mcp.pin } : {}), ...revision },
  );
  await mcp?.before?.(server);
  const learning = learns ? { seed: (await server.learning.seed(AGENT)).save.id, section: "" } : undefined;
  const launch = { input: { content: "Do the thing." }, title: "t", place: { mode: "runner" }, ...(harness ? { harness, model: { provider: "openai", modelId: "gpt-5" } } : { model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } }), ...(learning ? { learning } : {}), ...given };
  // The run's uploaded files (`uploads`: name to text), held for it as its start holds them.
  if (uploads) {
    const held = new Uploads(join(dir, UPLOADS_DIR));
    const ids = [];
    for (const [path, text] of Object.entries(uploads)) {
      const sent = await held.take(new URLSearchParams({ path }), "text/plain", (async function* () { yield Buffer.from(text); })());
      ids.push((await sent.commit()).file.file_id);
    }
    await held.hold(RUN, ids);
    launch.files = ids;
  }
  await server.runs.create({ id: RUN, agentId: AGENT, revisionId: "rev-1" }, { body: launch, ...(handed ? { sealed: sealRunLaunch(SEAL_KEY, RUN, handed) } : {}) });
  await saveArchilSettings(server, region === ARCHIL_SETTINGS.region ? ARCHIL_SETTINGS : { ...ARCHIL_SETTINGS, region, s3Url: regionS3Url(region) });
  await storeAgentDisk(server, AGENT, { diskId: ARCHIL_SETTINGS.diskId });
  await server.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key-api-0001"));
  await putSealedKey(server, SEAL_KEY, "E2B_API_KEY", "fake-test-key-e2b-0001");
  if (synced) await putSealedKey(server, SEAL_KEY, "DAYTONA_API_KEY", "fake-test-key-daytona-0001");
  await server.flush?.();
  const scratch = join(dir, "computer");
  mkdirSync(scratch);
  const env = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9", AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, [OPENCODE_STANDIN_ENV]: JSON.stringify({ command: process.execPath, args: [STAND_IN] }), ...moreEnv };
  const mounts = [];
  const said = [];
  const fake =processes ? realProcesses(fakeComputer(scratch), scratch) : fakeComputer(scratch);
  const deps = {
    env, data: dir, journal: (c) => store.journal(c), store, sealKey: SEAL_KEY, routeOf: stubRoute,
    makeArchilDisk: () => disk,
    mountControl: { baseUrl: control.baseUrl, fetch: control.fetch },
    computerForClaim: sandboxOverArchil(disk, scratch, mounts, fake, providerAttach, synced),
    ...mcp?.deps,
    ...more,
  };
  return {
    mounts,
    /** The fake computer, its every call recorded (`calls`, `methods()`). */
    computer: fake,
    /** What each claim said on the run's timeline (AdapterRun.phase), in order. */
    said,
    /** The runner's data folder, where a Mode 1 run's local folder would be. */
    data: dir,
    /** The computer's folder: the fake computer's /workspace, a local folder that stands in for the mounted run's folder. */
    scratch,
    /** The claim's deps, as either spec builder is given them (a run's own process's runner takes them too). */
    deps,
    /** The fake of Archil's control plane: the run's mount credentials (its token users) and the requests it saw. */
    control,
    /** The store's clock: `skewMs` moves it ahead of the wall clock. */
    time,
    /** Claim the run (`leaseMs`: the claim's lease) and build its spec with `build`. `run`: more of the claim's AdapterRun
     *  (its signal, its runner's incarnation, its claimLost). */
    async claimNext(build, { leaseMs = 60_000, stillHolds = () => true, run: moreRun = {} } = {}) {
      const [claim] = await store.runs.claimMany("runner-a", 1, { leaseMs });
      if (!claim) throw new Error("the run was not claimed");
      const registry = createRegistry();
      let models = createModels();
      const harnessRun = await Harness.open(store.journal(claim), { models: () => models, registry, onReport: () => {} }, ctx);
      const entry = { harnessRun };
      opened.push(entry);
      entry.spec = await build(launch, { redact: heldRedactor(keepText), harness: harnessRun, registry, setModels: (given) => (models = given), phase: (words) => void said.push(words), stillHolds, ...moreRun }, deps, claim);
      return { claim, spec: entry.spec };
    },
  };
}

/** The disk's puts at or under `key`. */
export const putsOf = (disk, key) => disk.calls.filter((call) => call.op === "putObject" && (call.key === key || call.key.startsWith(`${key}/`)));

/** The run's sandbox made as its first tool call that uses it makes it: the spec's `read` (of a file the folder need not
 *  hold) called inside a tool call of the run's. The claim makes none, and filing (web_save, the MCP's files, monid's)
 *  makes none either. Its answer is not the point. */
export async function firstToolCall(spec, callId = "toolu_first") {
  const read = spec.session.tools.find((one) => one.name === "read");
  assert.ok(read, `the run has read: ${spec.session.tools.map((one) => one.name).join(", ")}`);
  await bookedIn({ call: callId, pause: async () => {} }, () => read.call({ path: "notes.md" }, { callId, signal: new AbortController().signal })).catch(() => {});
}

