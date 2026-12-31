---
packages: @parcha/pi-browser
kind: feature
---
`createBrowserExtension` takes `caller`, which names the sub-agent a browser call is of, and has `endCaller`. Each caller then browses in a tab of its own in the one session, and the live view and the video follow a caller's tab until the lead opens a page. Without `caller` nothing changes.
