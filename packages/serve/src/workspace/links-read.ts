// The links of a run's mounted folder, read by the provider as its computer lets the folder go (the computer package's
// ReleaseContext.links): no link is a file the end's search reads (folder-search.ts), so its text is searched from here.
import type { ComputerProvider, ComputerRef, ReleaseContext } from "@parcha/agentrun-computer";
import type { LinksRead } from "./folder-values.js";

/** What a claim keeps of its folder's links (archil-claim.ts): `mounting` before a computer mounts the folder, which ends
 *  what was read before it and answers what is told that computer once it is made; `linksOf` as a computer lets it go. */
export type FolderLinks = { readonly mounting: () => Promise<(computer: string) => Promise<void>>; readonly linksOf: (computer: string) => Promise<LinksRead | undefined> };

/** `provider` whose delete of the computer that mounted the run's folder last has the texts of the folder's links searched
 *  and written down, by what `linksOf` answers as the delete begins. Any other's says nothing of them, nor does that of an
 *  earlier claim's computer this one never took on. */
export function linksReadBy(provider: ComputerProvider, { mounting, linksOf }: FolderLinks): ComputerProvider {
  const taken = new Set<string>();
  const create: ComputerProvider["create"] = async (spec, context) => {
    if (spec.mount?.kind !== "archil") return provider.create(spec, context);
    const mounted = await mounting();
    const made = await provider.create(spec, context);
    if (made.ok) {
      taken.add(made.value.id);
      // Not written: its links count as not read.
      await mounted(made.value.id).catch(() => undefined);
    }
    return made;
  };
  const attach: ComputerProvider["attach"] = async (ref, context) => {
    const found = await provider.attach(ref, context);
    if (found.ok) taken.add(found.value.id);
    return found;
  };
  const release: ComputerProvider["release"] = async (ref, how, context) => {
    if (how !== "delete" || !taken.has(ref.id)) return provider.release(ref, how, context);
    return releaseReading(provider, ref, context, await linksOf(ref.id).catch(() => undefined));
  };
  const own: Partial<ComputerProvider> = { create, attach, release };
  return new Proxy(provider, {
    get(target, name) {
      if (Object.hasOwn(own, name)) return own[name as keyof ComputerProvider];
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The delete of `ref`, `said` told its folder's links; not told or not written, they count as not read. */
export async function releaseReading(provider: ComputerProvider, ref: ComputerRef, context: ReleaseContext | undefined, said: LinksRead | undefined): ReturnType<ComputerProvider["release"]> {
  if (!said) return provider.release(ref, "delete", context);
  let read: readonly Uint8Array[] | undefined;
  const released = await provider.release(ref, "delete", { ...context, links: (texts) => void (read = texts) });
  await said(read).catch(() => undefined);
  return released;
}
