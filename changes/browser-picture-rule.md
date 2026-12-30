---
packages: @parcha/pi-browser
kind: feature
---
A host can say what an agent's screenshots may be, with `pictures` on `createBrowserExtension` and `pageTools`. It is for a host that does not trust what answers for the browser: a page that broke out of it could answer a capture with bytes made to harm whatever decodes them.
- `{ refused: "why" }`: every `screenshot` is answered with those words before any browser call. The tool stays listed, its description says so, and the prompt section sends the model to `browser_read` and `snapshot`.
- `{ maxWidthPx, maxHeightPx, maxBytes }`: every capture is asked for within it, a full page as tiles of that shape. A picture is shown, filed as evidence or saved with `save_as` only when its own bytes are a PNG or JPEG whose header says a size within the limit. Nothing is decoded to check that.
- It can't be given with a `tools.screenshot` of the host's own, which would take the place of the one that holds the rule: `createBrowserExtension` throws.
- Without the option, the tools and the prompt read as before. The type and bytes of an image shown now come from the image itself, not from what the browser called it.
