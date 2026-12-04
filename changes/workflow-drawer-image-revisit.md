---
packages: @parcha/agentrun-serve
kind: fix
---
A node drawer image no longer breaks when the same page comes back. On a map's item 1, then item 2, then item 1 again, the drawer drew the page's object URL it had already revoked, a broken image until the page was read again, or for good if that read hung. Each image now clears when its URL is revoked and reads its page again. The console also refuses a run file path with a `.` or `..` segment before it asks the server: a browser drops or climbs such a segment, encoded or not, so the request would reach another run's files under the reader's own credentials.
