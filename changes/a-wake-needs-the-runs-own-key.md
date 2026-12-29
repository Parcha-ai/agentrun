---
packages: @parcha/agentrun-serve
kind: fix
---
A wake doesn't open a run that was started with its own model key unless a key comes with it. The end of a turn erases that key, so the wake is skipped and its firing says why; one that repeats stays on. A server with a launch hook brings the key as it does today, with `model_key` in the message it sends for the wake; a message without it is refused, and that firing alone is skipped. A run that the server keeps going (`AGENTRUN_RUN_GOES_ON`) and that needs a key nobody can bring tells its person so, once, when its turn ends. A run on its host's model login and one that never had a key of its own wake as before, and so does one started before this version that no message brought a key. Such a run starts no workers with the `team` tool on a server without a launch hook, since it would not hear when one ends.
