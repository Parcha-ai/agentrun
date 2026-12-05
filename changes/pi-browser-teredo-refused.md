---
packages: @parcha/pi-browser
kind: fix
---
`isPrivateAddress` (and so `publicFetch` and `web_fetch` without a fetch service) refuses Teredo, 2001::/32: a relay delivers a Teredo address to the IPv4 address its last 32 bits hide, which may be a private one.
