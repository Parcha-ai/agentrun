// What a run's launch holds sealed, opened and listed as the runner's own cut lists it. Apart from handed-values.ts, which
// also reads a run's row and its view: a runner's late save of an ended run's files needs these values alone.
import { MIN_SECRET } from "./redact/secrets.js";
import { launchSecrets } from "./runner/store-secrets.js";
import { ServerSecrets } from "./server-secrets.js";
import { sealedAt, unsealColumn } from "./store/seal.js";

/** What run `runId`'s launch holds sealed now (`sealed`: its caller's MCP credentials, its own model key and tool keys),
 *  opened with this server's `sealKey`: each value as the runner's own cut lists it (runner/store-secrets.ts
 *  launchSecrets), in every spelling the server's list has (ServerSecrets), each at least MIN_SECRET long. None when it
 *  holds none (none handed, or its end erased them); `unreadable` when its bytes don't open here (no seal key, another
 *  key, damaged): what the run was handed can't be known, so it is withheld. */
export function launchValuesOf(sealKey: Buffer | undefined, runId: string, sealed: Uint8Array | null): string[] | "unreadable" {
  if (sealed === null) return [];
  if (!sealKey) return "unreadable";
  let plain: string;
  try {
    plain = unsealColumn(sealKey, sealedAt.runLaunch(runId), sealed).toString("utf8");
  } catch {
    return "unreadable";
  }
  // A message sealed over bytes that did not open here (store/seal.ts RunLaunchSecrets.lost): what they held is unknown.
  if (lostIn(plain)) return "unreadable";
  return launchValuesIn(plain);
}

/** Whether a launch's sealed JSON `plain` says a message sealed over bytes that did not open (RunLaunchSecrets.lost). */
function lostIn(plain: string): boolean {
  try {
    return (JSON.parse(plain) as { lost?: unknown } | null)?.lost === true;
  } catch {
    return false;
  }
}

/** Every value a launch's sealed JSON `plain` holds, as a cut lists them: each as the runner's own cut lists it
 *  (runner/store-secrets.ts launchSecrets), in every spelling the server's list has (ServerSecrets), each at least
 *  MIN_SECRET long. */
export function launchValuesIn(plain: string): string[] {
  const list = new ServerSecrets();
  list.add("handed", () => (plain.trimStart().startsWith("{") ? launchSecrets(plain) : [plain]));
  return list.values().filter((value) => value.length >= MIN_SECRET);
}
