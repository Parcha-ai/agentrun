---
packages: @parcha/agentrun-serve
kind: feature
---
The console's Report tab shows a run's main artifact (`result.artifact`) first, by its kind, with the report under it: a video, a sound or an image plays from the run's file route, a PDF opens in the browser's own viewer, a deck or any other file is a card to open or download, and a run's own HTML page runs in a sandboxed frame. A main artifact the run named that isn't there says why, and nothing is drawn in its place.
- A run's page is shown through `/artifact-frame.html`, a page the server answers under its own CSP (`default-src 'none'`, its own inline script and style, data: images, media and fonts, `connect-src 'none'`, `form-action 'none'`, `frame-ancestors 'self'`), which the page also carries in a meta tag. The console frames it with `sandbox="allow-scripts"` alone, an opaque origin, and sends it the page's text, which it frames with nothing allowed: a run's page runs no script, since no policy holds a script's WebRTC. The page's own stylesheets and images among the run's files are read in first; its scripts, and anything that would reach out (a `<base>`, a meta refresh, a form's action, a link off the page), are dropped.
- A file the report embeds (`![title](path)`) draws inline: an image from its route, a video or a sound playing from it, and a page, a PDF or another file as a button that opens it. A shared report still loads nothing.
- The Files viewer opens an HTML file Rendered in the same frame (Raw shows its text), and a PDF in the browser's viewer.
- The console's CSP gains `frame-src 'self' blob:`: this server's frame page and the console's own object URL for a PDF.
