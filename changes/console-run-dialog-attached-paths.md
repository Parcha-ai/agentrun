---
packages: @parcha/agentrun-serve
kind: fix
---
A workflow's Run dialog puts each attached file's path into the run's input, as the run will find it (`inputs/<name>`, a name attached twice as `inputs/<name>-2`): into the input's one list-of-strings field, or the one picked in the dialog when the input has several. With no such field, the dialog names the paths so they can be typed where the workflow reads them. Before, the input kept its example (`{"documents": []}`) and the path had to be typed by hand.
