---
packages: @parcha/agentrun-serve
kind: feature
---
Settings → MCP servers → Add from Composio starts from the key: Continue shows the apps your Composio project has connected already, and picking one loads its actions and saves the server on that account, with nothing to connect. Another app is picked from Composio's list, which loads its actions at once (no Load toolkits or Load actions step); a slug is typed only when the list leaves the app out or fails.
- `POST /v2/settings/mcp-servers/composio/toolkits` answers `connected: [{toolkit, user_id, auth_config_id, account_id, label?}]` beside `toolkits` to the console's page (the owner's session, or the accounts-off console's): the project's ACTIVE accounts, read first, at most 10 pages of 50. An API token, which an API-only server lets list the toolkits, is never answered them.
- Two accounts connected under one Composio user and auth config are listed but not offered: Composio's address names the user, not the account, so a server saved on either could call as the other. The form says to connect each under its own user in Composio.
- The name a toolkit fills is one a save takes (`google_sheets` fills `google-sheets`), and a template's actions that fail to load leave the connected apps and the app list in place.
- A key Composio refuses says the HTTP status and Composio's own words, and that the project's API key is the one wanted; a user API key (`uak_...`), the one most often pasted in its place, is named as such. Before, every refusal read "Composio refused the API key ... check it in Composio's dashboard".
