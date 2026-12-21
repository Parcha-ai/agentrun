---
packages: @parcha/pi-browser
kind: fix
---
A page whose connection drops before it has sent the length its host stated is now a failed read that can be tried again (`command_failed`, retryable). Before, it came back as the page cut short or as undici's bare `terminated`. This applies to `publicFetch`, and so to `web_fetch`'s direct fetch.

- A body that a fetch hands over whole is checked against an unencoded reply's stated `content-length`: `the page ended at 40 of the 100 bytes its host stated`.
- When undici's own fetch fails the body as it reads it, three of its error codes map to the same failure, worded `the page ended short of the 100 bytes its host stated`:
  - `UND_ERR_RES_CONTENT_LENGTH_MISMATCH`, always. undici gives it when a reply that closes its connection ends early.
  - `UND_ERR_SOCKET`, a connection closed mid-body, when the reply carried a `content-length` header, encoded or not.
  - `ECONNRESET`, a connection reset mid-body, under the same condition.
- Unchanged: any other code, a drop of a reply with no `content-length`, and a page that `cut` stops at the reader's own cap all keep their own words.
