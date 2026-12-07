---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose own process dies while its runner is closing is now handed back (`runner_hand_back cause=drain`, its attempt cut `drain`) for the next claim to resume, instead of ending failed. A machine that stops can signal every process in it, the run's process beside its runner's, as some container runtimes do on a pod's stop. Until now a run whose process died during the drain was written `failed` ("the run's process ended with its run: …"), so a deploy that rolled runners failed the runs in flight. A death heard just before the runner's own stop signal (within 2 s) counts too. A run's process that dies while its runner goes on still ends the run failed, after that 2 s wait.
