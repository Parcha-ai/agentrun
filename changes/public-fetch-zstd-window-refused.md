---
packages: @parcha/pi-browser
kind: fix
---
A zstd body whose frame declares a window over 8 MiB is now refused in plain words. Before, it surfaced as undici's raw `TypeError: terminated`. `publicFetch` (with `cut` or not), `publicDownload` and `publicHead` throw a `refused` failure that is not retryable (`refused: the page's zstd window is over 8 MiB`, or `the file's`) for every framing: a stated length, chunked, or ended by its connection. The window is read from the frame's header, so even a small body is refused when its frame declares a larger window. The failure is recognized by the zstd decoder's error code, never its message. undici's 8 MiB limit is unchanged, and a body whose window is 8 MiB or less reads as before. A fal job whose input media meets this refusal is not refused for it: that media is unread, and the job goes on as one whose media can't be read.
