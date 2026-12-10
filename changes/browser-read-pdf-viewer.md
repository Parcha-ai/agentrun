---
packages: @parcha/pi-browser
kind: fix
---
`browser_read` of a page that shows a PDF (`what` markdown, text or html) is the typed `not_content` failure with `next: other_source`, naming the PDF's URL and `web_fetch`, instead of a blank page: Chrome's PDF viewer holds none of the document's text in its page. A document typed `application/pdf` is the PDF itself; `PageDriver.page()` may report the document's `contentType`, and the Stagehand and CDP drivers do. A page with no text that shows a live `<embed>` or `<object>` typed `application/pdf` names that element's http(s) source, resolved against the page's base, so an HTML wrapper sends the agent to the PDF and not to itself; markup in a comment, script or template, or an element the page hides, does not count, and an HTML page whose PDF element has no fetchable source is read as before. A `url` or `title` read, and a page with its own text, are unchanged.

A page read (`readPage`, which `web_fetch` and `browser_read` share) now keeps the text of a class the page hides at the top level of its style when a rule inside an at-rule (`@media`, `@supports`) may show it: the class is in doubt, and a class in doubt hides nothing. Before, such text was left out whenever the condition held.
