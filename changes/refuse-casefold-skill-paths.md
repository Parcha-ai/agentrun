---
packages: @parcha/agentrun-kernel
kind: fix
---
A skill whose files hold two paths that differ only in case (`SKILL.md` and `skill.md`, `reference/Notes.md` and `Reference/notes.md`) is refused by every adapter's skill check. On a case-insensitive filesystem (macOS, Windows) the two are one file and the later write replaced the earlier, so a skill could be served a `SKILL.md` holding another file's raw text. A file and a folder that differ only in case (`Reference` and `reference/sources.md`) are refused the same way. A file named `SKILL.md` in any case anywhere but the skill's top folder (`sub/SKILL.md`, `a/b/skill.md`) is refused too: it has no use in a skill, and is the shape a loader could take for a skill of its own. A file or folder name ending in a dot (`SKILL.md.`, `ref./a.md`) is refused as well: Windows drops the dot when a path is opened without the `\\?\` prefix, so `SKILL.md.` there is `SKILL.md`.
- Breaking: a skill with two such paths, with a nested `SKILL.md` in any case, or with a file or folder name ending in a dot, taken before, is now refused; rename or drop the file.
