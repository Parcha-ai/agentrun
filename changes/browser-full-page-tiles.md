---
packages: @parcha/pi-browser
kind: fix
---
A full-page `screenshot` of a page over the 2,000 px long edge is captured as tiles instead of a shrunk viewport, and `save_as` saves every tile. Before, a long landing page with `fullPage` and `save_as: "page.png"` came back as a small viewport JPEG, so no `page.png` was written.
- Tiles are consecutive regions of the whole page from its top, each the page's full width and within the 2,000 px long edge (scaled to it when the page is wider). At most 16 are taken: a longer page is cut off, and the answer says at which y. Every tile is filed as evidence, and the model is shown tile 1.
- With `save_as: "page.png"`, one tile is saved as `page.png`, and several as `page-1.png` ... `page-N.png` in the same folder. Every saved path is listed as a `saved: <path>` line, and the details list each tile with its own `save_as` outcome.
- A file saved by `save_as` is held to the long edge but no longer to the size budget of an image the model is shown, so a `.png` name keeps its PNG. When the saved capture is over that budget, the model is shown the same region taken again as a JPEG within it, and that is filed too.
- A screenshot without `save_as` ends with `Not saved to your files: pass save_as to save it.`, or, on a host that gives the browser no workspace, says that instead. A `save_as` on such a host is still refused before any capture, in plain words.
- A driver tiles a full page when its `locate()` reports the page's size (`Located.page`: CSS width and height, device pixels per CSS pixel) and it takes `ScreenshotOptions.pageClip`, a region of the document captured beyond the viewport. The raw-CDP driver and the testing backend do both. The Stagehand driver does neither, so a full page there is shrunk as before.
