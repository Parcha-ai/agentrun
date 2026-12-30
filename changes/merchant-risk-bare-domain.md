---
packages: @parcha/agentrun-serve
kind: fix
---
The `merchant-risk` template reads a merchant's address given as a bare domain (`example.com`, `www.example.com/shop`): `https://` is put before it. Before, the run was accepted and then sent to a person because the page could not be read. An agent applied earlier changes when the template is applied to it again.
