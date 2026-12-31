// The run's folder by another name on its computer: a program that works on the runner (a CLI harness, a pane's CLI) tells
// its model the folder it runs in there, and a shell command that takes that path in full finds the run's folder at it.
import { dirname } from "node:path/posix";
import { COMPUTER_ROOT } from "./paths.js";

/** A word for a POSIX shell: in single quotes, each one in it closed, escaped and opened again. */
export const shellWord = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** The text a command runs after on the computer: a link at `path` to the run's folder, made only when nothing is there
 *  (its parent made first), so a file, a folder or a link that stands there is left as it is; quiet, whatever it finds. A
 *  path the computer's user can't make (/data, as a plain user) stays absent: a command that takes it fails in its own
 *  words, and nothing is written beside the run's folder. `-n`: of commands that start together, a later one's `ln` finds
 *  the first one's link and fails; it does not follow it and make a link inside the run's folder. */
export function linkScript(path: string, to: string = COMPUTER_ROOT): string {
  if (path === to) return "";
  return `{ [ -e ${shellWord(path)} ] || { mkdir -p ${shellWord(dirname(path))} && ln -sn ${to} ${shellWord(path)}; }; } >/dev/null 2>&1; `;
}
