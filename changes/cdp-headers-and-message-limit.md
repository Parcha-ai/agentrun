---
packages: @parcha/agentrun-computer, @parcha/pi-browser, @parcha/agentrun-serve
kind: feature
---
A browser computer's provider can say how its browser's CDP socket is dialled, beside its address: `connect()` may answer `cdp: { url, headers, maxMessageBytes }`. The headers go with every socket opened to that browser: the driver's, the live view's, the run recording's and the one that sets its downloads. A message longer than `maxMessageBytes` ends the socket before it is held in memory, and the browser tool reads that as a dropped connection. No provider here sets either, and a browser with neither is dialled by its URL alone, as before.

- `@parcha/pi-browser`: `AttachTarget.dial` takes `maxMessageBytes`, and the live view and the session vault now dial a target that has a `dial` by it, as the driver already did, where they dialled `sdkCdpUrl`. `cdpCall` takes an attach target as well as a URL. A live view's own `stream` factory is given a third argument, `connect`, for such a target: it opens the browser's socket.
- `@parcha/agentrun-computer`: the conformance suite dials with the headers (`CdpDialer`'s options carry them), and fails a provider whose errors say one.
