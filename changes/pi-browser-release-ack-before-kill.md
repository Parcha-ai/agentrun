---
packages: @parcha/pi-browser
kind: fix
---
A host's `close` release of a conversation's browser (`BrowserExtensionHandle.release(…, "close")`) now waits up to 2 s for the conversation's drivers to close before it records the release, and only then ends the session at the provider. Before, the session's end started alongside the driver's close, so a Stagehand driver could send its close and detach to a Chrome that was already gone. If its socket never said so (a path that hides the far end's close), it waited out both of Stagehand's 10 s disconnect bounds. A driver that answers fast now gets both answered first. One that hasn't answered by 2 s (`DRIVER_ACK_BEFORE_KILL_MS`) is not waited for, so a wedged close holds up the session's end by 2 s at most, never its full 25 s close bound. Releases for any other reason are unchanged.
