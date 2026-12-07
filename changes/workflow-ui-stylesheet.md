---
packages: @parcha/agentrun-workflow-ui
kind: feature
---
`@parcha/agentrun-workflow-ui/styles.css` (the package is still held): the classes the views use, built with the console's Tailwind theme and no preflight, the graph's rules, `.caps`, and defaults for the `--wf-*` colours. Every rule is scoped under `.agentrun-wf`, the class a host puts around the views, so nothing else on its page is styled; the colour defaults sit on `:root` and `.dark` at no specificity, so a host's own values win. The host defines the design system's tokens and loads the fonts. The README says how to install and render the views.
