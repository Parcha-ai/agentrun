// `agentrun grok`: the stock Grok Build TUI, pinned and unmodified, as a client of one regular run of an agent on the grok
// harness. The run's loop and tools run in AgentRun, on the run's model and cap; each turn typed here goes through the
// run's door. The TUI runs as a client of a "leader", which this command is (grok-leader.mjs): it answers the TUI from
// one WebSocket to the server's GET /v2/runs/{run_id}/attach/grok, opened here with this CLI's token (the TUI never
// holds it). The command itself is run-tui.mjs's; docs/grok-attach.md says what each side does.
//
// Grok is always the pinned release, fetched once from its vendor and checked. It gets a throwaway home (no login, no
// settings, hooks or plugins of the person's), an empty working folder, and a proxy that answers nothing, so it reaches
// nothing but this command. tui-guard.mjs keeps it from running an agent of its own on this machine.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startGrokLeader } from "./grok-leader.mjs";
import { cacheOf, PinError, pinnedPackage, socketIn } from "./pin.mjs";
import { NO_NETWORK, runTui, TUI_OPTIONS, tuiEnv } from "./run-tui.mjs";

/** The Grok Build release this command runs: the build the grok harness pins, under its public version. */
export const GROK_VERSION = "1.0.116";
/** Each platform's program at GROK_VERSION, by the vendor's name for it, and its sha256. */
export const GROK_PROGRAMS = Object.freeze({
  "linux-x64": { file: "linux-x86_64", sha256: "96b7d436d7405eb8b4da5ad5fd9f97c900b8d63175682aa41db119a5ec1c29c0" },
  "linux-arm64": { file: "linux-aarch64", sha256: "a6ca2d0d93579b4f035037e791e0c2079929a4c905ce61a6fe037ce82636f07c" },
  "darwin-x64": { file: "macos-x86_64", sha256: "c45c677101be90cc6880560342a3bd8de07d7b4672ca94e06f07e08665d8c946" },
  "darwin-arm64": { file: "macos-aarch64", sha256: "f9a61bb280d4f9995055986ff31d7f802fd4877d65fd4082e12a98c87d6e080f" },
});

/** The pinned Grok Build for `platform`: this user's cached copy, else fetched from its vendor and checked. */
export async function pinnedGrok({ env, io, platform = `${process.platform}-${process.arch}`, programs = GROK_PROGRAMS, get = fetch }) {
  const one = programs[platform];
  if (!one) throw new PinError(`no pinned Grok Build ${GROK_VERSION} for this machine (${platform})`);
  return pinnedPackage({ env, io, say: "agentrun grok", label: `Grok Build ${GROK_VERSION}`, platform, url: `https://x.ai/cli/grok-${GROK_VERSION}-${one.file}`, dir: join(cacheOf(env), "grok", `${GROK_VERSION}-${platform}`), inside: "grok", pin: one.sha256, size: "about 200 MB", get });
}

/** The machine's own requirements for Grok, which outrank every flag. One on its sandbox takes the TUI out of its client
 *  mode, to an agent on this machine. */
const REQUIREMENTS = "/etc/grok/requirements.toml";
export function requirementsAllow(file = REQUIREMENTS) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return;
    throw new PinError(`${file} was not read (${error.code}), so what it asks of Grok Build is not known`);
  }
  if (/sandbox/i.test(text)) throw new PinError(`${file} sets Grok Build's sandbox, which keeps it from running as a client of a run`);
}

const CONFIG = `[cli]
use_leader = true
auto_update = false
[features]
session_recap = false
[ui.notifications]
sleep_prevention = false
session_recap = false
`;
/** Off: its updates, usage reports, remote control and workflows; its folder, the empty one it runs in, is trusted. */
const OFF = { GROK_DISABLE_AUTOUPDATER: "1", GROK_TELEMETRY_ENABLED: "0", GROK_REMOTE_CONTROL: "0", GROK_WORKFLOWS: "0", GROK_FOLDER_TRUST: "1" };

/** The leader on its socket (`socket`, socketIn's), which goes with it. */
async function grokHelper({ dir, ...line }) {
  const socket = socketIn(dir, "leader.sock");
  try {
    const leader = await startGrokLeader({ ...line, path: socket.path });
    return { ...leader, socket, close: () => (leader.close(), socket.remove()) };
  } catch (error) {
    socket.remove();
    throw error;
  }
}

/** How the guard is started for the TUI on `helper`, with the TUI's home written in `dir`. */
export function grokLaunch({ program, runId, dir, work, helper, env }) {
  const own = { mode: 0o600, flag: "wx" };
  const home = join(dir, "home");
  // The run as a conversation this home knows: `--resume` opens it at once, and its content comes from the leader.
  const session = join(home, ".grok", "sessions", encodeURIComponent(work), runId);
  mkdirSync(session, { recursive: true, mode: 0o700 });
  mkdirSync(join(dir, "tmp"), { mode: 0o700 });
  writeFileSync(join(home, ".grok", "config.toml"), CONFIG, own);
  const at = new Date().toISOString();
  writeFileSync(join(session, "summary.json"), JSON.stringify({ info: { id: runId, cwd: work }, session_summary: `AgentRun run ${runId}`, created_at: at, updated_at: at, num_messages: 1, num_chat_messages: 1, current_model_id: "agentrun", chat_format_version: 1 }), own);
  // A link is on the program's own disk, so it is beside it.
  const guarded = { program, link: join(dirname(program), `.run-${randomUUID()}`), args: ["--leader", "--leader-socket", helper.socket.path, "--sandbox", "off", "--resume", runId], dirs: [dir, ...helper.socket.dirs] };
  return {
    args: [fileURLToPath(new URL("./tui-guard.mjs", import.meta.url)), JSON.stringify(guarded)],
    env: { ...tuiEnv(env), ...OFF, ...NO_NETWORK, HOME: home, TMPDIR: join(dir, "tmp") },
    stdio: ["inherit", "inherit", "inherit", "pipe", helper.fd],
  };
}

const TUI = {
  name: "grok",
  label: "Grok Build",
  harness: "grok",
  variable: "AGENTRUN_GROK_AGENT",
  program: ({ env, io }) => (requirementsAllow(), pinnedGrok({ env, io })),
  helper: grokHelper,
  launch: grokLaunch,
};

export const GROK = {
  command: ["grok"],
  pathParams: [],
  summary: "The Grok Build TUI, pinned and unmodified, as a client of a new run on the grok harness (its loop and tools run in AgentRun)",
  route: "POST /agents/{agent_id}/runs, GET /runs/{run_id}/attach/grok",
  help: [
    ["--agent AGENT_ID", "the agent to start a run of, on the grok harness (default: in a checkout whose origin is on GitHub, the agent bound to that repo, made when there is none; elsewhere AGENTRUN_GROK_AGENT, else the agent grok; on AgentRun cloud, AGENTRUN_GROK_AGENT, else the grok agent made for you in the workspace, made when there is none)"],
    ["--run RUN_ID", "attach to a run on the grok harness at its conversation; one that ended goes on with your next message, asked for here"],
    ["--continue", "attach to the run last open in this folder, as --run does"],
    ["--task TEXT", "the run's first message, its first turn (default: none: the run waits for the TUI's first message); with --run or --continue, its next one"],
    ["--max-cost-usd USD", "the run's cap"],
  ],
  options: TUI_OPTIONS,
  run: (given) => runTui(TUI, given),
};
