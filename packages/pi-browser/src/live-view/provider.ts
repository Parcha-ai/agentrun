import { openDial } from "../core/dial.js";
import type { BrowserProvider } from "../core/host.js";
import type { LiveViewHost } from "./server.js";

/** The provider with a live view: `liveView(ref)` reports the viewer's URL (to the host only: its `onSession` and a handoff's `request`), and a release kills the
 *  token before the provider's own release runs, so a session that is going away cannot be driven. Wrap the cdp provider with it; the provider's own
 *  methods are untouched. */
export function liveViewProvider(provider: BrowserProvider, host: LiveViewHost): BrowserProvider {
  const wrapped = Object.create(provider) as BrowserProvider;
  wrapped.liveView = async (ref) => {
    const known = host.known(ref.tag);
    if (known) return known;
    // A browser that cannot be reached has no view to give; the session's row still reaches the host without one.
    // A target the process dials another way (its `dial`) is dialled that way here too: `sdkCdpUrl` need not reach it.
    try {
      const target = await provider.attach(ref);
      return await (target.dial ? host.open(ref.tag, target.sdkCdpUrl, () => openDial(target)) : host.open(ref.tag, target.sdkCdpUrl));
    } catch { return null; }
  };
  wrapped.liveViewShows = (ref, shows) => host.shows(ref.tag, shows);
  wrapped.release = async (ref, signal) => {
    await host.release(ref.tag);
    await provider.release(ref, signal);
  };
  return wrapped;
}
