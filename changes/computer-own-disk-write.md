---
packages: @parcha/agentrun-serve
kind: fix
---
A file the agent writes on a desktop or phone that doesn't hold the run's folder (a desktop launched with exec off, a `--faux` desktop, a phone) now says where it went. Before, `computer_op`'s `files.write` answered `wrote /workspace/<name>` and the agent told the user the file was saved, but the run's files never got it. Now the answer says the file is on the computer's own disk, not in the run's files, so the user won't get it, and what to do instead, in the same words as the run's files note: keep it in the run's files with `write` (and `computer_screenshot` `save_as` for the screen), or, in a run with no `write`, put what was found in the answer.
- A codemode script, in JavaScript or Python, adds each file it wrote there ahead of its own output when it finishes or fails, since `computer.files.write` gives the script nothing back; a long output the result's bound cuts keeps these lines. A script stopped by a refusal or a cut already lists each call's answer and doesn't repeat it.
- The file stays where it was written and nothing is refused. A desktop that mounts the run's folder, and a sandbox, answer as before.
