---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
A file whose name can't be stored no longer keeps the rest of a run's folder from being saved. An entry whose name holds a backslash, or a folder with saved files that the computer's user can't read, is left out alone:

- A name the store can't take is left out, with everything under it if it is a folder. A folder that can't be read keeps what was saved of it. Everything else is saved.
- Nothing is deleted from the saved copy while an entry is left out. A new entry in the place of a saved file, or of a folder with saved files, that is of another kind waits too, and is named. Once it is renamed, removed or readable again, the next save is whole and the waiting deletes land.
- The answer of a command, and the run's `folder_sync_failed` after its last save, name up to three such entries, quoted and cut short, with why each was left out and what to do: rename or remove it, or `chmod u+rx` for the folder.
- In a folder mounted from an Archil disk, such a name no longer keeps the modes and links of the other files from being recorded.
