// Whose a named volume is. A volume's name (a sandbox's computer.volumes, POST /computers/held's needs.volumes) is its
// owner's own: the same name from two owners is two volumes. Its owner is the workspace of the request or run it is
// named for (workspace-scope.ts: a backend's tenant), or, with none, the server's own one owner (an unscoped request, a
// run of no workspace's): never every owner at once. At the provider, under this server's one account and keys, it is
// named providerVolumeName's way: the owner's stable tag (a hash, never the workspace's name itself) before the name, so
// no owner's name reaches another's volume. The registry's rows (computers-held.ts volumeKey) are keyed the same way.
import { createHash } from "node:crypto";

/** A volume's owner: a workspace's name, or null for the server's own (no workspace). */
export type VolumeOwner = string | null;

/** The most characters a provider's volume name has (VOLUME_NAME's 63). */
const MAX_NAME = 63;
const hex = (text: string, length: number): string => createHash("sha256").update(text).digest("hex").slice(0, length);

/** The owner's tag: 12 hex of a hash of who it is, the same on every server for the same owner. */
export const ownerTag = (owner: VolumeOwner): string => hex(owner === null ? "agentrun-volume:server" : `agentrun-volume:workspace:${owner}`, 12);

/** The name `owner`'s volume `name` has at its provider: `ar-<tag>-<name>`, 63 characters at most. A name too long for
 *  that keeps its first 38 characters and gains 8 hex of a hash of the whole name. Only letters, digits, `.`, `_` and
 *  `-`, as the name itself (VOLUME_NAME). */
export function providerVolumeName(owner: VolumeOwner, name: string): string {
  const lead = `ar-${ownerTag(owner)}-`;
  const whole = `${lead}${name}`;
  if (whole.length <= MAX_NAME) return whole;
  return `${lead}${name.slice(0, MAX_NAME - lead.length - 9)}-${hex(name, 8)}`;
}

/** A computer's volumes ({path: name}) with each name as `owner`'s at its provider. */
export const ownedVolumes = (volumes: Readonly<Record<string, string>>, owner: VolumeOwner): Record<string, string> =>
  Object.fromEntries(Object.entries(volumes).map(([path, name]) => [path, providerVolumeName(owner, name)]));
