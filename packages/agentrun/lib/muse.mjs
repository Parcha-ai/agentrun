// `agentrun muse`: the stock Muse Code TUI, pinned and unmodified, attached to one regular run of an agent on the muse
// harness. The run's loop and tools run in AgentRun, on the run's model and cap; each turn typed here goes through the
// run's door. Muse can attach to a session another process hosts, and this command is that host (muse-host.mjs): it
// answers the TUI from one WebSocket to the server's GET /v2/runs/{run_id}/attach/muse, opened here with this CLI's token
// (the TUI never holds it). The command itself is run-tui.mjs's; docs/muse-attach.md says what each side does.
//
// Muse is always the pinned release, fetched once from its vendor and checked. It gets a throwaway home (no login, no
// settings, hooks or plugins of the person's), an empty working folder, a provider that has no model, and a proxy that
// answers nothing, so it reaches nothing but this command. tui-guard.mjs ends it with the command.
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PROVIDER, startMuseHost } from "./muse-host.mjs";
import { cacheOf, PinError, pinnedPackage } from "./pin.mjs";
import { NO_NETWORK, runTui, TUI_OPTIONS, tuiEnv } from "./run-tui.mjs";

/** The Muse Code release this command runs: the one the muse harness pins, under its vendor's name for it. */
export const MUSE_VERSION = "1.5.1-R11278.1";
/** Each platform's program at MUSE_VERSION, by the vendor's name for it, its sha256 and about how large it is. */
export const MUSE_PROGRAMS = Object.freeze({
  "linux-x64": { file: "muse-x86-linux", sha256: "2b1058e2aff3ed9e5d80c07a9e293ba90f27409efae0b1d9dff728c32197fbec", size: "515 MB" },
  "linux-arm64": { file: "muse-aarch64-linux", sha256: "132420aa4fc4fc53adfea24443274bc62fe5648a44987854096803fc47e9f0de", size: "460 MB" },
  "darwin-x64": { file: "muse-x86-macos", sha256: "e3445c328061aa7630991f522defea91f7e05f0c88f5e923e44fff4d64c0179f", size: "566 MB" },
  "darwin-arm64": { file: "muse-aarch64-macos", sha256: "b412695ab374939b701bec2811f934e14effdcc2a784968e45aa044fcdd159f1", size: "538 MB" },
});

/** The pinned Muse Code for `platform`: this user's cached copy, else fetched from its vendor and checked. */
export async function pinnedMuse({ env, io, platform = `${process.platform}-${process.arch}`, programs = MUSE_PROGRAMS, get = fetch }) {
  const one = programs[platform];
  if (!one) throw new PinError(`no pinned Muse Code ${MUSE_VERSION} for this machine (${platform})`);
  const url = `https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=${MUSE_VERSION}&file=${one.file}`;
  return pinnedPackage({ env, io, say: "agentrun muse", label: `Muse Code ${MUSE_VERSION}`, platform, url, dir: join(cacheOf(env), "muse", `${MUSE_VERSION}-${platform}`), inside: "muse", pin: one.sha256, size: one.size, get });
}

const SETTINGS = { schema_version: 1, telemetry: { enabled: false }, tui: { feedback_enabled: false }, local_session_messaging: { enabled: false } };
/** Off: its updates. On: the client that attaches to a session another process hosts. */
const CLIENT = { MUSE_NO_AUTO_UPDATE: "1", MUSE_EXPERIMENTAL_TUI_MSP_CLIENT: "on", MUSE_EXPERIMENTAL_TUI_SESSION_PROCESS: "on" };
/** Where the TUI's data folder is made, and not in the launch's: the session's socket is 54 characters below it, and a
 *  socket's path holds 104 on macOS. The folder is this user's alone (mkdtemp's 0700). */
const SHORT = "/tmp";

/** The host, with the data folder it lists the run's session in. The folder goes with it, however this process exits. */
export async function museHelper({ dir, ...line }) {
  const data = mkdtempSync(join(SHORT, "ar-muse-"));
  const remove = () => rmSync(data, { recursive: true, force: true, maxRetries: 3 });
  process.once("exit", remove);
  const done = () => (process.off("exit", remove), remove());
  try {
    const host = await startMuseHost({ ...line, data, work: join(dir, "work") });
    return { ...host, data, close: () => (host.close(), done()) };
  } catch (error) {
    done();
    throw error;
  }
}

/** How the guard is started for the TUI on `helper`, with the TUI's home written in `dir`. */
export function museLaunch({ program, runId, dir, work, helper, env }) {
  const [home, config, tmp] = ["home", "config", "tmp"].map((name) => join(dir, name));
  for (const path of [home, join(config, "muse"), tmp]) mkdirSync(path, { recursive: true, mode: 0o700 });
  // The working folder is a repository of its own: under a folder of the person's kept in git, Muse would take that one for
  // its workspace, read its settings, and refuse to start with its TMPDIR inside.
  const git = join(work, ".git");
  for (const path of ["objects", "refs"]) mkdirSync(join(git, path), { recursive: true, mode: 0o700 });
  writeFileSync(join(git, "HEAD"), "ref: refs/heads/main\n", { mode: 0o600, flag: "wx" });
  writeFileSync(join(config, "muse", "settings.json"), JSON.stringify(SETTINGS), { mode: 0o600, flag: "wx" });
  const guarded = { program, link: join(dirname(program), `.run-${randomUUID()}`), args: ["attach", runId, "--provider", PROVIDER, "--trust-workspace"], dirs: [dir, helper.data] };
  return {
    args: [fileURLToPath(new URL("./tui-guard.mjs", import.meta.url)), JSON.stringify(guarded)],
    env: { ...tuiEnv(env), ...CLIENT, ...NO_NETWORK, HOME: home, TMPDIR: tmp, XDG_DATA_HOME: helper.data, XDG_RUNTIME_DIR: helper.data, XDG_CONFIG_HOME: config },
    stdio: ["inherit", "inherit", "inherit", "pipe"],
  };
}

const TUI = { name: "muse", label: "Muse Code", harness: "muse", variable: "AGENTRUN_MUSE_AGENT", program: pinnedMuse, helper: museHelper, launch: museLaunch };

export const MUSE = {
  command: ["muse"],
  pathParams: [],
  summary: "The Muse Code TUI, pinned and unmodified, attached to a new run on the muse harness (its loop and tools run in AgentRun)",
  route: "POST /agents/{agent_id}/runs, GET /runs/{run_id}/attach/muse",
  help: [
    ["--agent AGENT_ID", "the agent to start a run of, on the muse harness (default: in a checkout whose origin is on GitHub, the agent bound to that repo, made when there is none; elsewhere AGENTRUN_MUSE_AGENT, else the agent muse; on AgentRun cloud, AGENTRUN_MUSE_AGENT, else the muse agent made for you in the workspace, made when there is none)"],
    ["--run RUN_ID", "attach to a run on the muse harness that is still going, at its conversation"],
    ["--task TEXT", "the run's first message, its first turn (default: none: the run waits for the TUI's first message)"],
    ["--max-cost-usd USD", "the run's cap"],
  ],
  options: TUI_OPTIONS,
  run: (given) => runTui(TUI, given),
};
