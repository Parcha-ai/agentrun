// The processes the image's launcher (docker/start.sh) started beside the runner: the server and the subshell that
// started it, which the launcher names in HOST_PEERS_ENV as it starts the runner. Each is non-dumpable in the image
// (Dockerfile, the programs that hold a secret), so the model proxy's peer check can't read their open files, and
// they are no parent of the runner's: without them it would count each as a process of the user that hides its files
// and could be the caller (peer.ts, unreadable-unknown-pid).
//
// The pids are only a name. The kernel (launcherPeers) pins each by its start time from /proc and takes them only if
// each started no later than the runner and is a branch the runner's launcher (its parent's parent) started; the check
// then matches each by pid and start time at every verdict. The variable is read once, here, and taken out of this
// process's environment, so nothing the runner starts inherits it. /proc/<runner>/environ still shows it, as it shows
// every variable the runner started with: no other process of the user can read it (the runner is non-dumpable in the
// image), and it names pids, no secret.
export const HOST_PEERS_ENV = "AGENTRUN_HOST_PEERS";

/** Takes HOST_PEERS_ENV out of `env` (and this process's environment) and, when it names pids the kernel accepts,
 *  trusts them for the peer check. A refusal is one line on `say`, and the check trusts none. */
export async function takeHostPeers(env: NodeJS.ProcessEnv = process.env, say: (line: string) => void = (line) => console.error(line)): Promise<void> {
  const named = env[HOST_PEERS_ENV];
  delete env[HOST_PEERS_ENV];
  delete process.env[HOST_PEERS_ENV];
  if (named === undefined) return;
  const { launcherPeers, trustHostPeers } = await import("@parcha/agentrun-kernel/host");
  const words = named.trim().split(/\s+/);
  const result = words.every((word) => /^[1-9]\d{0,9}$/.test(word))
    ? await launcherPeers(words.map(Number))
    : { refused: "not pids separated by spaces" };
  if ("refused" in result) {
    say(`agentrun-serve runner: ${HOST_PEERS_ENV} is not taken (${result.refused}): the model proxy's peer check lets no process beside the runner hide its files`);
    return;
  }
  trustHostPeers(result.pins);
}
