// Preloaded (NODE_OPTIONS=--import) into the CLI a test runs on pipes: `agentrun codex` starts only on a terminal, so its
// stdin and stdout say they are one.
process.stdin.isTTY = true;
process.stdout.isTTY = true;
