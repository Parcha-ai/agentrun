---
packages: @parcha/agentrun-serve
kind: fix
---
A save that grants a monid provider's wildcard (`monid:<provider>/*`) beside the built-in web tool that does its endpoints' work gets one `built_in_web` warning for the grant, in the words the console's card shows ("monid:exa/* grants exa's endpoints other than exa/contents, which search the web or read its pages; web_search is built in, so the agent doesn't need them."). It used to get one warning for each endpoint the wildcard pinned, all on the same field: dozens for a provider such as SerpAPI. A grant of one endpoint is warned of as before.
