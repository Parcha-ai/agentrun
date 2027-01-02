// Shared with stand-ins that run in a child process without the server test setup.
/** Nonempty lines through the last newline. An append may still be writing the rest. */
export function wholeLines(text) {
  return text.split("\n").slice(0, -1).filter(Boolean);
}
