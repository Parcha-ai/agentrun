---
packages: @parcha/agentrun-serve
kind: fix
---
A monid endpoint called from a `codemode` script or `tools_call` answers the script its whole answer as an object at any length up to 1,000,000 characters of JSON (`SCRIPT_VALUE_MAX`). An answer past 60,000 characters used to reach the script as the model's cut text, a string ending in a `[cut at ...]` note: the same call answered an object or a string by its length, and a script that parsed it failed with `unexpected token: 'cut'` or read no rows, then paid to fetch the pages again. The model's text is cut and filed in `evidence/monid/` as before. A longer answer still reaches the script as that cut text.
