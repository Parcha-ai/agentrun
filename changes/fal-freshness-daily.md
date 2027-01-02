---
packages: repo
kind: ci
---
The daily fal model check updates one issue and lists new models for eight days. It checks table prices first, skipping and counting endpoints missing from a complete catalog. The report keeps table price changes visible if offer pricing or length checks fail. Both pricing reads share 25 minutes. The catalog and pricing requests retry transient failures and report progress on error.
