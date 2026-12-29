---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: feature
---
A runner's log now says, every ten minutes, how much prepaid credit is left at a computer provider that tells it (today the phone harness): one `provider_credit` line with the cents, or `provider_credit_unread` when the read failed. An alert on it warns before the vendor starts no more phones.
