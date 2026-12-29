import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scratch } from "./support.mjs";

// Use the real jail when supplied. Package jobs without the Linux binary exercise
// the script host and its protocol only. script-jail.test.mjs checks confinement.
export async function scriptJailPath(t) {
  if (process.env.AGENTRUN_SCRIPT_JAIL_PATH) return process.env.AGENTRUN_SCRIPT_JAIL_PATH;
  const launcher = join(await scratch(t), "launch");
  await writeFile(launcher, `#!/bin/sh
[ "$1" = exec ] || exit 1
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done
[ "$#" -gt 1 ] || exit 1
shift
exec "$@"
`, { mode: 0o700 });
  return launcher;
}
