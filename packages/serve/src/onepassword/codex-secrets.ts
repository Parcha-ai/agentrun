// A Codex pane's keys (pane-secrets.ts) where its commands run. Codex runs every command in the sandbox: the model's
// through `codex exec-server` there, whose stdio the runner relays line by line (runner/codex-attach.ts
// bridgeConnection), and a person's own (a `!command`, a view's `command/exec`) through the session's front
// (runner/codex-front.ts `run`). Each gets what the pane's tool bridge gives the other CLIs' commands (pane-bridge.ts
// /exec): `agentrun-secret` found in the command (secret-command.ts secretExec), the keys it asks for in that one
// process's environment (one asked for as a file, `--files`, for the shell function to write) and the shell function
// before its script, a refusal printed in one line with nothing it asked run, and every value granted to the agent cut
// from what the command prints (screen-mask.ts byteMask), as `*`s of its length, before Codex, its model, its rollout or
// a person's TUI gets it.
//
// A run launched with `github: "operator"` (runner/operator-github.ts) gets its operator's GitHub token the same way the
// pane's tool bridge hands it to the other CLIs' commands: each command Codex starts and each command a person runs is
// handed the token's variables (GH_TOKEN, no prompts, git's credential helper as GIT_CONFIG_* entries) in that one
// process's environment, after any keys it asked for, and every token handed is cut from what any command prints, as the
// keys are. Nothing of it reaches Codex: the token is added to the frame on its way to exec-server, never to the frame
// Codex sent or to its own environment, and never to a file, an argv, $HOME or a git config. A refused command gets none.
// The pane gets no `github` under a bash policy (pane-loop.ts), so such a pane's commands get none either.
//
// Refuse a file that contains a held value. A patch can write its input back, so never substitute masked bytes.
import type { FrontRun } from "../runner/codex-front.js";
import type { PaneGithub } from "../runner/pane-bridge.js";
import type { Granted, PaneSecrets } from "./pane-secrets.js";
import { byteMask } from "./screen-mask.js";
import { SECRET_PROGRAM, secretAsk, secretExec, shellQuote } from "./secret-command.js";

/** The most chunks of one process's stream kept as they were cut, so a read answering chunks Codex was already sent
 *  answers them as sent. An older chunk read again is answered as `*`s. */
const KEPT = 4096;

/** How long a process's cut chunks are kept after it closes: Codex may still read them. */
const KEPT_MS = 60_000;

type Json = Record<string, unknown>;
const objectOf = (value: unknown): Json | undefined => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined);
const parse = (frame: string): Json | undefined => {
  try {
    return objectOf(JSON.parse(frame));
  } catch {
    return undefined;
  }
};

/** How long the relay waits for the pane's keys to answer a command's grant: every frame after it waits as long. */
export const GRANT_MS = 30_000;

/** Where a shell command's script is in `argv` (`<shell> -c <script>`: `bash -lc` where the sandbox's shell is bash,
 *  `/bin/sh -c` where it is sh, as a hosted box's is; after `env -u NAME …`, as the front runs a view's command that
 *  unsets variables), and whether its shell is bash; else undefined. */
function shellScript(argv: readonly string[]): { at: number; bash: boolean } | undefined {
  let at = 0;
  if (argv[0] === "env") for (at = 1; argv[at] === "-u" && at + 1 < argv.length; at += 2);
  const shell = /(^|\/)(bash|dash|sh)$/.exec(argv[at] ?? "")?.[2];
  return shell && argv.length === at + 3 && /^-[a-z]*c[a-z]*$/.test(argv[at + 1]!) ? { at: at + 2, bash: shell === "bash" } : undefined;
}

/** `argv` as it runs when it uses `agentrun-secret`: the shell function before its script, and the keys it asks for; or
 *  the one line it is refused with. Undefined: it does not use `agentrun-secret`. */
async function secretArgv(argv: readonly string[], secrets: PaneSecrets | undefined, signal?: AbortSignal): Promise<{ argv: string[]; env?: Record<string, string>; delivered?: Granted["delivered"] } | { refused: string } | undefined> {
  if (!secretAsk(argv.join(" "))) return undefined;
  const script = shellScript(argv);
  if (!script) return { refused: `${SECRET_PROGRAM}: it runs in a shell command (sh -c or bash -c), not as ${argv[0]}'s argument` };
  const asked = await secretExec(argv[script.at]!, secrets, signal);
  if (!asked || "refused" in asked) return asked;
  // The shell function is named agentrun-secret, a name sh (dash) takes for no function: the command runs under bash,
  // which every sandbox has (the pane's tool bridge runs its commands with it), and keeps its flags.
  const shell = script.at - 2;
  const run = argv.map((arg, i) => (i === script.at ? asked.prelude + arg : i === shell && !script.bash ? "/bin/bash" : arg));
  return { argv: run, ...(asked.env ? { env: asked.env } : {}), ...(asked.delivered ? { delivered: asked.delivered } : {}) };
}

/** The relay's two directions between Codex and its exec-server (runner/codex-attach.ts bridgeConnection). */
export type CodexRelay = {
  /** A frame from Codex, as it goes on to exec-server: a `process/start` whose command uses `agentrun-secret` is granted
   *  (the keys in its `env`, the shell function before its script) or refused (the process prints the refusal and ends
   *  2; nothing it asked runs); with the run's operator GitHub token, every `process/start` not refused gets the token's
   *  variables in its `env` too. The caller sends frames on in the order they came, each after the one before. */
  inbound(frame: string): Promise<string>;
  /** A frame from exec-server, as it goes on to Codex: each chunk of a process's output, in a `process/output` or a
   *  `process/read` answer, cut of every value granted to the agent and every operator token handed. */
  outbound(frame: string): string;
};

/** Every value a command's output is cut of: the keys granted to the agent, and the operator tokens handed. */
const shownOf = (secrets: PaneSecrets | undefined, github: PaneGithub | undefined) => (): string[] => [...(secrets?.shown() ?? []), ...(github?.shown() ?? [])];

/** `github`: the run's operator GitHub tokens (runner/operator-github.ts), for a run launched with `github: "operator"`;
 *  none, no command gets a token. */
export function codexRelay(secrets: PaneSecrets | undefined, grantMs = GRANT_MS, github?: PaneGithub): CodexRelay {
  const values = shownOf(secrets, github);
  const cutting = secrets !== undefined || github !== undefined;
  // The environment a command starts with: what Codex sent for it (exec-server's `env`, the variables it adds) and the keys
  // it was granted, then the operator token's variables after them, as the tool bridge orders them (pane-bridge.ts).
  const envOf = async (sent: unknown, granted?: Record<string, string>) => {
    const env = { ...(objectOf(sent) as Record<string, string> | undefined), ...granted };
    return github ? github.commandEnv(env) : env;
  };
  // Replies carry only the request ID. A file read has no process.
  const reads = new Map<string, string | null>();
  // A granted command's start, by its request ID, until exec-server answers it: put on the run's timeline as given when
  // the answer is a result (it started), never when it is an error or never comes.
  const starts = new Map<string, () => void>();
  // Each process's stream: its mask (a value split across chunks is caught in order) and its chunks as they were cut, by
  // seq, since exec-server sends each chunk twice (a notification, and in a read's answer).
  const streams = new Map<string, { mask: (chunk: Buffer) => Buffer; last: number; cut: Map<number, string> }>();
  const cut = (processId: string, stream: unknown, seq: unknown, chunk: string): string => {
    const key = `${processId}\0${String(stream)}`;
    let held = streams.get(key);
    if (!held) streams.set(key, (held = { mask: byteMask(values), last: -Infinity, cut: new Map() }));
    const bytes = Buffer.from(chunk, "base64");
    // No seq (not exec-server's frame): cut in the order it came, with nothing to answer again.
    if (typeof seq !== "number") return held.mask(bytes).toString("base64");
    const kept = held.cut.get(seq);
    if (kept !== undefined) return kept;
    // A chunk older than one already cut, its cut form no longer kept: all `*`s, since a value split across it and the
    // chunk before can't be found without that chunk.
    if (seq <= held.last) return Buffer.alloc(bytes.length, "*").toString("base64");
    held.last = seq;
    const out = held.mask(bytes).toString("base64");
    held.cut.set(seq, out);
    if (held.cut.size > KEPT) held.cut.delete(held.cut.keys().next().value!);
    return out;
  };
  const closed = (processId: string) => {
    setTimeout(() => {
      for (const key of streams.keys()) if (key.startsWith(`${processId}\0`)) streams.delete(key);
    }, KEPT_MS).unref();
  };
  return {
    async inbound(frame) {
      if (!frame.includes(SECRET_PROGRAM) && !(cutting && /"(process|fs)\/read(File)?"/.test(frame)) && !(github && frame.includes('"process/start"'))) return frame;
      const message = parse(frame);
      const params = objectOf(message?.params);
      if (!message || !params) return frame;
      if (cutting && message.method === "fs/readFile" && message.id !== undefined) reads.set(JSON.stringify(message.id), null);
      if (message.method === "process/read" && message.id !== undefined && typeof params.processId === "string") reads.set(JSON.stringify(message.id), params.processId);
      const argv = params.argv;
      if (message.method !== "process/start" || !Array.isArray(argv) || !argv.every((arg): arg is string => typeof arg === "string")) return frame;
      // A command that does not use `agentrun-secret` goes on as Codex sent it, the run's operator token in its env alone
      // (commandEnv answers the same object when the run holds no token: the frame then goes on as it came).
      const asSent = async () => {
        if (!github) return frame;
        const sent = (objectOf(params.env) ?? {}) as Record<string, string>;
        const env = await github.commandEnv(sent);
        return env === sent ? frame : JSON.stringify({ ...message, params: { ...params, env } });
      };
      if (!secretAsk(argv.join(" "))) return asSent();
      // Never throws, and answers by the deadline: the relay sends each frame on after the one before, so a failure or a
      // grant still unanswered is this command's refusal (an answer after that is not used).
      // The grant is told when its command is refused, so an answer after that gives no value and is audited as refused.
      let timer: NodeJS.Timeout | undefined;
      const refusedAt = new AbortController();
      const late = new Promise<{ refused: string }>((resolve) => {
        timer = setTimeout(() => (refusedAt.abort(), resolve({ refused: `${SECRET_PROGRAM}: this pane's keys did not answer in ${grantMs < 1000 ? `${grantMs} ms` : `${grantMs / 1000} s`}; run the command again` })), grantMs);
      });
      const asked = secretArgv(argv, secrets, refusedAt.signal).catch((error: unknown) => ({ refused: `${SECRET_PROGRAM}: this pane's keys could not be read (${String((error as Error)?.message ?? error).replace(/\s+/g, " ")})` }));
      const got = await Promise.race([asked, late]).finally(() => clearTimeout(timer));
      if (!got) return asSent();
      // A refused command runs only its refusal: no key, and no operator token.
      if ("refused" in got) return JSON.stringify({ ...message, params: { ...params, argv: ["/bin/sh", "-c", `printf '%s\\n' ${shellQuote(got.refused)}; exit 2`] } });
      const env = await envOf(params.env, got.env);
      // On the run's timeline as given, with the environment it starts with, once exec-server answers its start.
      if (got.delivered && message.id !== undefined) starts.set(JSON.stringify(message.id), () => got.delivered!(env));
      return JSON.stringify({ ...message, params: { ...params, argv: got.argv, env } });
    },
    outbound(frame) {
      if (!cutting) return frame;
      const message = parse(frame);
      if (!message) return frame;
      const params = objectOf(message.params);
      if (message.method === "process/closed" && typeof params?.processId === "string") closed(params.processId);
      if (message.method === "process/output" && params && typeof params.processId === "string" && typeof params.chunk === "string") {
        if (!values().length) return frame;
        const chunk = cut(params.processId, params.stream, params.seq, params.chunk);
        return chunk === params.chunk ? frame : JSON.stringify({ ...message, params: { ...params, chunk } });
      }
      if (message.method !== undefined || message.id === undefined) return frame;
      const read = JSON.stringify(message.id);
      const start = starts.get(read);
      if (start) {
        starts.delete(read);
        if (message.result !== undefined && message.error === undefined) start();
        return frame;
      }
      const processId = reads.get(read);
      reads.delete(read);
      const result = objectOf(message.result);
      if (processId === null) {
        if (typeof result?.dataBase64 !== "string") return frame;
        const file = Buffer.from(result.dataBase64, "base64");
        if (!values().some((value) => file.includes(value) || file.includes(JSON.stringify(value).slice(1, -1)))) return frame;
        return JSON.stringify({ id: message.id, error: { code: -32000, message: "The pane cannot read a file containing a held value." } });
      }
      if (processId === undefined || !result || !Array.isArray(result.chunks) || !values().length) return frame;
      let changed = false;
      const chunks = result.chunks.map((item) => {
        const one = objectOf(item);
        if (!one || typeof one.chunk !== "string") return item;
        const chunk = cut(processId, one.stream, one.seq, one.chunk);
        if (chunk !== one.chunk) changed = true;
        return { ...one, chunk };
      });
      return changed ? JSON.stringify({ ...message, result: { ...result, chunks } }) : frame;
    },
  };
}

/** The front's `run` (a person's `!command`, a view's `command/exec`), with `agentrun-secret` granted or refused as the
 *  relay does it, the run's operator GitHub token (`github`) in the environment of each command not refused, and every
 *  value granted to the agent and every token handed cut from both of its streams. A refused command is not run. */
export function secretRun(run: FrontRun, secrets: PaneSecrets | undefined, github?: PaneGithub): FrontRun {
  const values = shownOf(secrets, github);
  return async (command) => {
    const got = await secretArgv(command.argv, secrets);
    if (got && "refused" in got) return { exitCode: 2, stdout: `${got.refused}\n`, stderr: "", timedOut: false };
    const asked = got ? { ...command, argv: got.argv, ...(got.env ? { env: { ...command.env, ...got.env } } : {}) } : command;
    const env = asked.env ?? {};
    const handed = github ? await github.commandEnv(env) : env;
    const ran = await run(handed === env ? asked : { ...asked, env: handed });
    // exec.run answers once, when the command ends: its answer is the box's word that it ran. A command whose run threw
    // (never dispatched, or its outcome unknown) is not on the run's timeline as given.
    got?.delivered?.(handed);
    if (!values().length) return ran;
    const shown = (text: string) => byteMask(values)(Buffer.from(text, "utf8")).toString("utf8");
    return { ...ran, stdout: shown(ran.stdout), stderr: shown(ran.stderr) };
  };
}
