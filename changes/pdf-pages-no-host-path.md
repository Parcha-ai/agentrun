---
packages: @parcha/agentrun-serve
kind: fix
---
`pdf_pages` no longer puts a path on the server into a run's output when a helper program fails. A document poppler can't read used to say `Command failed: pdfinfo /tmp/.../agentrun-pdf-pages-XXXX/document.pdf` (the scratch copy) or the server's documents directory, in the call's error and in a collecting map's `unreadable` row. It now names the document by its path in the run or in the documents: `pdf_pages: corrupt.pdf is not a PDF poppler reads: Command failed: pdfinfo inputs/corrupt.pdf`. A failure of pdftoppm, pdftotext or ffmpeg is said the same way (`pdf_pages: pdftoppm did not draw doc.pdf: ...`), where it used to carry the helper's whole command line with its host paths. A cut call's abort is unchanged.
