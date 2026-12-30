// The Archil mount credential, one per run: minted at the claim, held in memory only, and removed at the computer's
// release and the run's end. No long-lived disk token is stored anywhere. Archil's control API (the control plane its
// SDK calls for a disk, archil-disk.ts), with the account API key as `Authorization: Bearer <key>`:
// - mint:   POST   {control}/api/disks/{disk}/users            {"type":"token","nickname":<run label>,"ttl":<duration>}
//           answers (in its `data` envelope) the token and its identifier. The ttl is the safety net if a remove never
//           comes: the run's lifetime bound, as a duration ("86400s").
// - remove: DELETE {control}/api/disks/{disk}/users/token?identifier=<identifier>, idempotent: a 404 is already gone.
// - list:   GET    {control}/api/disks/{disk}, its authorized users: a reclaim removes the run's token users of an earlier
//           claim epoch (nickname "agentrun:<run>:<epoch>") once its own is mounted, as the janitor's releaseOlder does computers.
// The control plane is the region's (the SDK's own table), or a loopback one given for a test. Neither the token nor the
// key is ever in the environment, an argument, a file, a log line or an error: an error carries the status and Archil's
// own words, scrubbed of both.

/** Control-plane origins for the regions published by Archil's disk SDK 1.12.0. */
export const ARCHIL_CONTROL_URLS: Readonly<Record<string, string>> = Object.freeze({
  "aws-us-east-1": "https://control.green.us-east-1.aws.prod.archil.com",
  "aws-us-west-2": "https://control.green.us-west-2.aws.prod.archil.com",
  "aws-eu-west-1": "https://control.green.eu-west-1.aws.prod.archil.com",
  "gcp-us-central1": "https://control.blue.us-central1.gcp.prod.archil.com",
});

/** Whether each region serve knows has Archil's serverless exec (https://docs.archil.com/reference/regions): its AWS
 *  regions do; gcp-us-central1 doesn't, and every exec there answers "Exec is not enabled". */
export const ARCHIL_EXEC_REGIONS: Readonly<Record<string, boolean>> = Object.freeze({
  "aws-us-east-1": true,
  "aws-us-west-2": true,
  "aws-eu-west-1": true,
  "gcp-us-central1": false,
});

/** Whether region `region` has Archil's serverless exec (ARCHIL_EXEC_REGIONS). A region serve doesn't know (one given
 *  with its own S3 URL, a BYOC deployment) is taken to have it: Archil's own error says why where it hasn't. */
export const archilHasExec = (region: string): boolean => !Object.hasOwn(ARCHIL_EXEC_REGIONS, region) || ARCHIL_EXEC_REGIONS[region] === true;

const LOOPBACK = /^(?:127\.\d+\.\d+\.\d+|localhost|\[::1\])$/; // key-gate: loopback-rule names loopback hosts to allow plain http only to them, in tests

/** Archil's control plane, for the account's calls (archil-disks.ts) as for a disk's. */
export interface ArchilControlOptions {
  /** The region: it names the control plane. */
  readonly region: string;
  /** The account API key, asked for on each call. */
  readonly key: () => string | Promise<string>;
  /** Another control plane than the region's: a test's loopback one (plain http only there). */
  readonly baseUrl?: string;
  /** The fetch to call it with (default the global one). */
  readonly fetch?: typeof fetch;
}

export interface ArchilMountCredentialOptions extends ArchilControlOptions {
  /** The disk's id, dsk-<16 hex digits>. */
  readonly disk: string;
}

/** A minted mount credential: the token a computer's mount takes, and the identifier it is removed by. */
export interface MountCredential {
  readonly token: string;
  readonly identifier: string;
}

/** Why the control plane refused, in words: its status and Archil's own message, with no secret in them. */
export class ArchilMountCredentialError extends Error {
  override name = "ArchilMountCredentialError";
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

/** The control plane's base URL: the region's, or the loopback one given. */
export function controlOf(options: ArchilControlOptions): string {
  if (options.baseUrl !== undefined) {
    const url = new URL(options.baseUrl);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.test(url.hostname))) throw new ArchilMountCredentialError("the Archil control plane must be https (plain http only to this machine's loopback, in tests)");
    return url.href.replace(/\/$/, "");
  }
  const url = Object.hasOwn(ARCHIL_CONTROL_URLS, options.region) ? ARCHIL_CONTROL_URLS[options.region] : undefined;
  if (url === undefined) throw new ArchilMountCredentialError(`Archil has no control plane for region ${JSON.stringify(options.region)}: one of ${Object.keys(ARCHIL_CONTROL_URLS).join(", ")}`);
  return url;
}

/** Archil's longest ttl, 365 days, in seconds. */
const MAX_TTL_S = 8760 * 3600;

/** A ttl as Archil reads it (a Go duration): whole seconds, at least one, at most Archil's 365 days. */
export const ttlOf = (ms: number): string => `${Math.min(MAX_TTL_S, Math.max(1, Math.ceil(ms / 1000)))}s`;

/** The nickname of run `run`'s token user under claim epoch `epoch`: the run and the epoch, so a later claim finds an
 *  earlier one's (its runner died before removing it). The workspace view's read-only user (`view`) carries the same
 *  run and epoch, with :view after them, so every remove of the run's users by name removes it too. */
export const nicknameOf = (run: string, epoch: number, view = false): string => `agentrun:${run}:${epoch}${view ? ":view" : ""}`;

/** The run and epoch a nickname names, when it is one of nicknameOf's (a view's user's or not). */
function claimOfNickname(nickname: unknown): { run: string; epoch: number } | undefined {
  if (typeof nickname !== "string") return undefined;
  const match = /^agentrun:(.+):(0|[1-9][0-9]*)(?::view)?$/.exec(nickname);
  return match ? { run: match[1]!, epoch: Number(match[2]) } : undefined;
}

/** Whether a token user's nickname is a run's (nicknameOf): every token this server mints is one. */
export const isRunNickname = (nickname: unknown): boolean => claimOfNickname(nickname) !== undefined;

/** `text` with each secret replaced. */
export const scrub = (text: string, secrets: readonly string[]): string => secrets.filter((one) => one.length >= 4).reduce((out, one) => out.split(one).join("[redacted]"), text);

/** Archil's words for a failed call, from its error envelope ({error, code}), scrubbed, then cut short. */
export async function wordsOf(response: Response, secrets: readonly string[]): Promise<string> {
  return (await errorOf(response, secrets)).words;
}

/** Archil's error envelope ({error, code}): its words, scrubbed, then cut short, and its code when it gives one. */
export async function errorOf(response: Response, secrets: readonly string[]): Promise<{ words: string; code?: string }> {
  const text = await response.text().catch(() => "");
  let said = text;
  let code: string | undefined;
  try {
    const body = JSON.parse(text) as { error?: unknown; message?: unknown; code?: unknown };
    said = typeof body.error === "string" ? body.error : typeof body.message === "string" ? body.message : text;
    if (typeof body.code === "string") code = body.code;
  } catch {
    // not JSON: its text
  }
  return { words: scrub(said.trim(), secrets).slice(0, 300), ...(code !== undefined ? { code } : {}) };
}

/** Mints the run's mount credential on the disk: a token user named `nickname`, which Archil ends after `ttlMs`. With
 *  `readOnly`, a read-only one (Archil's readOnly token user: a mount with it writes nothing and is granted no write
 *  delegation), and one Archil answers without its readOnly set is refused here, its user removed. */
export async function mintMountToken(options: ArchilMountCredentialOptions, run: { readonly nickname: string; readonly ttlMs: number; readonly readOnly?: boolean; readonly signal?: AbortSignal }): Promise<MountCredential> {
  const key = await options.key();
  const url = `${controlOf(options)}/api/disks/${encodeURIComponent(options.disk)}/users`;
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ type: "token", nickname: run.nickname, ttl: ttlOf(run.ttlMs), ...(run.readOnly ? { readOnly: true } : {}) }),
      redirect: "error",
      ...(run.signal ? { signal: run.signal } : {}),
    });
  } catch (error) {
    throw new ArchilMountCredentialError(`Archil's control plane could not be reached to mint the run's mount credential: ${scrub(error instanceof Error ? error.message : String(error), [key])}`);
  }
  if (!response.ok) throw new ArchilMountCredentialError(`Archil refused to mint the run's mount credential (${response.status}): ${await wordsOf(response, [key])}`, response.status);
  const body = (await response.json().catch(() => undefined)) as { data?: { token?: unknown; identifier?: unknown; readOnly?: unknown }; token?: unknown; identifier?: unknown; readOnly?: unknown } | undefined;
  const user = body?.data ?? body;
  if (typeof user?.token !== "string" || user.token === "" || typeof user.identifier !== "string" || user.identifier === "") {
    throw new ArchilMountCredentialError("Archil answered the mint of the run's mount credential with no token or no identifier");
  }
  if (run.readOnly && user.readOnly !== true) {
    await removeMountToken(options, user.identifier, { token: user.token }).catch(() => undefined);
    throw new ArchilMountCredentialError("Archil answered the mint of the workspace view's read-only disk user without readOnly set, so the view is not mounted with it");
  }
  return { token: user.token, identifier: user.identifier };
}

/** The disk's token users, by nickname and identifier (GET {control}/api/disks/{disk}: its authorized users). */
export async function listTokenUsers(options: ArchilMountCredentialOptions, context: { readonly signal?: AbortSignal } = {}): Promise<{ readonly nickname?: string; readonly identifier: string }[]> {
  const key = await options.key();
  const url = `${controlOf(options)}/api/disks/${encodeURIComponent(options.disk)}`;
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(url, { method: "GET", headers: { Authorization: `Bearer ${key}` }, redirect: "error", ...(context.signal ? { signal: context.signal } : {}) });
  } catch (error) {
    throw new ArchilMountCredentialError(`Archil's control plane could not be reached to list the disk's token users: ${scrub(error instanceof Error ? error.message : String(error), [key])}`);
  }
  if (!response.ok) throw new ArchilMountCredentialError(`Archil refused to list the disk's token users (${response.status}): ${await wordsOf(response, [key])}`, response.status);
  const body = (await response.json().catch(() => undefined)) as { data?: { authorizedUsers?: unknown } } | undefined;
  const users = Array.isArray(body?.data?.authorizedUsers) ? (body!.data!.authorizedUsers as { type?: unknown; nickname?: unknown; identifier?: unknown }[]) : [];
  return users
    .filter((user) => user?.type === "token" && typeof user.identifier === "string")
    .map((user) => ({ identifier: user.identifier as string, ...(typeof user.nickname === "string" ? { nickname: user.nickname } : {}) }));
}

/** Removes run `run`'s token users of a claim epoch below `epoch` (a runner that died before removing its own), the way
 *  the janitor's releaseOlder does for computers, and answers their identifiers. Others' users are left alone. */
export function removeOlderMountTokens(options: ArchilMountCredentialOptions, run: string, epoch: number, context: { readonly signal?: AbortSignal } = {}): Promise<string[]> {
  return removeRunTokens(options, run, (claimed) => claimed < epoch, context);
}

/** Removes run `run`'s token users of claim epoch `epoch` alone, by their names, an earlier claim's left. */
export function removeClaimMountTokens(options: ArchilMountCredentialOptions, run: string, epoch: number, context: { readonly signal?: AbortSignal } = {}): Promise<string[]> {
  return removeRunTokens(options, run, (claimed) => claimed === epoch, context);
}

/** Removes run `run`'s token users of claim epoch `epoch` and below, by their names: at a claim's revoke, a mint whose
 *  answer was lost (Archil made the user; the claim never heard of it) is one of them, as is an earlier claim's. */
export function removeRunMountTokens(options: ArchilMountCredentialOptions, run: string, epoch: number, context: { readonly signal?: AbortSignal } = {}): Promise<string[]> {
  return removeRunTokens(options, run, (claimed) => claimed <= epoch, context);
}

/** Each of the run's users `which` takes is tried, whatever an earlier one's remove did: one that fails (a network blip)
 *  leaves none after it standing. Their identifiers removed, or, when any failed, one error naming each that did. */
async function removeRunTokens(options: ArchilMountCredentialOptions, run: string, which: (epoch: number) => boolean, context: { readonly signal?: AbortSignal }): Promise<string[]> {
  const removed: string[] = [];
  const failed: string[] = [];
  for (const user of await listTokenUsers(options, context)) {
    const claim = claimOfNickname(user.nickname);
    if (claim === undefined || claim.run !== run || !which(claim.epoch)) continue;
    try {
      await removeMountToken(options, user.identifier, context);
      removed.push(user.identifier);
    } catch (error) {
      failed.push(`${user.identifier} (${(error as Error)?.message ?? String(error)})`);
    }
  }
  if (failed.length > 0) throw new ArchilMountCredentialError(`run ${run}'s token users ${failed.join(", ")} were not removed; ${removed.length} others were`);
  return removed;
}

/** Removes the run's mount credential by its identifier. Idempotent: one already gone (404) is removed. */
export async function removeMountToken(options: ArchilMountCredentialOptions, identifier: string, context: { readonly signal?: AbortSignal; readonly token?: string } = {}): Promise<void> {
  const key = await options.key();
  const secrets = [key, ...(context.token ? [context.token] : [])];
  const url = `${controlOf(options)}/api/disks/${encodeURIComponent(options.disk)}/users/token?identifier=${encodeURIComponent(identifier)}`;
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(url, { method: "DELETE", headers: { Authorization: `Bearer ${key}` }, redirect: "error", ...(context.signal ? { signal: context.signal } : {}) });
  } catch (error) {
    throw new ArchilMountCredentialError(`Archil's control plane could not be reached to remove the run's mount credential: ${scrub(error instanceof Error ? error.message : String(error), secrets)}`);
  }
  if (response.ok || response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    return;
  }
  throw new ArchilMountCredentialError(`Archil refused to remove the run's mount credential (${response.status}): ${await wordsOf(response, secrets)}`, response.status);
}
