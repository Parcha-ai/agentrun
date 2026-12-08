---
packages: @parcha/agentrun-serve
kind: fix
---
GET /v2/computers/providers and `computers_providers` no longer list a sized exact type among a pick's `images`. Daytona's `daytona-small`, `daytona-medium` and `daytona-large` are sizes: they are listed under the pick's `sizes.types` and asked for as `needs.size` (or `size`). A pick's `images` are the images to choose, the one this server's operator names first, and Daytona's is empty when none is named (the kind's default alone).
