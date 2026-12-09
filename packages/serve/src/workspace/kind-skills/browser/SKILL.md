---
name: browser
description: Look at a web page in the run's browser through run, snapshot, screenshot, browser_read and browser_release. A worked recipe for checking a site's design, layout or behavior with a screenshot filed in the run's files as the evidence. Use when the task depends on how a page looks or behaves, or the page needs a sign-in or an earlier page; web_fetch reads only a page's text.
---

# Looking at a page

The run has a browser. Open the page yourself: never ask the user for a screenshot or a description of a page you can
open. There is no navigate or extract tool: a page opens with a `run` goto action, and `browser_read` reads it.

## Check a site's design

1. **Open it.** `run` with `{"actions":[{"op":"goto","url":"https://example.com"}]}`.
2. **Look at it.** `screenshot` with `{"save_as":"shots/home.png"}`. You see the image, and it is filed in the run's
   files: the answer's `evidence:` line names its record (the image beside it, under the same name), and its `saved:`
   line names `shots/home.png`. Without `save_as` the image is kept only as evidence. Take `{"fullPage":true}` for the
   whole page, or `{"id":"<snapshot ID>"}` for one part; a capture over the size limit comes back smaller or in parts,
   so report what the `saved:` line says was saved.
3. **Read it.** `browser_read` gives the page's words and filed record, with its URL: the copy, headings and links you
   quote.
4. **Act, when the check needs it.** `snapshot` first, then `run` actions by the IDs it shows (`click`, `fill`), then
   screenshot again to see what changed.
5. **Let it go.** `browser_release` once you are done.

## Answering

Say what the page shows, and cite each screenshot and read by the file it was saved as (`shots/home.png`, the
`evidence:` path). A design is verified only by a capture you took and looked at in this run. When a page would not
open or load, say so and what you tried.
