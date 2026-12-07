// What a missing computerd build says to do. A source checkout has the daemon's Go source beside the package's dist
// (daemon/go.mod), and builds it with build:daemon; an installed package ships the build and not the source (the
// package's files leave daemon/ out), so a build missing there is a broken install, and a reinstall puts it back.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** This package's root, the directory its dist is in. */
const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** How to get a computerd build into the package at `root` (default this one): build it in a checkout, else reinstall. */
export function daemonFix(root: string = PACKAGE_ROOT): string {
	return existsSync(join(root, "daemon", "go.mod")) ? "run `pnpm --filter @parcha/agentrun-computer run build:daemon`" : "reinstall @parcha/agentrun-computer";
}

/** The words of a no_daemon failure: the file a provider read and found no daemon at, and how to get one. */
export const noDaemonWords = (path: string): string => `no daemon binary at ${path}: ${daemonFix()}`;
