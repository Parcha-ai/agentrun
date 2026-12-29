---
packages: @parcha/agentrun-web
kind: fix
---
The page guard's request and `searchArgs` (a search's objective and queries) no longer cut a page or a search's words between the two halves of a character outside the Basic Multilingual Plane (an emoji, for one): a cut that would split one ends a unit early, as the package's page and snippet cuts already did.
