// A run's tools on its Workspace: what the runner's harness start (E2) calls once per run, from the run's Workspace and,
// when it has one, its computer. The tools' definitions, words and limits are the kernel registry's alone (run-adapters
// kernel/registry); this binds them to the run: its Workspace (attached to the computer, when there is one), its hands
// (hands.ts) and the executors the registry takes from the host: pi's read, write and edit, and pi's bash as bash's own
// run, all on one file environment over the Workspace (pi-env.ts).
//
// Where the run's shell is (resolve-computer.ts shellPlaceOf, the one rule runShellOf reads off a setting too): in the
// computer ("computer": the folder at /workspace, every host tool); with none, in Mode 2 the folder's own exec, Archil's
// serverless one, a fresh container holding the run's folder alone ("local": bash only, asking first, and the background
// tools refused in words); in Mode 1 nowhere ("none"): the folder is one of this server's own, and a command there would
// run on the server with everything it can read (its data, its keys), so the run gets the file tools alone, confined to
// the folder, and no bash family at all; nor in Mode 2 where the server's Archil region has no serverless exec
// (`noExec`). The longest command is 600 s, or 295 s on Archil's serverless exec; bash's words follow it.
//
// The shell's environment is fixed (hands.ts shellEnv): never a variable of this server's. Under a bash policy
// (`bashPolicy`, the revision's tool_settings.bash.policy) it adds the policy's (bash-read-only.ts policyEnv): git's
// config locked down, and a prelude that runs git only where git holds the whole lock-down (policyPrelude). On Archil's
// serverless exec (Mode 2, no computer) each command requires no network (ExecOptions.network "deny"). If Archil
// refuses the network policy, the command fails (archil.ts). This applies only to the shell's
// commands: the server's own execs on the folder (a checkout's fetch) keep theirs. On a computer that mounts the folder,
// each command and background process first links the folder's other names (`aliases`) to it, where nothing stands yet
// (folder-link.ts). TMPDIR is .agentrun/tmp in
// the run's folder, and bash's full output goes to .agentrun/output/<id> there; the run's end sweeps both.
// A run started with `github: "operator"` (`commandEnv`, runner/operator-github.ts) adds the run's GitHub token to each
// command as it starts: bash's, the kernel's exec, a background process's, a computer's shell op. Never under a bash
// policy, whose git has no transport (protocol.allow never): a stricter policy is never loosened.
//
// The computer's check: `check` is the mount check attach takes (attach.ts MountCheck), which the caller builds with
// the claim's epoch bound in, so a read-back under another epoch is refused.
//
// The computer's kind (the agent's computer setting) says what else the run gets. The run's folder is attached to the
// computer only when the computer has files and exec (its own hello, whatever its agent may call) AND its provider
// mounts the folder: a sandbox always, a desktop when its provider mounts (the caller gives the mount check only then).
// Otherwise the folder stays the no-computer Workspace
// with no computer's shell (above), and a desktop or a phone adds the computer's tools (computer_observe, computer_act,
// computer_screenshot, computer_op, the hand-over) as its groups offer them, over its one surface (computer-ports.ts).
// A script that drives the computer is the host's codemode, whose `computer` (bound to the card: RunTools.computer)
// calls them as nested calls; computer_op, the ops no step tool runs, is bound for those calls alone. A browser adds
// none here: the run's browser tool (tools.ts) drives it. The agent's setting may narrow a desktop or a phone
// (AgentComputer): its surface lists the step tools or leaves them to scripts alone, and exec off takes every program
// away from the agent: no exec or processes group in its card, no shell. The folder is mounted all the same where the
// computer can mount it: the attach is serve's own calls, not the agent's.
//
// A sandbox somebody else made has nothing of this server's mounted in it: the run works on its own disk, in two folders
// there (`machine`, machine-disk.ts). Every file and shell tool then acts through the machine's daemon in the folder the
// owner's files are in, the run's own files stay in the other, and the run's folder on this server is never used
// (handsOnMachine).
//
// runTools is the one call: runHands binds the run's hands and executors, the kernel's createRegistry makes the run's
// registry over them, and bindTools gives its tools as the kernel's HostTool, through the run's gate. The run's end
// (end) ends its background processes through the computer (the kernel's endBackground; those of a copied folder's run
// were ended already, before its last save: endPrograms), then sweeps. The sweep removes
// through the computer when it mounts the folder: on Archil the run's own Workspace is the disk's file API, which Archil
// refuses every delete under the folder (409 OperationAborted) while the computer's mount holds its write delegation, and
// the computer's own calls sync to the disk before they answer. It runs before the run's end commit, never after: a
// follow-up the commit reopens may be claimed at once, and its scratch is the same folder's. For the same reason the end
// sweeps only when its caller says the claim still holds (`sweep`, the runner's fence read through the spec's holds:
// spec-holds.ts), asked at the sweep, after the background processes' end (up to its 3 s KILL wait, during which a claim
// can be lost), and again before each delete and before Mode 1's fallback to the run's own folder (a remove on a
// computer that stopped answering waits out the end's cut, during which the claim can be lost too): a later claim of a lost one may already hold the folder (Mode 1's, bound into its new sandbox; Mode 2's
// key on the disk) and write its TMPDIR and bash's outputs at the same paths, and that claim's own end sweeps what both
// left. Not said, said wrong or a throw is not swept.
import { join, relative } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { HostTool } from "@parcha/agentrun-kernel";
import { type CapabilityKind, COMPUTER_OP_TOOL, COMPUTER_TOOLS, createRegistry, endBackground, HANDOFF_TOOL, type Registry, unsavedScreenshot, WASM_RUN_TOOL, withoutOps } from "@parcha/agentrun-kernel/kernel";
import { enableFalVoices } from "./fal-voices.js";
import { deviceOffer } from "./kind-skills.js";
import type { ComputerClient, HelloResult, Result } from "@parcha/agentrun-computer";
import { type Card, createSurface } from "@parcha/agentrun-computer/surface";
import type { AttachableComputer, AttachCaller, Behind, MountCheck, Processes, ReadBackOptions } from "./attach.js";
import { claimCutClient, type Unanswered } from "../computer-calls.js";
import { portOf, type ShellPolicy } from "./computer-ports.js";
import { sizedCommandEnv, THREADS_LINE } from "../computer-size.js";
import type { Json } from "../validate.js";
import { within } from "./computer-reconnect.js";
import { withoutRunToken } from "../onepassword/run-token.js";
import type { CommandEnv } from "../runner/operator-github.js";
import { answerText, type PiAnswer, type PiCall, piExecutor, type PiExecutor } from "./executors.js";
import { linkScript } from "./folder-link.js";
import { commandDescription } from "../runner/loop/background-ended.js";
import { ARCHIL_MAX_EXEC_S, type Hands, handsOf, MAX_EXEC_S, shellEnv } from "./hands.js";
import { policyEnv, policyPrelude } from "../bash-read-only.js";
import { narrowing } from "./local.js";
import { machineDisk, type MachineFolders, ownCommands } from "./machine-disk.js";
import { placesEnv, placesIn, type RunPlaces } from "./run-places.js";
import { ownDiskWords } from "./own-disk.js";
import { AGENTS_DIR, COMPUTER_ROOT, realOf, underAgents, workspaceRelative } from "./paths.js";
import { bashTool, fileTools, OUTPUT_DIR, piEnv, readAnywhereInComputer } from "./pi-env.js";
import { type ClaimBrowser, grepOn, noPrograms, type ShellPlace, shellPlaceOf } from "./resolve-computer.js";
import { readingSkills } from "./revision-skills.js";
import type { SkillTexts } from "../skills.js";
import { type StepMarks, stepEpoch, stepNow } from "../step-marks.js";
import { abortError, type Workspace, WorkspaceError } from "./workspace.js";

/**
 * The run's computer, as runTools takes it, by its kind:
 * - sandbox: the run's folder is mounted in it; `check` is the mount check attach runs (the claim's epoch bound in).
 *   Only a computer held with no agent (resolveComputer's noFolder) has none: nothing is attached, the run has no shell
 *   and nothing is written in its folder;
 *   With `machine`, a sandbox somebody else made: nothing is mounted, and the run works in these two folders of its own
 *   disk (machine-disk.ts);
 * - desktop: the computer's tools; the folder is attached only when its provider mounts it (`check` given) and its
 *   hello offers files and exec, whatever its agent's exec;
 * - phone: the computer's tools; never attached;
 * - embedded: the Wasm tool only, no folder mount or script computer;
 * - browser: what the run's browser tool drives it by (its CDP URL through its provider); no tools of the registry's,
 *   never attached.
 * `hello`: what a desktop or a phone said it is when the claim connected it; its groups say which of the computer's
 * tools it has, and its surface is made from it. `lazy`: a sandbox made at the run's first call of it (LazySandbox),
 * whose folder is attached then. A phone's `lost`: whether it is gone for good, never while its
 * dead connection is made again.
 */
export type RunComputer =
  | { readonly kind: "sandbox"; readonly computer: AttachableComputer; readonly check?: MountCheck; readonly behind?: Behind; readonly lazy?: LazySandbox; readonly machine?: undefined }
  | MachineSandbox
  | ({ readonly kind: "desktop"; readonly computer: AttachableComputer; readonly hello: HelloResult; readonly check?: MountCheck; readonly behind?: Behind } & AgentComputer)
  | ({ readonly kind: "phone"; readonly computer: { readonly client: ComputerClient; readonly lost?: () => boolean }; readonly hello: HelloResult } & AgentComputer)
  | { readonly kind: "embedded"; readonly computer: { readonly client: ComputerClient }; readonly hello: HelloResult }
  | { readonly kind: "browser"; readonly browser: ClaimBrowser };

/** A sandbox whose own disk the run works on: never mounted (no check), never made by the run (never lazy). */
type MachineSandbox = { readonly kind: "sandbox"; readonly computer: AttachableComputer; readonly machine: MachineFolders; readonly check?: undefined; readonly behind?: undefined; readonly lazy?: undefined };

/** `computer` where the run works on its own disk. */
const onMachine = (computer: RunComputer | undefined): computer is MachineSandbox => computer?.kind === "sandbox" && computer.machine !== undefined;

/** A sandbox the claim made nothing of yet (computer-for-claim.ts lazyLaunch): made at the run's first call of it that
 *  is inside one of the run's tool calls. `made`: whether it is now. `make`: it made as such a call makes it, its id
 *  answered; its words thrown when it can't be (the run ends in them), or outside a tool call (there is none yet). Its
 *  computer has no id until then: the run's folder is attached to it once it is made. `starting`: settled once no start
 *  of it is underway (at once when none is), never starting one. `setUp`: `step` run on it as part of its start, handed
 *  a computer of its own (the new one while the step runs): no other call reaches it until the step is done, each
 *  waiting for the start as it does for the create. A step that throws fails the start (the run ends in its words, code
 *  computer_unavailable, the sandbox let go). `askedAt`: when the run's process asked it (step-marks.ts stepEpoch), for
 *  the hop's mark on the runner's side (computer.hop). */
export type LazySandbox = {
  made(): boolean | Promise<boolean>;
  make(askedAt?: number): Promise<string>;
  starting(): Promise<void>;
  setUp(step: (computer: AttachableComputer) => Promise<void>): void | Promise<void>;
};

/** What a desktop's or a phone's agent may do with it, as its computer setting says (computer-setting.ts): `surface`,
 *  how it drives it ("code": by scripts, the step tools bound for a script's nested calls alone, never listed, and the
 *  hand-over listed; "tools", or absent: the step tools listed too: scriptsOnly); `exec: false`, no program of its own on it:
 *  its card and surface are made from its hello with
 *  the exec and processes groups taken out, so no tool and no script has a shell, and the run has no bash family
 *  anywhere (shell "none"). Only the agent's: the run's folder is mounted by the computer's whole hello (mountedIn), and
 *  the run's own computer channel (computer-channel.ts loopComputerOf, the owner's POST /runs/{id}/computer/call) keeps
 *  it too. */
export type AgentComputer = { readonly surface?: "code" | "tools"; readonly exec?: false };

/** The groups that run a program on a computer: what `exec: false` takes out of the agent's card. */
const PROGRAM_GROUPS: ReadonlySet<string> = new Set(["exec", "processes"]);

/** `computer` as its agent may use it: with `exec: false`, its hello without the groups that run programs. */
function agentsOwn(computer: RunComputer | undefined): RunComputer | undefined {
  if (!noPrograms(computer)) return computer;
  return { ...computer, hello: { ...computer.hello, groups: computer.hello.groups.filter((group) => !PROGRAM_GROUPS.has(group)) } };
}

/** The run's folder `workspace` attached to the computer `claimed`, as runHands attaches it, when that computer mounts the
 *  folder; undefined when none does. For what the runner itself writes in a Mode 2 run's folder while the computer's mount
 *  holds the disk's write delegation (run-child-host.ts, the claim's MCP). `signal`: the claim's, which cuts the attach
 *  (its mount's read-back) so a provider that never answers holds no runner's close. A sandbox made at the run's first
 *  call of it: the folder as it is then, the run's own until it is made and through it after, never making it. On a
 *  machine's own disk: the run's own files there, every call of them cut by `signal`. */
export async function attachedIn(workspace: Workspace, claimed: RunComputer | undefined, signal?: AbortSignal): Promise<Workspace | undefined> {
  if (onMachine(claimed)) return runsOwn(claimed, signal);
  // A sandbox made at the run's first call of it: the folder as it is (lazyAttached's `following`), never making it. Its
  // attach comes once a call has made it, cut then by the claim's `signal` as an eager one's is here.
  if (claimed?.kind === "sandbox" && claimed.lazy && claimed.check) {
    const check = claimed.check;
    return (await lazyAttached(workspace, () => {
      const cut = claimCut(claimed, signal);
      return { mounted: { computer: (cut.computer as typeof claimed).computer, check }, release: cut.release };
    }, claimed.lazy)).following;
  }
  // The attach cut by the claim's `signal` (claimCut), its read-back among it; what the Workspace does after it is not.
  const cut = claimCut(claimed, signal);
  try {
    const mounted = mountedIn(cut.computer);
    return mounted === undefined ? undefined : await workspace.attach(askedBy(mounted.computer, "attached_in"), mounted.check);
  } finally {
    cut.release();
  }
}

const COMPUTER_BINDINGS: ReadonlySet<string> = new Set([...COMPUTER_TOOLS, WASM_RUN_TOOL]);

/** Whether a computer's tool is bound for a script's nested calls alone (deferred: never listed to the model) under
 *  `surface`: computer_op always (a script's `computer` reaches the computer's other ops through it); under "code",
 *  every one but the hand-over, which a script can't wait on. */
function scriptsOnly(name: string, surface: AgentComputer["surface"]): boolean {
  return name === COMPUTER_OP_TOOL || (surface === "code" && name !== HANDOFF_TOOL);
}

/** A desktop's or a phone's port as a person's hold on the computer gives it back: each look or act made while the
 *  person holds it waits for hand-back; a look then runs, an act then is refused (the take-over's own words). With it,
 *  the agent's ask for the person (`handoff`, computer_request_handoff's port), through the same hold. */
export type RunHold = (ports: Pick<Hands, "computer">) => Pick<Hands, "computer" | "handoff">;

/** `claimed` with its computer's calls, its mount's read-back among them, cut by the claim's `signal` until
 *  `release(then)` (computer-calls.ts claimCutClient): a run stopped for the runner's shutdown, or whose claim was lost, ends a call to a daemon that never
 *  answers (its start's attach and scratch folder, a tool's file call) instead of holding the runner's close for its
 *  whole window, while its end (RunTools.end) runs past the claim's signal, cut by the end's own (`then`: at the close's
 *  releaseBy), so the claim's release after it lands in the close's window. As it is with no signal, and for a browser,
 *  whose tool holds no computer client. */
function claimCut(claimed: RunComputer | undefined, signal: AbortSignal | undefined): { readonly computer: RunComputer | undefined; release(then?: AbortSignal, givenUp?: AbortSignal): void; unanswered(): Unanswered | undefined; waiting(): boolean } {
  if (signal === undefined || claimed === undefined || claimed.kind === "browser") return { computer: claimed, release: () => {}, unanswered: () => undefined, waiting: () => false };
  const cut = claimCutClient(claimed.computer.client, signal);
  const own = claimed.computer;
  // The mount's read-back (the provider's read of the machine, the attach's check) is cut by it too.
  const readBack = "readBack" in own ? { readBack: (options?: ReadBackOptions) => own.readBack({ ...options, signal: options?.signal ? AbortSignal.any([options.signal, cut.signal]) : cut.signal }) } : {};
  return { computer: { ...claimed, computer: { ...own, client: cut.client, ...readBack } } as RunComputer, release: cut.release, unanswered: cut.unanswered, waiting: cut.waiting };
}

/** The computer the run's folder is attached to, with its check: a sandbox that mounts it, or a desktop whose own hello has files and
 *  exec and whose provider mounts the folder; none for any other. Read off the computer as it is, never its agent's card:
 *  the attach is serve's own calls on it, so a desktop whose agent has exec off is mounted all the same. */
function mountedIn(computer: RunComputer | undefined): { readonly computer: AttachableComputer; readonly check: MountCheck } | undefined {
  const checkOf = (check: MountCheck, behind: Behind | undefined): MountCheck => (behind ? { ...check, behind } : check);
  if (computer?.kind === "sandbox") return computer.check ? { computer: computer.computer, check: checkOf(computer.check, computer.behind) } : undefined;
  if (computer?.kind === "desktop" && computer.check && computer.hello.groups.includes("files") && computer.hello.groups.includes("exec")) return { computer: computer.computer, check: checkOf(computer.check, computer.behind) };
  return undefined;
}

/** `computer` as attach takes it, its read-back asked by `caller` (its mark's, AttachCaller): its id and client its own. */
function askedBy(computer: AttachableComputer, caller: AttachCaller): AttachableComputer {
  return {
    get id() {
      return computer.id;
    },
    get client() {
      return computer.client;
    },
    readBack: (options) => computer.readBack({ ...options, caller }),
  };
}

/**
 * `workspace` attached to a sandbox made at the run's first call of it (LazySandbox), as runHands attaches an eager one
 * (attach, then the run's scratch folder made), at its first call that needs it. `made`: a file call other than grep,
 * a command or a background program makes it first (lazy.make: one start however many calls ask), then goes through it, as a call of
 * an attached one would; one outside a tool call starts nothing and fails in lazy.make's words. The background programs'
 * list answers none while nothing is made (no program can run on it), so the run's end lists without making one.
 * `following`: the folder as it is now, never making it: `workspace` itself until it is made, the attached one after
 * (Mode 2's filing, which a computer's mount holds the disk's write delegation for once it is there): a start already
 * underway is waited for (lazy.starting), so a filing beside the first call never lands on the disk under the new one's
 * mount. `isMade`: whether it is. `mountedNow`: the computer to attach and its check, read when it is made, with what
 * lets go of the claim's cut of them once the attach and the scratch folder are done. `start`: the run's own tools,
 * whose attach and scratch folder are part of the sandbox's start (lazy.setUp), so one that fails ends the run as a
 * failed start does, never a tool's error on a sandbox left rented; the runner's filing elsewhere (attachedIn) attaches
 * once it is made. `mark`: the run's step marks (step-marks.ts), told the attach and the scratch folder's make.
 */
async function lazyAttached(workspace: Workspace, mountedNow: () => { readonly mounted: { readonly computer: AttachableComputer; readonly check: MountCheck }; release(): void }, lazy: LazySandbox, start?: true, mark?: StepMarks, places?: RunPlaces): Promise<{ readonly made: Workspace; readonly following: Workspace; isMade(): Promise<boolean> }> {
  /** Attached to it, by `id`: through `during` (the set-up's own computer) while the attach and the scratch folder are
   *  made, through the run's after. */
  const attachTo = async (id: string, during?: AttachableComputer): Promise<Workspace> => {
    const { mounted, release } = mountedNow();
    let setting = during !== undefined;
    const now = (): AttachableComputer => (setting ? during! : mounted.computer);
    const client: ComputerClient = {
      call: ((method, params, options) => now().client.call(method, params, options)) as ComputerClient["call"],
      close: () => mounted.computer.client.close(),
    };
    try {
      let at = stepNow();
      // Its read-back asked by the set-up (`during`), else by the run's tools' first call (`start`) or the runner's folder.
      const caller: AttachCaller = during !== undefined ? "setup" : start ? "attach_to" : "following";
      const attached = await workspace.attach({ id, client, readBack: (options) => now().readBack({ ...options, caller }) }, mounted.check);
      mark?.("computer.attach", at);
      at = stepNow();
      await attached.mkdir(TMP_DIR);
      mark?.("computer.scratch", at);
      return attached;
    } finally {
      setting = false;
      release();
    }
  };
  /** Attached as part of its start (`start`). */
  let setUp: Workspace | undefined;
  if (start) await lazy.setUp(async (computer) => void (setUp = await attachTo(computer.id, computer)));
  let live: Promise<Workspace> | undefined;
  const ensure = (): Promise<Workspace> =>
    (live ??= (async () => {
      const id = await lazy.make(stepEpoch());
      return setUp ?? (await attachTo(id));
    })().catch((error: unknown) => {
      live = undefined;
      throw error;
    }));
  const isMade = async (): Promise<boolean> => await lazy.made();
  const now = async (): Promise<Workspace> => {
    if (await isMade()) return ensure();
    await lazy.starting();
    return (await isMade()) ? ensure() : workspace;
  };
  const answering = (at: (attached: Workspace) => Workspace) => async <T>(call: (process: Processes) => Promise<Result<T>>): Promise<Result<T>> => {
    let attached: Workspace;
    try {
      attached = await ensure();
    } catch (error) {
      return { ok: false, error: { code: "refused", message: error instanceof Error ? error.message : String(error) } };
    }
    return call(at(attached).process);
  };
  const processesIn = (answer: ReturnType<typeof answering>): Processes => ({
    start: (params) => answer((one) => one.start(params)),
    read: (params) => answer((one) => one.read(params)),
    write: (params) => answer((one) => one.write(params)),
    signal: (params) => answer((one) => one.signal(params)),
    wait: (params) => answer((one) => one.wait(params)),
    list: async (params) => ((await isMade()) ? answer((one) => one.list(params)) : { ok: true, value: { processes: [], truncated: false, next: 0 } }),
  });
  const process = processesIn(answering((attached) => attached));
  // An attached Workspace makes a file without replacing one (attach.ts): `made` always can, `following` where the run's
  // own Workspace can too.
  const through = (at: () => Promise<Workspace>, processes: Processes, inside = false): Workspace => {
    const syncStore = workspace.syncStore?.bind(workspace);
    const writeNew = at === ensure || workspace.writeNew !== undefined;
    return {
      read: async (path, range) => (await at()).read(path, range),
      write: async (path, data) => (await at()).write(path, data),
      ...(writeNew ? { writeNew: async (path: string, data: Uint8Array | string) => (await at()).writeNew!(path, data) } : {}),
      append: async (path, data) => (await at()).append(path, data),
      stat: async (path) => (await at()).stat(path),
      list: async (dir) => (await at()).list(dir),
      mkdir: async (dir) => (await at()).mkdir(dir),
      // Even attached, grep goes to the underlying folder (attach.ts). A search never needs to start the sandbox.
      grep: (pattern, options) => workspace.grep(pattern, options),
      remove: async (path, options) => (await at()).remove(path, options),
      // A stopped command leaves a lazy start behind rather than waiting out the create; the start itself goes on for
      // any later call, and `within`'s race handles its rejection if it later fails.
      exec: async (argv, options) => {
        if (options?.signal?.aborted) throw abortError(options.signal);
        const ready = await within(at(), [options?.signal]);
        if (ready === undefined || options?.signal?.aborted) throw abortError(options?.signal);
        return ready.exec(argv, options);
      },
      process: processes,
      mountSpec: () => workspace.mountSpec(),
      attach: (computer, check) => workspace.attach(computer, check),
      ...(syncStore ? { syncStore } : {}),
      // What the computer mounts around the folder: there once it is made, as the folder is.
      ...(places && !inside ? { around: { root: through(async () => (await ensure()).around!.root, processesIn(answering((attached) => attached.around!.root)), true), cwd: through(async () => (await ensure()).around!.cwd, processesIn(answering((attached) => attached.around!.cwd)), true) } } : {}),
    };
  };
  const following: Processes = {
    start: async (params) => (await now()).process.start(params),
    read: async (params) => (await now()).process.read(params),
    write: async (params) => (await now()).process.write(params),
    signal: async (params) => (await now()).process.signal(params),
    wait: async (params) => (await now()).process.wait(params),
    list: async (params) => (await now()).process.list(params),
  };
  return { made: through(ensure, process), following: through(now, following), isMade };
}

/** A desktop's or a phone's computer as a codemode script gets it bound (runner/meta-tools.ts): its card, the agent's
 *  own (no exec or processes group where its exec is off: `exec` false then, which a script's reach for computer.shell
 *  is told), and the ops its declarations leave out, which the run's gate refuses whatever their arguments
 *  (`opsRefused`, set by the run's spec: RunGate.opsRefused). `apart`: the run's folder is not mounted in it (RunHands'
 *  apart), so a file a script writes there is on its own disk, which the script's answer tells ahead of its own output
 *  (meta-tools.ts ownDiskLine): computer.files.write answers the script nothing. */
export type ScriptComputer = { readonly card: Card; readonly exec?: false; readonly opsRefused?: readonly string[]; readonly apart?: true };

/** Bind the tools the computer offers. Embedded devices get the program port. Only a desktop or phone
 *  supplies a script computer, with its shell subject to the run's bash policy. */
async function portsOf(computer: RunComputer | undefined, mounted: boolean, replaced: boolean, shell: ShellPolicy, voiceWorkspace?: Workspace): Promise<{ readonly ports: Pick<Hands, "computer">; readonly kinds: readonly CapabilityKind[]; readonly groups: readonly string[]; readonly script?: ScriptComputer }> {
  if (computer?.kind === "embedded") {
    const voices = voiceWorkspace && deviceOffer(computer).voice ? enableFalVoices(voiceWorkspace) : undefined;
    // Only a plain name. Give the device neither file access nor a path,
    // and read one byte over the WAV limit so a larger input can never become a valid truncated one.
    const readVoice = async (file: string, signal?: AbortSignal): Promise<Uint8Array> => {
      if (!voiceWorkspace || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}\.wav$/.test(file)) throw new Error("Expected a WAV input");
      signal?.throwIfAborted();
      // A run can take a direct upload or one under input_files. Refuse an ambiguous name.
      const paths = [`inputs/${file}`, `inputs/input_files/${file}`];
      const entries = await Promise.all(paths.map((path) => voiceWorkspace.stat(path)));
      const generated = voices?.read(file);
      if (generated) {
        if (entries.some(Boolean)) throw new Error("Ambiguous voice file");
        return generated;
      }
      const index = entries.findIndex((entry) => entry?.kind === "file");
      if (index < 0 || entries.filter(Boolean).length !== 1) throw new Error("Expected one WAV input");
      signal?.throwIfAborted();
      const bytes = await voiceWorkspace.read(paths[index]!, { offset: 0, length: 66_001 });
      signal?.throwIfAborted();
      return bytes;
    };
    const surface = createSurface(computer.computer.client, computer.hello, voiceWorkspace ? { readVoice } : {});
    return { ports: { computer: portOf(surface) }, kinds: [computer.kind], groups: surface.card.groups };
  }
  if (computer?.kind !== "desktop" && computer?.kind !== "phone") return { ports: {}, kinds: [], groups: [] };
  // A desktop that mounts the run's folder starts its shell's programs there, as bash does, not in the computer's home.
  const surface = createSurface(computer.computer.client, computer.hello, mounted ? { cwd: COMPUTER_ROOT } : {});
  const programs = noPrograms(computer) ? ({ programs: false } as const) : {};
  // One that replaced an earlier claim's: its acts held to what it showed (computer-ports.ts replacedGuard).
  return { ports: { computer: portOf(surface, { replaced, shell, ...programs }) }, kinds: [computer.kind], groups: surface.card.groups, script: { card: surface.card, ...(noPrograms(computer) ? { exec: false as const } : {}), ...(mounted ? {} : { apart: true as const }) } };
}

/** The run's scratch in its own folder: bash's TMPDIR. */
export const TMP_DIR = ".agentrun/tmp";

/** Why a run's tool may not write under AGENTS_DIR: the refusal's words after its code, wherever a writer says them
 *  (workspaceErrorWords: web_save, the MCP's filing). */
const AGENTS_WORDS = `${AGENTS_DIR}/ holds the agent's own skills, which a run's tools never write; put the file anywhere else in the run's folder`;
/** What a run's file tool is told when it would write under AGENTS_DIR. */
const AGENTS_REFUSED = `refused: ${AGENTS_WORDS}`;

/** `workspace` with every write, append, make and remove under AGENTS_DIR refused in words: what every writer a run
 *  steers writes through (read, write and edit, the kernel's hands, and the host tools' and the MCP's filing: RunHands'
 *  `workspace` and `filed`), so none of them changes a skill. Its attach is shut the same way. A link on the way is
 *  already refused by the Workspace itself; the run's shell is not held by this.
 *
 *  With the claim's `skills` (layOwnSkills'), every read under .agents/skills/ (read, stat, list, grep: pi's read and
 *  edit, the hands) is answered from them, never from the folder, which the run's computer can rewrite mid-claim
 *  (revision-skills.ts readingSkills). Without them (a project's settlement, which reads no skill), reads are the
 *  folder's. `at`: the folder's name to the model, where a relative path of its is another folder's. */
export function agentsShut(workspace: Workspace, skills?: SkillTexts, at: string | undefined = workspace.at): Workspace {
  const refused = (path: string): Promise<never> => Promise.reject(new WorkspaceError("REFUSED", AGENTS_REFUSED, { path, words: AGENTS_WORDS }));
  const writeNew = workspace.writeNew?.bind(workspace);
  const syncStore = workspace.syncStore?.bind(workspace);
  const reads: Pick<Workspace, "read" | "stat" | "list" | "grep"> = skills ? readingSkills(workspace, skills) : workspace;
  return narrowing({
    read: (path, range) => reads.read(path, range),
    write: (path, data) => (underAgents(path) ? refused(path) : workspace.write(path, data)),
    ...(writeNew ? { writeNew: (path: string, data: Uint8Array | string) => (underAgents(path) ? refused(path) : writeNew(path, data)) } : {}),
    append: (path, data) => (underAgents(path) ? refused(path) : workspace.append(path, data)),
    stat: (path) => reads.stat(path),
    list: (dir) => reads.list(dir),
    mkdir: (dir) => (underAgents(dir) ? refused(dir) : workspace.mkdir(dir)),
    grep: (pattern, options) => reads.grep(pattern, options),
    remove: (path, options) => (underAgents(path) ? refused(path) : workspace.remove(path, options)),
    exec: (argv, options) => workspace.exec(argv, options),
    process: workspace.process,
    mountSpec: () => workspace.mountSpec(),
    attach: async (computer, check) => agentsShut(await workspace.attach(computer, check), skills),
    ...(syncStore ? { syncStore } : {}),
    ...(at === undefined ? {} : { at }),
  }, workspace);
}

/** What of a run's hands runs a program. */
const commandsOf = ({ exec, processes }: Hands): Pick<Hands, "exec" | "processes"> => ({ exec, ...(processes ? { processes } : {}) });

/** What runHands binds for a run. */
export type RunHands = {
  /** The run's Workspace: attached to the computer when there is one, its writes under .agents/ refused (agentsShut). On
   *  a machine's own disk, the folder the agent works in: the owner's, its .agents/ too, so none of it is shut. */
  readonly workspace: Workspace;
  /** Where the run's host tools and its MCP file (web_save, the browser's evidence and save_as, monid's and the MCP's
   *  filed answers), its writes under .agents/ refused (agentsShut): in Mode 2 `workspace` (through the computer once it
   *  mounts the folder, which holds the disk's write delegation while it does), in Mode 1 the run's folder on this
   *  machine itself. On a machine's own disk, the folder of the run's own files there. */
  readonly filed: Workspace;
  readonly hands: Hands;
  /** Where the run's shell is: the registry's ShellPlace (shellPlaceOf). "none": no bash family at all. */
  readonly shell: ShellPlace;
  /** readAnywhereInComputer is installed for this mount, independently of shell access. */
  readonly computerImages: boolean;
  /** The computer's kinds whose tools the run gets, past files and a shell. */
  readonly kinds: readonly CapabilityKind[];
  /** What the computer offers (its groups): which of the computer's tools are listed to the model. */
  readonly groups: readonly string[];
  readonly maxExecS: number;
  /** The name the model knows the run's folder by: /workspace in a computer, the folder's own path otherwise. */
  readonly cwd: string;
  /** Every absolute name of the run's folder a text may hold: cwd, its path here, the aliases given. */
  readonly names: readonly string[];
  /** The run works on a machine's own disk, in these two folders: `names` are the first's, on the machine alone. */
  readonly machine?: MachineFolders;
  /** The run works on its agent's one folder, and these are its files' names in its computer (run-places.ts): `cwd` is
   *  the agent's folder, and the run's Workspace the run's own inside it. Absent: the run's folder is the one there is. */
  readonly places?: RunPlaces;
  /** The registry's host executors: pi's read, write and edit, and pi's bash as bash's own run where the run has a shell
   *  (none where it is "none", so nothing can run a command on this server). */
  readonly executors: { readonly read: PiExecutor; readonly write: PiExecutor; readonly edit: PiExecutor; readonly bash?: PiExecutor };
  /** A desktop's or a phone's surface, as its agent's setting says it (AgentComputer); absent, every tool listed. */
  readonly surface?: AgentComputer["surface"];
  /** A desktop's or a phone's computer as a codemode script gets it bound; none for any other computer. */
  readonly computer?: ScriptComputer;
  /** A desktop or a phone the run's folder is not mounted in: its own disk holds none of the run's files. */
  readonly apart?: "desktop" | "phone";
  /** The run's end, after its background processes are ended and before the computer is let go: bash's full outputs
   *  and its TMPDIR swept, through the computer when it mounts the folder. `holds` is asked before each remove and before
   *  any fallback to the run's own folder; the sweep stops at the first answer that is not true (a claim lost while a
   *  remove waited out the lease). */
  sweep(holds: () => Promise<boolean>): Promise<void>;
  /** The run's end begins: from here no call of its computer is cut by the claim's signal (claimCut), one in flight
   *  included; each is cut by `cut` instead (the end's own, RunTools' endCut), so ending its background processes and
   *  the sweep on a daemon that never answers end then, and the claim's release after them lands in the close's window.
   *  With no `cut`, none is cut. Once `givenUp` aborts, none is made at all (claimCutClient). */
  ending(cut?: AbortSignal, givenUp?: AbortSignal): void;
  /** What the run's end found of a call the computer did not answer, and whether one is still out (computer-calls.ts
   *  claimCutClient). Absent: it asks through no such client, as on a machine's own disk. */
  unanswered?(): Unanswered | undefined;
  waiting?(): boolean;
};

/** The run's hands and host executors on `workspace`, attached to `computer` when its kind and provider mount the folder,
 *  with its kind's ports. `aliases`: other absolute names of the run's folder a tool call may give (the harness's
 *  scratch folder), taken as the folder. `hold`: a person's hold on the computer (its take-over), given a desktop's or a
 *  phone's ports and answering them wrapped, so a call made while the person holds it waits, and an action then is
 *  refused; never the shell's, the files' or a browser's (its take-over is pi-browser's own). `replaced`: the computer
 *  replaced an earlier claim's (ClaimComputer.replaced), so a desktop's or a phone's act is held to what it showed.
 *  `skills`: the claim's skill files (layOwnSkills'), from which the run's reads under .agents/skills/ are answered
 *  (agentsShut). `mark`: the run's step marks (step-marks.ts), told the attach and the scratch folder's make.
 *  `agentless`: the run is a computer held with no agent (run-launch.ts hold.agent false), whatever its kind: no shell, and
 *  nothing of the run's (its scratch folder) made or swept in its folder. On a machine's own disk: handsOnMachine. */
export async function runHands(workspace: Workspace, claimed: RunComputer | undefined, options: { readonly commandSeconds?: number; readonly mode: 1 | 2; readonly noExec: string | undefined; readonly context: Context; readonly aliases?: readonly string[]; readonly hold?: RunHold; readonly bashPolicy?: string; readonly replaced?: boolean; readonly signal?: AbortSignal; readonly stopped?: AbortSignal; readonly skills?: SkillTexts; readonly mark?: StepMarks; readonly agentless?: boolean; readonly commandEnv?: CommandEnv; /** The computer's size, asked as each command starts (ClaimComputer.size). */ readonly size?: () => Promise<Json | null>; readonly places?: RunPlaces }): Promise<RunHands> {
  if (onMachine(claimed)) return handsOnMachine(claimed, options);
  // The folder's own path on this machine, Mode 1's bind. A Mode 2 folder (Archil) has none, and asking its mount would
  // mint the run's mount credential: only a computer that mounts the folder asks it (attach, below).
  const spec = options.mode === 1 ? await workspace.mountSpec() : undefined;
  const bound = spec?.kind === "bind" ? spec.path : undefined;
  // The folder is mounted by what the computer is (mountedIn); the computer as its agent may use it: one with exec off
  // has no group that runs a program, so the run has no shell at all (no bash family, not even Archil's exec) and no
  // background processes, mounted or not.
  // Its calls (the attach, the scratch folder made below, every tool's) are cut by the claim's signal until its end
  // (claimCut).
  const cut = claimCut(claimed, options.signal);
  const computer = agentsOwn(cut.computer);
  const mounted = mountedIn(cut.computer);
  // A run on its agent's one folder starts in that one, its own files apart from it.
  const places = placesIn(options.places, mounted);
  // What this folder is on this machine: what the computer binds, or, where none binds its agent's folder, the run's own in it.
  const here = bound !== undefined && options.places && !places ? join(bound, relative(options.places.root, options.places.run)) : bound;
  // A computer held with no agent, of any kind (and a sandbox that holds no run's folder, which only such a one is): the
  // run gets no shell, and nothing of the run's (its scratch folder) is written in its folder.
  const folderless = options.agentless === true || (cut.computer?.kind === "sandbox" && mounted === undefined);
  const shell = noPrograms(computer) || folderless ? "none" : shellPlaceOf(mounted !== undefined, options.mode, options.noExec);
  // A sandbox made at the run's first call of it is attached then (lazyAttached); any other now.
  // Its calls are cut by the run's own cut (above) until its end, so making it lets go of nothing.
  const lazy = cut.computer?.kind === "sandbox" && cut.computer.lazy && mounted ? await lazyAttached(workspace, () => ({ mounted, release: () => {} }), cut.computer.lazy, true, options.mark, placesIn(options.places, mounted)) : undefined;
  // The attach (its mount's read-back) and the scratch folder's make, each a step mark (step-marks.ts) where one is given:
  // a lazy sandbox's at its start (lazyAttached).
  let at = stepNow();
  const attached = lazy ? lazy.made : mounted === undefined ? workspace : await workspace.attach(askedBy(mounted.computer, "hands"), mounted.check);
  if (mounted !== undefined && !lazy) options.mark?.("computer.attach", at);
  // The folder's name: /workspace in a computer (and on Archil's exec, which has no path of this machine), its own path here.
  const cwd = places?.cwd ?? (mounted === undefined && here !== undefined ? here : COMPUTER_ROOT);
  const names = [cwd, ...(here !== undefined && here !== cwd ? [here] : []), ...(options.aliases ?? [])];
  const maxExecS = mounted === undefined && options.mode === 2 ? ARCHIL_MAX_EXEC_S : MAX_EXEC_S;
  if (!lazy && !folderless) {
    at = stepNow();
    await attached.mkdir(TMP_DIR);
    options.mark?.(mounted === undefined ? "workspace.scratch" : "computer.scratch", at);
  }
  // Under a bash policy (an agent's tool_settings.bash.policy), what the policy adds: git's config locked down.
  const tmpdir = `${places?.run ?? cwd}/${TMP_DIR}`;
  const env = { ...shellEnv({ tmpdir, ...(mounted === undefined ? { home: cwd } : {}) }), ...(places ? placesEnv(places) : {}), ...policyEnv(options.bashPolicy) };
  // The folder's other names, on a computer that mounts it: a shell command that takes one in full finds the folder there,
  // as a file tool given one does.
  // With the computer's size, ahead of them, the line that sets its thread count (computer-size.ts). The folder's
  // commands run in the computer only where it mounts the folder.
  const size = mounted === undefined ? undefined : options.size;
  const link = mounted === undefined ? "" : `${size ? THREADS_LINE : ""}${(options.aliases ?? []).map((alias) => linkScript(alias, cwd)).join("")}`;
  // And a prelude: git run only where it holds the whole lock-down (policyPrelude).
  const prelude = `${link}${policyPrelude(options.bashPolicy)}`;
  // Each command's own additions, asked as it starts (a run's GitHub token from its operator, runner/operator-github.ts):
  // none under a bash policy, whose git has no transport at all (protocol.allow never), so a stricter policy stays strict.
  const commandEnv = options.bashPolicy === undefined ? options.commandEnv : undefined;
  const perCommand = commandEnv ? { commandEnv } : {};
  // A command that runs at the disk (Archil's exec) gets no 1Password token: that goes to a computer's commands alone.
  const folderEnv = mounted === undefined && options.mode === 2 ? withoutRunToken(commandEnv) : commandEnv;
  const sized = size ? sizedCommandEnv(size, folderEnv) : folderEnv;
  const perFolderCommand = sized ? { commandEnv: sized } : {};
  // And on Archil's serverless exec, no network for the shell's commands.
  const network = options.bashPolicy !== undefined && mounted === undefined && options.mode === 2 ? { network: "deny" as const } : {};
  // What the run's tools write through: never under .agents/, and read there from the claim's skills (agentsShut).
  const tooled = agentsShut(attached, options.skills, places?.run);
  // What the computer mounts around the run's folder: its shell and its file tools work there.
  const around = places && attached.around;
  const fileEnv = piEnv(around?.root ?? tooled, { cwd, aliases: names.slice(1), ...(places ? { places, files: { workspace: tooled, at: places.run } } : {}), env, defaultTimeoutS: maxExecS, ...(prelude ? { prelude } : {}), ...network, ...perFolderCommand });
  const tools = Object.fromEntries([...fileTools(), bashTool()].map((tool) => [tool.name, tool]));
  const read = mounted === undefined ? tools.read! : readAnywhereInComputer(tools.read!, attached, places ? [places.root, ...(options.aliases ?? [])] : names, env);
  const executor = (tool: typeof read) => piExecutor(tool, fileEnv, options.context);
  const shellOptions = (at: Workspace) => ({ commandSeconds: options.commandSeconds, maxExecS, env, ...(prelude ? { prelude } : {}), ...(link ? { link } : {}), ...network, ...perFolderCommand, ...(mounted === undefined || shell === "none" ? {} : { processes: at.process, ...(places ? { placesEnv: { TMPDIR: tmpdir, ...placesEnv(places) } } : {}) }) });
  // Mode 1's filing goes to the run's folder here, never through the computer's mount of it. Filing makes no sandbox:
  // the run's folder itself until one is made (lazyAttached's `following`).
  const filed = options.mode === 2 ? (lazy ? agentsShut(lazy.following, options.skills, places?.run) : tooled) : agentsShut(workspace, options.skills, places?.run);
  // The computer's own shell (a script's computer.shell and computer.processes) gets the policy's environment and prelude
  // too.
  const own = await portsOf(computer, mounted !== undefined, options.replaced === true, shellOf(cut.computer, { env: policyEnv(options.bashPolicy), prelude: `${mounted === undefined ? "" : (options.aliases ?? []).map((alias) => linkScript(alias, cwd)).join("")}${policyPrelude(options.bashPolicy)}`, ...perCommand }, options.size), folderless ? undefined : filed);
  const { ports, kinds, groups, script } = options.hold !== undefined && own.ports.computer ? { ...own, ports: options.hold(own.ports) } : own;
  return {
    workspace: tooled,
    filed,
    // The computer's processes, for the five background tools: the attached Workspace's own; none when the folder is not
    // attached, or the run has no shell. The kind's ports beside them.
    // The files are the run's own; a command and a program start where the agent works.
    hands: { ...handsOf(tooled, shellOptions(attached)), ...(around ? { ...commandsOf(handsOf(around.cwd, shellOptions(around.cwd))), filesAt: places!.run } : {}), ...ports },
    shell,
    computerImages: mounted !== undefined,
    kinds,
    groups,
    maxExecS,
    cwd,
    names,
    ...(places ? { places } : {}),
    executors: { read: executor(read), write: executor(tools.write!), edit: executor(tools.edit!), ...(shell === "none" ? {} : { bash: executor(tools.bash!) }) },
    // A paired device has just the Wasm action. The harness lists it directly only when no host Code Mode is available.
    ...(computer?.kind === "embedded" ? { surface: "code" as const }
      : (computer?.kind === "desktop" || computer?.kind === "phone") && computer.surface ? { surface: computer.surface } : {}),
    ...(script ? { computer: script } : {}),
    ...((computer?.kind === "desktop" || computer?.kind === "phone") && mounted === undefined ? { apart: computer.kind } : {}),
    ending: cut.release,
    unanswered: cut.unanswered,
    waiting: cut.waiting,
    async sweep(holds) {
      // Through the Workspace the run wrote them through: the computer's when it mounts the folder, since on Archil the
      // run's own Workspace is the disk's file API, which the mount's write delegation refuses until the computer's
      // release. A computer that no longer answers leaves a Mode 1 folder to the run's own Workspace (a folder of this
      // machine, which no delegation holds); a Mode 2 one keeps its scratch, said by the release's log.
      // The claim is asked again before each delete: a remove on a computer that stopped answering waits out the end's
      // cut, not the claim's signal, and the run's folder may be a later claim's by its end. A sandbox never made wrote
      // neither, nor did a sandbox that holds no run's folder.
      if (folderless || (lazy && !(await lazy.isMade()))) return;
      for (const dir of [OUTPUT_DIR, TMP_DIR]) {
        if (!(await holds())) return;
        try {
          await attached.remove(dir, { recursive: true, force: true });
        } catch (error) {
          if (mounted === undefined || options.mode === 2) throw error;
          if (!(await holds())) return;
          await workspace.remove(dir, { recursive: true, force: true });
        }
      }
    },
  };
}

/** The script shell's policy with the computer's size: its commands run in the computer whether or not it mounts the
 *  run's folder. A Windows computer's shell is no POSIX one, so it gets the variables alone. */
function shellOf(computer: RunComputer | undefined, shell: ShellPolicy, size: (() => Promise<Json | null>) | undefined): ShellPolicy {
  if (!size) return shell;
  const posix = !(computer !== undefined && "hello" in computer && computer.hello.os === "windows");
  return { ...shell, commandEnv: sizedCommandEnv(size, shell.commandEnv), ...(posix ? { prelude: `${THREADS_LINE}${shell.prelude}` } : {}) };
}

/** The run's own files on a machine's own disk, every call of them cut by `signal`: the machine may never answer one, and
 *  no call has a bound of its own. */
const runsOwn = (claimed: MachineSandbox, signal: AbortSignal | undefined): Workspace =>
  machineDisk((claimCut(claimed, signal).computer as MachineSandbox).computer, claimed.machine).files;

/** The run's hands on a machine's own disk (machine-disk.ts), as runHands gives them: read, write, edit and bash in the
 *  machine's folder, background programs started there, and the run's own files (bash's TMPDIR and long outputs, the
 *  background logs, the skills, what is filed) in the other. It takes no Workspace of this server's, so no tool can reach
 *  one. The run's skills are read and shut in the folder of its own files; the .agents/ of the folder it works in is its
 *  owner's. Never for a computer held with no agent, which has no use for either folder. */
async function handsOnMachine(claimed: MachineSandbox, options: { readonly commandSeconds?: number; readonly context: Context; readonly bashPolicy?: string; readonly signal?: AbortSignal; readonly stopped?: AbortSignal; readonly skills?: SkillTexts; readonly mark?: StepMarks; readonly agentless?: boolean; readonly commandEnv?: CommandEnv }): Promise<RunHands> {
  if (options.agentless) throw new WorkspaceError("REFUSED", "a computer held with no agent does not work on a machine's own disk");
  const { machine } = claimed;
  const cut = claimCut(claimed, options.signal);
  const { folder, files } = machineDisk((cut.computer as MachineSandbox).computer, machine);
  const at = stepNow();
  await runsOwn(claimed, options.stopped ?? options.signal).mkdir(TMP_DIR);
  options.mark?.("computer.scratch", at);
  const env = { ...shellEnv({ tmpdir: `${machine.files}/${TMP_DIR}` }), ...policyEnv(options.bashPolicy) };
  const prelude = policyPrelude(options.bashPolicy);
  // As on any computer: none under a bash policy (runHands).
  const commandEnv = options.bashPolicy === undefined ? options.commandEnv : undefined;
  const shell = { maxExecS: MAX_EXEC_S, env, ...(prelude ? { prelude } : {}), ...(commandEnv ? { commandEnv } : {}) };
  const filed = agentsShut(files, options.skills);
  const fileEnv = piEnv(folder, { cwd: machine.folder, files: { workspace: filed, at: machine.files }, env, defaultTimeoutS: MAX_EXEC_S, ...(prelude ? { prelude } : {}), ...(commandEnv ? { commandEnv } : {}) });
  const tools = Object.fromEntries([...fileTools(), bashTool()].map((tool) => [tool.name, tool]));
  const executor = (tool: NonNullable<typeof tools[string]>) => piExecutor(tool, fileEnv, options.context);
  // The kernel's files are the run's own (its background logs); its shell and its programs start where the agent works.
  const { exec, processes } = handsOf(folder, { ...shell, commandSeconds: options.commandSeconds, processes: folder.process, own: ownCommands(machine.files) });
  return {
    workspace: folder,
    filed,
    hands: { ...handsOf(filed, shell), exec, processes: processes!, filesAt: machine.files },
    shell: "computer",
    computerImages: true,
    kinds: [],
    groups: [],
    maxExecS: MAX_EXEC_S,
    cwd: machine.folder,
    names: [machine.folder],
    machine,
    executors: { read: executor(readAnywhereInComputer(tools.read!, folder, [machine.folder, machine.files], env)), write: executor(tools.write!), edit: executor(tools.edit!), bash: executor(tools.bash!) },
    ending: cut.release,
    // Its background commands run on there past the run's turn, on the TMPDIR a sweep would take from them (RunTools.end).
    sweep: async () => {},
  };
}

/** A tool as the kernel's registry lists it: what bindTools reads of its ToolDef. */
export type RegistryDef = { readonly name: string; readonly description: string; readonly parameters: object; readonly replaySafe: boolean };
/** The kernel's registry, as bindTools calls it (run-adapters kernel/registry Registry). */
export type RunRegistry = {
  list(): readonly RegistryDef[];
  invoke(name: string, args: unknown, call: PiCall & { readonly hands: Hands }): Promise<PiAnswer>;
};
/** One call's answer, kept by its call id for the run's timeline (an adapter's tool_end carries none). */
export type ToolResults = Map<string, { text: string; isError: boolean }>;

/** Only the loop knows when a person's stop cut a command and which values its output must cover. */
export type WorkspaceCall = Parameters<HostTool["call"]>[1] & {
  stoppedOutput?(text: string): string;
};

/** The tools whose answer is pi's own words about a path (`Successfully wrote to <path>`), never a file's text. */
const SAYS_PATH: ReadonlySet<string> = new Set(["write", "edit"]);

/** Whether a call of tool `name` with `args` writes a file on the computer: computer_op's files.write, the one op of the
 *  surface's files group that makes or changes a file (files.read, files.list and files.stat change none). */
const writesOnComputer = (name: string, args: unknown): boolean => name === COMPUTER_OP_TOOL && (args as { readonly op?: unknown } | null | undefined)?.op === "files.write";

/**
 * `registry`'s tools that `names` names, in that order, bound to `run`: each as the kernel's HostTool, which an adapter's
 * session takes. The run's gate decided the call before its intent (the adapter loop's). The registry runs it on the
 * run's hands, and its answer is the text a model reads (executors.ts answerText): the output, the failure's words, the
 * diagnostics; in a failure, a write's or an edit's answer a path in the run's folder is named relative to it. A
 * failure the registry throws is the answer's text. `results` keeps each answer by its call id. computer_op, and under
 * the agent's surface "code" a desktop's or a phone's step tools, are deferred: bound for a script's nested calls
 * (codemode's `computer` and `tools.<name>`), never listed to the model (scriptsOnly). Unless `writes` (the run's gate
 * lets it write a file: RunGate.writeBar, read by the spec), computer_screenshot offers no save_as, which the gate would
 * refuse; computer_op offers none of the ops in `opsRefused` (the gate refuses them whatever their arguments:
 * RunGate.opsRefused). On a desktop or a phone the run's folder is not mounted in (`apart`), computer_op's files.write
 * answers that the file is on the computer's own disk, not in the run's files, and what the run should do instead,
 * by `writes` (own-disk.ts ownDiskWords): the file stays where it went.
 */
export function bindTools(run: RunHands, registry: RunRegistry, names: readonly string[], options: { readonly commandSeconds?: number; readonly results?: ToolResults; readonly writes?: boolean; readonly opsRefused?: readonly string[] } = {}): HostTool[] {
  const defs = new Map(registry.list().map((def) => [def.name, def] as const));
  // A folder of another machine has no real path here.
  const works = [...new Set(run.names.flatMap((name) => (run.machine ? [name] : [name, realOf(name)])))];
  return names.flatMap((name): HostTool[] => {
    const listed = defs.get(name);
    if (!listed) return [];
    const def = name === "computer_screenshot" && options.writes !== true ? unsavedScreenshot(listed) : name === COMPUTER_OP_TOOL && options.opsRefused?.length ? withoutOps(listed, options.opsRefused) : listed;
    const seconds = name === "bash_background" ? options.commandSeconds : undefined;
    return [{
      name: def.name,
      description: seconds ? def.description.replace(", or the run ends, which ends it.", ".") + " " + commandDescription(seconds) : def.description,
      inputSchema: def.parameters as Record<string, unknown>,
      replay: def.replaySafe ? "safe" : "never",
      ...(COMPUTER_BINDINGS.has(name) && scriptsOnly(name, run.surface) ? { deferred: true as const } : {}),
      async call(args, { callId, signal, model, output, stoppedOutput }: WorkspaceCall) {
        let given: PiAnswer;
        let interrupted = "";
        try {
          // The calling model and the call's output stream, as the session gave them: pi's read sizes an image by the
          // model, and a running tool's output reaches the run's live view.
          given = await registry.invoke(name, args, {
            hands: run.hands, signal, ...(model !== undefined ? { model } : {}), ...(output ? { output } : {}),
            ...(stoppedOutput ? { abortedOutput: (text: string) => { interrupted = text; } } : {}),
          });
        } catch (error) {
          // answerText supplies the blank line before the error, including the last line's terminator.
          const text = interrupted && stoppedOutput ? stoppedOutput(interrupted).replace(/\r?\n$/, "") : "";
          given = { text, isError: true, error: (error as Error)?.message ?? String(error) };
        }
        const raw = answerText(given);
        const said = seconds && raw.startsWith("Started background process ")
          ? raw.replace(" It is ended when this run ends: say so to a person who expects it to stay.", "") + " A command that may outlive its turn starts without the run's own sign-ins."
          : raw;
        // A failure is an answer with its words in `error` (the kernel's answerOf sets no isError): an error either way.
        const isError = given.isError === true || given.error !== undefined;
        const text = isError || SAYS_PATH.has(name) ? workspaceRelative(said, works) : said;
        // A file written on a desktop or a phone the run's folder is not mounted in is on its own disk: its answer says
        // so, and what the run should do instead (own-disk.ts), as the run's files note does.
        const answer = { text: run.apart && !isError && writesOnComputer(name, args) ? ownDiskWords({ kind: run.apart, said: text, screenshot: defs.has("computer_screenshot"), writes: options.writes === true }) : text, isError };
        options.results?.set(callId, answer);
        // A computer tool's value beside its words: what a script's nested call reads (Codex's code mode), and an MCP
        // client's structuredContent.
        return { ...answer, ...(!isError && given.endsRead?.length ? { endsRead: given.endsRead } : {}), ...(given.images?.length ? { images: given.images } : {}), ...(given.structured !== undefined && !isError ? { structured: given.structured } : {}), ...(given.hunks && !isError ? { hunks: given.hunks } : {}) };
      },
    }];
  });
}

/** A run's tools: what E2's harness start calls runTools for. */
export type RunTools = {
  /** The run's Workspace: attached to the computer when there is one, its writes under .agents/ refused (agentsShut). */
  readonly workspace: Workspace;
  /** Where the run's host tools and its MCP file (RunHands' filed): the one Workspace every spec hands them. */
  readonly filed: Workspace;
  /** The run's registry: the kernel's definitions, words and limits, over this run's hands and executors. */
  readonly registry: Registry;
  readonly hands: Hands;
  /** Where the run's shell is (runHands' shell): its gate reads its defaults by it (tool-gate.ts defaultPermission). */
  readonly shell: ShellPlace;
  /** readAnywhereInComputer is installed for this mount, independently of shell access. */
  readonly computerImages: boolean;
  /** The name the model knows the run's folder by (runHands' cwd): /workspace in a computer, the folder's own path otherwise. */
  readonly cwd: string;
  /** Every absolute name of the run's folder its file tools take (runHands' names: cwd, its path here, each alias): its
   *  gate holds a filed folder by each (tool-gate.ts filedRefusal). On a machine's own disk, the folder of the run's own
   *  files, where what is filed is. */
  readonly names: readonly string[];
  /** The run works on a machine's own disk, in these two folders of it. */
  readonly machine?: MachineFolders;
  /** The run works on its agent's one folder, and these are its files' names in its computer (RunHands.places). */
  readonly places?: RunPlaces;
  /** Tools added at claim time from the computer's groups (withKindTools). A desktop or phone brings its
   *  surface tools. A programmable device brings computer_wasm_run for Code Mode. A browser has a separate
   *  binding. A sandbox or a run without a computer adds none. */
  readonly kindTools: readonly string[];
  /** A desktop's or a phone's computer as a codemode script gets it bound: the run's spec hands it to the session's
   *  codemode (adapter-loop.ts AdapterRunSpec.computer). None for any other computer. */
  readonly computer?: ScriptComputer;
  /** A desktop or a phone the run's folder is not mounted in, and whether the run has computer_screenshot (whose save_as
   *  saves into the run's files): what the model is told once (computer-deps.ts computerFilesNote). None for any other. */
  readonly apart?: { readonly kind: "desktop" | "phone"; readonly screenshot: boolean };
  /** The registry's tools `names` names (on Archil, read brings grep too), as the kernel's HostTool an adapter's
   *  session takes, each call through the run's gate decided before its intent, each answer kept in `results`;
   *  `writes`, the gate lets the run write a file, so
   *  computer_screenshot offers save_as; `opsRefused`, the ops computer_op leaves out (bindTools). */
  hostTools(names: readonly string[], options?: { readonly results?: ToolResults; readonly writes?: boolean; readonly opsRefused?: readonly string[] }): HostTool[];
  /** The run's background processes ended as `end` ends them, asked before its last save of a copied folder
   *  (runner/final-sync.ts), its calls still cut by the claim's signal. None on a machine's own disk. */
  endPrograms(): Promise<void>;
  /** The run's end, before the computer is let go: its background processes ended (TERM, then KILL 3 s later; none with
   *  no computer), then bash's full outputs and TMPDIR swept, only where `sweep`, asked once they are ended and again
   *  before each delete, answers true that the claim still holds the run's folder (a lost claim's may be a later claim's by now). Not given, an answer
   *  other than true or a throw: nothing is swept. Its computer calls are cut by the end's cut (endCut). On a machine's
   *  own disk nothing is asked of the machine: its background processes run on, until its next holder ends them. `cut`:
   *  the caller's own cut of the end's calls, beside endCut. `givenUp`: aborted once the caller no longer waits for the
   *  end, it cuts them too, and no call is made for the end after that. */
  end(options?: { readonly sweep?: () => boolean | Promise<boolean>; readonly cut?: AbortSignal; readonly givenUp?: AbortSignal }): Promise<void>;
  /** RunHands.unanswered and waiting, of the end's calls. */
  unanswered?(): Unanswered | undefined;
  waiting?(): boolean;
  /** Strict checkpoint stop: cleanup errors or any still-running tracked process refuse publication. Its scratch is swept
   *  as at the end: only where `sweep`, asked once the processes are ended, answers true (a claim lost during their end
   *  may share the run's folder with a later claim). Not given, an answer other than true or a throw: nothing is swept. */
  settleProject(options?: { readonly sweep?: () => boolean | Promise<boolean> }): Promise<readonly string[]>;
  /** How many running background commands were ended with this run so far, each once (in `settleProject`, `endPrograms`
   *  and `end`). */
  backgroundEnded(): number;
};

/** Whether a sweep's `sweep` (RunTools.end, settleProject) answers true, asked now, once the run's background processes
 *  are ended: not given, an answer other than true or a throw is false, and nothing is swept. */
async function stillSaid(sweep: (() => boolean | Promise<boolean>) | undefined): Promise<boolean> {
  if (sweep === undefined) return false;
  return (await Promise.resolve().then(sweep).catch(() => false)) === true;
}

/**
 * A run's tools on `workspace`, attached to `computer` when its kind has files and exec and its provider mounts the
 * folder (RunComputer). `computer.check` is the mount check attach runs (attach.ts MountCheck: `{ readBackOf, epoch }`),
 * which the caller builds with the claim's epoch, so a read-back under another epoch is refused. `options.mode`: 1, or 2
 * (the run's folder on Archil); `options.aliases`: other absolute names of the run's folder a tool call may give (the
 * harness's scratch folder). The tools' definitions, words and limits come only from the kernel's registry; this binds
 * their executors to the run. A browser computer brings none of the registry's: the run's browser tool (tools.ts,
 * pi-browser's durable extension) drives it.
 */
export async function runTools(workspace: Workspace, computer: RunComputer | undefined, options: { readonly commandSeconds?: number; readonly mode: 1 | 2; readonly noExec: string | undefined; readonly context: Context; readonly aliases?: readonly string[]; readonly hold?: RunHold; readonly bashPolicy?: string; /** The computer replaced an earlier claim's (runHands). */ readonly replaced?: boolean; /** Each shell command's environment, asked as it starts (runHands; runner/operator-github.ts). */ readonly commandEnv?: CommandEnv; /** The claim's signal: the computer's calls are cut by it (runHands, claimCut). */ readonly signal?: AbortSignal; /** The same, aborted by a person's stop too (AdapterRun.stopped): cuts what is made on a machine's own disk here (handsOnMachine). */ readonly stopped?: AbortSignal; /** The end's cut, made as the end begins: its computer calls are cut by it (RunHands.ending; AdapterRun.endCut). */ readonly endCut?: () => AbortSignal; /** The claim's skill files: reads under .agents/skills/ are answered from them (runHands). */ readonly skills?: SkillTexts; /** The run's step marks (runHands). */ readonly mark?: StepMarks; /** A computer held with no agent (runHands). */ readonly agentless?: boolean; /** The computer's size (runHands). */ readonly size?: () => Promise<Json | null>; /** The run works on its agent's one folder: where its files are in a computer that mounts it (run-places.ts). */ readonly places?: RunPlaces }): Promise<RunTools> {
  const seconds = options.commandSeconds;
  const run = await runHands(workspace, computer, options);
  // grep searches the run's folder on its disk, so a run that works in another folder has none: bash searches there.
  const grep = !mountedIn(computer)?.check.packed && run.machine === undefined && run.places === undefined && grepOn(options.mode, options.noExec, options.agentless);
  const registryOptions = {
    maxExecS: run.maxExecS, shell: run.shell, grep, kinds: run.kinds, groups: run.groups, executors: run.executors,
    ...(run.machine && { folders: { work: run.machine.folder, files: run.machine.files } }),
    ...(run.places && { folders: { work: run.places.cwd, files: run.places.run } }),
    ...(computer?.kind === "embedded" && { wasm: deviceOffer(computer) }),
  };
  const registry = createRegistry(registryOptions);
  const kindTools = registry.list().map((def) => def.name).filter((name) => COMPUTER_BINDINGS.has(name));
  const ended = new Set<string>();
  return {
    workspace: run.workspace,
    filed: run.filed,
    registry,
    hands: run.hands,
    shell: run.shell,
    computerImages: run.computerImages,
    cwd: run.cwd,
    names: run.machine ? [run.machine.files] : run.names,
    ...(run.machine ? { machine: run.machine } : {}),
    ...(run.places ? { places: run.places } : {}),
    kindTools,
    ...(run.computer ? { computer: run.computer } : {}),
    ...(run.apart ? { apart: { kind: run.apart, screenshot: kindTools.includes("computer_screenshot") } } : {}),
    hostTools(names, options) {
      const search = grep && names.includes("read") && !names.includes("grep");
      const granted = search ? [...names, "grep"] : names;
      return bindTools(run, createRegistry(registryOptions, granted), granted, { ...options, commandSeconds: seconds });
    },
    backgroundEnded: () => ended.size,
    async endPrograms() {
      if (!run.machine) await endBackground(run.hands, ended);
    },
    async settleProject(settleOptions) {
      const before = await run.hands.processes?.list() ?? [];
      await endBackground(run.hands, ended);
      if ((await run.hands.processes?.list() ?? []).some(process => process.running)) throw new Error("Project processes have not settled.");
      await run.sweep(() => stillSaid(settleOptions?.sweep));
      return before.filter(process => process.argv[3] === "agentrun-background" && /^[1-9][0-9]*$/.test(process.argv[4] ?? "")).map(process => `background/${process.argv[4]}/output.log`);
    },
    unanswered: () => run.unanswered?.(),
    waiting: () => run.waiting?.() === true,
    async end(endOptions) {
      // The end's own cut, and the caller's beside it (the step before a computer is let go gives up sooner).
      const cuts = [options.endCut?.(), endOptions?.cut, endOptions?.givenUp].filter((one) => one !== undefined);
      run.ending(cuts.length > 1 ? AbortSignal.any(cuts) : cuts[0], endOptions?.givenUp);
      if (run.machine) return;
      await endBackground(run.hands, ended);
      // Asked only now: a claim lost while its background processes were ending is seen.
      await run.sweep(() => stillSaid(endOptions?.sweep));
    },
  };
}

/** The names a run binds as host tools: what it was granted, then the tools its claimed computer brings by its kind
 *  (RunTools.kindTools), each once. Each goes through the run's one gate under its own settings key (a desktop's under
 *  `desktop`, a phone's under `phone`), so a deny or an ask on the kind holds them. */
export function withKindTools(granted: readonly string[], tools: Pick<RunTools, "kindTools">): readonly string[] {
  return [...new Set([...granted, ...tools.kindTools])];
}
