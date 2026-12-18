---
packages: @parcha/agentrun-serve
kind: fix
---
A server whose process runs under a umask that leaves group write on (0o002, a regular Ubuntu user's default) no longer refuses its own harness installs. The folders an install makes on the way to its tree are now made with mode 0755 whatever the umask: the harnesses folder, the folder an install's hold sits in, the parent of a shared install's link, and an archive's parent folder. Before, they came out group-writable, and the server's own checks of an install refused them. That covers an image's baked install (refused as not held) and the Codex state seed (none made: each Codex run made its own databases). The checks themselves are unchanged. Folders an earlier start already made 0775 stay 0775; run chmod g-w on the server's data harnesses folder once after upgrading.
