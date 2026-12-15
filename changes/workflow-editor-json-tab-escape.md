---
packages: @parcha/agentrun-workflow-ui
kind: fix
---
The keyboard can leave the workflow editor's JSON. Tab still indents there, but Shift+Tab now moves focus back instead of inserting spaces, and Esc then Tab moves on to the graph, as in common code editors. Before, every Tab and Shift+Tab inserted two spaces. A keyboard user who reached the JSON with Code open could not reach the canvas after it, and tabbing through edited the workflow. While the JSON has focus, a line in its corner states these keys. The JSON's `aria-describedby` points at the same line.
