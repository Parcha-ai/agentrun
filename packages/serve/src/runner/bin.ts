// The runner on its own: `node dist/runner/bin.js --data D [--loops N] [--drain-timeout D] [--name N] [--faux M]`, the
// same arguments and exit codes as `agentrun-serve runner` (runner/main.ts runnerMain), started through the launcher as
// `agentrun-serve -- node dist/runner/bin.js ...` so its secrets come over the launcher's pipe as the server's do.
//
// The CLI (cli.ts) is the server's entry and every other subcommand's: its top level loads what those need (the usage
// counts, the owner, API tokens, the launch hook, the listen-first port) before it looks at its arguments. A runner needs
// none of it, so this entry loads only what cli.ts does for every command first, then the runner. It is also the seam a
// runner package of its own starts from: nothing here names the server.
//
// First: the secrets the launcher hands over, read and its pipe closed before anything else runs (secrets.ts).
import "../secrets.js";
// Then, before anything loads node:sqlite, the filter for its ExperimentalWarning (quiet-sqlite-warning.ts).
import "../quiet-sqlite-warning.js";
import { surviveClosedPipes } from "../closed-pipes.js";
import { installEnvProxy } from "../env-proxy.js";
import { asksHelp, runnerHelp } from "./usage.js";

// As cli.ts for every command: a stdout or stderr its reader closed loses lines, never the process; every outbound call
// through HTTPS_PROXY / HTTP_PROXY when one is set.
surviveClosedPipes();
installEnvProxy();

// --help or -h: the runner's lines of the CLI's usage, as `agentrun-serve runner --help` prints them (exit 0).
const args = process.argv.slice(2);
if (asksHelp(args)) {
  console.log(runnerHelp());
  process.exit(0);
}

const { runnerMain } = await import("./main.js");
process.exit(await runnerMain(args));
