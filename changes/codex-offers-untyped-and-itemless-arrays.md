---
packages: @parcha/agentrun-harness-codex
kind: fix
---
On Codex, a tool whose schema holds an array with no `items`, or a value with no `type`, now reaches the model as it means. Codex 0.164.0 made such an array an array of strings, so a model could not pass numbers or objects in it. It also forwarded an untyped value as `{}` without its description, or typed it from its keywords (`maximum` as a number, `format` as a string, `properties` as an object). The adapter now offers Codex a copy of the same meaning that it carries unchanged: the array is given `items: {}`, and the untyped value is given every JSON type. The host's schema, the check at save and each call's arguments are unchanged.
