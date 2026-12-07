// `agentrun-serve runner`'s own lines of the CLI's usage: cli.ts's USAGE holds them, and the runner's own entry
// (runner/bin.ts, which loads no CLI) answers --help with them as `agentrun-serve runner --help` does.

/** The runner's usage lines, each a command line. */
export const RUNNER_USAGE_LINES: readonly string[] = [
  "agentrun-serve runner --data DIR [--loops N] [--drain-timeout D] [--name NAME]",
  "agentrun-serve runner --check --data DIR [--name NAME]",
  "agentrun-serve runner --check --env [--data DIR]",
  "agentrun-serve runner --check --heartbeat --data DIR [--name NAME]",
];

/** Whether `args` (a command's, after its name) ask for its help: --help or -h before any `--`. */
export const asksHelp = (args: readonly string[]): boolean => {
  const end = args.indexOf("--");
  return (end === -1 ? args : args.slice(0, end)).some((arg) => arg === "--help" || arg === "-h");
};

/** What `agentrun-serve runner --help` prints: its usage lines, then where the server's own flags are said. */
export const runnerHelp = (): string =>
  [RUNNER_USAGE_LINES.map((line, i) => `${i === 0 ? "usage:" : "      "} ${line}`).join("\n"), "agentrun-serve --help says what the server's own flags and variables do."].join("\n\n");
