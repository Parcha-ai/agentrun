---
packages: @parcha/pi-browser
kind: fix
---
Browser approvals apply only while the request is held and its call is recording. If the browser refuses interception, the observer reports that it is not holding requests and records that target's network activity as unheld.
