---
packages: repo
kind: ci
---
The agent write contract tests now ignore background `importedTemplates.keys()` reads from the settings follower while still failing on extra `keys` reads made by agent write requests.
