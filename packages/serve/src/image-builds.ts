// Images built from a spec (a held computer's needs.image, a sandbox setting's image: the computer package's
// image-spec.ts), pinned in this server's store: one row per provider and spec digest, holding the image the provider's
// build answered (Modal's im- id, the Daytona snapshot's or E2B template's name) and the account it was built in (a hash
// of the provider's keys, never a key). A claim starts from the pinned image with no vendor call, and builds again only
// for another account (computer-for-claim.ts builtImage); a held computer's answer reads it as its image's id.
import { createHash } from "node:crypto";
import { type ImageSpec, imageSpecDigest } from "@parcha/agentrun-computer";
import type { Settings } from "./store/store.js";

/** Where the pins are kept (Settings), under each provider and spec digest. */
export const IMAGE_PREFIX = "computers.image.";

/** A spec's pin on `provider`. */
export const imageKey = (provider: string, spec: ImageSpec): string => `${IMAGE_PREFIX}${provider}.${imageSpecDigest(spec)}`;

/** A pin: the image a create starts from, and the account (accountOf) it was built in. */
export type PinnedImage = { readonly id: string; readonly account: string };

/** The account `keys` are of on `provider`: 16 hex of a hash of the provider and its keys, which no key is read from. */
export const accountOf = (provider: string, keys: Readonly<Record<string, string>>): string =>
  createHash("sha256").update([provider, ...Object.keys(keys).sort().map((name) => `${name}=${keys[name]}`)].join("\n")).digest("hex").slice(0, 16);

const pinOf = (value: unknown): PinnedImage | undefined => {
  const row = value as { id?: unknown; account?: unknown } | null | undefined;
  return typeof row?.id === "string" && row.id !== "" && typeof row.account === "string" ? { id: row.id, account: row.account } : undefined;
};

/** The spec's pin on `provider`, where one is kept. */
export async function pinnedImage(settings: Pick<Settings, "get">, provider: string, spec: ImageSpec): Promise<PinnedImage | undefined> {
  return pinOf(await settings.get(imageKey(provider, spec)));
}

/** The spec's pin on `provider` dropped, while it is still `pin`: its image is gone at the vendor (hasImage false). */
export async function dropPin(settings: Pick<Settings, "removeIf">, provider: string, spec: ImageSpec, pin: PinnedImage): Promise<boolean> {
  return settings.removeIf(imageKey(provider, spec), pin);
}

/**
 * `pin` kept for the spec on `provider`: put where none is; where `had` was read (another account's), replaced while it
 * still holds it. The pin kept after: this one, or one another claim put first for the same account, whose image is the
 * same spec's.
 */
export async function pinImage(settings: Pick<Settings, "get" | "putIfAbsent" | "replaceIf">, provider: string, spec: ImageSpec, pin: PinnedImage, had: PinnedImage | undefined): Promise<PinnedImage> {
  const key = imageKey(provider, spec);
  if (had !== undefined) {
    if (await settings.replaceIf(key, had, pin)) return pin;
    return (await pinnedImage(settings, provider, spec)) ?? pin;
  }
  return pinOf(await settings.putIfAbsent(key, pin)) ?? pin;
}
