---
packages: @parcha/pi-browser, @parcha/agentrun-web, @parcha/agentrun-serve
kind: fix
---
A page fetched directly that is not text now says so with a code, not only words: the refused page carries `refused_code` (`"pdf"` for a PDF, `"not_text"` for any other type, its receipt code `NOT_TEXT`), and a body that starts `%PDF-` under a text type is refused the same way. Where the run grants a tool that saves a URL whole, the `web_fetch` result names it and how to keep the file (a PDF as a `.pdf`). The content-type check itself is unchanged; `publicFetch` throws `NotTextError`, a `BrowserFailureError` whose `notText` holds the content type and whether it is a PDF.

`web_save` saves a PDF by its bytes (they start `%PDF-`) to a `.pdf` path as `application/pdf` whatever type its host gives it other than an image, audio or video, so the save the refusal names works for a PDF its host labels text.
