---
packages: @parcha/agentrun-kernel
kind: fix
---
A skill whose files hold two paths that differ only in case (`SKILL.md` and `skill.md`, `reference/Notes.md` and `Reference/notes.md`) is refused by every adapter's skill check. On a case-insensitive filesystem (macOS, Windows) the two are one file and the later write replaced the earlier, so a skill could be served a `SKILL.md` holding another file's raw text. A file and a folder that differ only in case (`Reference` and `reference/sources.md`) are refused the same way.
- Breaking: a skill with two such paths, taken before, is now refused; rename or drop one of them.
