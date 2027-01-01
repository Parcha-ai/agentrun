---
packages: repo
kind: ci
---
The daily fal model check updates one issue and lists new models for eight days. It reads table prices first and reports any changes even if offer prices cannot be read. Both pricing reads share 25 minutes. The catalog and pricing requests retry transient failures and report progress on error.
