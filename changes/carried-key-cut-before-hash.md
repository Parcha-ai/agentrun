---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-harness-claude
kind: fix
---
A CLI run that carries its own tool keys can now read back a line of its own journal over 32 KiB that held one of those keys. Before, the runner cut the key out of the line's pieces after the journal had named them by the sha256 of their text, so the next drive failed with `... its pieces no longer join to text with that hash`. A tool's error that echoes the URL it called, the key in its query string, is the usual way a key reaches such a line. The same happened to a line the cut withholds whole because it can't read it within its bounds.
- A session writer can carry a cut of each record's data (`SessionWriter.cut`). `openDrive` puts it on the drive (`DriveContext.cut`), and `NativeJournal` applies it before it names and writes a record, so a record kept as pieces is named by the text the store holds. `NativeJournal` also takes a `cut` option of its own. `serialWriter` passes the cut on.
- The adapter loop hands its sessions the run's carried cut, the same cut the runner applies to every commit. The runner's cut then finds nothing more in what was already cut.
- A run's own process is told the names of the keys the run carries (`AGENTRUN_CARRIED_KEYS`; the values come with its other keys), and carries them into its own redactor. It carries each Claude login token its runner hands it too, as the runner does.
