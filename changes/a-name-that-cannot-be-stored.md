---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
A file whose name can't be stored no longer keeps the rest of a run's folder from being saved. An entry whose name holds a backslash, or a folder that the computer's user can't read or enter, is left out alone:

- A name the store can't take is left out, with everything under it if it is a folder. A folder that the computer's user can't read or enter keeps what was saved of it. Everything else is saved.
- Nothing is deleted from the saved copy while an entry is left out. A file that replaced a saved folder, or a folder that replaced a saved file, waits too. A folder that fills while it is saved has nothing deleted by that save. Before a save deletes something from the saved copy, it asks the computer whether it is really gone. Where the run's folder itself can't be read or entered, the save writes nothing and fails. Once every such entry is mended, the next save is whole.
- The answer of a command, and the run's `folder_sync_failed` after its last save, name up to three such entries, with why each was left out and what to do. A name is covered as the run's other words are, quoted, on one line and at most 80 characters long. It is on no log line.
- `folder_sync_failed` and the log's `final_sync_failed` line have `left_out`: how many entries were not saved, those over a limit of the folder included. It is there only where everything else is saved.
- Where the computer's provider refuses to list a folder, the save fails with that answer.
- In a folder mounted from an Archil disk, such a name no longer keeps the modes and links of the other files from being recorded.
