// The links of a run's mounted folder, read by the provider as its computer lets the folder go (the computer package's
// ReleaseContext.links): no link is a file the end's search reads (folder-search.ts), so its text is searched from here.
import type { ComputerProvider } from "@parcha/agentrun-computer";
import type { LinksRead } from "./folder-values.js";

/** `provider` whose delete of the run's computer has the texts of its folder's links searched and written down, by what
 *  `linksOf` answers as the delete begins. */
export function linksReadBy(provider: ComputerProvider, linksOf: () => Promise<LinksRead | undefined>): ComputerProvider {
  const release: ComputerProvider["release"] = async (ref, how, context) => {
    if (how !== "delete") return provider.release(ref, how, context);
    // Not told, or not written: they count as not read.
    const said = await linksOf().catch(() => undefined);
    if (!said) return provider.release(ref, how, context);
    let read: readonly Uint8Array[] | undefined;
    const released = await provider.release(ref, how, { ...context, links: (texts) => void (read = texts) });
    await said(read).catch(() => undefined);
    return released;
  };
  return new Proxy(provider, {
    get(target, name) {
      if (name === "release") return release;
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
