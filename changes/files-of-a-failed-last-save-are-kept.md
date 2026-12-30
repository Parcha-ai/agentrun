---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: fix
---
A run whose folder's last save did not land now keeps its sandbox for ten minutes past its end, so the run's next message goes on in it and saves its files first.
- It holds for a turn that completed and for one a person stopped. Every program in the sandbox is ended first; where the sandbox does not confirm that, or does not answer, it goes as before.
- An agent's runs keep three such sandboxes at once at most. The kept time is counted to no run, and a run deleted meanwhile has its sandbox ended at once.
- The runner's log says why one was kept or not (`unsaved_files_keep`) and how a keep ended (`unsaved_files_keep_over`: `taken_back` or `gone`, with its seconds).
