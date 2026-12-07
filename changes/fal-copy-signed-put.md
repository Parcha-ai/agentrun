---
packages: @parcha/agentrun-serve, @parcha/pi-browser
kind: fix
---
A fal job priced by its input media's length now copies a file over 64 KB to fal's storage through a signed PUT: the meter asks fal's `upload_file` to prepare the upload (`prepare_upload` with the file's name and size), PUTs the bytes it measured to the `upload_url` fal signed, and sends the job naming the `file_url`. Before, every copy went as base64 `data`, which fal takes only up to 64 KB, so on a fal server under your own key such a job was refused under a spend cap. A file up to 64 KB still goes as `data`.
- `@parcha/pi-browser` adds `publicUpload(url, bytes, options)`, the public-host guard's write: one PUT, https only, no redirect followed, dialled at the address it checked.
