// Whose a named volume is. A volume's name (a sandbox's computer.volumes, POST /computers/held's needs.volumes) is its
// owner's own: the same name from two owners is two volumes. Its owner is the workspace of the request or run it is
// named for (workspace-scope.ts: a backend's tenant), or, with none, the server's own one owner (an unscoped request, a
// run of no workspace's): never every owner at once. At the provider, under this server's one account and keys, it is
// named providerVolumeName's way: the owner's stable tag (a hash, never the workspace's name itself) before the name, so
// no owner's name reaches another's volume. The registry's rows (computers-held.ts volumeKey) are keyed the same way.
import { createHash } from "node:crypto";

/** A volume's owner: a workspace's name, or null for the server's own (no workspace). */
export type VolumeOwner = string | null;

/** The owner's tag's length: 12 hex. */
const TAG = 12;
/** The most characters a volume's name has as a caller gives it: VOLUME_NAME's 63 at the provider, less `ar-`, the tag
 *  and its dash, so every name is named there whole and no two names are one there. Every validator takes this
 *  (checkVolumes' maxName), and the schemas say it (openapi.ts, mcp-computers.ts). */
export const MAX_ASKED_NAME = 63 - "ar-".length - TAG - "-".length;

/** The owner's tag: 12 hex of a hash of who it is, the same on every server for the same owner. */
export const ownerTag = (owner: VolumeOwner): string => createHash("sha256").update(owner === null ? "agentrun-volume:server" : `agentrun-volume:workspace:${owner}`).digest("hex").slice(0, TAG);

/** The name `owner`'s volume `name` has at its provider: `ar-<tag>-<name>`, the name whole (63 characters at most), so
 *  two owners or two names never share one. A name past MAX_ASKED_NAME, which every validator refuses before this, is
 *  thrown: it is never cut to fit. */
export function providerVolumeName(owner: VolumeOwner, name: string): string {
  if (name.length > MAX_ASKED_NAME) throw new Error(`volume name ${JSON.stringify(name)} is ${name.length} characters: ${MAX_ASKED_NAME} at most`);
  return `ar-${ownerTag(owner)}-${name}`;
}

/** A computer's volumes ({path: name}) with each name as `owner`'s at its provider. */
export const ownedVolumes = (volumes: Readonly<Record<string, string>>, owner: VolumeOwner): Record<string, string> =>
  Object.fromEntries(Object.entries(volumes).map(([path, name]) => [path, providerVolumeName(owner, name)]));
