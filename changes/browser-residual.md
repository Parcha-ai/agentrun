---
packages: @parcha/agentrun-serve, @parcha/pi-browser
kind: feature
---
Provide the browser meter’s start time to the host before session creation and save it with the opening. The new calculation for browser time after the last charge keeps missing start times, unconfirmed closures and unknown prices unpriced. A line with any priced time keeps its estimate basis. Existing charges are unchanged.
