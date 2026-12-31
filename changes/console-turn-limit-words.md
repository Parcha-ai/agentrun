---
packages: @parcha/agentrun-serve
kind: fix
---
At a turn’s spending limit, the console’s “Raise the cap” form raises the run’s cap without promising to resume it. The Screen tab says the run waits for the next message, and the Timeline marks that wait as “Input required”. The banner and Report tab ask for one only when the page takes messages.
