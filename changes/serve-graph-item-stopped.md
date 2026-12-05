---
packages: @parcha/agentrun-serve
kind: fix
---
In a failed workflow run's graph (`GET /runs/{run_id}/graph`), a map item that the failure cut off mid-flight reads `stopped`, not `failed`. Only the item that failed reads `failed`: one where a call or a code node failed on its own, a decision failed, or a model node ran out of attempts. A call or code node that the run's end or a sibling's failure cut now logs its end as `stopped`, not `failed`, so its effect card in the node drawer and its step in the item's row read stopped too. A call that ran past its own `deadline_s` still failed. When the failure left no record in any item (an output check, a route that names no branch), the one item left unfinished with nothing cut in it reads `failed`; when there are several, none does. Runs logged before this change keep `failed` on the calls they cut, so in a map that failed, their cut items still read `failed`.
