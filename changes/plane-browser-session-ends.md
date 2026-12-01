---
packages: @parcha/agentrun-serve
kind: fix
---
A Kernel session that the browser tool is actively using now lasts until the browser's session timeout (30 minutes by default). Before this fix it was deleted at its idle release (3 minutes by default). Kernel is still asked to end a session after the idle release if no client is connected. The claim deletes it at the session timeout whatever its use, and never later than the vendor's longest lifetime.
- A run's end no longer waits past its bound (`RUN_END_COMPUTERS_MS`) for a browser vendor that doesn't answer a delete. The end is answered at the bound, and the log says the sessions were left to the vendor.
