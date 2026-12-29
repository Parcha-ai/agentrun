---
packages: @parcha/pi-browser
kind: fix
---
Browser actions now respect cancellation while an approval is being saved. Closing a tab also ends its outstanding decisions without delaying other tabs.
