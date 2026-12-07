---
packages: @parcha/agentrun-decisions
kind: feature
---
The Anthropic decision provider reads which Claude models refuse a temperature and take an effort from pi-ai's catalog (`compat.supportsTemperature`, `compat.forceAdaptiveThinking`) when `@earendil-works/pi-ai` is installed. A Claude model that pi-ai lists but the family rules don't name now gets the right request: no temperature where the catalog says it refuses one, and an effort where the catalog says it takes one. Before, it got temperature 0 and no effort until the rules were updated by hand. The family rules still answer for every id. A refusal or an effort from either source stands, because the catalog lacks Fable's temperature refusal and Opus 4.5's effort. `claudeFacts(model)` returns what the catalog says. `temperatureFor` and `takesEffort` take those facts as an optional second argument. pi-ai is an optional peer: without it, the family rules alone answer, as before.
